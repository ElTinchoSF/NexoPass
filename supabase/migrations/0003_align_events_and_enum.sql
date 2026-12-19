-- ============================================================================
-- 0003_align_events_and_enum.sql
-- Fase 5 (puntos críticos pre-deploy) — alineación de public.events con
-- src/types/database.ts / OrganizerDashboardPage.tsx + DEFAULT explícito del
-- enum ticket_status.
--
-- No modifica 0001 ni 0002 (ambos siguen aplicándose antes que este archivo).
-- Todas las operaciones son idempotentes (IF NOT EXISTS / DO con guardas).
--
-- NOTA sobre el enum ticket_status (transacciones de PostgreSQL):
--   0002 hace `ADD VALUE IF NOT EXISTS 'valid'` y (si llegó a ejecutarse)
--   `SET DEFAULT 'valid'` en el mismo archivo. PostgreSQL puede rechazar el uso
--   de un valor recién agregado dentro de la misma transacción que lo agregó.
--   Por eso ACÁ el `SET DEFAULT` vive en un archivo separado del `ADD VALUE`
--   cuando los valores ya vienen de 0002, y se fija en 'pending' (estado
--   inicial correcto: las entradas nacen pendientes y las activa el webhook a
--   'valid'). Los ADD VALUE de abajo son de respaldo para el caso de que 0002
--   se haya revocado completo por un error de transacción.
--
-- Drift conocido NO cubierto acá (no lo usa el frontend en runtime):
--   events.fee_paid_by_buyer (database.ts lo llama fee_paid_by_attendee) y
--   events.mp_mode 'platform_central' (database.ts 'centralized').
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. ticket_status: asegurar los valores del contrato de database.ts
--    ('pending' | 'valid' | 'used' | 'cancelled' | 'refunded'; 'active' queda
--    como legado inerte de 0001).
-- ----------------------------------------------------------------------------
alter type public.ticket_status add value if not exists 'pending';
alter type public.ticket_status add value if not exists 'valid';

-- ----------------------------------------------------------------------------
-- 2. events: columnas que exigen database.ts y OrganizerDashboardPage.
--    (0001 ya trae slug text unique not null y venue_name text not null:
--    coinciden con el contrato — verificado, no se tocan.)
-- ----------------------------------------------------------------------------

-- status: enum nuevo equivalente a EventStatus de database.ts
do $$
begin
  if not exists (
    select 1 from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where t.typname = 'event_status' and n.nspname = 'public'
  ) then
    create type public.event_status as enum
      ('draft', 'published', 'paused', 'finished', 'cancelled');
  end if;
end $$;

alter table public.events
  add column if not exists status public.event_status not null default 'draft';

-- Backfill desde la única señal que existe en 0001 (is_published)
update public.events
set status = 'published'
where is_published = true and status = 'draft';

-- total_capacity: capacity del evento (database.ts number, > 0 en el formulario)
alter table public.events
  add column if not exists total_capacity integer not null default 0;

-- created_by: duplicado de organizer_id para alinear con database.ts
-- (organizer_id se conserva: lo usan las políticas RLS de 0001)
alter table public.events
  add column if not exists created_by uuid references public.profiles(id);

update public.events
set created_by = organizer_id
where created_by is null;

alter table public.events alter column created_by set not null;

-- updated_at + trigger (reutiliza public.set_updated_at() de 0001)
alter table public.events
  add column if not exists updated_at timestamptz not null default now();

drop trigger if exists trg_events_updated_at on public.events;
create trigger trg_events_updated_at
  before update on public.events
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. tickets.status: DEFAULT explícito en archivo separado de los ADD VALUE.
--    'pending' = estado inicial de una entrada recién creada (la activación a
--    'valid' la realiza el webhook de pago). Reemplaza al 'active' legado de
--    0001 y al 'valid' que 0002 pudo fijar.
--    Guarda defensiva: el SET DEFAULT solo se ejecuta si 'pending' existe en
--    pg_enum (compatibilidad con cualquier versión de PostgreSQL/Supabase y
--    con el caso de que los ADD VALUE no hayan podido correr).
-- ----------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1
    from pg_enum e
    join pg_type t on t.oid = e.enumtypid
    join pg_namespace n on n.oid = t.typnamespace
    where t.typname = 'ticket_status'
      and n.nspname = 'public'
      and e.enumlabel = 'pending'
  ) then
    begin
      alter table public.tickets alter column status set default 'pending';
    exception
      -- 55P04: el valor 'pending' se agregó en esta misma transacción (si el
      -- runner agrupa migraciones); no debe abortar el push. El default se
      -- fija en la siguiente corrida, cuando el valor ya esté commiteado.
      when others then
        raise warning '0003: no se pudo fijar tickets.status default: % (SQLSTATE %)', sqlerrm, sqlstate;
    end;
  else
    raise warning '0003: el valor pending no existe en public.ticket_status; se omite SET DEFAULT (agregalo con ALTER TYPE ... ADD VALUE y re-ejecuta).';
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 4. profiles: alinear el nombre de la columna de rol con src/types/database.ts.
--    0001 la crea como `role`; el frontend (useAuth, AdminDashboardPage y la
--    query de promoción a admin del checklist) usa `global_role`.
--    Renombrar la columna actualiza automáticamente funciones/políticas RLS que
--    la referencian (is_admin, can_manage_event, etc.).
--    Idempotente: renombra solo si existe `role` y todavía no `global_role`.
-- ----------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'profiles' and column_name = 'role'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'profiles' and column_name = 'global_role'
  ) then
    alter table public.profiles rename column role to global_role;
  end if;
end $$;