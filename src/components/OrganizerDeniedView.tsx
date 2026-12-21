import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { supabase } from '../lib/supabase';
import { withRowType } from '../lib/query-result';

/**
 * Vista para usuarios autenticados con rol `attendee` que intentan entrar a
 * /organizador: en vez del rebote silencioso a /, explica el estado y los
 * lleva a Mis Entradas a solicitar el alta. No relaja ningún permiso: el
 * RoleGuard solo la muestra cuando la sesión existe y el rol NO está permitido.
 */
export default function OrganizerDeniedView() {
  const { user } = useAuth();
  const [pending, setPending] = useState<boolean | null>(null);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    (async () => {
      const { data } = await withRowType<Array<{ id: string }>>(
        supabase
          .from('organizer_requests')
          .select('id')
          .eq('user_id', user.id)
          .eq('status', 'pending')
          .limit(1)
      );
      if (!cancelled) setPending((data?.length ?? 0) > 0);
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);

  return (
    <div className="mx-auto max-w-3xl space-y-5 px-4 py-16 text-center">
      <span className="inline-block rounded-full border border-indigo-400/40 bg-indigo-500/10 px-3 py-1 text-xs font-semibold text-indigo-300">
        Panel de organizador
      </span>
      <h1 className="text-2xl font-bold text-white md:text-3xl">
        Todavía no tenés permisos de Organizador
      </h1>

      {pending === null ? (
        <p className="text-sm text-slate-400">Cargando…</p>
      ) : pending ? (
        <div className="space-y-3">
          <span className="inline-flex items-center rounded-full border border-amber-400/50 bg-amber-500/10 px-3 py-1 text-xs font-bold text-amber-300">
            SOLICITUD PENDIENTE
          </span>
          <p className="text-slate-300">Tu solicitud está pendiente de aprobación.</p>
        </div>
      ) : (
        <p className="mx-auto max-w-md text-slate-300">
          Tu cuenta está registrada como asistente. Para crear y gestionar eventos, solicitá el
          alta desde Mis Entradas.
        </p>
      )}

      <Link
        to="/mis-entradas"
        className="inline-block rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-6 py-3 font-semibold text-white transition-colors hover:from-indigo-600 hover:to-cyan-600"
      >
        Ir a Mis Entradas para solicitarlo
      </Link>
    </div>
  );
}