-- ============================================================================
-- 0007_align_tickets_status_visibility.sql
-- Hallazgo: el alta de invitados y el cambio de estado del panel de organizador
-- escriben tickets.show_status_to_attendee (contrato src/types/database.ts),
-- pero 0001 crea tickets.is_status_public y 0005 solo renombró la columna de
-- ORDERS → todo INSERT/UPDATE de tickets con ese campo fallaba con 42703
-- ("column show_status_to_attendee does not exist") y el panel mostraba el
-- mensaje genérico "No se pudo dar de alta el invitado."
--
-- Política RLS de tickets (0001) no referencia is_status_public, por lo que el
-- rename es seguro. Idempotente (DO con guarda), no toca 0001-0006.
-- ============================================================================

do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'tickets'
      and column_name = 'is_status_public'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'tickets'
      and column_name = 'show_status_to_attendee'
  ) then
    alter table public.tickets rename column is_status_public to show_status_to_attendee;
  end if;
end $$;