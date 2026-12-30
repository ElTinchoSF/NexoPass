import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { withRowType } from '../lib/query-result';
import {
  computeTierStatuses,
  formatTierDateRange,
  groupTiersBySector,
  type TierStatus,
} from '../lib/tier-status';
import {
  computePaidSale,
  DEFAULT_MP_FEE_RATE,
  type FeeConfig,
  type PaidSaleBreakdown,
} from '../lib/fee-rules';
import type { EventRecord, TicketTier } from '../types/database';
import type { CreatePreferenceItem, CreatePreferenceRequest } from '../types/api';
import { useAuth } from '../hooks/useAuth';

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

/** Chip de estado efectivo para las tarjetas públicas (tema oscuro). */
const TIER_PUBLIC_CHIP: Record<TierStatus, string> = {
  upcoming: 'border-slate-600 bg-slate-800 text-slate-300',
  active: 'border-indigo-400/60 bg-indigo-500/20 text-indigo-200',
  active_by_sellout: 'border-cyan-400/60 bg-cyan-500/20 text-cyan-200',
  sold_out: 'border-red-400/60 bg-red-500/20 text-red-200',
  finalized: 'border-amber-400/50 bg-amber-500/15 text-amber-200',
};

/** Contenedor de la tarjeta de tanda según su estado efectivo. */
const TIER_PUBLIC_CARD: Record<TierStatus, string> = {
  upcoming: 'border-slate-800 bg-slate-900/50 opacity-60',
  active: 'border-indigo-500/50 bg-slate-900 shadow-lg shadow-indigo-500/10',
  active_by_sellout: 'border-cyan-500/50 bg-slate-900 shadow-lg shadow-cyan-500/10',
  sold_out: 'border-red-500/40 bg-slate-900/70 opacity-60',
  finalized: 'border-slate-800 bg-slate-900/50 opacity-60',
};

/** Tasas globales de `public.platform_settings` (singleton id = 1).
 *  `numeric` de Postgres puede llegar como número o string según el cliente. */
interface PlatformSettingsRow {
  mp_fee_rate: number | string;
  service_fee_rate: number | string;
}

/** Tasas globales ya normalizadas, en la forma que consume `computePaidSale`. */
interface GlobalFeeRates {
  /** Tasa de Mercado Pago en tanto por uno (0.0777 = 7,77%). */
  mpFeeRate: number;
  /** Fee de NexoPass en PORCENTAJE (3 = 3%), formato de `FeeConfig.platform_fee_percent`. */
  serviceFeePercent: number;
}

/** Mismos defaults que `create-preference` si `platform_settings` no se puede leer:
 *  MP = DEFAULT_MP_FEE_RATE y NexoPass = 3% (default del esquema). */
const DEFAULT_SERVICE_FEE_RATE = 0.03;
const FALLBACK_GLOBAL_RATES: GlobalFeeRates = {
  mpFeeRate: DEFAULT_MP_FEE_RATE,
  serviceFeePercent: DEFAULT_SERVICE_FEE_RATE * 100,
};

function isRate(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export default function EventDetailPage() {
  const { slug } = useParams<{ slug: string }>();
  const { signInWithGoogle } = useAuth();

  const [event, setEvent] = useState<EventRecord | null>(null);
  const [tiers, setTiers] = useState<TicketTier[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Tasas globales de comisiones (`platform_settings`). Arrancan en los mismos
  // defaults que el backend y se reemplazan apenas llega la lectura.
  const [globalRates, setGlobalRates] = useState<GlobalFeeRates>(FALLBACK_GLOBAL_RATES);

  // Cantidad seleccionada por tanda (1 entrada = 1 nombre)
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  // Un nombre por entrada seleccionada, agrupado por tanda
  const [holderNames, setHolderNames] = useState<Record<string, string[]>>({});

  // Datos del comprador (una sola vez por orden)
  const [buyer, setBuyer] = useState({ name: '', email: '', dni: '' });

  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Reloj para el estado efectivo de las tanda (ventana de fechas / cierre)
  const [tierNow, setTierNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setTierNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  // Misma regla de activación en cadena que aplica `create-preference` (S2).
  const tierStatuses = computeTierStatuses(tiers, tierNow);

  // Vista previa de costos (S3.1 + S4): mismo desglose que congela
  // `create-preference` al crear la orden, sobre el subtotal de la selección y
  // con las MISMAS tasas globales (`platform_settings`, leída al cargar): el fee
  // de NexoPass es `service_fee_rate` (no el `platform_fee_percent` del evento) y
  // la comisión de MP es `mp_fee_rate`, igual que en el backend.
  const selectedCount = tiers.reduce((sum, tier) => sum + (quantities[tier.id] ?? 0), 0);
  const selectionSubtotal = tiers.reduce(
    (sum, tier) => sum + Number(tier.price) * (quantities[tier.id] ?? 0),
    0
  );
  const feeConfig: FeeConfig | null = event
    ? {
        fee_payer: event.fee_payer,
        platform_fee_percent: globalRates.serviceFeePercent,
        guest_fee_percent: Number(event.guest_fee_percent),
        guest_fee_min: Number(event.guest_fee_min),
        is_sponsored: event.is_sponsored,
      }
    : null;
  const feePreview: PaidSaleBreakdown | null =
    selectedCount > 0 && feeConfig
      ? computePaidSale(selectionSubtotal, feeConfig, globalRates.mpFeeRate)
      : null;

  // Tasas globales de comisiones, una vez por carga de la página. La tabla es
  // de lectura pública (RLS `platform_settings_select_all`), así que el visitante
  // sin sesión también la lee. Si falla, se queda en los defaults del backend
  // para que la compra nunca se bloquee por esto.
  useEffect(() => {
    let cancelled = false;

    (async () => {
      const { data: settingsRow, error: settingsError } = await withRowType<PlatformSettingsRow>(
        supabase.from('platform_settings').select('*').eq('id', 1).maybeSingle()
      );

      if (cancelled) return;
      if (settingsError || !settingsRow) {
        console.warn(
          'No se pudo leer platform_settings; la vista previa usa las tasas por defecto.'
        );
        setGlobalRates(FALLBACK_GLOBAL_RATES);
        return;
      }

      const mpFeeRate = Number(settingsRow.mp_fee_rate);
      const serviceFeeRate = Number(settingsRow.service_fee_rate);
      // `service_fee_rate` viene en tanto por uno (0.03) y `computePaidSale`
      // espera el porcentaje (3) en `FeeConfig.platform_fee_percent`.
      setGlobalRates({
        mpFeeRate: isRate(mpFeeRate) ? mpFeeRate : FALLBACK_GLOBAL_RATES.mpFeeRate,
        serviceFeePercent: isRate(serviceFeeRate)
          ? serviceFeeRate * 100
          : FALLBACK_GLOBAL_RATES.serviceFeePercent,
      });
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Cargar evento y sus tandas activas
  useEffect(() => {
    if (!slug) return;
    let cancelled = false;

    (async () => {
      const { data: eventData, error: eventError } = await withRowType<EventRecord>(
        supabase.from('events').select('*').eq('slug', slug).single()
      );

      if (cancelled) return;
      if (eventError || !eventData) {
        setLoadError('No se encontró el evento solicitado.');
        setLoading(false);
        return;
      }

      const { data: tierRows, error: tierError } = await withRowType<TicketTier[]>(
        supabase
          .from('ticket_tiers')
          .select('*')
          .eq('event_id', eventData.id)
          .eq('is_active', true)
          .order('sort_order', { ascending: true })
      );

      if (cancelled) return;
      if (tierError) {
        setLoadError('No se pudieron cargar las tandas del evento.');
        setLoading(false);
        return;
      }

      setEvent(eventData);
      setTiers(tierRows ?? []);
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [slug]);

  const availableFor = (tier: TicketTier): number =>
    Math.max(0, tier.quota - tier.sold_count - tier.reserved_count);

  const changeQuantity = (tierId: string, qty: number) => {
    setQuantities((prev) => ({ ...prev, [tierId]: qty }));
    setHolderNames((prev) => {
      const current = prev[tierId] ?? [];
      const next = current.slice(0, qty);
      while (next.length < qty) next.push('');
      return { ...prev, [tierId]: next };
    });
  };

  const changeHolderName = (tierId: string, index: number, value: string) => {
    setHolderNames((prev) => {
      const arr = [...(prev[tierId] ?? [])];
      arr[index] = value;
      return { ...prev, [tierId]: arr };
    });
  };

  const handleSubmit = async () => {
    if (!event) return;
    setFormError(null);
    setStatusMessage(null);

    const items: CreatePreferenceItem[] = [];
    const allNames: string[] = [];

    for (const tier of tiers) {
      const qty = quantities[tier.id] ?? 0;
      if (qty <= 0) continue;
      const view = tierStatuses.get(tier.id);
      if (!view?.selectable) {
        setFormError(`La tanda "${tier.name}" no está disponible para la venta.`);
        return;
      }
      if (availableFor(tier) < qty) {
        setFormError(
          `La tanda "${tier.name}" no tiene stock suficiente para ${qty} entrada(s).`
        );
        return;
      }
      const names = (holderNames[tier.id] ?? []).slice(0, qty).map((n) => n.trim());
      if (names.length !== qty || names.some((n) => n.length === 0)) {
        setFormError('Cada entrada necesita el nombre completo del asistente.');
        return;
      }
      allNames.push(...names);
      items.push({ tier_id: tier.id, holder_names: names });
    }

    if (items.length === 0) {
      setFormError('Seleccioná al menos una entrada.');
      return;
    }
    if (new Set(allNames).size !== allNames.length) {
      setFormError('Los nombres de los asistentes deben ser distintos entre sí.');
      return;
    }
    if (!buyer.name.trim() || !buyer.email.trim() || !buyer.dni.trim()) {
      setFormError('Completá tu nombre, email y DNI.');
      return;
    }

    const request: CreatePreferenceRequest = {
      event_id: event.id,
      buyer_full_name: buyer.name.trim(),
      buyer_email: buyer.email.trim(),
      buyer_dni: buyer.dni.trim(),
      items,
    };

    setSubmitting(true);
    try {
      const { data, error } = await supabase.functions.invoke<{
        order_id: string;
        init_point: string;
        sandbox_init_point: string;
        reserved_until: string;
        total_amount: number;
        // Desglose congelado (S3.1), mismos campos que public.orders
        subtotal_amount: number;
        platform_fee_amount: number;
        mp_fee_amount: number;
      }>('create-preference', {
        method: 'POST',
        body: request,
      });

      if (error) {
        // Leer el JSON real de error.context (la Edge Function) para mostrar
        // el detalle en pantalla en vez del mensaje genérico del SDK.
        let detail = error.message;
        const ctx = (error as { context?: Response }).context;
        if (ctx && typeof ctx.json === 'function') {
          try {
            const body = (await ctx.json()) as {
              error?: string;
              detail?: string;
              mp_detail?: string;
              message?: string;
              details?: string;
            };
            detail = body.mp_detail ?? body.detail ?? body.error ?? body.message ?? body.details ?? detail;
          } catch {
            /* respuesta no JSON: nos quedamos con error.message */
          }
        }
        throw new Error(detail);
      }

      // Sandbox SOLO en desarrollo local (`vite dev` -> import.meta.env.DEV).
      // En cualquier build de producción (GitHub Pages) se usa SIEMPRE
      // init_point = checkout de producción. Antes esto también honraba
      // VITE_MP_SANDBOX, que el workflow inyectaba desde una variable del repo
      // (deploy.yml:53) y por eso Pages mandaba al checkout de prueba.
      const wantSandbox = import.meta.env.DEV;
      const target: string | undefined =
        wantSandbox && data?.sandbox_init_point ? data.sandbox_init_point : data?.init_point;
      if (!target) {
        throw new Error('No se recibió el enlace de pago.');
      }

      setStatusMessage('Reserva creada por 15 minutos. Redirigiendo a Mercado Pago…');
      window.location.assign(target);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'No se pudo iniciar la reserva.');
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-10 text-center text-gray-500">
        Cargando evento…
      </div>
    );
  }

  if (loadError || !event) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-10 text-center text-gray-600">
        {loadError ?? 'No se encontró el evento.'}
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto px-4 py-8 space-y-8">
      {/* Cabecera del evento */}
      <header>
        <h1 className="text-2xl font-bold text-gray-800">{event.title}</h1>
        <p className="text-gray-600 mt-1">
          {event.venue_name}
          {event.venue_address ? ` · ${event.venue_address}` : ''} · {formatDate(event.starts_at)}
        </p>
        {event.description && <p className="text-gray-700 mt-3">{event.description}</p>}
      </header>

      {/* Tandas agrupadas por Sector / Categoría */}
      <section>
        <h2 className="text-lg font-semibold text-gray-800 mb-3">Tandas disponibles</h2>
        {tiers.length === 0 ? (
          <p className="text-sm text-gray-500">No hay tandas activas en este momento.</p>
        ) : (
          <div className="space-y-6">
            {groupTiersBySector(tiers).map((group) => (
              <div key={group.sector} className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-cyan-600">
                    Sector / Categoría
                  </span>
                  <span className="rounded-full border border-indigo-500/40 bg-indigo-500/10 px-2.5 py-1 text-sm font-semibold text-indigo-700">
                    {group.sector}
                  </span>
                </div>
                {group.tiers.map((tier) => {
                  const view = tierStatuses.get(tier.id);
                  const statusKey = view?.status ?? 'upcoming';
                  const available = availableFor(tier);
                  const selected = quantities[tier.id] ?? 0;
                  const canBuy = (view?.selectable ?? false) && available > 0;
                  const dateRange = formatTierDateRange(tier);
                  return (
                    <div
                      key={tier.id}
                      className={`relative overflow-hidden rounded-xl border p-4 transition ${TIER_PUBLIC_CARD[statusKey]}`}
                    >
                      {statusKey === 'sold_out' && (
                        <span className="pointer-events-none absolute inset-0 z-10 flex -rotate-12 items-center justify-center whitespace-nowrap rounded-lg border-2 border-rose-500/80 bg-slate-950/75 px-5 py-1.5 text-2xl font-extrabold tracking-[0.2em] text-rose-400 shadow-lg backdrop-blur-[1px] sm:text-3xl">
                          SOLD OUT
                        </span>
                      )}
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="font-semibold text-slate-100">{tier.name}</h3>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider ${TIER_PUBLIC_CHIP[statusKey]}`}
                            >
                              {view?.label ?? 'Próximamente'}
                            </span>
                          </div>
                          <p className="text-sm text-slate-400 mt-1">
                            ${Number(tier.price).toFixed(2)} · Disponibles: {available}
                          </p>
                          {dateRange && <p className="text-xs text-slate-500 mt-1">{dateRange}</p>}
                        </div>
                        {statusKey !== 'sold_out' && (
                          <div className="flex items-center gap-2">
                            <label
                              className="text-sm text-slate-400"
                              htmlFor={`qty-${tier.id}`}
                            >
                              Cant.
                            </label>
                            <select
                              id={`qty-${tier.id}`}
                              value={selected}
                              disabled={!canBuy}
                              onChange={(e) => changeQuantity(tier.id, Number(e.target.value))}
                              className="border border-slate-700 bg-slate-900 rounded-lg px-2 py-1.5 text-sm text-slate-200 disabled:opacity-50"
                            >
                              {Array.from(
                                { length: Math.min(available, 10) + 1 },
                                (_, i) => i
                              ).map((n) => (
                                <option key={n} value={n}>
                                  {n}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                      {!view?.selectable && (
                        <p className="text-xs mt-2 text-slate-500">
                          {statusKey === 'sold_out'
                            ? 'Esta tanda está agotada.'
                            : statusKey === 'finalized'
                              ? 'La venta de esta tanda finalizó.'
                              : 'Esta tanda todavía no está disponible.'}
                        </p>
                      )}
                      {view?.selectable && available === 0 && (
                        <p className="text-xs text-red-400 mt-2">Sin stock disponible</p>
                      )}

                      {/* Un input obligatorio por entrada seleccionada */}
                      {selected > 0 && (
                        <div className="mt-3 space-y-2">
                          <p className="text-xs font-medium text-slate-400 uppercase">
                            Nombre completo del asistente (1 por entrada)
                          </p>
                          {(holderNames[tier.id] ?? []).map((name, idx) => (
                            <input
                              key={idx}
                              type="text"
                              value={name}
                              placeholder={`Asistente ${idx + 1}`}
                              onChange={(e) => changeHolderName(tier.id, idx, e.target.value)}
                              className="w-full border border-slate-700 bg-slate-900 rounded-lg px-3 py-2 text-sm text-slate-200 placeholder:text-slate-500"
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Datos del comprador (una sola vez por orden) */}
      <section>
        <h2 className="text-lg font-semibold text-gray-800 mb-3">Datos del comprador</h2>
        <div className="space-y-3">
          <input
            type="text"
            value={buyer.name}
            placeholder="Nombre completo"
            onChange={(e) => setBuyer({ ...buyer, name: e.target.value })}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
          <input
            type="email"
            value={buyer.email}
            placeholder="Email"
            onChange={(e) => setBuyer({ ...buyer, email: e.target.value })}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
          <input
            type="text"
            inputMode="numeric"
            value={buyer.dni}
            placeholder="DNI"
            onChange={(e) => setBuyer({ ...buyer, dni: e.target.value })}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </div>

        <button
          type="button"
          onClick={() => signInWithGoogle()}
          className="mt-3 w-full py-2.5 border border-gray-300 rounded-lg text-sm font-medium text-gray-700 hover:bg-gray-50"
        >
          Entrar con Google (opcional)
        </button>
        <p className="text-xs text-gray-500 mt-2">
          No necesitás cuenta para comprar: podés recuperar tus entradas con tu email y DNI.
        </p>
      </section>

      {/* Confirmación */}
      <section>
        <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 text-sm text-gray-600 mb-3">
          Al confirmar reservás el cupo por <strong>15 minutos</strong> y te redirigimos a Mercado
          Pago.
        </div>

        {/* Vista previa de costos (S3.1): refleja lo que cobra el backend */}
        {feePreview && (
          <div className="rounded-xl border border-slate-800 bg-slate-950/900 p-4 mb-3">
            <h3 className="text-xs font-bold uppercase tracking-wider text-cyan-400 mb-2">
              Resumen de tu compra
            </h3>
            <dl className="space-y-1.5 text-sm text-slate-300">
              <div className="flex items-baseline justify-between gap-3">
                <dt>
                  Subtotal ({selectedCount} entrada{selectedCount === 1 ? '' : 's'})
                </dt>
                <dd>${feePreview.subtotal_amount.toFixed(2)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt>Comisión NexoPass</dt>
                <dd className={event.is_sponsored ? 'text-emerald-400' : undefined}>
                  ${feePreview.platform_fee_amount.toFixed(2)}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt>Comisión Mercado Pago estimada</dt>
                <dd>${feePreview.mp_fee_amount.toFixed(2)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3 border-t border-slate-800 pt-2 text-slate-100 font-semibold">
                <dt>Total a pagar</dt>
                <dd className="text-indigo-300">${feePreview.total_amount.toFixed(2)}</dd>
              </div>
            </dl>
            {event.is_sponsored && (
              <p className="text-xs text-emerald-400 mt-2">
                Evento Sponsor NexoPass: la comisión de plataforma está bonificada ($0). La comisión
                de Mercado Pago se aplica igual.
              </p>
            )}
            {event.fee_payer === 'organizer' && (
              <p className="text-xs text-slate-400 mt-2">
                Las comisiones las absorbe el organizador: el total es el precio de tus entradas.
              </p>
            )}
            {event.fee_payer === 'split' && (
              <p className="text-xs text-slate-400 mt-2">
                El cargo de servicio de la plataforma está en el total; la comisión de Mercado Pago
                la absorbe el organizador.
              </p>
            )}
          </div>
        )}

        {formError && <p className="text-sm text-red-600 mb-2">{formError}</p>}
        {statusMessage && <p className="text-sm text-green-700 mb-2">{statusMessage}</p>}
        <button
          type="button"
          onClick={handleSubmit}
          disabled={submitting}
          className="w-full py-3 bg-indigo-600 text-white rounded-lg font-semibold disabled:opacity-60"
        >
          {submitting ? 'Reservando…' : 'Reservar y pagar'}
        </button>
      </section>
    </div>
  );
}