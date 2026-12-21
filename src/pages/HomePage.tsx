import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Calendar, MapPin, Tag, Ticket } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { withRowType } from '../lib/query-result';
import type { EventRecord, TicketTier } from '../types/database';

/** "Viernes 27 de Diciembre, 2026" (capitalización del día y del mes). */
function formatEventDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
    const wd = cap(d.toLocaleDateString('es-ES', { weekday: 'long' }));
    const mo = cap(d.toLocaleDateString('es-ES', { month: 'long' }));
    return `${wd} ${d.getDate()} de ${mo}, ${d.getFullYear()}`;
  } catch {
    return iso;
  }
}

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

  // Tandas de los eventos listados (badge de cupos y línea de tanda/precio)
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

  return (
    <div>
      {/* ===== Hero a sangre con destellos índigo / cian ===== */}
      <section className="relative overflow-hidden border-b border-slate-800/60 bg-slate-950">
        <div className="pointer-events-none absolute inset-0" aria-hidden="true">
          <div className="absolute -left-40 -top-56 h-[38rem] w-[38rem] rounded-full bg-indigo-600/25 blur-[120px]" />
          <div className="absolute -right-32 -top-24 h-[34rem] w-[34rem] rounded-full bg-cyan-500/20 blur-[120px]" />
        </div>

        <div className="relative mx-auto grid max-w-6xl items-center gap-10 px-4 py-14 md:grid-cols-[minmax(0,1fr)_auto] md:py-24">
          <div className="text-left">
            <h1 className="text-4xl font-black leading-[1.05] tracking-tight text-white md:text-7xl">
              Tu evento, tus entradas,
              <br />
              tu puerta.
            </h1>
            <p className="mt-5 max-w-xl text-base text-slate-300 md:text-lg">
              La plataforma ágil para comprar, gestionar y controlar accesos en cualquier
              evento. Sin cuentas complejas, 100% digital.
            </p>
            <div className="mt-8 flex flex-wrap gap-4">
              <a
                href="#eventos"
                className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-6 py-3.5 font-semibold text-white transition-colors hover:bg-indigo-500"
              >
                Ver Eventos <ArrowRight size={18} />
              </a>
              <Link
                to="/mis-entradas"
                className="inline-flex items-center rounded-lg border border-slate-600 px-6 py-3.5 font-semibold text-slate-100 transition-colors hover:bg-slate-800"
              >
                Recuperar Mis Entradas
              </Link>
            </div>
          </div>

          {/* Tarjeta de derivación al panel de organizador */}
          <Link
            to="/organizador"
            className="group flex items-center gap-4 rounded-2xl border border-cyan-400/50 bg-slate-900/60 px-6 py-5 transition-colors hover:border-cyan-300 hover:bg-slate-900 md:w-80"
          >
            <Ticket size={34} className="shrink-0 text-cyan-400" />
            <span className="text-left">
              <span className="block font-bold text-white">¿Sos organizador?</span>
              <span className="block text-sm text-slate-300 transition-colors group-hover:text-white">
                Accedé al panel de control →
              </span>
            </span>
          </Link>
        </div>
      </section>

      {/* ===== Eventos destacados ===== */}
      <section id="eventos" className="mx-auto max-w-6xl space-y-5 px-4 py-12">
        <h2 className="text-2xl font-bold text-white md:text-3xl">Eventos destacados</h2>

        {loading ? (
          <div className="py-10 text-center text-slate-400">Cargando eventos...</div>
        ) : events.length === 0 ? (
          <div className="py-10 text-center text-slate-400">
            No hay eventos publicados en este momento.
          </div>
        ) : (
          <div className="space-y-4">
            {events.map((event) => {
              const tiers = tiersByEvent[event.id] ?? [];
              const first = tiers[0];
              const available = tiers.reduce(
                (acc, t) => acc + Math.max(0, t.quota - t.sold_count - t.reserved_count),
                0
              );
              return (
                <article
                  key={event.id}
                  className="flex flex-col gap-4 rounded-xl border border-slate-800 bg-slate-900/70 p-5 transition-colors hover:border-indigo-500/40 md:flex-row md:items-center md:justify-between"
                >
                  <div className="min-w-0">
                    <h3 className="text-lg font-bold text-white md:text-xl">{event.title}</h3>
                    <p className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-slate-400">
                      <span className="inline-flex items-center gap-1.5">
                        <Calendar size={15} className="text-slate-500" />
                        {formatEventDate(event.starts_at)}
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <MapPin size={15} className="text-slate-500" />
                        {event.venue_name}
                      </span>
                    </p>
                    {first && (
                      <p className="mt-2 inline-flex items-center gap-1.5 text-sm font-medium text-slate-300">
                        <Tag size={15} className="text-slate-500" />
                        {first.name} • ${Number(first.price).toLocaleString('es-AR')} ARS
                        {tiers.length > 1 && (
                          <span className="text-slate-500"> +{tiers.length - 1} tandas</span>
                        )}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-col items-start gap-3 md:items-end">
                    {tiers.length > 0 && (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/50 px-3 py-1 text-xs font-semibold text-cyan-300">
                        {available} cupos disponibles
                      </span>
                    )}
                    <Link
                      to={`/evento/${event.slug}`}
                      className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-3 font-semibold text-white transition-colors hover:bg-indigo-500"
                    >
                      Comprar Entradas
                    </Link>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <div className="mx-auto max-w-6xl border-t border-slate-800 px-4 py-6 text-center">
        <p className="text-sm text-slate-400">
          ¿Ya compraste antes?{' '}
          <Link to="/mis-entradas" className="font-medium text-indigo-400 hover:underline">
            Recuperar mis entradas
          </Link>
        </p>
      </div>
    </div>
  );
}