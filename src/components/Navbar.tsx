import { useState, useEffect } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { Menu, X, LogOut, User } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { supabase } from '../lib/supabase';
import { withRowType } from '../lib/query-result';

const ROLE_LABEL: Record<string, string> = {
  admin: 'Administrador',
  organizer: 'Organizador',
  attendee: 'Asistente',
};

/** Ícono "G" de Google (4 colores) para el botón de sesión. */
function GoogleGIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" className="shrink-0">
      <path
        fill="#4285F4"
        d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v2.99h3.86c2.26-2.09 3.58-5.17 3.58-8.81z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-2.99c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.28v3.09C3.25 21.3 7.31 24 12 24z"
      />
      <path
        fill="#FBBC05"
        d="M5.27 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.91H1.28C.47 8.54 0 10.22 0 12s.47 3.46 1.28 5.09l3.99-3.09z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.43-3.43C17.95 1.19 15.24 0 12 0 7.31 0 3.25 2.7 1.28 6.91l3.99 3.09C6.22 6.86 8.87 4.75 12 4.75z"
      />
    </svg>
  );
}

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `px-3 py-2 text-sm font-medium transition-colors ${
    isActive ? 'text-indigo-400' : 'text-slate-300 hover:text-white'
  }`;

/**
 * Barra de navegación de NexoPass: marca con "N" en degradado, accesos
 * directos (Eventos, Mis Entradas, Soy Organizador, Admin solo para
 * globalRole === 'admin') y estado de sesión (Google / email+rol / cerrar,
 * o botones de acceso con avatar en modo invitado).
 */
export default function Navbar() {
  const { user, globalRole, signInWithGoogle, signOut } = useAuth();
  const [open, setOpen] = useState(false);
  // Link "Puerta": solo para quien tiene permiso de escaneo (admin/organizador
  // o fila en event_staff como co_organizer/collaborator)
  const [canOpenGate, setCanOpenGate] = useState(false);

  useEffect(() => {
    if (!user) {
      setCanOpenGate(false);
      return;
    }
    if (globalRole === 'admin' || globalRole === 'organizer') {
      setCanOpenGate(true);
      return;
    }
    let cancelled = false;
    (async () => {
      const { data } = await withRowType<Array<{ staff_role: string }>>(
        supabase.from('event_staff').select('staff_role').eq('user_id', user.id)
      );
      if (cancelled) return;
      setCanOpenGate(
        (data ?? []).some((r) => r.staff_role === 'co_organizer' || r.staff_role === 'collaborator')
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [user, globalRole]);

  const navItems = (
    <>
      <NavLink to="/" end className={linkClass} onClick={() => setOpen(false)}>
        Eventos
      </NavLink>
      <NavLink to="/mis-entradas" className={linkClass} onClick={() => setOpen(false)}>
        Mis Entradas
      </NavLink>
      <NavLink to="/organizador" className={linkClass} onClick={() => setOpen(false)}>
        Soy Organizador
      </NavLink>
      {canOpenGate && (
        <NavLink to="/puerta" className={linkClass} onClick={() => setOpen(false)}>
          Puerta
        </NavLink>
      )}
      {globalRole === 'admin' && (
        <NavLink to="/admin" className={linkClass} onClick={() => setOpen(false)}>
          Admin
        </NavLink>
      )}
    </>
  );

  const authArea = user ? (
    <div className="flex items-center gap-3">
      <span className="text-left leading-tight">
        <span className="block max-w-[180px] truncate text-xs font-medium text-slate-200">
          {user.email}
        </span>
        {globalRole && (
          <span className="block text-[11px] text-cyan-300/80">
            {ROLE_LABEL[globalRole] ?? globalRole}
          </span>
        )}
      </span>
      <button
        type="button"
        onClick={() => signOut()}
        className="inline-flex items-center gap-1.5 rounded-full border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800"
      >
        <LogOut size={14} />
        Cerrar sesión
      </button>
    </div>
  ) : (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={() => signInWithGoogle('/organizador')}
        className="inline-flex items-center gap-2 rounded-full border border-slate-700 bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800"
      >
        <GoogleGIcon />
        Entrar con Google
      </button>
      <Link
        to="/login"
        className="rounded-full border border-slate-700 bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800"
      >
        Crear cuenta / Iniciar sesión
      </Link>
      <Link
        to="/login"
        aria-label="Iniciar sesión"
        className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-full border border-slate-700 text-slate-300 transition-colors hover:bg-slate-800 md:inline-flex"
      >
        <User size={18} />
      </Link>
    </div>
  );

  return (
    <nav className="sticky top-0 z-40 border-b border-slate-800 bg-slate-950/95 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4">
        <Link to="/" className="flex shrink-0 items-center gap-2 text-lg font-bold">
          <img
            src={`${import.meta.env.BASE_URL}nexopass-icon.png`}
            alt="NexoPass"
            width={36}
            height={36}
            className="h-9 w-9"
          />
          <span className="text-white">NexoPass</span>
        </Link>

        <div className="hidden items-center gap-1 md:flex">{navItems}</div>
        <div className="hidden md:flex">{authArea}</div>

        <button
          type="button"
          className="rounded-lg p-2 text-slate-200 hover:bg-slate-800 md:hidden"
          onClick={() => setOpen((v) => !v)}
          aria-label={open ? 'Cerrar menú' : 'Abrir menú'}
        >
          {open ? <X size={22} /> : <Menu size={22} />}
        </button>
      </div>

      {open && (
        <div className="border-t border-slate-800 bg-slate-950 px-4 py-3 md:hidden">
          <div className="flex flex-col gap-1">{navItems}</div>
          <div className="mt-3 border-t border-slate-800 pt-3">{authArea}</div>
        </div>
      )}
    </nav>
  );
}