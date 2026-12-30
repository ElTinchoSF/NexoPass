import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router-dom';
import type { PostgrestError } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';
import { rpcCall, updateRow, withRowType } from '../lib/query-result';
import { useAuth } from '../hooks/useAuth';
import type {
  EventRecord,
  EventStatus,
  Profile,
  SettlementStatus,
  UserGlobalRole,
} from '../types/database';

interface OrganizerRequestRow {
  id: string;
  user_id: string;
  status: 'pending' | 'approved' | 'rejected';
  note: string | null;
  created_at: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
  approval_seen_at: string | null;
}

const GLOBAL_ROLE_OPTIONS: ReadonlyArray<{ value: UserGlobalRole; label: string }> = [
  { value: 'attendee', label: 'Asistente' },
  { value: 'organizer', label: 'Organizador' },
  { value: 'admin', label: 'Administrador' },
];

function isUserGlobalRole(value: string): value is UserGlobalRole {
  return value === 'attendee' || value === 'organizer' || value === 'admin';
}

const SETTLEMENT_STATUS_OPTIONS: ReadonlyArray<{ value: SettlementStatus; label: string }> = [
  { value: 'pending', label: 'Pendiente' },
  { value: 'paid', label: 'Pagada' },
  { value: 'waived', label: 'Bonificada' },
];

function isSettlementStatus(value: string): value is SettlementStatus {
  return value === 'pending' || value === 'paid' || value === 'waived';
}

/** Campos comerciales de `events` editables desde el panel (`is_sponsored`, `settlement_status`). */
type EventCommercialPatch = Partial<Pick<EventRecord, 'is_sponsored' | 'settlement_status'>>;

function formatEventDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('es-AR', { day: '2-digit', month: 'short', year: 'numeric' });
}

/** Fecha/hora en zona horaria de Argentina: 27/12/2026 · 20:12 hs */
function formatDateTime(iso: string): string {
  try {
    const parts = new Intl.DateTimeFormat('es-AR', {
      timeZone: 'America/Argentina/Buenos_Aires',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(iso));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return `${get('day')}/${get('month')}/${get('year')} · ${get('hour')}:${get('minute')} hs`;
  } catch {
    return iso;
  }
}

/** Fila única (`id = 1`) de `public.platform_settings` (migración 0015). */
interface PlatformSettingsRow {
  id: number;
  /** Comisión de Mercado Pago en decimal (0.0777 = 7,77%). */
  mp_fee_rate: number;
  /** Fee de NexoPass en decimal (0.03 = 3%). */
  service_fee_rate: number;
  updated_at: string | null;
  updated_by: string | null;
}

/**
 * Fila cruda tal como llega de PostgREST: `numeric` puede llegar como number o
 * como string, así que se normaliza antes de guardarla en el estado.
 */
interface PlatformSettingsRecord {
  id: number | string;
  mp_fee_rate: number | string | null;
  service_fee_rate: number | string | null;
  updated_at: string | null;
  updated_by: string | null;
}

/** Límites del CHECK de la base para `service_fee_rate` (0.03 – 0.05 inclusive). */
const SERVICE_FEE_MIN_RATE = 0.03;
const SERVICE_FEE_MAX_RATE = 0.05;

/**
 * `platform_settings` todavía no está declarada en `src/types/database.ts` y
 * ese archivo no se toca en esta tarea, así que el SELECT se tipa con un cast
 * puntual (mismo criterio documentado en `src/lib/query-result.ts`).
 */
function selectPlatformSettings() {
  const client = supabase as unknown as {
    from(table: string): {
      select(columns: string): {
        eq(
          column: string,
          value: number
        ): {
          maybeSingle(): PromiseLike<{ data: unknown; error: PostgrestError | null }>;
        };
      };
    };
  };
  return client.from('platform_settings').select('*').eq('id', 1).maybeSingle();
}

/** Convierte un `numeric` de PostgREST (number o string) a number, o null. */
function toRate(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/** Decimal de la base → porcentaje para mostrar (0.0777 → "7,77"). */
function formatRateAsPercent(rate: number): string {
  return (Math.round(rate * 1e6) / 1e4).toFixed(2).replace('.', ',');
}

/** Decimal de la base tal cual, para que se vea qué se persiste (0.0777 → "0,0777"). */
function formatRateAsDecimal(rate: number): string {
  return rate.toFixed(4).replace('.', ',');
}

/**
 * Parsea el porcentaje escrito en el input. Acepta coma o punto decimal.
 * Devuelve null si el texto no es un número (para distinguirlo del fuera de rango).
 */
function parsePercentInput(raw: string): number | null {
  const normalized = raw.trim().replace(/\s+/g, '').replace(',', '.');
  if (normalized === '' || !/^-?\d+(\.\d+)?$/.test(normalized)) return null;
  const percent = Number(normalized);
  return Number.isFinite(percent) ? percent : null;
}

/** Porcentaje escrito en el input → decimal que espera la base (7,77 → 0.0777). */
function percentToRate(percent: number): number {
  // numeric(5,4): se redondea a 4 decimales antes de validar y de guardar.
  return Math.round((percent / 100) * 1e4) / 1e4;
}

function statusBadgeClass(status: EventStatus): string {
  switch (status) {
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

export default function AdminDashboardPage() {
  const { profile } = useAuth();
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [organizerRequests, setOrganizerRequests] = useState<OrganizerRequestRow[]>([]);
  const [requestsError, setRequestsError] = useState<string | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);

  // Solicitudes de organizador (la cola de pendientes se ordena por llegada)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data, error } = await withRowType<OrganizerRequestRow[]>(
        supabase.from('organizer_requests').select('*').order('created_at', { ascending: true })
      );
      if (cancelled) return;
      if (error) {
        setRequestsError(error.message);
        return;
      }
      setOrganizerRequests(data ?? []);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const pendingRequests = organizerRequests
    .filter((r) => r.status === 'pending')
    .sort((a, b) => a.created_at.localeCompare(b.created_at));

  const refreshRequestsAndProfiles = async () => {
    const [reqs, profs] = await Promise.all([
      withRowType<OrganizerRequestRow[]>(
        supabase.from('organizer_requests').select('*').order('created_at', { ascending: true })
      ),
      withRowType<Profile[]>(
        supabase.from('profiles').select('*').order('email', { ascending: true })
      ),
    ]);
    if (reqs.data) setOrganizerRequests(reqs.data);
    if (profs.data) setProfiles(profs.data);
  };

  const approveRequest = async (req: OrganizerRequestRow) => {
    setRequestsError(null);
    setApprovingId(req.id);
    try {
      const { error } = await rpcCall('approve_organizer_request', { request_id: req.id });
      if (error) {
        console.error('approve_organizer_request:', error);
        setRequestsError(`No se pudo aprobar: ${error.message}`);
        return;
      }
      await refreshRequestsAndProfiles();
    } catch (err) {
      console.error('approve_organizer_request (excepción):', err);
      setRequestsError(`No se pudo aprobar: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setApprovingId(null);
    }
  };

  const rejectRequest = async (req: OrganizerRequestRow) => {
    setRequestsError(null);
    setRejectingId(req.id);
    try {
      const now = new Date().toISOString();
      const { error } = await updateRow(
        'organizer_requests',
        { status: 'rejected', reviewed_at: now, reviewed_by: profile?.id ?? null },
        { id: req.id, status: 'pending' }
      );
      if (error) {
        console.error('reject organizer_request:', error);
        setRequestsError(`No se pudo rechazar: ${error.message}`);
        return;
      }
      await refreshRequestsAndProfiles();
    } catch (err) {
      console.error('reject organizer_request (excepción):', err);
      setRequestsError(`No se pudo rechazar: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRejectingId(null);
    }
  };
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [eventSearch, setEventSearch] = useState('');
  const [profileSearch, setProfileSearch] = useState('');
  const [roleChanges, setRoleChanges] = useState<Record<string, UserGlobalRole>>({});
  const [roleErrors, setRoleErrors] = useState<Record<string, string>>({});
  const [eventChanges, setEventChanges] = useState<Record<string, EventCommercialPatch>>({});
  const [eventErrors, setEventErrors] = useState<Record<string, string>>({});

  // Comisiones globales (`platform_settings`, singleton id = 1) — S1 / T3
  const [platformSettings, setPlatformSettings] = useState<PlatformSettingsRow | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsLoadError, setSettingsLoadError] = useState<string | null>(null);
  const [mpFeeInput, setMpFeeInput] = useState('');
  const [serviceFeeInput, setServiceFeeInput] = useState('');
  const [settingsErrors, setSettingsErrors] = useState<{ mp: string | null; service: string | null }>({
    mp: null,
    service: null,
  });
  const [settingsSaving, setSettingsSaving] = useState<'mp' | 'service' | null>(null);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);

  // Carga del singleton de comisiones. Independiente de la carga del panel:
  // si falla, el resto de /admin sigue funcionando.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data, error } = await withRowType<PlatformSettingsRecord>(selectPlatformSettings());
      if (cancelled) return;

      if (error) {
        console.error('select platform_settings:', error);
        setSettingsLoadError(`No se pudieron cargar las comisiones globales: ${error.message}`);
        setSettingsLoading(false);
        return;
      }

      // maybeSingle() devuelve data = null cuando la fila id = 1 todavía no existe
      if (!data) {
        setPlatformSettings(null);
        setSettingsLoading(false);
        return;
      }

      const mpRate = toRate(data.mp_fee_rate);
      const serviceRate = toRate(data.service_fee_rate);
      if (mpRate === null || serviceRate === null) {
        setSettingsLoadError(
          'La configuración global existe pero tiene valores vacíos o no numéricos; revisá la fila id = 1 de platform_settings.'
        );
        setSettingsLoading(false);
        return;
      }

      const row: PlatformSettingsRow = {
        id: Number(data.id),
        mp_fee_rate: mpRate,
        service_fee_rate: serviceRate,
        updated_at: data.updated_at ?? null,
        updated_by: data.updated_by ?? null,
      };
      setPlatformSettings(row);
      setMpFeeInput(formatRateAsPercent(row.mp_fee_rate));
      setServiceFeeInput(formatRateAsPercent(row.service_fee_rate));
      setSettingsLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Carga inicial: todos los eventos de la plataforma y todos los perfiles
  useEffect(() => {
    let cancelled = false;

    (async () => {
      const [eventsResult, profilesResult] = await Promise.all([
        withRowType<EventRecord[]>(
          supabase.from('events').select('*').order('starts_at', { ascending: true })
        ),
        withRowType<Profile[]>(
          supabase.from('profiles').select('*').order('email', { ascending: true })
        ),
      ]);

      if (cancelled) return;

      if (eventsResult.error || profilesResult.error) {
        setLoadError('No se pudieron cargar los datos del panel. Intentá de nuevo.');
        setLoading(false);
        return;
      }

      setEvents(eventsResult.data ?? []);
      setProfiles(profilesResult.data ?? []);
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const filteredEvents = useMemo(() => {
    const query = eventSearch.trim().toLowerCase();
    if (!query) return events;
    return events.filter(
      (event) =>
        event.title.toLowerCase().includes(query) || event.slug.toLowerCase().includes(query)
    );
  }, [events, eventSearch]);

  const filteredProfiles = useMemo(() => {
    const query = profileSearch.trim().toLowerCase();
    if (!query) return profiles;
    return profiles.filter(
      (profile) =>
        profile.email.toLowerCase().includes(query) ||
        (profile.full_name ?? '').toLowerCase().includes(query)
    );
  }, [profiles, profileSearch]);

  const handleRoleChange = async (profileId: string, newRole: UserGlobalRole) => {
    const previousRole = profiles.find((p) => p.id === profileId)?.global_role;

    setRoleErrors((prev) => {
      const next = { ...prev };
      delete next[profileId];
      return next;
    });
    // Cambio optimista: el select muestra el rol nuevo mientras se guarda
    setRoleChanges((prev) => ({ ...prev, [profileId]: newRole }));

    const { error } = await updateRow('profiles', { global_role: newRole }, { id: profileId });

    // Fin del estado pendiente: si falló, el select vuelve al rol guardado
    setRoleChanges((prev) => {
      const next = { ...prev };
      delete next[profileId];
      return next;
    });

    if (error) {
      setRoleErrors((prev) => ({
        ...prev,
        [profileId]: previousRole
          ? `No se pudo cambiar el rol; se mantuvo «${previousRole}».`
          : 'No se pudo cambiar el rol. Intentá de nuevo.',
      }));
      return;
    }

    setProfiles((prev) =>
      prev.map((p) => (p.id === profileId ? { ...p, global_role: newRole } : p))
    );
  };

  const handleRoleSelect = (event: ChangeEvent<HTMLSelectElement>, profileId: string) => {
    const value = event.target.value;
    if (isUserGlobalRole(value)) {
      void handleRoleChange(profileId, value);
    }
  };

  /**
   * Guarda un campo comercial del evento (`is_sponsored` / `settlement_status`).
   * Cambio optimista con rollback: si falla, los controles vuelven al valor
   * guardado y se muestra el mensaje real de Supabase (incluido el del trigger
   * `trg_events_sponsored_admin_only`, si llegara a dispararse).
   */
  const persistEventChange = async (
    eventId: string,
    patch: EventCommercialPatch,
    errorPrefix: string
  ) => {
    setEventErrors((prev) => {
      const next = { ...prev };
      delete next[eventId];
      return next;
    });
    // Cambio optimista: los controles muestran el valor nuevo mientras se guarda
    setEventChanges((prev) => ({ ...prev, [eventId]: patch }));

    const { error } = await updateRow('events', patch, { id: eventId });

    // Fin del estado pendiente: si falló, los controles vuelven al valor guardado
    setEventChanges((prev) => {
      const next = { ...prev };
      delete next[eventId];
      return next;
    });

    if (error) {
      console.error('update events:', error);
      setEventErrors((prev) => ({ ...prev, [eventId]: `${errorPrefix} ${error.message}` }));
      return;
    }

    setEvents((prev) => prev.map((e) => (e.id === eventId ? { ...e, ...patch } : e)));
  };

  const handleSponsoredChange = (eventId: string, isSponsored: boolean) => {
    void persistEventChange(
      eventId,
      { is_sponsored: isSponsored },
      'No se pudo guardar «Evento Sponsor NexoPass»:'
    );
  };

  const handleSettlementSelect = (event: ChangeEvent<HTMLSelectElement>, eventId: string) => {
    const value = event.target.value;
    if (isSettlementStatus(value)) {
      void persistEventChange(
        eventId,
        { settlement_status: value },
        'No se pudo guardar el estado de liquidación:'
      );
    }
  };

  const setFeeInput = (field: 'mp' | 'service', value: string) => {
    if (field === 'mp') setMpFeeInput(value);
    else setServiceFeeInput(value);
  };

  /**
   * Guarda una de las dos tasas globales en `platform_settings` (id = 1).
   * Mismo patrón que `persistEventChange`: cambio optimista con rollback y
   * mensaje real de Supabase cuando falla (por ejemplo, si el CHECK de la base
   * rechazara el valor o si la RLS `platform_settings_admin_all` no dejara pasar).
   */
  const persistFeeRate = async (field: 'mp' | 'service', nextRate: number) => {
    if (!platformSettings) return;

    const column = field === 'mp' ? 'mp_fee_rate' : 'service_fee_rate';
    const label =
      field === 'mp' ? 'No se pudo guardar la comisión de Mercado Pago:' : 'No se pudo guardar el fee NexoPass:';
    const previousRow = platformSettings;
    const now = new Date().toISOString();

    setSettingsErrors((prev) => ({ ...prev, [field]: null }));
    setSettingsNotice(null);
    setSettingsSaving(field);
    // Cambio optimista: el valor nuevo se muestra mientras se guarda
    setPlatformSettings({
      ...previousRow,
      [column]: nextRate,
      updated_at: now,
      updated_by: profile?.id ?? previousRow.updated_by,
    });

    // `updateRow` tipa `match` como Record<string, string> y ese helper no se
    // toca en esta tarea: PostgREST recibe id=eq.1, que es equivalente al 1 numérico.
    const { error } = await updateRow(
      'platform_settings',
      { [column]: nextRate, updated_at: now, updated_by: profile?.id ?? null },
      { id: '1' }
    );

    setSettingsSaving(null);

    if (error) {
      console.error('update platform_settings:', error);
      // Rollback: el campo vuelve al valor guardado y se muestra el error real
      setPlatformSettings(previousRow);
      setFeeInput(field, formatRateAsPercent(previousRow[column]));
      setSettingsErrors((prev) => ({ ...prev, [field]: `${label} ${error.message}` }));
      return;
    }

    setFeeInput(field, formatRateAsPercent(nextRate));
    setSettingsNotice('Comisiones actualizadas.');
  };

  const handleFeeSubmit = (field: 'mp' | 'service') => {
    if (!platformSettings) return;

    const raw = field === 'mp' ? mpFeeInput : serviceFeeInput;
    const percent = parsePercentInput(raw);

    if (percent === null) {
      setSettingsNotice(null);
      setSettingsErrors((prev) => ({
        ...prev,
        [field]:
          field === 'mp'
            ? 'Ingresá un número válido para la comisión de Mercado Pago, por ejemplo 7,77.'
            : 'Ingresá un número válido para el fee NexoPass, por ejemplo 3,5.',
      }));
      return;
    }

    const rate = percentToRate(percent);

    if (field === 'mp') {
      if (!(rate >= 0 && rate < 1)) {
        setSettingsNotice(null);
        setSettingsErrors((prev) => ({
          ...prev,
          mp: 'La comisión de Mercado Pago tiene que ser mayor o igual a 0% y menor que 100%.',
        }));
        return;
      }
    } else if (!(rate >= SERVICE_FEE_MIN_RATE && rate <= SERVICE_FEE_MAX_RATE)) {
      setSettingsNotice(null);
      setSettingsErrors((prev) => ({
        ...prev,
        service: 'El fee NexoPass tiene que estar entre 3,00% y 5,00% (inclusive).',
      }));
      return;
    }

    void persistFeeRate(field, rate);
  };

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 space-y-8">
      <header>
        <h1 className="text-2xl font-bold text-gray-800">Panel de administración</h1>
        <p className="text-sm text-gray-500 mt-1">
          Todos los eventos de la plataforma, la gestión de roles globales y las comisiones.
        </p>
      </header>

      {/* S1 / T3 — Comisiones globales editables sin redeploy (`platform_settings`, id = 1) */}
      <section>
        <h2 className="text-lg font-semibold text-gray-800 mb-1">Comisiones globales</h2>
        <p className="text-xs text-gray-500 mb-3">
          Se guardan en la tabla <code>platform_settings</code> y se aplican sin volver a desplegar.
        </p>

        {settingsLoading ? (
          <p className="text-sm text-gray-500">Cargando comisiones…</p>
        ) : settingsLoadError ? (
          <p className="text-sm text-red-600">{settingsLoadError}</p>
        ) : !platformSettings ? (
          <div className="border border-amber-300 bg-amber-50 rounded-xl p-4 space-y-1">
            <p className="text-sm font-medium text-amber-800">
              Las comisiones por defecto todavía no están cargadas.
            </p>
            <p className="text-xs text-amber-700">
              No existe la fila única (<code>id = 1</code>) de <code>platform_settings</code>. Mientras
              tanto rigen los valores por defecto de la base (Mercado Pago 7,77% y NexoPass 3,00%),
              pero no se pueden editar desde acá hasta que esa fila esté creada.
            </p>
          </div>
        ) : (
          <div className="border border-gray-200 rounded-xl p-4 bg-white space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="mp-fee-rate"
                  className="block text-xs font-medium text-gray-700 mb-1"
                >
                  Comisión Mercado Pago (%)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="mp-fee-rate"
                    type="text"
                    inputMode="decimal"
                    value={mpFeeInput}
                    onChange={(e) => setMpFeeInput(e.target.value)}
                    disabled={settingsSaving !== null}
                    aria-describedby="mp-fee-rate-help"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => handleFeeSubmit('mp')}
                    disabled={settingsSaving !== null}
                    className="shrink-0 rounded-lg bg-indigo-600 px-3 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-700 disabled:opacity-60"
                  >
                    {settingsSaving === 'mp' ? 'Guardando…' : 'Guardar'}
                  </button>
                </div>
                <p id="mp-fee-rate-help" className="text-xs text-gray-500 mt-1">
                  Se persiste como decimal:{' '}
                  <span className="font-medium">{formatRateAsDecimal(platformSettings.mp_fee_rate)}</span>
                </p>
                {settingsErrors.mp && (
                  <p className="text-xs text-red-600 mt-1">{settingsErrors.mp}</p>
                )}
              </div>

              <div>
                <label
                  htmlFor="service-fee-rate"
                  className="block text-xs font-medium text-gray-700 mb-1"
                >
                  Fee NexoPass (%)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="service-fee-rate"
                    type="text"
                    inputMode="decimal"
                    value={serviceFeeInput}
                    onChange={(e) => setServiceFeeInput(e.target.value)}
                    disabled={settingsSaving !== null}
                    aria-describedby="service-fee-rate-help"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => handleFeeSubmit('service')}
                    disabled={settingsSaving !== null}
                    className="shrink-0 rounded-lg bg-indigo-600 px-3 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-700 disabled:opacity-60"
                  >
                    {settingsSaving === 'service' ? 'Guardando…' : 'Guardar'}
                  </button>
                </div>
                <p id="service-fee-rate-help" className="text-xs text-gray-500 mt-1">
                  Se persiste como decimal:{' '}
                  <span className="font-medium">
                    {formatRateAsDecimal(platformSettings.service_fee_rate)}
                  </span>{' '}
                  · permitido entre 3,00% y 5,00%
                </p>
                {settingsErrors.service && (
                  <p className="text-xs text-red-600 mt-1">{settingsErrors.service}</p>
                )}
              </div>
            </div>

            <p className="text-xs text-gray-500 border-t border-gray-100 pt-3">
              La comisión de Mercado Pago es la estimación del costo de MP que se usa en el Resumen
              de Liquidación; el fee NexoPass se aplica sobre las entradas pagas y es lo que paga el
              comprador en el checkout.
            </p>

            {settingsNotice && <p className="text-xs text-green-700">{settingsNotice}</p>}

            {platformSettings.updated_at && (
              <p className="text-xs text-gray-400">
                Última actualización: {formatDateTime(platformSettings.updated_at)}
              </p>
            )}
          </div>
        )}
      </section>

      {/* S8a — Eventos globales de la plataforma */}
      <section>
        <div className="flex items-center justify-between gap-3 mb-3">
          <h2 className="text-lg font-semibold text-gray-800">Eventos de la plataforma</h2>
          {!loading && !loadError && (
            <span className="text-xs text-gray-500">{events.length} en total</span>
          )}
        </div>
        <input
          type="search"
          value={eventSearch}
          onChange={(e) => setEventSearch(e.target.value)}
          placeholder="Buscar por título o slug…"
          aria-label="Buscar eventos por título o slug"
          className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm mb-4"
        />
        {loading ? (
          <p className="text-sm text-gray-500">Cargando eventos…</p>
        ) : loadError ? (
          <p className="text-sm text-red-600">{loadError}</p>
        ) : filteredEvents.length === 0 ? (
          <p className="text-sm text-gray-500">
            {events.length === 0
              ? 'Todavía no hay eventos en la plataforma.'
              : 'Ningún evento coincide con la búsqueda.'}
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {filteredEvents.map((event) => (
              <article
                key={event.id}
                className="border border-gray-200 rounded-xl p-4 bg-white space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <h3 className="font-semibold text-gray-800">{event.title}</h3>
                  <span
                    className={`text-xs px-2 py-0.5 rounded-full whitespace-nowrap ${statusBadgeClass(
                      event.status
                    )}`}
                  >
                    {event.status}
                  </span>
                </div>
                <p className="text-xs text-gray-500 break-all">/{event.slug}</p>
                <p className="text-sm text-gray-600">{formatEventDate(event.starts_at)}</p>
                <p className="text-sm text-gray-600">{event.venue_name}</p>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm text-gray-600">Capacidad: {event.total_capacity}</p>
                  <Link
                    to="/organizador"
                    className="text-sm font-medium text-indigo-600 hover:underline"
                  >
                    Gestionar
                  </Link>
                </div>
                <div className="space-y-2 border-t border-gray-100 pt-2">
                  <label className="flex items-center gap-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={eventChanges[event.id]?.is_sponsored ?? event.is_sponsored}
                      onChange={(e) => handleSponsoredChange(event.id, e.target.checked)}
                      disabled={event.id in eventChanges}
                    />
                    Evento Sponsor NexoPass
                  </label>
                  <div>
                    <label
                      htmlFor={`settlement-status-${event.id}`}
                      className="block text-xs font-medium text-gray-700 mb-1"
                    >
                      Estado de liquidación
                    </label>
                    <select
                      id={`settlement-status-${event.id}`}
                      value={eventChanges[event.id]?.settlement_status ?? event.settlement_status}
                      onChange={(e) => handleSettlementSelect(e, event.id)}
                      disabled={event.id in eventChanges}
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white"
                    >
                      {SETTLEMENT_STATUS_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {eventErrors[event.id] && (
                    <p className="text-xs text-red-600">{eventErrors[event.id]}</p>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* S8b — Gestión de global_role en profiles */}
      <section>
        <h2 className="text-lg font-semibold text-gray-800 mb-1">Usuarios y roles</h2>
        <p className="text-xs text-gray-500 mb-3">
          Cambiar un usuario a organizer le da acceso al panel de gestión.
        </p>
        {requestsError && <p className="text-sm text-red-600 mb-3">{requestsError}</p>}
        {pendingRequests.length > 0 && (
          <div className="mb-5 space-y-3">
            {pendingRequests.map((req) => {
              const requester = profiles.find((p) => p.id === req.user_id);
              return (
                <article
                  key={req.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/40 bg-slate-900/80 p-4"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full border border-amber-400/50 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-bold text-amber-300">
                        SOLICITUD PENDIENTE
                      </span>
                      <span className="truncate font-medium text-slate-100">
                        {requester?.email ?? req.user_id.slice(0, 8)}
                      </span>
                    </div>
                    {req.note && (
                      <p className="mt-1 text-sm text-slate-300">“{req.note}”</p>
                    )}
                    <p className="mt-1 text-xs text-slate-500">
                      Solicitado {formatDateTime(req.created_at)} · rol actual:{' '}
                      {requester?.global_role ?? '—'}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void approveRequest(req)}
                      disabled={approvingId === req.id || rejectingId === req.id}
                      className="rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-4 py-2 text-sm font-semibold text-white transition-colors hover:from-indigo-600 hover:to-cyan-600 disabled:opacity-60"
                    >
                      {approvingId === req.id ? 'Aprobando…' : 'Aprobar'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void rejectRequest(req)}
                      disabled={approvingId === req.id || rejectingId === req.id}
                      className="rounded-lg border border-slate-700 px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-60"
                    >
                      {rejectingId === req.id ? 'Rechazando…' : 'Rechazar'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        <input
          type="search"
          value={profileSearch}
          onChange={(e) => setProfileSearch(e.target.value)}
          placeholder="Buscar por email o nombre…"
          aria-label="Buscar usuarios por email o nombre"
          className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm mb-4"
        />
        {loading ? (
          <p className="text-sm text-gray-500">Cargando usuarios…</p>
        ) : loadError ? (
          <p className="text-sm text-red-600">{loadError}</p>
        ) : filteredProfiles.length === 0 ? (
          <p className="text-sm text-gray-500">
            {profiles.length === 0
              ? 'No hay usuarios registrados.'
              : 'Ningún usuario coincide con la búsqueda.'}
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {filteredProfiles.map((profile) => (
              <article
                key={profile.id}
                className="border border-gray-200 rounded-xl p-4 bg-white space-y-2"
              >
                <div>
                  <p className="font-medium text-gray-800 break-all">{profile.email}</p>
                  <p className="text-sm text-gray-600">{profile.full_name ?? '—'}</p>
                </div>
                <div>
                  <label
                    htmlFor={`global-role-${profile.id}`}
                    className="block text-xs font-medium text-gray-700 mb-1"
                  >
                    Rol global
                  </label>
                  <select
                    id={`global-role-${profile.id}`}
                    value={roleChanges[profile.id] ?? profile.global_role}
                    onChange={(e) => handleRoleSelect(e, profile.id)}
                    disabled={profile.id in roleChanges}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white"
                  >
                    {GLOBAL_ROLE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  {roleErrors[profile.id] && (
                    <p className="text-xs text-red-600 mt-1">{roleErrors[profile.id]}</p>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
