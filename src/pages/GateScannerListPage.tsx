import { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { QrCode } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { withRowType } from '../lib/query-result';
import { useAuth } from '../hooks/useAuth';
import type { EventRecord } from '../types/database';

interface GateEvent {
  event: EventRecord;
  role: string;
}

/**
 * Lista de puerta (/puerta): solo los eventos donde el usuario logueado tiene
 * permiso de escaneo — admin (todos), creador del evento (created_by) o
 * event_staff con co_organizer/collaborator. Sin datos financieros ni edición:
 * el acceso real a /puerta/:eventId lo valida GateScannerPage.
 */
export default function GateScannerListPage() {
  const { user, globalRole, loading } = useAuth();
  const [rows, setRows] = useState<GateEvent[]>([]);
  const [listLoading, setListLoading] = useState(true);

  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      const { data: staff } = await withRowType<Array<{ event_id: string; staff_role: string }>>(
        supabase.from('event_staff').select('event_id, staff_role').eq('user_id', user.id)
      );
      if (cancelled) return;
      const staffMap = new Map((staff ?? []).map((r) => [r.event_id, r.staff_role]));

      const { data: events } = await withRowType<EventRecord[]>(
        supabase.from('events').select('*').order('starts_at', { ascending: true })
      );
      if (cancelled) return;

      const list: GateEvent[] = [];
      for (const ev of events ?? []) {
        if (globalRole === 'admin') {
          list.push({ event: ev, role: 'Admin' });
        } else if (ev.created_by === user.id) {
          list.push({ event: ev, role: 'Dueño' });
        } else {
          const sr = staffMap.get(ev.id);
          if (sr === 'co_organizer') list.push({ event: ev, role: 'Co-organizador' });
          else if (sr === 'collaborator') list.push({ event: ev, role: 'Colaborador' });
        }
      }
      setRows(list);
      setListLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [loading, user, globalRole]);

  if (!loading && !user) {
    return <Navigate to={`/login?from=${encodeURIComponent('/puerta')}`} replace />;
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-slate-100">Puerta — Escáner de acceso</h1>
        <p className="mt-1 text-sm text-slate-400">
          Elegí el evento donde vas a escanear. Solo ves los eventos con permiso de puerta.
        </p>
      </header>

      {listLoading ? (
        <div className="py-12 text-center text-sm text-slate-400">Cargando eventos…</div>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-8 text-center">
          <p className="font-medium text-slate-200">No tenés eventos de puerta asignados.</p>
          <p className="mt-2 text-sm text-slate-400">
            Pedile al organizador del evento que te agregue en la pestaña <strong>Equipo</strong>{' '}
            con rol <strong>Colaborador</strong> o <strong>Co-organizador</strong>.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {rows.map(({ event, role }) => (
            <article
              key={event.id}
              className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-900/80 p-5"
            >
              <div className="flex items-start justify-between gap-2">
                <h2 className="text-lg font-bold text-slate-100">{event.title}</h2>
                <span className="shrink-0 rounded-full border border-indigo-500/40 bg-indigo-500/10 px-2.5 py-0.5 text-xs font-semibold text-indigo-200">
                  {role}
                </span>
              </div>
              <p className="text-sm text-slate-400">
                {event.venue_name} ·{' '}
                {new Date(event.starts_at).toLocaleDateString('es-AR', {
                  day: '2-digit',
                  month: '2-digit',
                  year: 'numeric',
                })}
              </p>
              <Link
                to={`/puerta/${event.id}`}
                className="mt-auto flex w-full items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-4 py-3 font-semibold text-white transition-colors hover:from-indigo-600 hover:to-cyan-600"
              >
                <QrCode size={18} />
                Abrir escáner
              </Link>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}