import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { withRowType } from '../lib/query-result';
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

export default function EventDetailPage() {
  const { slug } = useParams<{ slug: string }>();
  const { signInWithGoogle } = useAuth();

  const [event, setEvent] = useState<EventRecord | null>(null);
  const [tiers, setTiers] = useState<TicketTier[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Cantidad seleccionada por tanda (1 entrada = 1 nombre)
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  // Un nombre por entrada seleccionada, agrupado por tanda
  const [holderNames, setHolderNames] = useState<Record<string, string[]>>({});

  // Datos del comprador (una sola vez por orden)
  const [buyer, setBuyer] = useState({ name: '', email: '', dni: '' });

  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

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

      // Modo sandbox para pruebas (VITE_MP_SANDBOX=1 o entorno dev);
      // sin el flag se usa init_point = checkout de producción.
      const wantSandbox = import.meta.env.DEV || import.meta.env.VITE_MP_SANDBOX === '1';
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

      {/* Tandas con stock real disponible */}
      <section>
        <h2 className="text-lg font-semibold text-gray-800 mb-3">Tandas disponibles</h2>
        {tiers.length === 0 ? (
          <p className="text-sm text-gray-500">No hay tandas activas en este momento.</p>
        ) : (
          <div className="space-y-3">
            {tiers.map((tier) => {
              const available = availableFor(tier);
              const selected = quantities[tier.id] ?? 0;
              return (
                <div key={tier.id} className="border border-gray-200 rounded-xl p-4 bg-white">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="font-semibold text-gray-800">{tier.name}</h3>
                      <p className="text-sm text-gray-500">
                        ${Number(tier.price).toFixed(2)} · Disponibles: {available}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <label className="text-sm text-gray-600" htmlFor={`qty-${tier.id}`}>
                        Cant.
                      </label>
                      <select
                        id={`qty-${tier.id}`}
                        value={selected}
                        disabled={available === 0}
                        onChange={(e) => changeQuantity(tier.id, Number(e.target.value))}
                        className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm"
                      >
                        {Array.from({ length: Math.min(available, 10) + 1 }, (_, i) => i).map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  {available === 0 && (
                    <p className="text-xs text-red-600 mt-2">Sin stock disponible</p>
                  )}

                  {/* Un input obligatorio por entrada seleccionada */}
                  {selected > 0 && (
                    <div className="mt-3 space-y-2">
                      <p className="text-xs font-medium text-gray-600 uppercase">
                        Nombre completo del asistente (1 por entrada)
                      </p>
                      {(holderNames[tier.id] ?? []).map((name, idx) => (
                        <input
                          key={idx}
                          type="text"
                          value={name}
                          placeholder={`Asistente ${idx + 1}`}
                          onChange={(e) => changeHolderName(tier.id, idx, e.target.value)}
                          className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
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