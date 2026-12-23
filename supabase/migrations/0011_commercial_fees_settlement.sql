-- =============================================================================
-- 0011 — Paquete comercial: fees configurables, invitados, evento sponsor,
--         venta en puerta y liquidación
--
-- Spec: odd/tasks/comercial-fees-settlement.md, T1, S2
--
-- Verificado contra el esquema REMOTO antes de escribir esto:
--   * public.events  NO tenia ninguno de los 6 campos nuevos.
--   * public.orders  YA tenia subtotal_amount y total_amount (numeric NOT NULL);
--                     faltaban payment_method, mp_fee_amount, platform_fee_amount.
--   * public.tickets faltaba platform_fee_amount.
--   * public.tickets.category (enum ticket_category) ya distingue
--     'guest' de 'special_guest': la etiqueta clara se resuelve en la UI (T9).
--
-- Idempotente: ADD COLUMN IF NOT EXISTS + guardas DO para las CHECK.
-- No rompe create-preference ni mp-webhook: todas las columnas nuevas llevan
-- DEFAULT, asi que las filas existentes no violan NOT NULL y las functions que
-- no las mencionan siguen insertando igual.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- public.events
-- ---------------------------------------------------------------------------
alter table public.events
  add column if not exists fee_payer text not null default 'buyer';

alter table public.events
  add column if not exists platform_fee_percent numeric(5,2) not null default 4.00;

alter table public.events
  add column if not exists guest_fee_percent numeric(5,2) not null default 3.00;

alter table public.events
  add column if not exists guest_fee_min numeric(10,2) not null default 300.00;

alter table public.events
  add column if not exists is_sponsored boolean not null default false;

alter table public.events
  add column if not exists settlement_status text not null default 'pending';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'events_fee_payer_check'
      and conrelid = 'public.events'::regclass
  ) then
    alter table public.events
      add constraint events_fee_payer_check
      check (fee_payer in ('buyer', 'organizer', 'split'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'events_settlement_status_check'
      and conrelid = 'public.events'::regclass
  ) then
    alter table public.events
      add constraint events_settlement_status_check
      check (settlement_status in ('pending', 'paid', 'waived'));
  end if;
end $$;

-- `is_sponsored` solo lo puede cambiar un admin (S2). La policy de UPDATE de
-- events es can_manage_event(id), que deja entrar a organizer/co_organizer/
-- collaborator; este trigger cierra esa puerta para ESTA columna.
--
-- Se permite cuando auth.uid() es null (service role, migraciones, seeds) para
-- no romper el flujo actual de Edge Functions y scripts.
create or replace function public.enforce_admin_only_sponsored()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if new.is_sponsored is distinct from old.is_sponsored
     and auth.uid() is not null
     and not public.is_admin() then
    raise exception 'Solo un administrador puede cambiar el flag de Evento Sponsor NexoPass'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_events_sponsored_admin_only on public.events;
create trigger trg_events_sponsored_admin_only
  before update on public.events
  for each row
  execute function public.enforce_admin_only_sponsored();

-- ---------------------------------------------------------------------------
-- public.orders
-- ---------------------------------------------------------------------------
alter table public.orders
  add column if not exists payment_method text not null default 'mercadopago';

-- Congelado del desglose (S2). subtotal_amount y total_amount ya existen desde
-- 0001, el IF NOT EXISTS los deja intactos.
alter table public.orders
  add column if not exists subtotal_amount numeric(10,2);

alter table public.orders
  add column if not exists mp_fee_amount numeric(10,2) not null default 0;

alter table public.orders
  add column if not exists platform_fee_amount numeric(10,2) not null default 0;

alter table public.orders
  add column if not exists total_amount numeric(10,2);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'orders_payment_method_check'
      and conrelid = 'public.orders'::regclass
  ) then
    alter table public.orders
      add constraint orders_payment_method_check
      check (payment_method in ('mercadopago', 'cash', 'door_transfer'));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- public.tickets
-- ---------------------------------------------------------------------------
alter table public.tickets
  add column if not exists platform_fee_amount numeric(10,2) not null default 0;

comment on column public.events.fee_payer is
  'Quien asume el fee en ventas pagas: buyer (gross-up), organizer (sale del neto) o split.';
comment on column public.events.is_sponsored is
  'Evento Sponsor NexoPass: platform_fee y guest_fee quedan en $0. Solo editable por admin.';
comment on column public.orders.payment_method is
  'mercadopago = checkout online; cash / door_transfer = venta en puerta.';
comment on column public.tickets.platform_fee_amount is
  'Cargo de plataforma congelado al emitir el QR de un invitado/especial. $0 si el evento es sponsor.';
