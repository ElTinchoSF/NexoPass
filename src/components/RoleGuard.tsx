import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import type { Database } from '../types/database';

type UserGlobalRole = Database['public']['Tables']['profiles']['Row']['global_role'];

interface RoleGuardProps {
  allowedRoles: UserGlobalRole[];
  children: React.ReactNode;
  /** Qué mostrar si hay sesión pero no el rol (default: redirect a /). */
  deniedElement?: React.ReactNode;
}

export function RoleGuard({ allowedRoles, children, deniedElement }: RoleGuardProps) {
  const { user, globalRole, loading } = useAuth();
  const location = useLocation();

  // Cargando la sesión: estado visible en vez de pantalla en blanco
  if (loading) {
    return <div className="py-16 text-center text-sm text-slate-400">Cargando…</div>;
  }

  // Sin sesión: a la pantalla de login conservando el destino (?from=…)
  if (user === null) {
    const from = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?from=${encodeURIComponent(from)}`} replace />;
  }

  if (!allowedRoles.includes(globalRole as UserGlobalRole)) {
    // Con sesión pero sin el rol: si la ruta define una vista explicativa se
    // muestra (los children siguen bloqueados); si no, redirect a /.
    if (deniedElement) return <>{deniedElement}</>;
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
}
