import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Check, ChevronDown, Copy, QrCode } from 'lucide-react';
import { QRCodeCanvas } from 'qrcode.react';
import { supabase } from '../lib/supabase';
import { absoluteUrl } from '../lib/basename';
import { insertRow, rpcCall, updateRow, withRowType } from '../lib/query-result';
import {
  computeTierStatuses,
  formatTierDateRange,
  groupTiersBySector,
  type TierStatus,
} from '../lib/tier-status';
import {
  cheapestPaidTierPrice,
  computePaidSale,
  DEFAULT_MP_FEE_RATE,
  guestFeePerQr,
  round2,
  type FeeConfig,
} from '../lib/fee-rules';
import { useAuth } from '../hooks/useAuth';
import TicketCard from '../components/TicketCard';
import type {
  EventRecord,
  EventStatus,
  FeePayer,
  OrderRecord,
  Profile,
  SettlementStatus,
  SpecialGuestPerks,
  TicketCategory,
  TicketRecord,
  TicketStatus,
  TicketTier,
} from '../types/database';
import type { RecoveredTicketView } from '../types/api';

type TabKey = 'tandas' | 'invitados' | 'entradas' | 'equipo' | 'cierre';
type GuestCategory = Extract<TicketCategory, 'guest' | 'special_guest'>;
/** Todos los estados reales de `ticket_status`: el selector muestra el estado verdadero. */
type EditableTicketStatus = TicketStatus;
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
  /** Quién absorbe los fees en las ventas online del evento (`events.fee_payer`). */
  fee_payer: EventFeePayer;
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

/** Método de pago de una venta en puerta (S4: cash / door_transfer). */
type DoorSaleMethod = 'cash' | 'door_transfer';

interface DoorSaleFormState {
  tier_id: string;
  quantity: string;
  payment_method: DoorSaleMethod;
  holder_full_name: string;
  buyer_email: string;
  buyer_dni: string;
  mark_used: boolean;
}

/** Entrada devuelta por la Edge Function `door-sale` (incluye el QR firmado). */
interface DoorSaleTicketResult {
  id: string;
  holder_full_name: string;
  qr_token: string;
  qr_signature: string;
  status: string;
}

interface DoorSaleResult {
  order_id: string;
  payment_method: DoorSaleMethod;
  // Desglose congelado de la venta (S2/S3.1), mismos campos que public.orders
  subtotal_amount: number;
  platform_fee_amount: number;
  mp_fee_amount: number;
  total_amount: number;
  mark_used: boolean;
  tickets: DoorSaleTicketResult[];
}

interface RowFeedback {
  ticketId: string;
  kind: 'ok' | 'error';
  text: string;
}

/**
 * Fila de la RPC `get_my_mp_connection()` (0013): 0 filas si el organizador nunca
 * conectó Mercado Pago, 1 fila si tiene cuenta. Nunca incluye `access_token` ni
 * `refresh_token`: la RPC es SECURITY DEFINER y solo expone estos dos campos.
 */
/**
 * Tasas globales de `public.platform_settings` (singleton id = 1, migración 0015).
 * El `Database` de `src/types/database.ts` todavía no declara esta tabla (y este
 * repo no permite tocar `src/types/*`), así que la fila se tipa acá y se lee con
 * `withRowType`, igual que el resto de los SELECT.
 */
interface PlatformSettingsRow {
  mp_fee_rate: number | string;
  service_fee_rate: number | string;
}

/** Tasas vigentes ya normalizadas a número (fracción: 0.0777 = 7,77%). */
interface PlatformRates {
  /** `platform_settings.mp_fee_rate` — comisión de MP usada para estimar. */
  mpFeeRate: number;
  /** `platform_settings.service_fee_rate` — fee NexoPass, en fracción. */
  serviceFeeRate: number;
}

interface MpConnectionRow {
  connected: boolean;
  mp_user_id: string | null;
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
  fee_payer: 'buyer',
};

/** Los dos valores que el organizador puede elegir para `events.fee_payer`. */
type EventFeePayer = Extract<FeePayer, 'buyer' | 'organizer'>;

const FEE_PAYER_OPTIONS: ReadonlyArray<{ value: EventFeePayer; label: string }> = [
  {
    value: 'buyer',
    label: 'El comprador paga el recargo y el organizador recibe el valor base completo de la entrada',
  },
  {
    value: 'organizer',
    label: 'El comprador paga el precio nominal de la entrada y se descuenta de lo que recibe el organizador',
  },
];

/** Tasas de referencia de MP para la tabla comparativa (S3): al instante vs. 18 días. */
const MP_RATE_INSTANT_REFERENCE = 0.0777;
const MP_RATE_18_DAYS_REFERENCE = 0.0419;

/** Ejemplo numérico fijo de la vista previa de fees (S2). */
const FEE_PREVIEW_EXAMPLE_PRICE = 10000;

/**
 * Defaults de arranque / fallback si `platform_settings` no se puede leer:
 * exactamente los defaults de la migración 0015. El CHECK de la tabla garantiza
 * `service_fee_rate` entre 0.03 y 0.05; acá se vuelve a acotar por las dudas.
 */
const DEFAULT_SERVICE_FEE_RATE = 0.03;
const SERVICE_FEE_RATE_MIN = 0.03;
const SERVICE_FEE_RATE_MAX = 0.05;
const DEFAULT_PLATFORM_RATES: PlatformRates = {
  mpFeeRate: DEFAULT_MP_FEE_RATE,
  serviceFeeRate: DEFAULT_SERVICE_FEE_RATE,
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

/** Estado de liquidación del evento → chip (solo lectura; lo gestiona /admin). */
const SETTLEMENT_BADGE: Record<SettlementStatus, string> = {
  pending: 'bg-amber-100 text-amber-700',
  paid: 'bg-green-100 text-green-700',
  waived: 'bg-gray-100 text-gray-600',
};

/** Mismas etiquetas que usa /admin (SETTLEMENT_STATUS_OPTIONS): el mismo estado
 *  no debe leerse en español en una pantalla y como enum crudo en la otra. */
const SETTLEMENT_STATUS_LABEL: Record<SettlementStatus, string> = {
  pending: 'Pendiente',
  paid: 'Pagada',
  waived: 'Bonificada',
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

// T6 — venta en puerta / efectivo (Spec: odd/tasks/comercial-fees-settlement.md, S4)
const emptyDoorSaleForm: DoorSaleFormState = {
  tier_id: '',
  quantity: '1',
  payment_method: 'cash',
  holder_full_name: 'Asistente en puerta',
  buyer_email: '',
  buyer_dni: '',
  mark_used: false,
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

/**
 * Detalle real de un error de `supabase.functions.invoke`: igual criterio que
 * `describeWriteError`, pero leyendo además el cuerpo JSON que devuelve la Edge
 * Function (`error` / `detail` / `code` / `message`). Sin `any`: se parte de
 * `unknown` y se estrecha a mano.
 */
async function describeInvokeError(error: unknown): Promise<string> {
  const err = (error ?? {}) as { message?: unknown; context?: Response };
  const message = typeof err.message === 'string' ? err.message : undefined;
  let described = describeWriteError({ message });
  const ctx = err.context;
  if (ctx && typeof ctx.json === 'function') {
    try {
      const body = (await ctx.json()) as {
        error?: string;
        detail?: string;
        code?: string;
        message?: string;
        details?: string;
      };
      described = describeWriteError({
        message: body.error ?? body.message ?? message,
        details: body.detail ?? body.details,
        code: body.code,
      });
    } catch {
      /* respuesta no JSON: nos quedamos con el mensaje base */
    }
  }
  return described;
}

/**
 * Normaliza la respuesta de `get_my_mp_connection()` a partir de `unknown`:
 * PostgREST devuelve un array (0 o 1 elementos), pero se acepta también un objeto
 * suelto. Solo se leen `connected` y `mp_user_id`; cualquier otro campo de la
 * fila se descarta a propósito, así nunca se renderiza nada derivado de un token.
 */
function readMpConnection(data: unknown): MpConnectionRow | null {
  const candidate: unknown = Array.isArray(data) ? data[0] : data;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return null;
  }
  const row = candidate as { connected?: unknown; mp_user_id?: unknown };
  const mpUserId = typeof row.mp_user_id === 'string' ? row.mp_user_id.trim() : '';
  return { connected: row.connected === true, mp_user_id: mpUserId === '' ? null : mpUserId };
}

function escapeCsv(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/** Pesos argentinos sin decimales: 10000 -> "$10.000". */
const formatArs = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 });
function formatPesos(amount: number): string {
  return `$${formatArs.format(amount)}`;
}

/** Fracción a porcentaje con coma decimal: 0.0777 -> "7,77%". */
function formatRatePercent(rate: number): string {
  return `${(rate * 100).toLocaleString('es-AR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}%`;
}

/** Acota una fracción leída de la DB al rango [min, max]; devuelve null si no es usable. */
function readRate(value: unknown, min: number, max: number): number | null {
  const parsed = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return null;
  return parsed;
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

/**
 * Config de fees del evento para el helper compartido `fee-rules`.
 *
 * El fee NexoPass ya NO sale de `events.platform_fee_percent` (obsoleto para
 * precios): sale de `platform_settings.service_fee_rate`, que es global, y se
 * expresa como porcentaje (3 = 3%) porque así lo espera `FeeConfig`. La misma
 * regla rige para los QR de invitado y para el ahorro del evento sponsor.
 */
function eventFeeConfig(event: EventRecord, serviceFeeRate: number): FeeConfig {
  return {
    fee_payer: event.fee_payer,
    platform_fee_percent: serviceFeeRate * 100,
    guest_fee_percent: Number(event.guest_fee_percent),
    guest_fee_min: Number(event.guest_fee_min),
    is_sponsored: event.is_sponsored,
  };
}

/**
 * `FeeConfig` de un evento todavía no guardado en el formulario: mismo criterio
 * que `eventFeeConfig` (fee NexoPass global, nunca `platform_fee_percent`), con
 * los valores por defecto de la columna para un evento nuevo.
 */
function eventFormFeeConfig(
  feePayer: EventFeePayer,
  serviceFeeRate: number,
  base: Pick<EventRecord, 'guest_fee_percent' | 'guest_fee_min' | 'is_sponsored'> | null
): FeeConfig {
  return {
    fee_payer: feePayer,
    platform_fee_percent: serviceFeeRate * 100,
    guest_fee_percent: base ? Number(base.guest_fee_percent) : 0,
    guest_fee_min: base ? Number(base.guest_fee_min) : 0,
    is_sponsored: base ? base.is_sponsored : false,
  };
}

/**
 * Desglose del ejemplo de $10.000 con `computePaidSale`, la MISMA función que
 * usa el checkout, para que la vista previa nunca se desvíe de lo que se cobra.
 */
function buildFeePreview(cfg: FeeConfig, mpFeeRate: number) {
  const sale = computePaidSale(FEE_PREVIEW_EXAMPLE_PRICE, cfg, mpFeeRate);
  return {
    buyerPays: sale.total_amount,
    mpFee: sale.mp_fee_amount,
    nexoPassFee: sale.platform_fee_amount,
    organizerNet: sale.organizer_net,
  };
}

/** Fila de la tabla comparativa de plazos de acreditación (S3). */
interface AccrualComparisonRow {
  key: 'instant' | '18days';
  label: string;
  mpRate: number;
  serviceRate: number;
  totalRate: number;
  organizerNet: number;
}

/**
 * Tabla comparativa: los montos se derivan del `service_fee_rate` vigente y de
 * las dos tasas de referencia de MP (al instante / 18 días). Cada importe pasa
 * por `round2`, igual que `computePaidSale` en modo `organizer`.
 */
function buildAccrualComparison(serviceFeeRate: number): AccrualComparisonRow[] {
  const makeRow = (key: AccrualComparisonRow['key'], label: string, mpRate: number) => {
    // Mismo criterio de redondeo que `computePaidSale` en modo `organizer`.
    const mpFee = round2(FEE_PREVIEW_EXAMPLE_PRICE * mpRate);
    const nexoPassFee = round2((FEE_PREVIEW_EXAMPLE_PRICE * serviceFeeRate) / 100);
    return {
      key,
      label,
      mpRate,
      serviceRate: serviceFeeRate,
      totalRate: mpRate + serviceFeeRate,
      organizerNet: round2(FEE_PREVIEW_EXAMPLE_PRICE - mpFee - nexoPassFee),
    };
  };
  return [
    makeRow('instant', 'Al instante', MP_RATE_INSTANT_REFERENCE),
    makeRow('18days', '18 días', MP_RATE_18_DAYS_REFERENCE),
  ];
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

  // Tasas globales configuradas por /admin en `platform_settings` (0015). Se
  // leen UNA sola vez por montaje y las comparten la vista previa del evento, la
  // tabla de acreditación, la config de fees de los QR de invitado y el Resumen
  // de liquidación. Arrancan con los defaults de la migración para que nada
  // muestre un número inventado mientras la consulta está en curso.
  const [platformRates, setPlatformRates] = useState<PlatformRates>(DEFAULT_PLATFORM_RATES);
  const [platformRatesLoading, setPlatformRatesLoading] = useState(true);
  /** Falló la LECTURA de `platform_settings`: se usan los defaults de la migración. */
  const [platformRatesError, setPlatformRatesError] = useState<string | null>(null);
  /** Bloque "¿Cuándo recibo el dinero?" (S3): plegable, abierto la primera vez. */
  const [showAccrualInfo, setShowAccrualInfo] = useState(true);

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

  // T6 — venta en puerta / efectivo (Spec: odd/tasks/comercial-fees-settlement.md, S4)
  const [showDoorSale, setShowDoorSale] = useState(false);
  const [doorSaleForm, setDoorSaleForm] = useState<DoorSaleFormState>(emptyDoorSaleForm);
  const [doorSaleError, setDoorSaleError] = useState<string | null>(null);
  const [doorSaleSaving, setDoorSaleSaving] = useState(false);
  const [doorSaleResult, setDoorSaleResult] = useState<DoorSaleResult | null>(null);

  // Cuenta de cobro (Mercado Pago Split) — 0013. La conexión es del organizador
  // (no del evento), se lee por RPC SECURITY DEFINER y solo expone `connected`
  // y `mp_user_id`.
  const [mpConnection, setMpConnection] = useState<MpConnectionRow | null>(null);
  const [mpLoading, setMpLoading] = useState(true);
  /** Falló la LECTURA del estado por RPC (no se mezcla con los avisos de acción). */
  const [mpLoadError, setMpLoadError] = useState<string | null>(null);
  /** Aviso de resultado: retorno del redirect (`?mp=…`) o conectar/desconectar. */
  const [mpNotice, setMpNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [mpBusy, setMpBusy] = useState<'connect' | 'disconnect' | null>(null);

  const loadPlatformRates = useCallback(async () => {
    setPlatformRatesLoading(true);
    // Lectura pública por RLS (`platform_settings_select_all`). `Database` no
    // declara esta tabla, así que el SELECT pasa por `withRowType`.
    const { data, error } = await withRowType<PlatformSettingsRow>(
      supabase.from('platform_settings').select('*').eq('id', 1).maybeSingle()
    );
    if (error) {
      // Sin fila no se inventan tasas: se conservan los defaults de la migración
      // y se avisa cuál es el origen de los números que se muestran.
      setPlatformRates(DEFAULT_PLATFORM_RATES);
      setPlatformRatesError(
        `No se pudieron leer las comisiones configuradas; se muestran los valores por defecto (${formatRatePercent(DEFAULT_PLATFORM_RATES.mpFeeRate)} MP y ${formatRatePercent(DEFAULT_PLATFORM_RATES.serviceFeeRate)} NexoPass). ${describeWriteError(error)}`
      );
      setPlatformRatesLoading(false);
      return;
    }
    // `numeric` puede llegar como string: se normaliza a número y se valida
    // (MP en (0, 1]; NexoPass en [0.03, 0.05], igual que el CHECK de la tabla).
    setPlatformRates({
      mpFeeRate: readRate(data?.mp_fee_rate, 0, 1) ?? DEFAULT_PLATFORM_RATES.mpFeeRate,
      serviceFeeRate:
        readRate(data?.service_fee_rate, SERVICE_FEE_RATE_MIN, SERVICE_FEE_RATE_MAX) ??
        DEFAULT_PLATFORM_RATES.serviceFeeRate,
    });
    setPlatformRatesError(null);
    setPlatformRatesLoading(false);
  }, []);

  useEffect(() => {
    void loadPlatformRates();
  }, [loadPlatformRates]);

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

  const loadMpConnection = useCallback(async () => {
    if (!userId) return;
    setMpLoading(true);
    // `supabase.rpc(...)` a secas deja `data` en `never` en este repo (Database sin
    // `Functions`), por eso se usa el helper tipado compartido `rpcCall`.
    const { data, error } = await rpcCall<MpConnectionRow[]>('get_my_mp_connection', {});
    if (error) {
      setMpConnection(null);
      setMpLoadError(`No se pudo consultar tu cuenta de Mercado Pago. ${describeWriteError(error)}`);
      setMpLoading(false);
      return;
    }
    // 0 filas = nunca conectó nada: es "no conectado", no un error.
    setMpLoadError(null);
    setMpConnection(readMpConnection(data) ?? { connected: false, mp_user_id: null });
    setMpLoading(false);
  }, [userId]);

  useEffect(() => {
    if (authLoading || !userId) return;
    void loadMpConnection();
  }, [authLoading, userId, loadMpConnection]);

  // Retorno del redirect de Mercado Pago: /organizador?mp=connected | ?mp=error.
  // Se muestra el aviso y se consume el parámetro enseguida, así un refresh (F5)
  // no vuelve a mostrarlo. Se conservan el resto de los params, la ruta y el hash.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('mp');
    if (result !== 'connected' && result !== 'error') return;
    setMpNotice(
      result === 'connected'
        ? { kind: 'ok', text: 'Tu cuenta de Mercado Pago quedó conectada.' }
        : {
            kind: 'error',
            text: 'No pudimos conectar tu cuenta de Mercado Pago. Probá de nuevo desde este panel.',
          }
    );
    params.delete('mp');
    const rest = params.toString();
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
    );
  }, []);

  // ---------------------------------------------------------------------------
  // S1 — selección de evento
  // ---------------------------------------------------------------------------

  // Eventos donde el usuario es staff con permiso de gestión. Incluye
  // `collaborator`: el S4 habilita la venta en puerta para ese rol dentro de
  // /organizador, y sin ver el evento no podría llegar al panel. Los permisos
  // de escritura siguen gobernados por RLS (`can_manage_event`); esto solo
  // decide qué filas se muestran.
  const managedStaffEventIds = new Set(
    memberships
      .filter((m) => m.staff_role === 'co_organizer' || m.staff_role === 'collaborator')
      .map((m) => m.event_id)
  );
  const visibleEvents =
    globalRole === 'admin'
      ? events
      : events.filter((e) => e.created_by === userId || managedStaffEventIds.has(e.id));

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
      // Los eventos guardados antes del selector pueden tener `split` o null:
      // el formulario solo ofrece buyer/organizer, así que se normaliza al
      // default de la columna. Al guardar queda escrito lo que elija el usuario.
      fee_payer: event.fee_payer === 'organizer' ? 'organizer' : 'buyer',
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
      // RLS y el catálogo público filtran por `is_published`; la portada, por
      // `status`. Se mantienen sincronizados en cada guardado (alta y edición).
      is_published: eventForm.status === 'published',
      has_buffet_module: eventForm.has_buffet_module,
      fee_payer: eventForm.fee_payer,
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
      // S2 — congelar el cargo del QR al momento de emitirlo: si después
      // cambian los porcentajes o la tanda paga más barata, el resumen de
      // liquidación no se altera. $0 si el evento es sponsor (helper).
      platform_fee_amount: guestFeePerQr(
        eventFeeConfig(selectedEvent, platformRates.serviceFeeRate),
        cheapestPaidTierPrice(tiers.filter((t) => Number(t.price) > 0))
      ),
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
    // El trigger 0014 movió los contadores de la tanda en la misma transacción:
    // sin re-fetch, la línea "Cupo/Vendidas/Reservadas/Disponibles" quedaba
    // desactualizada hasta recargar la página.
    await loadTiers();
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
  // T6 — venta en puerta / efectivo (Spec: odd/tasks/comercial-fees-settlement.md, S4)
  // ---------------------------------------------------------------------------

  // Puede registrar ventas en puerta: admin, el organizador del evento y los
  // miembros del equipo con rol co_organizer / collaborator (bar_staff es rol
  // de buffet y no vende). Mismo criterio que la autorización de la Edge
  // Function door-sale; el backend vuelve a verificarlo con el JWT.
  const canSellAtDoor = Boolean(
    selectedEvent &&
      (globalRole === 'admin' ||
        selectedEvent.created_by === userId ||
        memberships.some(
          (m) =>
            m.event_id === selectedEvent.id &&
            (m.staff_role === 'co_organizer' || m.staff_role === 'collaborator')
        ))
  );

  // Tandas con disponibilidad para el selector de venta en puerta.
  const doorSaleTiers = tiers.filter((t) => t.quota - t.sold_count - t.reserved_count > 0);

  const handleDoorSale = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedEvent) return;
    setDoorSaleError(null);

    const quantity = Number(doorSaleForm.quantity);
    const tier = tiers.find((t) => t.id === doorSaleForm.tier_id);
    if (!tier) {
      setDoorSaleError('Seleccioná la tanda de la venta.');
      return;
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      setDoorSaleError('Ingresá una cantidad válida (un entero mayor a 0).');
      return;
    }
    const available = tier.quota - tier.sold_count - tier.reserved_count;
    if (quantity > available) {
      setDoorSaleError(
        `La tanda "${tier.name}" no tiene stock suficiente: quedan ${available} entrada(s).`
      );
      return;
    }

    setDoorSaleSaving(true);
    try {
      const { data, error } = await supabase.functions.invoke<DoorSaleResult>('door-sale', {
        method: 'POST',
        body: {
          event_id: selectedEvent.id,
          tier_id: tier.id,
          quantity,
          payment_method: doorSaleForm.payment_method,
          holder_full_name: doorSaleForm.holder_full_name.trim() || 'Asistente en puerta',
          buyer_email: doorSaleForm.buyer_email.trim(),
          buyer_dni: doorSaleForm.buyer_dni.trim(),
          mark_used: doorSaleForm.mark_used,
        },
      });

      if (error) {
        // Detalle real de la Edge Function (`detail` / `error` del JSON), con el
        // mismo criterio que describeWriteError para errores de PostgREST.
        let described = describeWriteError({ message: error.message });
        const ctx = (error as { context?: Response }).context;
        if (ctx && typeof ctx.json === 'function') {
          try {
            const bodyError = (await ctx.json()) as {
              error?: string;
              detail?: string;
              code?: string;
              message?: string;
              details?: string;
            };
            described = describeWriteError({
              message: bodyError.error ?? bodyError.message,
              details: bodyError.detail ?? bodyError.details,
              code: bodyError.code,
            });
          } catch {
            /* respuesta no JSON: nos quedamos con error.message */
          }
        }
        setDoorSaleError(`No se pudo registrar la venta en puerta. ${described}`);
        return;
      }
      if (!data) {
        setDoorSaleError('No se pudo registrar la venta en puerta. Sin respuesta del servidor.');
        return;
      }
      setDoorSaleResult(data);
      // Refrescar tandas (stock), entradas y órdenes: el resumen de liquidación
      // se recalcula con los valores congelados recién escritos.
      await Promise.all([loadTiers(), loadTickets(), loadOrders()]);
    } finally {
      setDoorSaleSaving(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Cuenta de cobro — Mercado Pago Split (RPC de 0013 + Edge Function mp-oauth-start)
  // ---------------------------------------------------------------------------

  const handleConnectMp = async () => {
    setMpNotice(null);
    setMpBusy('connect');
    try {
      const { data, error } = await supabase.functions.invoke<{ url: string }>('mp-oauth-start', {
        method: 'POST',
      });
      if (error) {
        // Detalle real de la Edge Function, mismo criterio que describeWriteError.
        setMpNotice({
          kind: 'error',
          text: `No se pudo iniciar la conexión con Mercado Pago. ${await describeInvokeError(error)}`,
        });
        return;
      }
      const url = data?.url;
      if (!url) {
        setMpNotice({
          kind: 'error',
          text: 'No se pudo iniciar la conexión con Mercado Pago. Sin respuesta del servidor.',
        });
        return;
      }
      // Salimos a Mercado Pago. Al volver, el callback redirige a
      // /organizador?mp=connected (o ?mp=error) y el estado se relee al montar.
      window.location.assign(url);
    } finally {
      setMpBusy(null);
    }
  };

  const handleDisconnectMp = async () => {
    if (
      !window.confirm(
        '¿Desconectar tu cuenta de Mercado Pago? Vas a dejar de recibir los cobros de tus entradas hasta que la vuelvas a conectar.'
      )
    ) {
      return;
    }
    setMpNotice(null);
    setMpBusy('disconnect');
    try {
      const { data, error } = await rpcCall<boolean>('disconnect_mp_account', {});
      if (error) {
        setMpNotice({
          kind: 'error',
          text: `No se pudo desconectar tu cuenta de Mercado Pago. ${describeWriteError(error)}`,
        });
        return;
      }
      // La RPC devuelve true solo si había algo conectado para desconectar (0013).
      setMpNotice(
        data === false
          ? { kind: 'error', text: 'No había una cuenta de Mercado Pago conectada para desconectar.' }
          : { kind: 'ok', text: 'Tu cuenta de Mercado Pago quedó desconectada.' }
      );
      await loadMpConnection();
    } finally {
      setMpBusy(null);
    }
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

  // T8 — Resumen de liquidación (Spec: odd/tasks/comercial-fees-settlement.md, S5).
  // Solo lectura: el estado de liquidación lo gestiona /admin, esta tarjeta no
  // lo cambia. Todos los montos salen de los valores CONGELADOS en orders /
  // tickets al momento de la venta (S2), nunca se recalculan con precios nuevos.
  const paidOrders = orders.filter((o) => o.status === 'paid');
  const recaudacionOnline = paidOrders
    .filter((o) => o.payment_method === 'mercadopago')
    .reduce((sum, o) => sum + Number(o.total_amount), 0);
  const recaudacionPuerta = paidOrders
    .filter((o) => o.payment_method === 'cash' || o.payment_method === 'door_transfer')
    .reduce((sum, o) => sum + Number(o.total_amount), 0);
  const comisionMpEstimada = paidOrders.reduce((sum, o) => sum + Number(o.mp_fee_amount), 0);
  const feeNexoPassEntradas = paidOrders.reduce(
    (sum, o) => sum + Number(o.platform_fee_amount),
    0
  );
  const invitadosEmitidos = tickets.filter(
    (t) =>
      (t.category === 'guest' || t.category === 'special_guest') &&
      (t.status === 'valid' || t.status === 'used')
  );
  const cargoInvitados = invitadosEmitidos.reduce(
    (sum, t) => sum + Number(t.platform_fee_amount),
    0
  );
  const totalNexoPass = feeNexoPassEntradas + cargoInvitados;

  // Ahorro estimado del sponsor: lo que se habría cobrado sin is_sponsored,
  // recomputando cada venta congelada con la MISMA regla (computePaidSale /
  // guestFeePerQr) pero con is_sponsored = false y con las tasas configuradas
  // en `platform_settings` (fee NexoPass global y mp_fee_rate vigente).
  const cfgSinSponsor: FeeConfig | null =
    selectedEvent && selectedEvent.is_sponsored
      ? { ...eventFeeConfig(selectedEvent, platformRates.serviceFeeRate), is_sponsored: false }
      : null;
  const ahorroEstimado = cfgSinSponsor
    ? paidOrders.reduce(
        (sum, o) =>
          sum +
          computePaidSale(
            Number(o.subtotal_amount) || 0,
            cfgSinSponsor,
            o.payment_method === 'mercadopago' ? platformRates.mpFeeRate : 0
          ).platform_fee_amount,
        0
      ) +
      invitadosEmitidos.length *
        guestFeePerQr(
          cfgSinSponsor,
          cheapestPaidTierPrice(tiers.filter((t) => Number(t.price) > 0))
        )
    : 0;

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

  // S2 — vista previa en vivo del selector `fee_payer`: se recalcula al cambiar
  // la opción elegida en el formulario o cuando llegan las tasas configuradas.
  const feePreview = useMemo(() => {
    const cfg = eventFormFeeConfig(
      eventForm.fee_payer,
      platformRates.serviceFeeRate,
      editingEvent
    );
    return buildFeePreview(cfg, platformRates.mpFeeRate);
  }, [eventForm.fee_payer, editingEvent, platformRates]);

  // S3 — tabla comparativa de plazos de acreditación con el fee NexoPass vigente.
  const accrualComparison = useMemo(
    () => buildAccrualComparison(platformRates.serviceFeeRate),
    [platformRates.serviceFeeRate]
  );

  // Estado de la cuenta de cobro. El copy distingue "no conectado" (confirmado
  // por la RPC, incluido el caso de 0 filas) de "no se pudo consultar": si la
  // lectura falló no se afirma nada sobre la cuenta.
  const mpBadge = mpLoading
    ? { label: 'Consultando…', className: 'bg-gray-100 text-gray-600' }
    : mpConnection?.connected === true
      ? { label: 'Mercado Pago conectado', className: 'bg-green-100 text-green-700' }
      : mpConnection
        ? { label: 'Sin conectar', className: 'bg-gray-100 text-gray-600' }
        : { label: 'Sin datos', className: 'bg-amber-100 text-amber-700' };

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
            {/* S2 — quién absorbe los fees en las ventas online de este evento */}
            <fieldset className="sm:col-span-2 border border-gray-200 rounded-lg p-3 space-y-2">
              <legend className="px-1 text-sm font-medium text-gray-700">
                ¿Quién absorbe el costo del servicio y de Mercado Pago?
              </legend>
              {FEE_PAYER_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className="flex items-start gap-2 text-sm text-gray-700"
                >
                  <input
                    type="radio"
                    name="event-fee-payer"
                    value={option.value}
                    checked={eventForm.fee_payer === option.value}
                    onChange={() =>
                      setEventForm((prev) => ({ ...prev, fee_payer: option.value }))
                    }
                    className="mt-0.5"
                  />
                  <span>{option.label}</span>
                </label>
              ))}
              <p className="text-xs text-gray-500">
                Podés cambiarlo cuando quieras; el cambio aplica a las ventas nuevas. Si tu evento
                es Sponsor NexoPass, el fee de NexoPass es $0.
              </p>
            </fieldset>
          </div>
          {/* S2 — vista previa en vivo: ejemplo de $10.000 con la regla real del checkout */}
          <div className="border border-gray-200 rounded-lg p-3 bg-gray-50 space-y-2">
            <p className="text-sm font-semibold text-gray-800">
              Ejemplo en vivo: una entrada de {formatPesos(FEE_PREVIEW_EXAMPLE_PRICE)}
            </p>
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-gray-600">Paga el comprador</dt>
                <dd className="font-semibold text-gray-800">
                  {formatPesos(feePreview.buyerPays)}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-gray-600">
                  Descuenta Mercado Pago (~{formatRatePercent(platformRates.mpFeeRate)})
                </dt>
                <dd className="font-semibold text-gray-800">{formatPesos(feePreview.mpFee)}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-gray-600">
                  Fee NexoPass ({formatRatePercent(platformRates.serviceFeeRate)})
                </dt>
                <dd className="font-semibold text-gray-800">
                  {formatPesos(feePreview.nexoPassFee)}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-gray-600">Neto que recibís vos</dt>
                <dd className="font-semibold text-gray-800">
                  {formatPesos(feePreview.organizerNet)}
                </dd>
              </div>
            </dl>
            <p className="text-xs text-gray-500">
              {eventForm.fee_payer === 'buyer'
                ? 'Con esta opción, el comprador paga el recargo y el neto que recibís es el precio completo de la entrada.'
                : 'Con esta opción, el comprador paga el precio nominal y los fees se descuentan de lo que recibís.'}
              {platformRatesLoading
                ? ' Consultando las comisiones configuradas…'
                : platformRatesError
                  ? ' No pudimos leer las comisiones configuradas: el ejemplo usa los valores por defecto.'
                  : ` Las comisiones configuradas hoy son ${formatRatePercent(platformRates.mpFeeRate)} de Mercado Pago y ${formatRatePercent(platformRates.serviceFeeRate)} de NexoPass.`}
            </p>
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

      {/* Cuenta de cobro (Mercado Pago Split) — 0013.
          Se renderiza dentro del panel ya existente (RoleGuard admin/organizador +
          sesión iniciada), sin ninguna regla de permisos nueva: la conexión es del
          organizador, igual que el resto del panel. */}
      <section className="border border-gray-200 rounded-xl p-4 bg-white space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-gray-800">
              Cuenta de cobro (Mercado Pago Split)
            </h2>
            <p className="text-sm text-gray-600">
              Conectá tu cuenta de Mercado Pago para cobrar las entradas de tus eventos: el dinero
              de cada venta entra directo a tu cuenta.
            </p>
          </div>
          <span className={`text-xs font-semibold px-2 py-1 rounded uppercase ${mpBadge.className}`}>
            {mpBadge.label}
          </span>
        </div>

        {mpLoading ? (
          <p className="text-sm text-gray-500">Consultando el estado de tu cuenta…</p>
        ) : mpConnection?.connected ? (
          <div className="space-y-2">
            {mpConnection.mp_user_id !== null && (
              <p className="text-sm text-gray-600">
                Usuario de Mercado Pago:{' '}
                <span className="font-medium text-gray-800">{mpConnection.mp_user_id}</span>
              </p>
            )}
            <button
              type="button"
              onClick={() => void handleDisconnectMp()}
              disabled={mpBusy !== null}
              className="px-4 py-2 border border-red-200 text-red-600 rounded-lg text-sm font-medium disabled:opacity-60"
            >
              {mpBusy === 'disconnect' ? 'Desconectando…' : 'Desconectar'}
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-sm text-gray-600">
              {mpConnection
                ? 'Todavía no conectaste una cuenta de Mercado Pago, así que no podés cobrar entradas online.'
                : 'No pudimos confirmar el estado de tu cuenta de Mercado Pago. Probá de nuevo en un momento.'}
            </p>
            <button
              type="button"
              onClick={() => void handleConnectMp()}
              disabled={mpBusy !== null}
              className="px-4 py-2.5 bg-indigo-600 text-white rounded-lg font-semibold hover:bg-indigo-700 transition-colors disabled:opacity-60"
            >
              {mpBusy === 'connect' ? 'Conectando…' : 'Conectar Mercado Pago'}
            </button>
          </div>
        )}

        {mpLoadError && <p className="text-sm text-red-600">{mpLoadError}</p>}
        {mpNotice && (
          <p className={`text-sm ${mpNotice.kind === 'ok' ? 'text-green-600' : 'text-red-600'}`}>
            {mpNotice.text}
          </p>
        )}
      </section>

      {/* S3 — acreditación al instante + tabla comparativa de comisiones */}
      <section className="border border-gray-200 rounded-xl p-4 bg-white space-y-3">
        <button
          type="button"
          onClick={() => setShowAccrualInfo((prev) => !prev)}
          aria-expanded={showAccrualInfo}
          aria-controls="accrual-info-body"
          className="w-full flex items-center justify-between gap-2 text-left"
        >
          <span className="text-lg font-semibold text-gray-800">¿Querés recibir tus ventas al instante?</span>
          <ChevronDown
            size={20}
            aria-hidden="true"
            className={`shrink-0 text-gray-500 transition-transform ${showAccrualInfo ? 'rotate-180' : ''}`}
          />
        </button>

        {showAccrualInfo && (
          <div id="accrual-info-body" className="space-y-3">
            <p className="text-sm text-gray-600">
              NexoPass transfiere cada venta directamente a tu cuenta de Mercado Pago, pero el plazo
              en el que el dinero queda disponible depende de la configuración de tu cuenta (por
              defecto, muchas cuentas vienen en 18 días).
            </p>
            <ol className="list-decimal pl-5 space-y-1 text-sm text-gray-700">
              <li>
                Entrá a tu cuenta de Mercado Pago (web o app) → Tu negocio → Costos y tasas (o
                Configuración → Plazos y comisiones).
              </li>
              <li>
                En Checkout Pro / Cobros online, elegí el plazo &quot;Al instante&quot; (acreditación
                inmediata) y guardá.
              </li>
            </ol>
            <p className="text-sm text-gray-600">
              <strong className="font-semibold text-gray-800">Nota:</strong> al activar la
              acreditación al instante, la comisión de Mercado Pago es mayor (alrededor del 7,77% con
              IVA incluido para dinero disponible en cuenta, más posibles impuestos provinciales
              según tu condición fiscal). Podés elegir un plazo más largo si preferís bajar ese
              costo.
            </p>

            <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <caption className="text-left text-xs text-gray-500 pb-2">
                  Comisión de Mercado Pago según el plazo · Fee NexoPass vigente:{' '}
                  {formatRatePercent(platformRates.serviceFeeRate)}
                  {platformRatesLoading ? ' (consultando…)' : ''}
                </caption>
                <thead>
                  <tr className="border-b border-gray-200 text-left text-xs uppercase text-gray-500">
                    <th scope="col" className="py-2 pr-3 font-semibold">
                      Plazo
                    </th>
                    <th scope="col" className="py-2 pr-3 font-semibold">
                      Comisión MP
                    </th>
                    <th scope="col" className="py-2 pr-3 font-semibold">
                      Fee NexoPass
                    </th>
                    <th scope="col" className="py-2 pr-3 font-semibold">
                      Total combinado
                    </th>
                    <th scope="col" className="py-2 font-semibold">
                      Por cada {formatPesos(FEE_PREVIEW_EXAMPLE_PRICE)} vendidos recibís
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {accrualComparison.map((row) => (
                    <tr key={row.key} className="border-b border-gray-100 last:border-b-0">
                      <th scope="row" className="py-2 pr-3 text-left font-medium text-gray-800">
                        {row.label}
                      </th>
                      <td className="py-2 pr-3 text-gray-600">
                        {row.key === 'instant' ? '~' : ''}
                        {formatRatePercent(row.mpRate)}
                      </td>
                      <td className="py-2 pr-3 text-gray-600">
                        {formatRatePercent(row.serviceRate)}
                      </td>
                      <td className="py-2 pr-3 text-gray-600">
                        {formatRatePercent(row.totalRate)}
                      </td>
                      <td className="py-2 text-gray-800">
                        <strong className="font-semibold">{formatPesos(row.organizerNet)}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <ul className="list-disc pl-5 space-y-1 text-xs text-gray-500">
              <li>
                El plazo lo elegís vos en tu cuenta de Mercado Pago (Tu negocio → Costos y tasas).
              </li>
              <li>
                Los porcentajes de Mercado Pago incluyen IVA (pueden variar según el medio de pago
                elegido por el comprador y retenciones provinciales como Ingresos Brutos).
              </li>
              <li>
                Si activás la opción de que el comprador absorba el costo de servicio (`fee_payer:
                buyer`), recibís un monto mayor al neto indicado.
              </li>
            </ul>
          </div>
        )}
      </section>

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
                              value={t.status}
                              onChange={(e) =>
                                void saveTicketStatus(
                                  t,
                                  e.target.value as EditableTicketStatus,
                                  t.show_status_to_attendee
                                )
                              }
                              className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm"
                            >
                              {/* Muestra el estado REAL: antes, todo lo que no era
                                  cancelled/refunded aparecía como 'valid', lo que
                                  ocultaba pending y used. Solo se habilitan
                                  transiciones que mantienen consistentes los
                                  contadores (trigger 0014) y los flags: pasar de
                                  pending a valid exige el pago, y marcar used lo
                                  hace el escáner con su used_at. */}
                              <option
                                value="pending"
                                disabled={t.status !== 'cancelled' && t.status !== 'refunded'}
                              >
                                pending
                              </option>
                              <option
                                value="valid"
                                disabled={t.status === 'pending' || t.status === 'used'}
                              >
                                valid
                              </option>
                              <option value="used" disabled={t.status !== 'used'}>used</option>
                              <option value="cancelled" disabled={t.status === 'cancelled'}>
                                cancelled
                              </option>
                              <option value="refunded" disabled={t.status === 'refunded'}>
                                refunded
                              </option>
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
              {/* T6 — Venta en puerta / Efectivo (Spec: odd/tasks/comercial-fees-settlement.md, S4) */}
              {canSellAtDoor && (
                <div className="border border-gray-200 rounded-xl p-4 bg-white space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-base font-semibold text-gray-800">
                        Venta en puerta / Efectivo
                      </h3>
                      <p className="text-sm text-gray-600">
                        Registrá la venta del momento: descuenta cupo, genera el QR al instante y
                        congela su cargo de plataforma.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setShowDoorSale((prev) => !prev);
                        setDoorSaleError(null);
                      }}
                      className="px-4 py-2.5 bg-emerald-600 text-white rounded-lg font-semibold hover:bg-emerald-700 transition-colors"
                    >
                      {showDoorSale ? 'Cerrar' : 'Nueva venta en puerta'}
                    </button>
                  </div>

                  {showDoorSale && (
                    <form
                      onSubmit={handleDoorSale}
                      className="border border-gray-200 rounded-xl p-4 bg-gray-50 space-y-3"
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label
                            htmlFor="door-tier"
                            className="block text-sm font-medium text-gray-700 mb-1"
                          >
                            Tanda *
                          </label>
                          <select
                            id="door-tier"
                            value={doorSaleForm.tier_id}
                            onChange={(e) =>
                              setDoorSaleForm((prev) => ({ ...prev, tier_id: e.target.value }))
                            }
                            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                          >
                            <option value="">Seleccioná una tanda</option>
                            {doorSaleTiers.map((tier) => (
                              <option key={tier.id} value={tier.id}>
                                {tier.name} — ${tier.price} ({
                                  tier.quota - tier.sold_count - tier.reserved_count
                                }{' '}
                                disponibles)
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label
                            htmlFor="door-quantity"
                            className="block text-sm font-medium text-gray-700 mb-1"
                          >
                            Cantidad *
                          </label>
                          <input
                            id="door-quantity"
                            type="number"
                            min={1}
                            value={doorSaleForm.quantity}
                            onChange={(e) =>
                              setDoorSaleForm((prev) => ({ ...prev, quantity: e.target.value }))
                            }
                            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                          />
                        </div>
                        <div>
                          <label
                            htmlFor="door-method"
                            className="block text-sm font-medium text-gray-700 mb-1"
                          >
                            Método de pago *
                          </label>
                          <select
                            id="door-method"
                            value={doorSaleForm.payment_method}
                            onChange={(e) =>
                              setDoorSaleForm((prev) => ({
                                ...prev,
                                payment_method: e.target.value as DoorSaleMethod,
                              }))
                            }
                            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                          >
                            <option value="cash">Efectivo</option>
                            <option value="door_transfer">Transferencia en puerta</option>
                          </select>
                        </div>
                        <div>
                          <label
                            htmlFor="door-holder"
                            className="block text-sm font-medium text-gray-700 mb-1"
                          >
                            Nombre del asistente
                          </label>
                          <input
                            id="door-holder"
                            type="text"
                            value={doorSaleForm.holder_full_name}
                            placeholder="Asistente en puerta"
                            onChange={(e) =>
                              setDoorSaleForm((prev) => ({
                                ...prev,
                                holder_full_name: e.target.value,
                              }))
                            }
                            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                          />
                        </div>
                        <div>
                          <label
                            htmlFor="door-email"
                            className="block text-sm font-medium text-gray-700 mb-1"
                          >
                            Email (opcional)
                          </label>
                          <input
                            id="door-email"
                            type="email"
                            value={doorSaleForm.buyer_email}
                            onChange={(e) =>
                              setDoorSaleForm((prev) => ({ ...prev, buyer_email: e.target.value }))
                            }
                            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                          />
                        </div>
                        <div>
                          <label
                            htmlFor="door-dni"
                            className="block text-sm font-medium text-gray-700 mb-1"
                          >
                            DNI (opcional)
                          </label>
                          <input
                            id="door-dni"
                            type="text"
                            value={doorSaleForm.buyer_dni}
                            onChange={(e) =>
                              setDoorSaleForm((prev) => ({ ...prev, buyer_dni: e.target.value }))
                            }
                            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                          />
                        </div>
                        <label className="flex items-center gap-2 text-sm text-gray-700 sm:col-span-2">
                          <input
                            type="checkbox"
                            checked={doorSaleForm.mark_used}
                            onChange={(e) =>
                              setDoorSaleForm((prev) => ({ ...prev, mark_used: e.target.checked }))
                            }
                          />
                          Marcar como ingresada ahora
                        </label>
                      </div>
                      {doorSaleTiers.length === 0 && (
                        <p className="text-sm text-gray-600">
                          No hay tandas con disponibilidad para vender.
                        </p>
                      )}
                      {doorSaleError && <p className="text-sm text-red-600">{doorSaleError}</p>}
                      <button
                        type="submit"
                        disabled={doorSaleSaving || doorSaleTiers.length === 0}
                        className="px-4 py-2.5 bg-emerald-600 text-white rounded-lg font-semibold disabled:opacity-60"
                      >
                        {doorSaleSaving ? 'Registrando…' : 'Registrar venta en puerta'}
                      </button>
                    </form>
                  )}

                  {doorSaleResult && (
                    <div className="border border-green-200 bg-green-50 rounded-xl p-4 space-y-3">
                      <p className="text-sm font-semibold text-green-700">
                        ¡Venta registrada! Total: $
                        {Number(doorSaleResult.total_amount).toLocaleString('es-AR')} · Orden{' '}
                        {doorSaleResult.order_id}
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {doorSaleResult.tickets.map((ticket) => (
                          <div
                            key={ticket.id}
                            className="border border-gray-200 rounded-lg p-3 bg-white flex items-center gap-3"
                          >
                            <QRCodeCanvas
                              value={JSON.stringify({ t: ticket.qr_token, s: ticket.qr_signature })}
                              size={96}
                            />
                            <div>
                              <p className="text-sm font-semibold text-gray-800">
                                {ticket.holder_full_name}
                              </p>
                              <p className="text-xs text-gray-500">
                                {ticket.status === 'used'
                                  ? 'Ingresada ahora'
                                  : 'Escaneá el QR en la puerta'}
                              </p>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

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

              {/* T8 — Resumen de liquidación (Spec: odd/tasks/comercial-fees-settlement.md, S5) */}
              {!ordersLoading && (
                <div className="border border-gray-200 rounded-xl p-4 bg-white space-y-3">
                  <h3 className="text-base font-semibold text-gray-800">
                    Resumen de liquidación
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <p className="text-xs uppercase text-gray-500 font-semibold">
                        Recaudación bruta online (MP)
                      </p>
                      <p className="text-2xl font-bold text-gray-800">
                        ${recaudacionOnline.toLocaleString('es-AR')}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs uppercase text-gray-500 font-semibold">
                        Recaudación en puerta (Efectivo/Transferencia)
                      </p>
                      <p className="text-2xl font-bold text-gray-800">
                        ${recaudacionPuerta.toLocaleString('es-AR')}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs uppercase text-gray-500 font-semibold">
                        Comisión Mercado Pago estimada
                      </p>
                      <p className="text-2xl font-bold text-gray-800">
                        ${comisionMpEstimada.toLocaleString('es-AR')}
                      </p>
                      <p className="text-xs text-gray-500">
                        Montos congelados en cada venta. Tasa de referencia configurada:{' '}
                        {formatRatePercent(platformRates.mpFeeRate)}
                        {platformRatesError ? ' (valor por defecto: no se pudo leer la configuración)' : ''}.
                      </p>
                    </div>
                    <div>
                      <p className="text-xs uppercase text-gray-500 font-semibold">
                        Fee NexoPass (entradas pagas + efectivo)
                      </p>
                      <p className="text-2xl font-bold text-gray-800">
                        ${feeNexoPassEntradas.toLocaleString('es-AR')}
                      </p>
                    </div>
                    <div className="sm:col-span-2">
                      <p className="text-xs uppercase text-gray-500 font-semibold">
                        QR de Invitados / Especiales emitidos
                      </p>
                      <p className="text-2xl font-bold text-gray-800">
                        {invitadosEmitidos.length} · cargo acumulado ${cargoInvitados.toLocaleString('es-AR')}
                      </p>
                    </div>
                  </div>
                  <div>
                    <p className="text-xs uppercase text-gray-500 font-semibold">
                      Total a pagar a NexoPass
                    </p>
                    {selectedEvent.is_sponsored ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-full bg-green-100 px-3 py-1 text-sm font-semibold text-green-700">
                          Bonificado — Sponsor NexoPass ($0)
                        </span>
                        <p className="text-sm text-gray-600">
                          Ahorro estimado: ${ahorroEstimado.toLocaleString('es-AR')}
                        </p>
                      </div>
                    ) : (
                      <p className="text-2xl font-bold text-gray-800">
                        ${totalNexoPass.toLocaleString('es-AR')}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-xs uppercase text-gray-500 font-semibold">
                      Estado de liquidación
                    </p>
                    <span
                      className={`text-xs font-semibold px-2 py-1 rounded uppercase ${SETTLEMENT_BADGE[selectedEvent.settlement_status]}`}
                    >
                      {SETTLEMENT_STATUS_LABEL[selectedEvent.settlement_status] ?? selectedEvent.settlement_status}
                    </span>
                    <p className="text-xs text-gray-500">Lo gestiona el panel de administración.</p>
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
