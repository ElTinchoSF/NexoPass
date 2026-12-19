-- ============================================================================
-- 0006_fix_is_admin_after_role_rename.sql
-- Hallazgo del smoke test real (S12 FAIL + probe directo de rpc/is_admin):
--   ERROR: column "role" does not exist (42703)
--
-- Causa: ALTER TABLE RENAME COLUMN actualiza vistas/políticas/índices (árboles
-- guardados), pero NO reescribe el TEXTO de los cuerpos de las funciones.
-- 0003 renombró profiles.role -> global_role y desde entonces is_admin() (y
-- can_manage_event/can_operate_gate que la llaman) fallaban al parsearse:
-- todo RLS administrativo (paneles, escáner, políticas de eventos) estaba
-- roto en cuanto existía al menos una fila en profiles. Se reemplaza la
-- función con el nombre de columna vigente (misma semántica, mismo OID,
-- todas las políticas que la invocan siguen apuntando bien).
-- ============================================================================

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and global_role = 'admin'
  );
$$;