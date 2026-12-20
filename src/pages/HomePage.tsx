import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { withRowType } from '../lib/query-result';
import type { EventRecord, TicketTier } from '../types/database';

export default function HomePage() {
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [tiersByEvent, setTiersByEvent] = useState<Record<string, TicketTier[]>>({});

  useEffect(() => {
    let cancelled = false;
    supabase
      .from('events')
      .select('*')
      .eq('status', 'published')
      .order('starts_at', { ascending: true })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('HomePage fetch error:', error);
        }
        setEvents(data ?? []);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Tandas de los eventos listados (badge de tanda/precio/cupos)
  useEffect(() => {
    if (events.length === 0) return;
    let cancelled = false;
    (async () => {
      const { data } = await withRowType<TicketTier[]>(
        supabase.from('ticket_tiers').select('*').in('event_id', events.map((e) => e.id))
      );
      if (cancelled || !data) return;
      const map: Record<string, TicketTier[]> = {};
      for (const t of data) {
        (map[t.event_id] ??= []).push(t);
      }
      setTiersByEvent(map);
    })();
    return () => {
      cancelled = true;
    };
  }, [events]);

  const formatDate = (iso: string) => {
    try {
      return new Date(iso).toLocaleDateString('es-ES', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      });
    } catch {
      return iso;
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-4 py-8 space-y-8">
      {/* Hero NexoPass */}
      <section className="rounded-2xl bg-gradient-to-br from-slate-950 via-slate-900 to-indigo-950 border border-slate-800 px-6 py-10 md:px-12 md:py-14 text-center space-y-5">
        <span className="inline-block rounded-full border border-cyan-400/40 bg-cyan-400/10 px-3 py-1 text-xs font-semibold tracking-wide text-cyan-300">
          Entradas · QR individual · Control de acceso
        </span>
        <h1 className="text-3xl md:text-5xl font-black text-white leading-tight">
          Tu evento, tus entradas,{' '}
          <span className="bg-gradient-to-r from-indigo-400 to-cyan-300 bg-clip-text text-transparent">
            tu puerta
          </span>
        </h1>
        <p className="text-slate-300 max-w-xl mx-auto">
          Compra tus entradas para eventos en segundos. Cada entrada incluye un QR individual
          por asistente.
        </p>
        <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-1">
          <a
            href="#eventos"
            className="w-full sm:w-auto rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-6 py-3 font-semibold text-white hover:from-indigo-600 hover:to-cyan-600 transition-colors"
          >
            Ver eventos
          </a>
          <Link
            to="/mis-entradas"
            className="w-full sm:w-auto rounded-lg border border-slate-600 px-6 py-3 font-semibold text-slate-200 hover:bg-slate-800 transition-colors"
          >
            Recuperar Mis Entradas
          </Link>
        </div>
        <Link
          to="/organizador"
          className="block max-w-md mx-auto rounded-xl border border-indigo-400/40 bg-indigo-500/10 px-5 py-4 text-sm text-indigo-200 hover:bg-indigo-500/20 transition-colors"
        >
          <span className="font-semibold text-white">¿Sos organizador?</span> Accedé al panel →
        </Link>
      </section>

      {/* Listado de eventos publicados */}
      <section id="eventos" className="scroll-mt-20 space-y-4">
        <h2 className="text-xl font-bold text-slate-100">Eventos disponibles</h2>
        {loading ? (
          <div className="text-center py-10 text-slate-400">Cargando eventos...</div>
        ) : events.length === 0 ? (
          <div className="text-center py-10 text-slate-400">
            No hay eventos publicados en este momento.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {events.map((event) => {
              const tiers = tiersByEvent[event.id] ?? [];
              const first = tiers[0];
              const available = first
                ? Math.max(0, first.quota - first.sold_count - first.reserved_count)
                : 0;
              return (
                <article
                  key={event.id}
                  className="bg-slate-900/80 border border-slate-800 rounded-xl p-5 hover:border-indigo-500/40 hover:shadow-lg transition"
                >
                  <h3 className="text-lg font-bold text-slate-100 mb-1">{event.title}</h3>
                  <p className="text-sm text-slate-400 mb-3">
                    {event.venue_name} · {formatDate(event.starts_at)}
                  </p>
                  {first ? (
                    <span className="inline-flex flex-wrap items-center gap-1 rounded-full border border-indigo-500/40 bg-indigo-500/10 px-2.5 py-1 text-xs font-semibold text-indigo-200 mb-3">
                      {first.name} · ${Number(first.price).toLocaleString('es-AR')} ARS
                      <span className="text-cyan-300">· {available} cupos</span>
                      {tiers.length > 1 && (
                        <span className="text-slate-400">+{tiers.length - 1} tandas</span>
                      )}
                    </span>
                  ) : (
                    <span className="inline-block rounded-full border border-slate-700 px-2.5 py-1 text-xs text-slate-400 mb-3">
                      Sin tandas a la venta
                    </span>
                  )}
                  <Link
                    to={`/evento/${event.slug}`}
                    className="block w-full py-3 rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 text-white font-semibold hover:from-indigo-600 hover:to-cyan-600 transition-colors text-center"
                  >
                    Ver detalle y comprar
                  </Link>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <div className="pt-6 border-t border-slate-800 text-center">
        <p className="text-sm text-slate-400 mb-3">
          ¿Ya compraste antes?{' '}
          <Link to="/mis-entradas" className="text-indigo-600 font-medium hover:underline">
            Recuperar mis entradas
          </Link>
        </p>
      </div>
    </div>
  );
}