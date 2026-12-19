-- ============================================================================
-- 0005_align_orders_tickets_trigger.sql
-- Hallazgos del smoke test real contra NexoPass (S05 FAIL + FX1 FAIL):
--
--   1. handle_new_user (LANGUAGE plpgsql) guarda el TEXTO de su cuerpo: el
--      rename role -> global_role de 0003 NO lo actualizó (a diferencia de
--      is_admin, LANGUAGE sql, que usa árboles y se actualizó solo). Resultado:
--      todo alta de usuario de auth (Google o fixture) fallaba con
--      "Database error creating new user". Se reemplaza la función con
--      global_role (mismo cuerpo, mismo trigger, sin tocar 0001).
--
--   2. Drift database.ts vs 0001: recover-tickets/OrganizerDashboard leen
--      orders.show_status_to_attendee (0001: is_status_public) y
--      tickets.holder_full_name (0001: holder_name) → 42703 / HTTP 500.
--      Se renombran las columnas (idempotente, solo si existen y el nuevo
--      nombre no existe). Nada las referencia en 0001 (políticas/índices usan
--      otras columnas), por lo que el rename es seguro.
--
--     Nota: create-preference escribe el campo con el nombre nuevo; se
--     actualiza la Edge Function en el mismo commit.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Trigger de alta de usuarios: versión con global_role
-- ----------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, global_role)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name'),
    'attendee'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. orders: is_status_public -> show_status_to_attendee (contrato database.ts)
-- ----------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'orders' and column_name = 'is_status_public'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'orders' and column_name = 'show_status_to_attendee'
  ) then
    alter table public.orders rename column is_status_public to show_status_to_attendee;
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 3. tickets: holder_name -> holder_full_name (contrato database.ts)
-- ----------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'tickets' and column_name = 'holder_name'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'tickets' and column_name = 'holder_full_name'
  ) then
    alter table public.tickets rename column holder_name to holder_full_name;
  end if;
end $$;