import { useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { Menu, X, LogOut } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';

const ROLE_LABEL: Record<string, string> = {
  admin: 'Administrador',
  organizer: 'Organizador',
  attendee: 'Asistente',
};

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
    isActive
      ? 'bg-indigo-500/20 text-cyan-300'
      : 'text-slate-300 hover:text-white hover:bg-slate-800'
  }`;

/**
 * Barra de navegación visible en toda la app: marca NexoPass, accesos
 * directos (Eventos, Mis Entradas, Soy Organizador, Admin solo para
 * globalRole === 'admin') y estado de sesión (Google / email+rol / cerrar).
 * Paleta oscura pizarra con acentos índigo y cian.
 */
export default function Navbar() {
  const { user, globalRole, signInWithGoogle, signOut } = useAuth();
  const [open, setOpen] = useState(false);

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
        <span className="block text-xs font-medium text-slate-200 max-w-[180px] truncate">
          {user.email}
        </span>
        {globalRole && (
          <span className="block text-[11px] text-cyan-300/80">{ROLE_LABEL[globalRole] ?? globalRole}</span>
        )}
      </span>
      <button
        type="button"
        onClick={() => signOut()}
        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors"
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
        className="rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-3 py-1.5 text-xs font-semibold text-white hover:from-indigo-600 hover:to-cyan-600 transition-colors"
      >
        Entrar con Google
      </button>
      <Link
        to="/login"
        className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors"
      >
        Crear cuenta / Iniciar sesión
      </Link>
    </div>
  );

  return (
    <nav className="sticky top-0 z-40 bg-slate-950/95 backdrop-blur border-b border-slate-800">
      <div className="max-w-6xl mx-auto px-4 h-14 flex items-center justify-between gap-4">
        <Link to="/" className="flex items-center gap-2 font-bold text-lg shrink-0">
          <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-gradient-to-br from-indigo-500 to-cyan-400 text-white text-sm font-black">
            N
          </span>
          <span className="bg-gradient-to-r from-indigo-400 to-cyan-300 bg-clip-text text-transparent">
            NexoPass
          </span>
        </Link>

        <div className="hidden md:flex items-center gap-1">{navItems}</div>
        <div className="hidden md:flex">{authArea}</div>

        <button
          type="button"
          className="md:hidden p-2 rounded-lg text-slate-200 hover:bg-slate-800"
          onClick={() => setOpen((v) => !v)}
          aria-label={open ? 'Cerrar menú' : 'Abrir menú'}
        >
          {open ? <X size={22} /> : <Menu size={22} />}
        </button>
      </div>

      {open && (
        <div className="md:hidden border-t border-slate-800 bg-slate-950 px-4 py-3 space-y-1">
          <div className="flex flex-col gap-1">{navItems}</div>
          <div className="pt-3 border-t border-slate-800">{authArea}</div>
        </div>
      )}
    </nav>
  );
}