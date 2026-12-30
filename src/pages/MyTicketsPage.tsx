import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { insertRow, withRowType } from '../lib/query-result';
import { useAuth } from '../hooks/useAuth';
import TicketCard from '../components/TicketCard';
import type { TicketRecord } from '../types/database';
import type {
  RecoverTicketsRequest,
  RecoverTicketsResponse,
  RecoveredTicketView,
} from '../types/api';

export default function MyTicketsPage() {
  const { user, signOut, globalRole } = useAuth();
  const [searchParams] = useSearchParams();

  const [buyerEmail, setBuyerEmail] = useState('');
  const [buyerDni, setBuyerDni] = useState('');
  const [tickets, setTickets] = useState<RecoveredTicketView[]>([]);
  const [searched, setSearched] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // Auto-recuperación al volver de Mercado Pago
  // (?status=approved&external_reference=<order_id>&payment_id=...)
  const [auto, setAuto] = useState<null | 'loading' | 'done' | 'retry'>(null);
  const [autoIds, setAutoIds] = useState<{ orderId: string | null; paymentId: string } | null>(null);
  // Solicitud "ser organizador" (rol attendee)
  const [orgView, setOrgView] = useState<'loading' | 'none' | 'form' | 'pending'>('loading');
  const [orgNote, setOrgNote] = useState('');
  const [orgBusy, setOrgBusy] = useState(false);
  const [orgMessage, setOrgMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  // Si el usuario vino con Google, precargar su email
  useEffect(() => {
    if (user?.email) {
      setBuyerEmail((prev) => (prev ? prev : user.email ?? ''));
    }
  }, [user?.email]);

  // Recuperación automática al volver de Mercado Pago: la Edge Function valida
  // el pago contra MP (external_reference + payment_id) y sondea la
  // confirmación de la orden (5 intentos cada 2 s por demora del webhook).
  const runAutoRecovery = async (orderId: string | null, paymentId: string, tries = 5) => {
    for (let i = 0; i < tries; i++) {
      setAuto('loading');
      try {
        const { data, error } = await supabase.functions.invoke<{
          ok: boolean;
          reason?: string;
          tickets?: RecoveredTicketView[];
        }>('recover-by-payment', {
          method: 'POST',
          // `order_id` es opcional: si la URL de retorno no lo trae, la Edge
          // Function lo resuelve desde el pago en MP.
          body: { order_id: orderId ?? undefined, payment_id: paymentId },
        });
        if (!error && data?.ok && Array.isArray(data.tickets)) {
          setTickets(data.tickets);
          setSearched(true);
          setAuto('done');
          return;
        }
      } catch {
        /* red inestable: reintenta */
      }
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 2000));
    }
    setAuto('retry');
  };

  useEffect(() => {
    const orderId = searchParams.get('external_reference');
    const paymentId = searchParams.get('payment_id');
    const st = searchParams.get('status') ?? searchParams.get('collection_status');
    // `external_reference` NO es obligatorio: la URL de retorno de Checkout Pro
    // puede venir solo con `payment_id` y `status`, y antes de este cambio se
    // salía acá sin hacer nada, dejando la pantalla en "El pago todavía se está
    // confirmando" aunque la orden ya estuviera pagada.
    if (!paymentId || st !== 'approved') return;
    setAutoIds({ orderId, paymentId });
    void runAutoRecovery(orderId, paymentId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Cargar mi solicitud de organizador (si la hay)
  useEffect(() => {
    if (!user) {
      setOrgView('none');
      return;
    }
    let cancelled = false;
    (async () => {
      const { data } = await withRowType<Array<{ id: string; status: string }>>(
        supabase
          .from('organizer_requests')
          .select('id, status, created_at')
          .eq('user_id', user.id)
          .order('created_at', { ascending: false })
          .limit(1)
      );
      if (cancelled) return;
      if (data?.[0]?.status === 'pending') setOrgView('pending');
      else setOrgView('none');
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);

  const submitOrganizerRequest = async () => {
    if (!user) return;
    setOrgBusy(true);
    setOrgMessage(null);
    try {
      const { error } = await insertRow('organizer_requests', {
        user_id: user.id,
        status: 'pending',
        note: orgNote.trim() || null,
      });
      if (error) {
        if (error.code === '23505') {
          setOrgView('pending');
          setOrgMessage({ kind: 'error', text: 'Ya tenés una solicitud pendiente de aprobación.' });
        } else {
          setOrgMessage({ kind: 'error', text: `No se pudo enviar la solicitud. (${error.message})` });
        }
        return;
      }
      setOrgView('pending');
      setOrgMessage({ kind: 'ok', text: '¡Solicitud enviada! Un administrador la va a revisar.' });
    } finally {
      setOrgBusy(false);
    }
  };

  // Si hay sesión con Google, mostrar también sus entradas vinculadas
  useEffect(() => {
    if (!user) return;
    let cancelled = false;

    (async () => {
      const { data: userOrders, error: ordersError } = await withRowType<{ id: string }[]>(
        supabase.from('orders').select('id').eq('user_id', user.id)
      );
      if (cancelled || ordersError || !userOrders || userOrders.length === 0) return;

      const { data: ticketRows, error: ticketsError } = await withRowType<TicketRecord[]>(
        supabase.from('tickets').select('*').in('order_id', userOrders.map((o) => o.id))
      );
      if (cancelled || ticketsError || !ticketRows || ticketRows.length === 0) return;

      const eventIds = Array.from(new Set(ticketRows.map((t) => t.event_id)));
      const tierIds = Array.from(
        new Set(ticketRows.map((t) => t.tier_id).filter((id): id is string => id !== null))
      );

      const [eventsResult, tiersResult] = await Promise.all([
        withRowType<{ id: string; title: string; starts_at: string; venue_name: string }[]>(
          supabase.from('events').select('id, title, starts_at, venue_name').in('id', eventIds)
        ),
        withRowType<{ id: string; name: string }[]>(
          supabase.from('ticket_tiers').select('id, name').in('id', tierIds)
        ),
      ]);

      if (cancelled) return;

      const eventById = new Map((eventsResult.data ?? []).map((e) => [e.id, e] as const));
      const tierById = new Map((tiersResult.data ?? []).map((t) => [t.id, t] as const));

      const views: RecoveredTicketView[] = ticketRows.map((t) => {
        const ev = eventById.get(t.event_id);
        return {
          ticket_id: t.id,
          event_id: t.event_id,
          event_title: ev?.title ?? '',
          event_starts_at: ev?.starts_at ?? '',
          venue_name: ev?.venue_name ?? '',
          holder_full_name: t.holder_full_name,
          tier_name: t.tier_id ? (tierById.get(t.tier_id)?.name ?? null) : null,
          category: t.category,
          status: t.status,
          qr_token: t.qr_token,
          qr_signature: t.qr_signature,
          valid_until: t.valid_until,
        };
      });

      setTickets((prev) => {
        const seen = new Set(prev.map((p) => p.ticket_id));
        return [...prev, ...views.filter((v) => !seen.has(v.ticket_id))];
      });
      setSearched(true);
    })();

    return () => {
      cancelled = true;
    };
  }, [user]);

  const handleRecover = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const email = buyerEmail.trim();
    const dni = buyerDni.trim();
    if (!email || !dni) {
      setFormError('Ingresá tu email y tu DNI.');
      return;
    }

    setRecovering(true);
    try {
      const request: RecoverTicketsRequest = { buyer_email: email, buyer_dni: dni };
      const { data, error } = await supabase.functions.invoke<RecoverTicketsResponse>(
        'recover-tickets',
        {
          method: 'POST',
          body: request,
        }
      );
      if (error) {
        throw new Error(error.message);
      }
      setTickets(data?.tickets ?? []);
      setSearched(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'No se pudieron recuperar las entradas.');
    } finally {
      setRecovering(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-gray-800">
          {user ? 'Mis entradas' : 'Recuperar mis entradas'}
        </h1>
        {user && (
          <p className="text-sm text-gray-500 mt-1">
            Sesión activa: {user.email ?? ''}{' '}
            <button
              type="button"
              onClick={() => signOut()}
              className="underline hover:text-indigo-600"
            >
              Cerrar sesión
            </button>
          </p>
        )}
      </header>

      {/* Banner del retorno de Mercado Pago */}
      {auto && (
        <div
          role="status"
          className={`rounded-xl border px-4 py-3 text-sm font-medium ${
            auto === 'loading'
              ? 'border-cyan-400/40 bg-cyan-400/10 text-cyan-200'
              : auto === 'done'
                ? 'border-emerald-400/40 bg-emerald-500/10 text-emerald-300'
                : 'border-amber-400/40 bg-amber-500/10 text-amber-200'
          }`}
        >
          {auto === 'loading' && '¡Pago aprobado! Cargando tus entradas…'}
          {auto === 'done' && '¡Pago aprobado! Tus entradas están listas ↓'}
          {auto === 'retry' && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>El pago todavía se está confirmando. Probá de nuevo en unos segundos.</span>
              <button
                type="button"
                onClick={() => {
                  if (autoIds) void runAutoRecovery(autoIds.orderId, autoIds.paymentId, 1);
                }}
                className="rounded-lg border border-amber-400/50 px-3 py-1.5 text-xs font-semibold hover:bg-amber-400/10"
              >
                Reintentar
              </button>
            </div>
          )}
        </div>
      )}

      {/* Formulario público de recuperación (sin login) */}
      <form
        onSubmit={handleRecover}
        className="bg-white border border-gray-200 rounded-xl p-4 space-y-3"
      >
        <div>
          <label
            htmlFor="recover-email"
            className="block text-sm font-medium text-gray-700 mb-1"
          >
            Email del comprador
          </label>
          <input
            id="recover-email"
            type="email"
            required
            value={buyerEmail}
            onChange={(e) => setBuyerEmail(e.target.value)}
            placeholder="tu@email.com"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label htmlFor="recover-dni" className="block text-sm font-medium text-gray-700 mb-1">
            DNI del comprador
          </label>
          <input
            id="recover-dni"
            type="text"
            inputMode="numeric"
            required
            value={buyerDni}
            onChange={(e) => setBuyerDni(e.target.value)}
            placeholder="12345678"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </div>
        {formError && <p className="text-sm text-red-600">{formError}</p>}
        <button
          type="submit"
          disabled={recovering}
          className="w-full py-2.5 bg-indigo-600 text-white rounded-lg font-semibold disabled:opacity-60"
        >
          {recovering ? 'Buscando…' : 'Recuperar entradas'}
        </button>
        <p className="text-xs text-gray-500">
          No necesitás crear una cuenta: usá el email y DNI con los que compraste.
        </p>
      </form>

      {/* Resultados con TicketCard individual por entrada */}
      {searched && (
        <section>
          <h2 className="text-lg font-semibold text-gray-800 mb-3">
            {tickets.length > 0
              ? `${tickets.length} ${tickets.length === 1 ? 'entrada' : 'entradas'}`
              : 'Resultados'}
          </h2>
          {tickets.length === 0 ? (
            <p className="text-sm text-gray-600">
              No se encontraron entradas con esos datos. Verificá el email y el DNI.
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {tickets.map((ticket) => (
                <TicketCard key={ticket.ticket_id} ticket={ticket} />
              ))}
            </div>
          )}
        </section>
      )}

      {/* Solicitud para ser organizador (solo attendees) */}
      {user && globalRole === 'attendee' && (
        <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/80 p-5">
          {orgView === 'loading' ? (
            <p className="text-sm text-slate-400">Cargando…</p>
          ) : orgView === 'pending' ? (
            <div className="flex flex-wrap items-center gap-3">
              <span className="rounded-full border border-amber-400/50 bg-amber-500/10 px-3 py-1 text-xs font-bold text-amber-300">
                SOLICITUD PENDIENTE
              </span>
              <p className="text-sm text-slate-300">Solicitud pendiente de aprobación.</p>
            </div>
          ) : orgView === 'form' ? (
            <div className="space-y-3">
              <h2 className="text-lg font-bold text-slate-100">¿Querés organizar eventos?</h2>
              <p className="text-sm text-slate-400">
                Contanos quién sos: productora, evento o WhatsApp de contacto (opcional).
              </p>
              <textarea
                value={orgNote}
                onChange={(e) => setOrgNote(e.target.value)}
                rows={3}
                placeholder="Ej.: Productora Ritmo Sur — festival de bachata, WhatsApp de contacto"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={orgBusy}
                  onClick={() => void submitOrganizerRequest()}
                  className="rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-4 py-2 text-sm font-semibold text-white transition-colors hover:from-indigo-600 hover:to-cyan-600 disabled:opacity-60"
                >
                  {orgBusy ? 'Enviando…' : 'Enviar solicitud'}
                </button>
                <button
                  type="button"
                  onClick={() => setOrgView('none')}
                  className="rounded-lg border border-slate-700 px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-slate-800"
                >
                  Cancelar
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-slate-100">¿Querés organizar eventos?</h2>
                <p className="text-sm text-slate-400">
                  Pedí permiso de organizador y un administrador lo revisa.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setOrgView('form')}
                className="rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-4 py-2 text-sm font-semibold text-white transition-colors hover:from-indigo-600 hover:to-cyan-600"
              >
                Solicitar acceso
              </button>
            </div>
          )}
          {orgMessage && (
            <p className={`text-sm ${orgMessage.kind === 'ok' ? 'text-cyan-300' : 'text-red-400'}`}>
              {orgMessage.text}
            </p>
          )}
        </section>
      )}
    </div>
  );
}