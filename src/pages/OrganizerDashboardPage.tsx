import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Check, Copy, QrCode } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { absoluteUrl } from '../lib/basename';
import { insertRow, updateRow, withRowType } from '../lib/query-result';
import {
  computeTierStatuses,
  formatTierDateRange,
  groupTiersBySector,
  type TierStatus,
} from '../lib/tier-status';
import { useAuth } from '../hooks/useAuth';
import TicketCard from '../components/TicketCard';
import type {
  EventRecord,
  EventStatus,
  OrderRecord,
  Profile,
  SpecialGuestPerks,
  TicketCategory,
  TicketRecord,
  TicketStatus,
  TicketTier,
} from '../types/database';
import type { RecoveredTicketView } from '../types/api';

type TabKey = 'tandas' | 'invitados' | 'entradas' | 'equipo' | 'cierre';
type GuestCategory = Extract<TicketCategory, 'guest' | 'special_guest'>;
type EditableTicketStatus = Extract<TicketStatus, 'valid' | 'cancelled' | 'refunded'>;
type StaffRole = 'co_organizer' | 'collaborator' | 'bar_staff';

interface MembershipRow {
  event_id: string;
  staff_role: string;
}

interface EventStaffRow {
  id: string;
  event_id: string;
  user_id: string;
  staff_role: string;
}

interface EventFormState {
  title: string;
  slug: string;
  description: string;
  venue_name: string;
  venue_address: string;
  starts_at: string;
  ends_at: string;
  total_capacity: string;
  status: EventStatus;
  has_buffet_module: boolean;
}

interface TierFormState {
  name: string;
  /** Sector / Categoría visual (ej. General, VIP). */
  sector: string;
  price: string;
  quota: string;
  sort_order: string;
  /** `datetime-local`; vacío = sin inicio de venta (`starts_at` null). */
  starts_at: string;
  /** `datetime-local`; vacío = sin cierre de venta (`ends_at` null). */
  ends_at: string;
  /** Habilitación anticipada cuando la tanda previa del sector se agota o cierra. */
  auto_advance: boolean;
}

interface GuestFormState {
  holder_full_name: string;
  category: GuestCategory;
  free_drinks: string;
  cache_amount: string;
  notes: string;
}

interface TeamFormState {
  email: string;
  staff_role: StaffRole;
}

interface RowFeedback {
  ticketId: string;
  kind: 'ok' | 'error';
  text: string;
}

const emptyEventForm: EventFormState = {
  title: '',
  slug: '',
  description: '',
  venue_name: '',
  venue_address: '',
  starts_at: '',
  ends_at: '',
  total_capacity: '',
  status: 'draft',
  has_buffet_module: false,
};

const emptyTierForm: TierFormState = {
  name: '',
  sector: 'General',
  price: '',
  quota: '',
  sort_order: '0',
  starts_at: '',
  ends_at: '',
  auto_advance: true,
};

/** Estado efectivo de la tanda → color del chip (tema claro del panel). */
const TIER_STATUS_BADGE: Record<TierStatus, string> = {
  upcoming: 'bg-gray-100 text-gray-600',
  active: 'bg-green-100 text-green-700',
  active_by_sellout: 'bg-cyan-100 text-cyan-700',
  sold_out: 'bg-red-100 text-red-700',
  finalized: 'bg-amber-100 text-amber-700',
};

const emptyGuestForm: GuestFormState = {
  holder_full_name: '',
  category: 'guest',
  free_drinks: '',
  cache_amount: '',
  notes: '',
};

const emptyTeamForm: TeamFormState = {
  email: '',
  staff_role: 'co_organizer',
};

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'tandas', label: 'Tandas' },
  { key: 'invitados', label: 'Invitados' },
  { key: 'entradas', label: 'Entradas' },
  { key: 'equipo', label: 'Equipo' },
  { key: 'cierre', label: 'Cierre' },
];

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('es-ES', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function toDatetimeLocal(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function deriveSlug(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, '-');
}

/**
 * Devuelve el detalle real de un error de PostgREST/Supabase. Sin esto el
 * formulario solo muestra "No se pudo crear el evento." y la causa (por ejemplo
 * 23502 null value in column organizer_id, o 42501 row-level security) queda
 * invisible para quien reporta el problema.
 */
function describeWriteError(error: {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
}): string {
  const parts = [error.message, error.details, error.hint].filter(
    (part): part is string => Boolean(part && part.trim())
  );
  const text = parts.join(' · ');
  return text ? `${text}${error.code ? ` [${error.code}]` : ''}` : 'Sin detalle del servidor.';
}

function escapeCsv(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function eventStatusBadge(status: EventStatus): string {
  switch (status) {
    case 'draft':
      return 'bg-gray-100 text-gray-600';
    case 'published':
      return 'bg-green-100 text-green-700';
    case 'paused':
      return 'bg-yellow-100 text-yellow-700';
    case 'finished':
      return 'bg-blue-100 text-blue-700';
    case 'cancelled':
      return 'bg-red-100 text-red-700';
    default:
      return 'bg-gray-100 text-gray-600';
  }
}

export default function OrganizerDashboardPage() {
  const { user, globalRole, loading: authLoading } = useAuth();
  const userId = user?.id ?? null;

  // S1 — lista de eventos y membresías
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [memberships, setMemberships] = useState<MembershipRow[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<EventRecord | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>('tandas');

  // S2 — formulario crear/editar evento
  const [showEventForm, setShowEventForm] = useState(false);
  const [editingEvent, setEditingEvent] = useState<EventRecord | null>(null);
  const [eventForm, setEventForm] = useState<EventFormState>(emptyEventForm);
  const [eventFormError, setEventFormError] = useState<string | null>(null);
  const [eventFormSaving, setEventFormSaving] = useState(false);

  // S3 — tandas
  const [tiers, setTiers] = useState<TicketTier[]>([]);
  const [tiersLoading, setTiersLoading] = useState(false);
  const [tiersError, setTiersError] = useState<string | null>(null);
  const [newTierForm, setNewTierForm] = useState<TierFormState>(emptyTierForm);
  const [editingTierId, setEditingTierId] = useState<string | null>(null);
  const [editingTierForm, setEditingTierForm] = useState<TierFormState>(emptyTierForm);

  // Reloj para el estado en vivo de cada tanda (Próximamente / Activa / …)
  const [tierNow, setTierNow] = useState(() => Date.now());
  useEffect(() => {
    if (tab !== 'tandas') return;
    const id = window.setInterval(() => setTierNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [tab]);

  // Estado efectivo de cada tanda con la MISMA regla del backend (S2).
  const tierStatuses = computeTierStatuses(tiers, tierNow);

  // S4 / S5 — tickets del evento
  const [tickets, setTickets] = useState<TicketRecord[]>([]);
  const [ticketsLoading, setTicketsLoading] = useState(false);
  const [ticketsError, setTicketsError] = useState<string | null>(null);

  // S4 — alta de invitados
  const [guestForm, setGuestForm] = useState<GuestFormState>(emptyGuestForm);
  const [guestError, setGuestError] = useState<string | null>(null);
  const [guestOk, setGuestOk] = useState<string | null>(null);
  const [guestSaving, setGuestSaving] = useState(false);

  // S5 — edición de entradas
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'all' | TicketCategory>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | TicketStatus>('all');
  const [editingNameId, setEditingNameId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [rowFeedback, setRowFeedback] = useState<RowFeedback | null>(null);

  // S6 — equipo
  const [teamMembers, setTeamMembers] = useState<EventStaffRow[]>([]);
  const [teamProfiles, setTeamProfiles] = useState<Map<string, Profile>>(new Map());
  const [teamLoading, setTeamLoading] = useState(false);
  const [teamError, setTeamError] = useState<string | null>(null);
  const [teamOk, setTeamOk] = useState<string | null>(null);
  const [teamForm, setTeamForm] = useState<TeamFormState>(emptyTeamForm);

  // S7 — cierre / CSV
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState<string | null>(null);

  const loadEvents = useCallback(async () => {
    if (!userId) return;
    setListLoading(true);
    setListError(null);
    const [eventsResult, membershipsResult] = await Promise.all([
      withRowType<EventRecord[]>(
        supabase.from('events').select('*').order('starts_at', { ascending: true })
      ),
      withRowType<MembershipRow[]>(
        supabase.from('event_staff').select('event_id, staff_role').eq('user_id', userId)
      ),
    ]);
    if (eventsResult.error) {
      setListError('No se pudieron cargar tus eventos.');
      setListLoading(false);
      return;
    }
    setEvents(eventsResult.data ?? []);
    if (!membershipsResult.error) {
      setMemberships(membershipsResult.data ?? []);
    }
    setListLoading(false);
  }, [userId]);

  const loadTiers = useCallback(async () => {
    if (!selectedEvent) return;
    setTiersLoading(true);
    setTiersError(null);
    const { data, error } = await withRowType<TicketTier[]>(
      supabase
        .from('ticket_tiers')
        .select('*')
        .eq('event_id', selectedEvent.id)
        .order('sort_order', { ascending: true })
    );
    if (error) {
      setTiersError('No se pudieron cargar las tandas del evento.');
      setTiersLoading(false);
      return;
    }
    setTiers(data ?? []);
    setTiersLoading(false);
  }, [selectedEvent]);

  const loadTickets = useCallback(async () => {
    if (!selectedEvent) return;
    setTicketsLoading(true);
    setTicketsError(null);
    const { data, error } = await withRowType<TicketRecord[]>(
      supabase
        .from('tickets')
        .select('*')
        .eq('event_id', selectedEvent.id)
        .order('created_at', { ascending: false })
    );
    if (error) {
      setTicketsError('No se pudieron cargar las entradas del evento.');
      setTicketsLoading(false);
      return;
    }
    setTickets(data ?? []);
    setTicketsLoading(false);
  }, [selectedEvent]);

  const loadTeam = useCallback(async () => {
    if (!selectedEvent) return;
    setTeamLoading(true);
    setTeamError(null);
    const { data: memberRows, error } = await withRowType<EventStaffRow[]>(
      supabase.from('event_staff').select('*').eq('event_id', selectedEvent.id)
    );
    if (error) {
      setTeamError('No se pudo cargar el equipo del evento.');
      setTeamLoading(false);
      return;
    }
    const rows = memberRows ?? [];
    const userIds = rows.map((m) => m.user_id);
    const profileById = new Map<string, Profile>();
    if (userIds.length > 0) {
      const { data: profileRows } = await withRowType<Profile[]>(
        supabase.from('profiles').select('id, email, full_name').in('id', userIds)
      );
      for (const profile of profileRows ?? []) {
        profileById.set(profile.id, profile);
      }
    }
    setTeamMembers(rows);
    setTeamProfiles(profileById);
    setTeamLoading(false);
  }, [selectedEvent]);

  const loadOrders = useCallback(async () => {
    if (!selectedEvent) return;
    setOrdersLoading(true);
    setOrdersError(null);
    const { data, error } = await withRowType<OrderRecord[]>(
      supabase.from('orders').select('*').eq('event_id', selectedEvent.id)
    );
    if (error) {
      setOrdersError('No se pudieron cargar las órdenes del evento.');
      setOrdersLoading(false);
      return;
    }
    setOrders(data ?? []);
    setOrdersLoading(false);
  }, [selectedEvent]);

  useEffect(() => {
    if (authLoading || !userId) return;
    void loadEvents();
  }, [authLoading, userId, loadEvents]);

  useEffect(() => {
    if (!selectedEvent) return;
    void loadTiers();
    void loadTickets();
  }, [selectedEvent, loadTiers, loadTickets]);

  useEffect(() => {
    if (!selectedEvent || tab !== 'equipo') return;
    void loadTeam();
  }, [selectedEvent, tab, loadTeam]);

  useEffect(() => {
    if (!selectedEvent || tab !== 'cierre') return;
    void loadOrders();
  }, [selectedEvent, tab, loadOrders]);

  // ---------------------------------------------------------------------------
  // S1 — selección de evento
  // ---------------------------------------------------------------------------

  const coOrganizerEventIds = new Set(
    memberships.filter((m) => m.staff_role === 'co_organizer').map((m) => m.event_id)
  );
  const visibleEvents =
    globalRole === 'admin'
      ? events
      : events.filter((e) => e.created_by === userId || coOrganizerEventIds.has(e.id));

  const handleSelectEvent = (event: EventRecord) => {
    setSelectedEvent(event);
    setTab('tandas');
    setRowFeedback(null);
    setEditingNameId(null);
  };

  // ---------------------------------------------------------------------------
  // S2 — crear / editar evento
  // ---------------------------------------------------------------------------
  const copyScanLink = async (eventId: string) => {
    try {
      await navigator.clipboard.writeText(absoluteUrl(`/puerta/${eventId}`));
      setCopiedId(eventId);
      window.setTimeout(() => setCopiedId(null), 2000);
    } catch (err) {
      console.error('No se pudo copiar el link de escáner:', err);
    }
  };

  const openCreateEvent = () => {
    setEditingEvent(null);
    setEventForm(emptyEventForm);
    setEventFormError(null);
    setShowEventForm(true);
  };

  const openEditEvent = (event: EventRecord) => {
    setEditingEvent(event);
    setEventForm({
      title: event.title,
      slug: event.slug,
      description: event.description ?? '',
      venue_name: event.venue_name,
      venue_address: event.venue_address ?? '',
      starts_at: toDatetimeLocal(event.starts_at),
      ends_at: event.ends_at ? toDatetimeLocal(event.ends_at) : '',
      total_capacity: String(event.total_capacity),
      status: event.status,
      has_buffet_module: event.has_buffet_module,
    });
    setEventFormError(null);
    setShowEventForm(true);
  };

  const handleSaveEvent = async (e: FormEvent) => {
    e.preventDefault();
    if (!userId) return;
    setEventFormError(null);

    const title = eventForm.title.trim();
    const slug = eventForm.slug.trim() || (editingEvent ? '' : deriveSlug(title));
    const venueName = eventForm.venue_name.trim();
    const capacity = Number(eventForm.total_capacity);

    if (!title) {
      setEventFormError('El título es obligatorio.');
      return;
    }
    if (!slug) {
      setEventFormError('El slug es obligatorio.');
      return;
    }
    if (!venueName) {
      setEventFormError('El lugar del evento es obligatorio.');
      return;
    }
    if (!eventForm.starts_at || Number.isNaN(new Date(eventForm.starts_at).getTime())) {
      setEventFormError('Ingresá una fecha y hora de inicio válida.');
      return;
    }
    if (eventForm.total_capacity.trim() === '' || !Number.isFinite(capacity) || capacity <= 0) {
      setEventFormError('La capacidad total debe ser un número mayor a 0.');
      return;
    }

    const payload = {
      title,
      slug,
      description: eventForm.description.trim() || null,
      venue_name: venueName,
      venue_address: eventForm.venue_address.trim() || null,
      starts_at: new Date(eventForm.starts_at).toISOString(),
      ends_at: eventForm.ends_at ? new Date(eventForm.ends_at).toISOString() : null,
      total_capacity: capacity,
      status: eventForm.status,
      has_buffet_module: eventForm.has_buffet_module,
    };

    setEventFormSaving(true);
    try {
      if (editingEvent) {
        const { error } = await updateRow('events', payload, { id: editingEvent.id });
        if (error) {
          setEventFormError(`No se pudo guardar el evento. ${describeWriteError(error)}`);
          return;
        }
        const applyUpdate = (prev: EventRecord): EventRecord => ({
          ...prev,
          ...payload,
          ends_at: payload.ends_at ?? prev.ends_at,
        });
        setEvents((prev) => prev.map((ev) => (ev.id === editingEvent.id ? applyUpdate(ev) : ev)));
        setSelectedEvent((prev) =>
          prev && prev.id === editingEvent.id ? applyUpdate(prev) : prev
        );
      } else {
        // `organizer_id` es NOT NULL en public.events, sin default y sin trigger
        // que lo rellene; omitirlo daba 23502. Debe ser auth.uid() para que la
        // policy INSERT events_insert_organizer_or_admin lo acepte.
        const { error } = await insertRow('events', {
          ...payload,
          created_by: userId,
          organizer_id: userId,
        });
        if (error) {
          setEventFormError(`No se pudo crear el evento. ${describeWriteError(error)}`);
          return;
        }
        await loadEvents();
      }
      setShowEventForm(false);
      setEditingEvent(null);
    } finally {
      setEventFormSaving(false);
    }
  };

  // ---------------------------------------------------------------------------
  // S3 — tandas
  // ---------------------------------------------------------------------------

  const tierDateRangeError = (form: TierFormState): string | null => {
    const startMs = form.starts_at ? Date.parse(form.starts_at) : NaN;
    const endMs = form.ends_at ? Date.parse(form.ends_at) : NaN;
    if (
      (form.starts_at && Number.isNaN(startMs)) ||
      (form.ends_at && Number.isNaN(endMs))
    ) {
      return 'Fecha y hora de vigencia inválidas.';
    }
    if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs <= startMs) {
      return 'La fecha de cierre debe ser posterior a la fecha de inicio.';
    }
    return null;
  };

  const parseTierForm = (
    form: TierFormState
  ):
    | {
        name: string;
        sector: string;
        price: number;
        quota: number;
        sort_order: number;
        starts_at: string | null;
        ends_at: string | null;
        auto_advance: boolean;
      }
    | null => {
    const name = form.name.trim();
    const sector = form.sector.trim() || 'General';
    const price = Number(form.price);
    const quota = Number(form.quota);
    const sortOrder = Number(form.sort_order);
    if (
      !name ||
      form.price.trim() === '' ||
      !Number.isFinite(price) ||
      price < 0 ||
      form.quota.trim() === '' ||
      !Number.isFinite(quota) ||
      quota <= 0 ||
      form.sort_order.trim() === '' ||
      !Number.isFinite(sortOrder)
    ) {
      return null;
    }
    const startsAt = form.starts_at ? new Date(form.starts_at) : null;
    const endsAt = form.ends_at ? new Date(form.ends_at) : null;
    if (
      (startsAt && Number.isNaN(startsAt.getTime())) ||
      (endsAt && Number.isNaN(endsAt.getTime()))
    ) {
      return null;
    }
    return {
      name,
      sector,
      price,
      quota,
      sort_order: sortOrder,
      starts_at: startsAt ? startsAt.toISOString() : null,
      ends_at: endsAt ? endsAt.toISOString() : null,
      auto_advance: form.auto_advance,
    };
  };

  const handleCreateTier = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedEvent) return;
    setTiersError(null);
    const dateError = tierDateRangeError(newTierForm);
    if (dateError) {
      setTiersError(dateError);
      return;
    }
    const parsed = parseTierForm(newTierForm);
    if (!parsed) {
      setTiersError('Completá nombre, precio, cupo y orden válidos (el cupo debe ser mayor a 0).');
      return;
    }
    const { error } = await insertRow('ticket_tiers', {
      event_id: selectedEvent.id,
      name: parsed.name,
      sector: parsed.sector,
      price: parsed.price,
      quota: parsed.quota,
      sort_order: parsed.sort_order,
      starts_at: parsed.starts_at,
      ends_at: parsed.ends_at,
      auto_advance: parsed.auto_advance,
    });
    if (error) {
      setTiersError('No se pudo crear la tanda.');
      return;
    }
    setNewTierForm(emptyTierForm);
    await loadTiers();
  };

  const handleUpdateTier = async (tier: TicketTier) => {
    setTiersError(null);
    const dateError = tierDateRangeError(editingTierForm);
    if (dateError) {
      setTiersError(dateError);
      return;
    }
    const parsed = parseTierForm(editingTierForm);
    if (!parsed) {
      setTiersError('Completá nombre, precio, cupo y orden válidos (el cupo debe ser mayor a 0).');
      return;
    }
    const { error } = await updateRow(
      'ticket_tiers',
      {
        name: parsed.name,
        sector: parsed.sector,
        price: parsed.price,
        quota: parsed.quota,
        sort_order: parsed.sort_order,
        starts_at: parsed.starts_at,
        ends_at: parsed.ends_at,
        auto_advance: parsed.auto_advance,
      },
      { id: tier.id }
    );
    if (error) {
      setTiersError('No se pudo actualizar la tanda.');
      return;
    }
    setTiers((prev) => prev.map((t) => (t.id === tier.id ? { ...t, ...parsed } : t)));
    setEditingTierId(null);
    setEditingTierForm(emptyTierForm);
  };

  const handleToggleTier = async (tier: TicketTier) => {
    setTiersError(null);
    const nextActive = !tier.is_active;
    const { error } = await updateRow('ticket_tiers', { is_active: nextActive }, { id: tier.id });
    if (error) {
      setTiersError('No se pudo cambiar el estado de la tanda.');
      return;
    }
    setTiers((prev) => prev.map((t) => (t.id === tier.id ? { ...t, is_active: nextActive } : t)));
  };

  const handleDeleteTier = async (tier: TicketTier) => {
    if (!window.confirm(`¿Eliminar la tanda "${tier.name}"? Esta acción no se puede deshacer.`)) {
      return;
    }
    setTiersError(null);
    const { error } = await supabase.from('ticket_tiers').delete().eq('id', tier.id);
    if (error) {
      setTiersError('No se pudo eliminar la tanda.');
      return;
    }
    await loadTiers();
  };

  // ---------------------------------------------------------------------------
  // S4 — invitados / especiales
  // ---------------------------------------------------------------------------

  const handleCreateGuest = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedEvent) return;
    setGuestError(null);
    setGuestOk(null);

    const holderName = guestForm.holder_full_name.trim();
    if (!holderName) {
      setGuestError('Ingresá el nombre completo del invitado.');
      return;
    }
    const freeDrinks = guestForm.free_drinks.trim() === '' ? 0 : Number(guestForm.free_drinks);
    const cacheAmount = guestForm.cache_amount.trim() === '' ? 0 : Number(guestForm.cache_amount);
    if (!Number.isFinite(freeDrinks) || freeDrinks < 0 || !Number.isFinite(cacheAmount) || cacheAmount < 0) {
      setGuestError('Los valores de tragos y caché deben ser números positivos.');
      return;
    }

    const row: Record<string, unknown> = {
      event_id: selectedEvent.id,
      holder_full_name: holderName,
      qr_token: crypto.randomUUID(),
      qr_signature: crypto.randomUUID(),
      category: guestForm.category,
      status: 'valid',
      show_status_to_attendee: false,
    };
    if (guestForm.category === 'special_guest') {
      const perks: SpecialGuestPerks = {
        free_drinks: freeDrinks,
        cache_amount: cacheAmount,
        notes: guestForm.notes.trim(),
      };
      row.perks = perks;
    }

    setGuestSaving(true);
    try {
      const { error } = await insertRow('tickets', row);
      if (error) {
        // Detalle real de Postgres en consola + en pantalla (no incluye secretos)
        console.error('Alta de invitado:', error);
        setGuestError(`No se pudo dar de alta el invitado. (${error.message})`);
        return;
      }
      setGuestForm(emptyGuestForm);
      setGuestOk('Invitado agregado correctamente.');
      await loadTickets();
    } finally {
      setGuestSaving(false);
    }
  };

  // ---------------------------------------------------------------------------
  // S5 — edición de entradas
  // ---------------------------------------------------------------------------

  const filteredTickets = tickets.filter((t) => {
    if (searchQuery && !t.holder_full_name.toLowerCase().includes(searchQuery.trim().toLowerCase())) {
      return false;
    }
    if (categoryFilter !== 'all' && t.category !== categoryFilter) {
      return false;
    }
    if (statusFilter !== 'all' && t.status !== statusFilter) {
      return false;
    }
    return true;
  });

  const handleSaveHolderName = async (ticket: TicketRecord) => {
    const newName = editingName.trim();
    setRowFeedback(null);
    if (!newName) {
      setRowFeedback({ ticketId: ticket.id, kind: 'error', text: 'El nombre no puede estar vacío.' });
      return;
    }
    const previousName = ticket.holder_full_name;
    const { error: updateError } = await updateRow(
      'tickets',
      { holder_full_name: newName },
      { id: ticket.id }
    );
    if (updateError) {
      setRowFeedback({ ticketId: ticket.id, kind: 'error', text: 'No se pudo actualizar el nombre.' });
      return;
    }
    const { error: auditError } = await insertRow('ticket_audit_logs', {
      ticket_id: ticket.id,
      event_id: ticket.event_id,
      actor_id: userId,
      action: 'holder_renamed',
      previous_value: previousName,
      new_value: newName,
    });
    if (auditError) {
      setRowFeedback({
        ticketId: ticket.id,
        kind: 'error',
        text: 'Nombre actualizado, pero no se pudo registrar la auditoría.',
      });
    } else {
      setRowFeedback({ ticketId: ticket.id, kind: 'ok', text: 'Nombre actualizado.' });
    }
    setTickets((prev) =>
      prev.map((t) => (t.id === ticket.id ? { ...t, holder_full_name: newName } : t))
    );
    setEditingNameId(null);
  };

  const saveTicketStatus = async (
    ticket: TicketRecord,
    status: TicketStatus,
    showStatus: boolean
  ) => {
    setRowFeedback(null);
    const { error } = await updateRow(
      'tickets',
      { status, show_status_to_attendee: showStatus },
      { id: ticket.id }
    );
    if (error) {
      setRowFeedback({ ticketId: ticket.id, kind: 'error', text: 'No se pudo actualizar el estado.' });
      return;
    }
    setTickets((prev) =>
      prev.map((t) =>
        t.id === ticket.id ? { ...t, status, show_status_to_attendee: showStatus } : t
      )
    );
    setRowFeedback({ ticketId: ticket.id, kind: 'ok', text: 'Estado actualizado.' });
  };

  // ---------------------------------------------------------------------------
  // S6 — equipo
  // ---------------------------------------------------------------------------

  const handleAddMember = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedEvent) return;
    setTeamError(null);
    setTeamOk(null);

    const email = teamForm.email.trim();
    if (!email) {
      setTeamError('Ingresá el email del miembro.');
      return;
    }

    const { data: profileRows, error: lookupError } = await withRowType<Profile[]>(
      supabase.from('profiles').select('id, email').eq('email', email)
    );
    if (lookupError) {
      setTeamError('No se pudo buscar el perfil.');
      return;
    }
    const profile = (profileRows ?? [])[0];
    if (!profile) {
      setTeamError('No se encontró un perfil con ese email (o no tenés permiso para verlo)');
      return;
    }

    const { error: insertError } = await insertRow('event_staff', {
      event_id: selectedEvent.id,
      user_id: profile.id,
      staff_role: teamForm.staff_role,
    });
    if (insertError) {
      if (insertError.code === '23505') {
        setTeamError('Ese usuario ya es miembro del evento');
      } else {
        setTeamError('No se pudo agregar al miembro del equipo.');
      }
      return;
    }
    setTeamForm(emptyTeamForm);
    setTeamOk('Miembro agregado al equipo.');
    await loadTeam();
  };

  const handleRemoveMember = async (member: EventStaffRow) => {
    if (!window.confirm('¿Quitar a este miembro del equipo del evento?')) {
      return;
    }
    setTeamError(null);
    setTeamOk(null);
    const { error } = await supabase.from('event_staff').delete().eq('id', member.id);
    if (error) {
      setTeamError('No se pudo quitar al miembro del equipo.');
      return;
    }
    await loadTeam();
  };

  const memberDisplayName = (member: EventStaffRow): string => {
    const profile = teamProfiles.get(member.user_id);
    return profile?.full_name || profile?.email || member.user_id.slice(0, 8);
  };

  // ---------------------------------------------------------------------------
  // S7 — cierre / CSV
  // ---------------------------------------------------------------------------

  const entradasVendidas = tickets.filter(
    (t) => t.category === 'paid' && (t.status === 'valid' || t.status === 'used')
  ).length;
  const cortesias = tickets.filter(
    (t) =>
      (t.category === 'guest' || t.category === 'special_guest') &&
      (t.status === 'valid' || t.status === 'used')
  ).length;
  const ingresadas = tickets.filter((t) => t.status === 'used' && t.used_at !== null).length;
  const noShow = tickets.filter(
    (t) => t.category === 'paid' && t.status === 'valid' && t.used_at === null
  ).length;
  const recaudacionBruta = orders
    .filter((o) => o.status === 'paid')
    .reduce((sum, o) => sum + Number(o.total_amount), 0);

  const handleExportCsv = () => {
    if (!selectedEvent) return;
    const tierNameById = new Map(tiers.map((tier) => [tier.id, tier.name] as const));
    const header =
      'ticket_id,holder_full_name,category,tier_name,status,show_status_to_attendee,used_at';
    const lines = tickets.map((t) =>
      [
        t.id,
        t.holder_full_name,
        t.category,
        t.tier_id ? (tierNameById.get(t.tier_id) ?? '') : '',
        t.status,
        String(t.show_status_to_attendee),
        t.used_at ?? '',
      ]
        .map(escapeCsv)
        .join(',')
    );
    const csv = [header, ...lines].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${selectedEvent.slug}-asistentes.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const tierNameById = new Map(tiers.map((tier) => [tier.id, tier.name] as const));
  const guestTickets = tickets.filter((t) => t.category !== 'paid');

  const ticketToView = (t: TicketRecord): RecoveredTicketView => ({
    ticket_id: t.id,
    event_id: t.event_id,
    event_title: selectedEvent?.title ?? '',
    event_starts_at: selectedEvent?.starts_at ?? '',
    venue_name: selectedEvent?.venue_name ?? '',
    holder_full_name: t.holder_full_name,
    tier_name: t.tier_id ? (tierNameById.get(t.tier_id) ?? null) : null,
    category: t.category,
    status: t.status,
    qr_token: t.qr_token,
    qr_signature: t.qr_signature,
    valid_until: t.valid_until,
  });

  if (authLoading) {
    return (
      <div className="max-w-5xl mx-auto px-4 py-8">
        <p className="text-sm text-gray-500">Cargando…</p>
      </div>
    );
  }

  if (!user || !userId) {
    return (
      <div className="max-w-5xl mx-auto px-4 py-8">
        <h1 className="text-2xl font-bold text-gray-800 mb-2">Panel del organizador</h1>
        <p className="text-sm text-gray-600">Iniciá sesión para gestionar tus eventos.</p>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto px-4 py-8 space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-800">Panel del organizador</h1>
          <p className="text-sm text-gray-500 mt-1">
            Gestioná eventos, tandas, invitados, entradas y equipo.
          </p>
        </div>
        <button
          type="button"
          onClick={openCreateEvent}
          className="px-4 py-2.5 bg-indigo-600 text-white rounded-lg font-semibold hover:bg-indigo-700 transition-colors"
        >
          Crear evento
        </button>
      </header>

      {/* S2 — formulario crear / editar evento */}
      {showEventForm && (
        <form
          onSubmit={handleSaveEvent}
          className="border border-gray-200 rounded-xl p-4 bg-white space-y-3"
        >
          <h2 className="text-lg font-semibold text-gray-800">
            {editingEvent ? 'Editar evento' : 'Crear evento'}
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="event-title" className="block text-sm font-medium text-gray-700 mb-1">
                Título *
              </label>
              <input
                id="event-title"
                type="text"
                value={eventForm.title}
                onChange={(e) => setEventForm((prev) => ({ ...prev, title: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label htmlFor="event-slug" className="block text-sm font-medium text-gray-700 mb-1">
                Slug (se deriva del título si lo dejás vacío)
              </label>
              <input
                id="event-slug"
                type="text"
                value={eventForm.slug}
                onChange={(e) => setEventForm((prev) => ({ ...prev, slug: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div className="sm:col-span-2">
              <label
                htmlFor="event-description"
                className="block text-sm font-medium text-gray-700 mb-1"
              >
                Descripción
              </label>
              <textarea
                id="event-description"
                value={eventForm.description}
                onChange={(e) => setEventForm((prev) => ({ ...prev, description: e.target.value }))}
                rows={3}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="event-venue-name"
                className="block text-sm font-medium text-gray-700 mb-1"
              >
                Lugar *
              </label>
              <input
                id="event-venue-name"
                type="text"
                value={eventForm.venue_name}
                onChange={(e) => setEventForm((prev) => ({ ...prev, venue_name: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="event-venue-address"
                className="block text-sm font-medium text-gray-700 mb-1"
              >
                Dirección
              </label>
              <input
                id="event-venue-address"
                type="text"
                value={eventForm.venue_address}
                onChange={(e) =>
                  setEventForm((prev) => ({ ...prev, venue_address: e.target.value }))
                }
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="event-starts-at"
                className="block text-sm font-medium text-gray-700 mb-1"
              >
                Inicio *
              </label>
              <input
                id="event-starts-at"
                type="datetime-local"
                value={eventForm.starts_at}
                onChange={(e) => setEventForm((prev) => ({ ...prev, starts_at: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="event-ends-at"
                className="block text-sm font-medium text-gray-700 mb-1"
              >
                Fin (opcional)
              </label>
              <input
                id="event-ends-at"
                type="datetime-local"
                value={eventForm.ends_at}
                onChange={(e) => setEventForm((prev) => ({ ...prev, ends_at: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="event-capacity"
                className="block text-sm font-medium text-gray-700 mb-1"
              >
                Capacidad total *
              </label>
              <input
                id="event-capacity"
                type="number"
                min={1}
                value={eventForm.total_capacity}
                onChange={(e) =>
                  setEventForm((prev) => ({ ...prev, total_capacity: e.target.value }))
                }
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label htmlFor="event-status" className="block text-sm font-medium text-gray-700 mb-1">
                Estado
              </label>
              <select
                id="event-status"
                value={eventForm.status}
                onChange={(e) =>
                  setEventForm((prev) => ({ ...prev, status: e.target.value as EventStatus }))
                }
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              >
                <option value="draft">draft</option>
                <option value="published">published</option>
                <option value="paused">paused</option>
                <option value="finished">finished</option>
                <option value="cancelled">cancelled</option>
              </select>
            </div>
            <label className="flex items-center gap-2 text-sm text-gray-700 sm:col-span-2">
              <input
                type="checkbox"
                checked={eventForm.has_buffet_module}
                onChange={(e) =>
                  setEventForm((prev) => ({ ...prev, has_buffet_module: e.target.checked }))
                }
              />
              Incluir módulo de buffet / cantina
            </label>
          </div>
          {eventFormError && <p className="text-sm text-red-600">{eventFormError}</p>}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={eventFormSaving}
              className="px-4 py-2.5 bg-indigo-600 text-white rounded-lg font-semibold disabled:opacity-60"
            >
              {eventFormSaving ? 'Guardando…' : editingEvent ? 'Guardar cambios' : 'Crear evento'}
            </button>
            <button
              type="button"
              onClick={() => {
                setShowEventForm(false);
                setEditingEvent(null);
              }}
              className="px-4 py-2.5 border border-gray-300 rounded-lg font-medium text-gray-700"
            >
              Cancelar
            </button>
          </div>
        </form>
      )}

      {/* S1 — lista de eventos */}
      <section>
        <h2 className="text-lg font-semibold text-gray-800 mb-3">Tus eventos</h2>
        {listLoading ? (
          <p className="text-sm text-gray-500">Cargando eventos…</p>
        ) : listError ? (
          <p className="text-sm text-red-600">{listError}</p>
        ) : visibleEvents.length === 0 ? (
          <div className="border border-gray-200 rounded-xl p-4 bg-white">
            <p className="text-sm text-gray-600 mb-3">Todavía no tenés eventos para gestionar.</p>
            <button
              type="button"
              onClick={openCreateEvent}
              className="px-4 py-2.5 bg-indigo-600 text-white rounded-lg font-semibold"
            >
              Crear evento
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {visibleEvents.map((event) => {
              const isSelected = selectedEvent?.id === event.id;
              return (
                <div
                  key={event.id}
                  className={`border rounded-xl p-4 bg-white transition-colors ${
                    isSelected ? 'border-indigo-500 ring-2 ring-indigo-200' : 'border-gray-200'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => handleSelectEvent(event)}
                    className="w-full text-left"
                  >
                    <div className="flex items-start justify-between gap-2 mb-1">
                      <h3 className="text-base font-bold text-gray-800">{event.title}</h3>
                      <span
                        className={`text-xs font-semibold px-2 py-1 rounded uppercase ${eventStatusBadge(event.status)}`}
                      >
                        {event.status}
                      </span>
                    </div>
                    <p className="text-sm text-gray-500">{formatDate(event.starts_at)}</p>
                    <p className="text-sm text-gray-500">{event.venue_name}</p>
                  </button>
                  <div className="mt-3 flex gap-2">
                    <Link
                      to={`/puerta/${event.id}`}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-3 py-2 text-sm font-semibold text-white transition-colors hover:from-indigo-600 hover:to-cyan-600"
                    >
                      <QrCode size={16} />
                      Puerta / Escáner
                    </Link>
                    <button
                      type="button"
                      onClick={() => void copyScanLink(event.id)}
                      title="Copiar link de escáner"
                      className="flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-slate-800"
                    >
                      {copiedId === event.id ? (
                        <Check size={16} className="text-cyan-400" />
                      ) : (
                        <Copy size={16} />
                      )}
                      {copiedId === event.id ? '¡Copiado!' : 'Copiar'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Detalle del evento seleccionado */}
      {selectedEvent && (
        <section className="space-y-4">
          <div className="border border-gray-200 rounded-xl p-4 bg-white flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-gray-800">{selectedEvent.title}</h2>
              <p className="text-sm text-gray-500">
                {formatDate(selectedEvent.starts_at)} · {selectedEvent.venue_name}
              </p>
              <p className="text-sm text-gray-500">
                Capacidad total: {selectedEvent.total_capacity} · Estado: {selectedEvent.status}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                to={`/puerta/${selectedEvent.id}`}
                className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-4 py-2 font-semibold text-white transition-colors hover:from-indigo-600 hover:to-cyan-600"
              >
                <QrCode size={16} />
                Puerta / Escáner
              </Link>
              <button
                type="button"
                onClick={() => void copyScanLink(selectedEvent.id)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-slate-800"
              >
                {copiedId === selectedEvent.id ? (
                  <Check size={16} className="text-cyan-400" />
                ) : (
                  <Copy size={16} />
                )}
                {copiedId === selectedEvent.id ? '¡Copiado!' : 'Copiar link'}
              </button>
              <button
                type="button"
                onClick={() => openEditEvent(selectedEvent)}
                className="px-4 py-2 border border-gray-300 rounded-lg font-medium text-gray-700"
              >
                Editar evento
              </button>
            </div>
          </div>

          {/* Tabs */}
          <nav className="flex gap-2 overflow-x-auto pb-1">
            {TABS.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setTab(item.key)}
                className={`px-4 py-2 rounded-lg text-sm font-medium whitespace-nowrap ${
                  tab === item.key
                    ? 'bg-indigo-600 text-white'
                    : 'bg-white border border-gray-200 text-gray-700'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          {/* S3 — Tandas */}
          {tab === 'tandas' && (
            <div className="space-y-4">
              <form
                onSubmit={handleCreateTier}
                className="border border-gray-200 rounded-xl p-4 bg-white space-y-3"
              >
                <h3 className="text-base font-semibold text-gray-800">Nueva tanda</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="tier-name" className="block text-sm font-medium text-gray-700 mb-1">
                      Nombre
                    </label>
                    <input
                      id="tier-name"
                      type="text"
                      value={newTierForm.name}
                      onChange={(e) =>
                        setNewTierForm((prev) => ({ ...prev, name: e.target.value }))
                      }
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="tier-price" className="block text-sm font-medium text-gray-700 mb-1">
                      Precio
                    </label>
                    <input
                      id="tier-price"
                      type="number"
                      min={0}
                      step="0.01"
                      value={newTierForm.price}
                      onChange={(e) =>
                        setNewTierForm((prev) => ({ ...prev, price: e.target.value }))
                      }
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="tier-quota" className="block text-sm font-medium text-gray-700 mb-1">
                      Cupo
                    </label>
                    <input
                      id="tier-quota"
                      type="number"
                      min={1}
                      value={newTierForm.quota}
                      onChange={(e) =>
                        setNewTierForm((prev) => ({ ...prev, quota: e.target.value }))
                      }
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="tier-sort" className="block text-sm font-medium text-gray-700 mb-1">
                      Orden
                    </label>
                    <input
                      id="tier-sort"
                      type="number"
                      value={newTierForm.sort_order}
                      onChange={(e) =>
                        setNewTierForm((prev) => ({ ...prev, sort_order: e.target.value }))
                      }
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="tier-sector"
                      className="block text-sm font-medium text-gray-700 mb-1"
                    >
                      Sector / Categoría
                    </label>
                    <input
                      id="tier-sector"
                      type="text"
                      value={newTierForm.sector}
                      onChange={(e) =>
                        setNewTierForm((prev) => ({ ...prev, sector: e.target.value }))
                      }
                      placeholder="General"
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="tier-starts-at"
                      className="block text-sm font-medium text-gray-700 mb-1"
                    >
                      Inicio de venta (opcional)
                    </label>
                    <input
                      id="tier-starts-at"
                      type="datetime-local"
                      value={newTierForm.starts_at}
                      onChange={(e) =>
                        setNewTierForm((prev) => ({ ...prev, starts_at: e.target.value }))
                      }
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="tier-ends-at"
                      className="block text-sm font-medium text-gray-700 mb-1"
                    >
                      Cierre de venta (opcional)
                    </label>
                    <input
                      id="tier-ends-at"
                      type="datetime-local"
                      value={newTierForm.ends_at}
                      onChange={(e) =>
                        setNewTierForm((prev) => ({ ...prev, ends_at: e.target.value }))
                      }
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label
                      htmlFor="tier-auto-advance"
                      className="flex items-start gap-2 text-sm font-medium text-gray-700"
                    >
                      <input
                        id="tier-auto-advance"
                        type="checkbox"
                        checked={newTierForm.auto_advance}
                        onChange={(e) =>
                          setNewTierForm((prev) => ({
                            ...prev,
                            auto_advance: e.target.checked,
                          }))
                        }
                        className="mt-0.5 h-4 w-4 rounded border-gray-300"
                      />
                      <span>Habilitar automáticamente si se agota la tanda anterior</span>
                    </label>
                    <p className="text-xs text-gray-500 mt-1">
                      Dentro del mismo sector, si la tanda anterior (por orden) se agota o finaliza,
                      esta se activa sin esperar al inicio.
                    </p>
                  </div>
                </div>
                {tiersError && <p className="text-sm text-red-600">{tiersError}</p>}
                <button
                  type="submit"
                  className="px-4 py-2.5 bg-indigo-600 text-white rounded-lg font-semibold"
                >
                  Agregar tanda
                </button>
              </form>

              {tiersLoading ? (
                <p className="text-sm text-gray-500">Cargando tandas…</p>
              ) : tiers.length === 0 ? (
                <p className="text-sm text-gray-600">Este evento todavía no tiene tandas.</p>
              ) : (
                <div className="space-y-5">
                  {groupTiersBySector(tiers).map((group) => (
                    <div key={group.sector} className="space-y-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-bold uppercase tracking-wider text-indigo-700">
                          Sector / Categoría
                        </span>
                        <span className="rounded-full bg-indigo-100 px-2.5 py-1 text-sm font-semibold text-indigo-800">
                          {group.sector}
                        </span>
                        <span className="text-xs text-gray-500">
                          {group.tiers.length} tanda(s) · ordenadas por preventa
                        </span>
                      </div>
                      {group.tiers.map((tier) => {
                        const available = tier.quota - tier.sold_count - tier.reserved_count;
                        const isEditing = editingTierId === tier.id;
                        const statusView = tierStatuses.get(tier.id);
                        const statusKey = statusView?.status ?? 'upcoming';
                        return (
                          <div
                            key={tier.id}
                            className="border border-gray-200 rounded-xl p-4 bg-white"
                          >
                            {isEditing ? (
                              <div className="space-y-3">
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                  <input
                                    type="text"
                                    aria-label="Nombre de la tanda"
                                    value={editingTierForm.name}
                                    onChange={(e) =>
                                      setEditingTierForm((prev) => ({
                                        ...prev,
                                        name: e.target.value,
                                      }))
                                    }
                                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                                  />
                                  <input
                                    type="text"
                                    aria-label="Sector de la tanda"
                                    value={editingTierForm.sector}
                                    onChange={(e) =>
                                      setEditingTierForm((prev) => ({
                                        ...prev,
                                        sector: e.target.value,
                                      }))
                                    }
                                    placeholder="General"
                                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                                  />
                                  <input
                                    type="number"
                                    aria-label="Precio de la tanda"
                                    min={0}
                                    step="0.01"
                                    value={editingTierForm.price}
                                    onChange={(e) =>
                                      setEditingTierForm((prev) => ({
                                        ...prev,
                                        price: e.target.value,
                                      }))
                                    }
                                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                                  />
                                  <input
                                    type="number"
                                    aria-label="Cupo de la tanda"
                                    min={1}
                                    value={editingTierForm.quota}
                                    onChange={(e) =>
                                      setEditingTierForm((prev) => ({
                                        ...prev,
                                        quota: e.target.value,
                                      }))
                                    }
                                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                                  />
                                  <input
                                    type="number"
                                    aria-label="Orden de la tanda"
                                    value={editingTierForm.sort_order}
                                    onChange={(e) =>
                                      setEditingTierForm((prev) => ({
                                        ...prev,
                                        sort_order: e.target.value,
                                      }))
                                    }
                                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                                  />
                                  <input
                                    type="datetime-local"
                                    aria-label="Inicio de venta de la tanda"
                                    value={editingTierForm.starts_at}
                                    onChange={(e) =>
                                      setEditingTierForm((prev) => ({
                                        ...prev,
                                        starts_at: e.target.value,
                                      }))
                                    }
                                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                                  />
                                  <input
                                    type="datetime-local"
                                    aria-label="Cierre de venta de la tanda"
                                    value={editingTierForm.ends_at}
                                    onChange={(e) =>
                                      setEditingTierForm((prev) => ({
                                        ...prev,
                                        ends_at: e.target.value,
                                      }))
                                    }
                                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                                  />
                                </div>
                                <label className="flex items-start gap-2 text-sm text-gray-700">
                                  <input
                                    type="checkbox"
                                    aria-label="Activación automática de la tanda"
                                    checked={editingTierForm.auto_advance}
                                    onChange={(e) =>
                                      setEditingTierForm((prev) => ({
                                        ...prev,
                                        auto_advance: e.target.checked,
                                      }))
                                    }
                                    className="mt-0.5 h-4 w-4 rounded border-gray-300"
                                  />
                                  <span>Habilitar automáticamente si se agota la tanda anterior</span>
                                </label>
                                <div className="flex gap-2">
                                  <button
                                    type="button"
                                    onClick={() => handleUpdateTier(tier)}
                                    className="px-3 py-2 bg-indigo-600 text-white rounded-lg text-sm font-semibold"
                                  >
                                    Guardar
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEditingTierId(null)}
                                    className="px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-700"
                                  >
                                    Cancelar
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="space-y-2">
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div>
                                    <div className="flex flex-wrap items-center gap-2">
                                      <h4 className="text-base font-bold text-gray-800">
                                        {tier.name}
                                      </h4>
                                      <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-indigo-700">
                                        {tier.sector}
                                      </span>
                                    </div>
                                    <p className="text-sm text-gray-600">Precio: ${tier.price}</p>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span
                                      className={`text-xs font-semibold px-2 py-1 rounded uppercase ${TIER_STATUS_BADGE[statusKey]}`}
                                    >
                                      {statusView?.label ?? 'Próximamente'}
                                    </span>
                                    <span
                                      className={`text-xs font-semibold px-2 py-1 rounded uppercase ${
                                        tier.is_active
                                          ? 'bg-green-100 text-green-700'
                                          : 'bg-gray-100 text-gray-600'
                                      }`}
                                    >
                                      {tier.is_active ? 'activa' : 'pausada'}
                                    </span>
                                  </div>
                                </div>
                                <p className="text-sm text-gray-600">
                                  Cupo: {tier.quota} · Vendidas: {tier.sold_count} · Reservadas:{' '}
                                  {tier.reserved_count} · Disponibles: {available}
                                </p>
                                <p className="text-sm text-gray-600">
                                  Vigencia:{' '}
                                  {formatTierDateRange(tier) ?? 'Sin fechas definidas'}
                                </p>
                                <p className="text-sm text-gray-500">
                                  Orden: {tier.sort_order} · Activación automática:{' '}
                                  {tier.auto_advance ? 'sí' : 'no'}
                                </p>
                                <div className="flex flex-wrap gap-2">
                                  <button
                                    type="button"
                                    onClick={() => handleToggleTier(tier)}
                                    className="px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-700"
                                  >
                                    {tier.is_active ? 'Pausar' : 'Activar'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingTierId(tier.id);
                                      setEditingTierForm({
                                        name: tier.name,
                                        sector: tier.sector,
                                        price: String(tier.price),
                                        quota: String(tier.quota),
                                        sort_order: String(tier.sort_order),
                                        starts_at: tier.starts_at
                                          ? toDatetimeLocal(tier.starts_at)
                                          : '',
                                        ends_at: tier.ends_at ? toDatetimeLocal(tier.ends_at) : '',
                                        auto_advance: tier.auto_advance,
                                      });
                                      setTiersError(null);
                                    }}
                                    className="px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-700"
                                  >
                                    Editar
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteTier(tier)}
                                    className="px-3 py-2 border border-red-200 text-red-600 rounded-lg text-sm"
                                  >
                                    Eliminar
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* S4 — Invitados / Especiales */}
          {tab === 'invitados' && (
            <div className="space-y-4">
              <form
                onSubmit={handleCreateGuest}
                className="border border-gray-200 rounded-xl p-4 bg-white space-y-3"
              >
                <h3 className="text-base font-semibold text-gray-800">Nuevo invitado</h3>
                <div>
                  <label
                    htmlFor="guest-name"
                    className="block text-sm font-medium text-gray-700 mb-1"
                  >
                    Nombre completo *
                  </label>
                  <input
                    id="guest-name"
                    type="text"
                    value={guestForm.holder_full_name}
                    onChange={(e) =>
                      setGuestForm((prev) => ({ ...prev, holder_full_name: e.target.value }))
                    }
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label
                    htmlFor="guest-category"
                    className="block text-sm font-medium text-gray-700 mb-1"
                  >
                    Categoría
                  </label>
                  <select
                    id="guest-category"
                    value={guestForm.category}
                    onChange={(e) =>
                      setGuestForm((prev) => ({
                        ...prev,
                        category: e.target.value as GuestCategory,
                      }))
                    }
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  >
                    <option value="guest">Invitado</option>
                    <option value="special_guest">Invitado especial</option>
                  </select>
                </div>
                {guestForm.category === 'special_guest' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label
                        htmlFor="guest-drinks"
                        className="block text-sm font-medium text-gray-700 mb-1"
                      >
                        Tragos gratis
                      </label>
                      <input
                        id="guest-drinks"
                        type="number"
                        min={0}
                        value={guestForm.free_drinks}
                        onChange={(e) =>
                          setGuestForm((prev) => ({ ...prev, free_drinks: e.target.value }))
                        }
                        className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="guest-cache"
                        className="block text-sm font-medium text-gray-700 mb-1"
                      >
                        Caché
                      </label>
                      <input
                        id="guest-cache"
                        type="number"
                        min={0}
                        value={guestForm.cache_amount}
                        onChange={(e) =>
                          setGuestForm((prev) => ({ ...prev, cache_amount: e.target.value }))
                        }
                        className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label
                        htmlFor="guest-notes"
                        className="block text-sm font-medium text-gray-700 mb-1"
                      >
                        Notas
                      </label>
                      <textarea
                        id="guest-notes"
                        value={guestForm.notes}
                        onChange={(e) =>
                          setGuestForm((prev) => ({ ...prev, notes: e.target.value }))
                        }
                        rows={2}
                        className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                      />
                    </div>
                  </div>
                )}
                {guestError && <p className="text-sm text-red-600">{guestError}</p>}
                {guestOk && <p className="text-sm text-green-600">{guestOk}</p>}
                <button
                  type="submit"
                  disabled={guestSaving}
                  className="px-4 py-2.5 bg-indigo-600 text-white rounded-lg font-semibold disabled:opacity-60"
                >
                  {guestSaving ? 'Guardando…' : 'Agregar invitado'}
                </button>
              </form>

              <div>
                <h3 className="text-base font-semibold text-gray-800 mb-3">
                  Invitados del evento
                </h3>
                {ticketsLoading ? (
                  <p className="text-sm text-gray-500">Cargando invitados…</p>
                ) : ticketsError ? (
                  <p className="text-sm text-red-600">{ticketsError}</p>
                ) : guestTickets.length === 0 ? (
                  <p className="text-sm text-gray-600">Todavía no hay invitados cargados.</p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    {guestTickets.map((t) => (
                      <TicketCard key={t.id} ticket={ticketToView(t)} />
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* S5 — Entradas y edición */}
          {tab === 'entradas' && (
            <div className="space-y-4">
              <div className="border border-gray-200 rounded-xl p-4 bg-white space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label
                      htmlFor="tickets-search"
                      className="block text-sm font-medium text-gray-700 mb-1"
                    >
                      Buscar por nombre
                    </label>
                    <input
                      id="tickets-search"
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Nombre del asistente"
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="tickets-category"
                      className="block text-sm font-medium text-gray-700 mb-1"
                    >
                      Categoría
                    </label>
                    <select
                      id="tickets-category"
                      value={categoryFilter}
                      onChange={(e) =>
                        setCategoryFilter(e.target.value as 'all' | TicketCategory)
                      }
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    >
                      <option value="all">Todas</option>
                      <option value="paid">Pagas</option>
                      <option value="guest">Invitados</option>
                      <option value="special_guest">Invitados especiales</option>
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="tickets-status"
                      className="block text-sm font-medium text-gray-700 mb-1"
                    >
                      Estado
                    </label>
                    <select
                      id="tickets-status"
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value as 'all' | TicketStatus)}
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    >
                      <option value="all">Todos</option>
                      <option value="pending">pending</option>
                      <option value="valid">valid</option>
                      <option value="used">used</option>
                      <option value="cancelled">cancelled</option>
                      <option value="refunded">refunded</option>
                    </select>
                  </div>
                </div>
              </div>

              {ticketsLoading ? (
                <p className="text-sm text-gray-500">Cargando entradas…</p>
              ) : ticketsError ? (
                <p className="text-sm text-red-600">{ticketsError}</p>
              ) : filteredTickets.length === 0 ? (
                <p className="text-sm text-gray-600">No hay entradas que coincidan con el filtro.</p>
              ) : (
                <div className="space-y-3">
                  {filteredTickets.map((t) => {
                    const isEditingName = editingNameId === t.id;
                    const feedback = rowFeedback?.ticketId === t.id ? rowFeedback : null;
                    return (
                      <div key={t.id} className="border border-gray-200 rounded-xl p-4 bg-white">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <h4 className="text-base font-bold text-gray-800">
                              {t.holder_full_name}
                            </h4>
                            <p className="text-sm text-gray-600">
                              {t.category} · {t.status}
                            </p>
                            <p className="text-sm text-gray-500">
                              {t.used_at ? `Ingresó: ${formatDate(t.used_at)}` : 'Ingresó: —'}
                            </p>
                            <p className="text-sm text-gray-500">
                              Estado visible para el asistente:{' '}
                              {t.show_status_to_attendee ? 'Sí' : 'No'}
                            </p>
                          </div>
                          <span
                            className={`text-xs font-semibold px-2 py-1 rounded uppercase ${
                              t.status === 'valid'
                                ? 'bg-green-100 text-green-700'
                                : t.status === 'used'
                                  ? 'bg-gray-100 text-gray-600'
                                  : 'bg-red-100 text-red-700'
                            }`}
                          >
                            {t.status}
                          </span>
                        </div>

                        {isEditingName ? (
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              aria-label="Nuevo nombre del titular"
                              value={editingName}
                              onChange={(e) => setEditingName(e.target.value)}
                              className="flex-1 min-w-[200px] border border-gray-300 rounded-lg px-3 py-2 text-sm"
                            />
                            <button
                              type="button"
                              onClick={() => handleSaveHolderName(t)}
                              className="px-3 py-2 bg-indigo-600 text-white rounded-lg text-sm font-semibold"
                            >
                              Guardar
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingNameId(null)}
                              className="px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-700"
                            >
                              Cancelar
                            </button>
                          </div>
                        ) : (
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingNameId(t.id);
                                setEditingName(t.holder_full_name);
                                setRowFeedback(null);
                              }}
                              className="px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-700"
                            >
                              Editar nombre
                            </button>
                          </div>
                        )}

                        <div className="mt-3 flex flex-wrap items-center gap-3">
                          <label className="flex items-center gap-2 text-sm text-gray-700">
                            Estado
                            <select
                              value={
                                t.status === 'cancelled' || t.status === 'refunded'
                                  ? t.status
                                  : 'valid'
                              }
                              onChange={(e) =>
                                void saveTicketStatus(
                                  t,
                                  e.target.value as EditableTicketStatus,
                                  t.show_status_to_attendee
                                )
                              }
                              className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm"
                            >
                              <option value="valid">valid</option>
                              <option value="cancelled">cancelled</option>
                              <option value="refunded">refunded</option>
                            </select>
                          </label>
                          <label className="flex items-center gap-2 text-sm text-gray-700">
                            <input
                              type="checkbox"
                              checked={t.show_status_to_attendee}
                              onChange={() =>
                                void saveTicketStatus(t, t.status, !t.show_status_to_attendee)
                              }
                            />
                            Mostrar estado al asistente
                          </label>
                        </div>

                        {feedback && (
                          <p
                            className={`mt-2 text-sm ${
                              feedback.kind === 'ok' ? 'text-green-600' : 'text-red-600'
                            }`}
                          >
                            {feedback.text}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* S6 — Equipo */}
          {tab === 'equipo' && (
            <div className="space-y-4">
              <form
                onSubmit={handleAddMember}
                className="border border-gray-200 rounded-xl p-4 bg-white space-y-3"
              >
                <h3 className="text-base font-semibold text-gray-800">Agregar miembro</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="team-email"
                      className="block text-sm font-medium text-gray-700 mb-1"
                    >
                      Email del perfil
                    </label>
                    <input
                      id="team-email"
                      type="email"
                      value={teamForm.email}
                      onChange={(e) =>
                        setTeamForm((prev) => ({ ...prev, email: e.target.value }))
                      }
                      placeholder="persona@email.com"
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="team-role"
                      className="block text-sm font-medium text-gray-700 mb-1"
                    >
                      Rol
                    </label>
                    <select
                      id="team-role"
                      value={teamForm.staff_role}
                      onChange={(e) =>
                        setTeamForm((prev) => ({
                          ...prev,
                          staff_role: e.target.value as StaffRole,
                        }))
                      }
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    >
                      <option value="co_organizer">co_organizer</option>
                      <option value="collaborator">collaborator</option>
                      <option value="bar_staff">bar_staff</option>
                    </select>
                  </div>
                </div>
                {teamError && <p className="text-sm text-red-600">{teamError}</p>}
                {teamOk && <p className="text-sm text-green-600">{teamOk}</p>}
                <button
                  type="submit"
                  className="px-4 py-2.5 bg-indigo-600 text-white rounded-lg font-semibold"
                >
                  Agregar al equipo
                </button>
              </form>

              {teamLoading ? (
                <p className="text-sm text-gray-500">Cargando equipo…</p>
              ) : teamMembers.length === 0 ? (
                <p className="text-sm text-gray-600">
                  Este evento todavía no tiene miembros del equipo.
                </p>
              ) : (
                <div className="space-y-3">
                  {teamMembers.map((member) => (
                    <div
                      key={member.id}
                      className="border border-gray-200 rounded-xl p-4 bg-white flex flex-wrap items-center justify-between gap-3"
                    >
                      <div>
                        <p className="text-base font-bold text-gray-800">
                          {memberDisplayName(member)}
                        </p>
                        <p className="text-sm text-gray-500">{member.staff_role}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveMember(member)}
                        className="px-3 py-2 border border-red-200 text-red-600 rounded-lg text-sm"
                      >
                        Quitar
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* S7 — Cierre / CSV */}
          {tab === 'cierre' && (
            <div className="space-y-4">
              {ordersLoading ? (
                <p className="text-sm text-gray-500">Cargando datos de cierre…</p>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <div className="border border-gray-200 rounded-xl p-4 bg-white">
                    <p className="text-xs uppercase text-gray-500 font-semibold">
                      Entradas vendidas
                    </p>
                    <p className="text-2xl font-bold text-gray-800">{entradasVendidas}</p>
                  </div>
                  <div className="border border-gray-200 rounded-xl p-4 bg-white">
                    <p className="text-xs uppercase text-gray-500 font-semibold">Cortesías</p>
                    <p className="text-2xl font-bold text-gray-800">{cortesias}</p>
                  </div>
                  <div className="border border-gray-200 rounded-xl p-4 bg-white">
                    <p className="text-xs uppercase text-gray-500 font-semibold">Ingresadas</p>
                    <p className="text-2xl font-bold text-gray-800">{ingresadas}</p>
                  </div>
                  <div className="border border-gray-200 rounded-xl p-4 bg-white">
                    <p className="text-xs uppercase text-gray-500 font-semibold">No-show</p>
                    <p className="text-2xl font-bold text-gray-800">{noShow}</p>
                  </div>
                  <div className="border border-gray-200 rounded-xl p-4 bg-white sm:col-span-2">
                    <p className="text-xs uppercase text-gray-500 font-semibold">
                      Recaudación bruta
                    </p>
                    <p className="text-2xl font-bold text-gray-800">
                      ${recaudacionBruta.toLocaleString('es-AR')}
                    </p>
                  </div>
                </div>
              )}
              {ordersError && <p className="text-sm text-red-600">{ordersError}</p>}
              {ticketsError && <p className="text-sm text-red-600">{ticketsError}</p>}
              <div className="border border-gray-200 rounded-xl p-4 bg-white">
                <h3 className="text-base font-semibold text-gray-800 mb-2">Exportar asistentes</h3>
                <p className="text-sm text-gray-600 mb-3">
                  Descargá un CSV con todas las entradas del evento y su estado.
                </p>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="px-4 py-2.5 bg-indigo-600 text-white rounded-lg font-semibold"
                >
                  Exportar CSV
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
