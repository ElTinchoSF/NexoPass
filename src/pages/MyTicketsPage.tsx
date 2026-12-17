import { useEffect, useState, type FormEvent } from 'react';
import { supabase } from '../lib/supabase';
import { withRowType } from '../lib/query-result';
import { useAuth } from '../hooks/useAuth';
import TicketCard from '../components/TicketCard';
import type { TicketRecord } from '../types/database';
import type {
  RecoverTicketsRequest,
  RecoverTicketsResponse,
  RecoveredTicketView,
} from '../types/api';

export default function MyTicketsPage() {
  const { user, signOut } = useAuth();

  const [buyerEmail, setBuyerEmail] = useState('');
  const [buyerDni, setBuyerDni] = useState('');
  const [tickets, setTickets] = useState<RecoveredTicketView[]>([]);
  const [searched, setSearched] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Si el usuario vino con Google, precargar su email
  useEffect(() => {
    if (user?.email) {
      setBuyerEmail((prev) => (prev ? prev : user.email ?? ''));
    }
  }, [user?.email]);

  // Si hay sesión con Google, mostrar también sus entradas vinculadas
  useEffect(() => {
    if (!user) return;
    let cancelled = false;

    (async () => {
      const { data: userOrders, error: ordersError } = await withRowType<{ id: string }[]>(
        supabase.from('orders').select('id').eq('buyer_user_id', user.id)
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
    </div>
  );
}