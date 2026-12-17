import { Navigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import type { Database } from '../types/database';

type UserGlobalRole = Database['public']['Tables']['profiles']['Row']['global_role'];

interface RoleGuardProps {
  allowedRoles: UserGlobalRole[];
  children: React.ReactNode;
}

export function RoleGuard({ allowedRoles, children }: RoleGuardProps) {
  const { user, globalRole, loading } = useAuth();

  if (loading || user === null) {
    return null;
  }

  if (!allowedRoles.includes(globalRole as UserGlobalRole)) {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
}
