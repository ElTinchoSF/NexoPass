-- ============================================================================
-- 0001_initial_schema.sql
-- Suite de Venta de Entradas, Control de Acceso y Módulo Opcional Buffet/Cantina
-- ============================================================================

create extension if not exists "pgcrypto";

-- ----------------------------------------------------------------------------
-- 1. ENUMS DE DOMINIO
-- ----------------------------------------------------------------------------
create type public.app_role as enum ('admin', 'organizer', 'attendee');
create type public.event_staff_role as enum ('co_organizer', 'collaborator', 'bar_staff');
create type public.ticket_category as enum ('paid', 'guest', 'special_guest');
create type public.payment_status as enum ('pending', 'paid', 'expired', 'cancelled', 'refunded');
create type public.ticket_status as enum ('active', 'used', 'cancelled', 'refunded');
create type public.mp_collection_mode as enum ('platform_central', 'organizer_oauth');
create type public.discount_type as enum ('percentage', 'fixed_amount');
create type public.buffet_order_status as enum ('pending', 'paid', 'partially_delivered', 'delivered', 'cancelled');

-- ----------------------------------------------------------------------------
-- 2. TABLAS PRINCIPALES (MVP + PREPARACIÓN v1.1 Y v2)
-- ----------------------------------------------------------------------------

-- Perfiles de usuario (1:1 con auth.users)
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text,
  role public.app_role not null default 'attendee',
  mp_user_id text,
  mp_access_token_encrypted text,
  mp_refresh_token_encrypted text,
  mp_connected_at timestamptz,
  created_at timestamptz not null default now()
);

-- Eventos
create table public.events (
  id uuid primary key default gen_random_uuid(),
  organizer_id uuid not null references public.profiles(id),
  title text not null,
  slug text unique not null,
  description text,
  venue_name text not null,
  venue_address text,
  starts_at timestamptz not null,
  ends_at timestamptz,
  is_published boolean not null default false,
  show_cancelled_to_attendees boolean not null default false,
  mp_mode public.mp_collection_mode not null default 'platform_central',
  service_fee_percent numeric(5,2) not null default 0 check (service_fee_percent >= 0),
  fee_paid_by_buyer boolean not null default true,
  has_buffet_module boolean not null default false,
  created_at timestamptz not null default now()
);

create index idx_events_organizer on public.events(organizer_id);
create index idx_events_published_starts on public.events(is_published, starts_at);

-- Equipo operativo por evento
create table public.event_staff (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  staff_role public.event_staff_role not null,
  created_at timestamptz not null default now(),
  unique(event_id, user_id)
);

create index idx_event_staff_user on public.event_staff(user_id);

-- Tandas / Precios escalonados
create table public.ticket_tiers (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null,
  price numeric(10,2) not null check (price >= 0),
  quota integer not null check (quota > 0),
  sold_count integer not null default 0 check (sold_count >= 0),
  reserved_count integer not null default 0 check (reserved_count >= 0),
  starts_at timestamptz,
  ends_at timestamptz,
  is_active boolean not null default true,
  sort_order integer not null default 0,
  check (sold_count + reserved_count <= quota)
);

create index idx_ticket_tiers_event on public.ticket_tiers(event_id, sort_order);

-- Promotores / Escuelas / RRPP (v1.1)
create table public.promoters (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null,
  referral_code text not null,
  commission_percent numeric(5,2) not null default 0 check (commission_percent >= 0),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique(event_id, referral_code)
);

-- Códigos promocionales (v1.1)
create table public.promo_codes (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  promoter_id uuid references public.promoters(id) on delete set null,
  code text not null,
  discount_type public.discount_type not null default 'percentage',
  discount_value numeric(10,2) not null check (discount_value >= 0),
  max_uses integer check (max_uses is null or max_uses > 0),
  used_count integer not null default 0 check (used_count >= 0),
  expires_at timestamptz,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique(event_id, code)
);

-- Órdenes de compra
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  user_id uuid references public.profiles(id) on delete set null,
  promoter_id uuid references public.promoters(id) on delete set null,
  promo_code_id uuid references public.promo_codes(id) on delete set null,
  access_token uuid not null default gen_random_uuid(),
  buyer_name text not null,
  buyer_dni text not null,
  buyer_email text not null,
  subtotal_amount numeric(10,2) not null check (subtotal_amount >= 0),
  discount_amount numeric(10,2) not null default 0 check (discount_amount >= 0),
  service_fee_amount numeric(10,2) not null default 0 check (service_fee_amount >= 0),
  total_amount numeric(10,2) not null check (total_amount >= 0),
  status public.payment_status not null default 'pending',
  expires_at timestamptz,
  is_status_public boolean not null default false,
  mp_preference_id text,
  mp_payment_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index idx_orders_event_status on public.orders(event_id, status);
create index idx_orders_recover on public.orders(lower(buyer_email), buyer_dni);
create index idx_orders_expires_pending on public.orders(expires_at) where status = 'pending';

-- Entradas individuales (1 fila = 1 asistente = 1 QR)
create table public.tickets (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references public.orders(id) on delete set null,
  event_id uuid not null references public.events(id) on delete cascade,
  tier_id uuid references public.ticket_tiers(id),
  promoter_id uuid references public.promoters(id) on delete set null,
  category public.ticket_category not null default 'paid',
  holder_name text not null,
  qr_token text unique not null,
  status public.ticket_status not null default 'active',
  is_status_public boolean not null default false,
  valid_until timestamptz,
  used_at timestamptz,
  used_by uuid references public.profiles(id),
  perks jsonb not null default '{"free_drinks_total": 0, "free_drinks_redeemed": 0, "drink_details": null}'::jsonb,
  has_cache boolean not null default false,
  cache_details text,
  internal_notes text,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index idx_tickets_event_status on public.tickets(event_id, status);
create index idx_tickets_order on public.tickets(order_id);

-- Auditoría de escaneos, canjes y ediciones
create table public.ticket_audit_logs (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets(id) on delete cascade,
  event_id uuid not null references public.events(id) on delete cascade,
  actor_id uuid references public.profiles(id),
  action text not null,
  previous_value text,
  new_value text,
  device_timestamp timestamptz,
  created_at timestamptz not null default now()
);

create index idx_audit_logs_event on public.ticket_audit_logs(event_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 3. TRIGGERS DE PERFIL Y TIMESTAMPS
-- ----------------------------------------------------------------------------

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, role)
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

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger trg_orders_updated_at
  before update on public.orders
  for each row execute function public.set_updated_at();

create trigger trg_tickets_updated_at
  before update on public.tickets
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 4. FUNCIONES HELPER DE PERMISOS (PARA RLS)
-- ----------------------------------------------------------------------------

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin'
  );
$$;

create or replace function public.can_manage_event(p_event_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_admin()
  or exists (
    select 1 from public.events
    where id = p_event_id and organizer_id = auth.uid()
  )
  or exists (
    select 1 from public.event_staff
    where event_id = p_event_id
      and user_id = auth.uid()
      and staff_role = 'co_organizer'
  );
$$;

create or replace function public.can_operate_gate(p_event_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.can_manage_event(p_event_id)
  or exists (
    select 1 from public.event_staff
    where event_id = p_event_id
      and user_id = auth.uid()
      and staff_role = 'collaborator'
  );
$$;

-- ----------------------------------------------------------------------------
-- 5. FUNCIONES ATÓMICAS DE RESERVA TTL Y LIBERACIÓN DE STOCK
-- ----------------------------------------------------------------------------

-- Libera órdenes pendientes expiradas y devuelve el cupo reservado a sus tandas
create or replace function public.release_expired_orders(p_event_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_released_orders integer := 0;
begin
  with expired as (
    update public.orders
    set status = 'expired', updated_at = now()
    where status = 'pending'
      and expires_at is not null
      and expires_at < now()
      and (p_event_id is null or event_id = p_event_id)
    returning id
  ),
  tier_counts as (
    select t.tier_id, count(*)::integer as qty
    from public.tickets t
    join expired e on e.id = t.order_id
    where t.tier_id is not null
    group by t.tier_id
  ),
  updated_tiers as (
    update public.ticket_tiers tt
    set reserved_count = greatest(0, tt.reserved_count - tc.qty)
    from tier_counts tc
    where tt.id = tc.tier_id
    returning tt.id
  )
  select count(*)::integer into v_released_orders from expired;

  -- Cancelar internamente tickets no abonados de órdenes expiradas
  update public.tickets
  set status = 'cancelled', is_status_public = false
  where order_id in (
    select id from public.orders
    where status = 'expired'
      and (p_event_id is null or event_id = p_event_id)
  )
  and status = 'active';

  return v_released_orders;
end;
$$;

-- Reserva atómicamente cupo en una tanda (bloqueando fila con FOR UPDATE)
create or replace function public.reserve_tier_quota(p_tier_id uuid, p_quantity integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_available integer;
  v_is_active boolean;
begin
  if p_quantity <= 0 then
    return false;
  end if;

  select (quota - sold_count - reserved_count), is_active
  into v_available, v_is_active
  from public.ticket_tiers
  where id = p_tier_id
  for update;

  if not found or not v_is_active or v_available < p_quantity then
    return false;
  end if;

  update public.ticket_tiers
  set reserved_count = reserved_count + p_quantity
  where id = p_tier_id;

  return true;
end;
$$;

-- ----------------------------------------------------------------------------
-- 6. ROW LEVEL SECURITY (RLS)
-- ----------------------------------------------------------------------------

alter table public.profiles enable row level security;
alter table public.events enable row level security;
alter table public.event_staff enable row level security;
alter table public.ticket_tiers enable row level security;
alter table public.promoters enable row level security;
alter table public.promo_codes enable row level security;
alter table public.orders enable row level security;
alter table public.tickets enable row level security;
alter table public.ticket_audit_logs enable row level security;

-- PROFILES
create policy "profiles_select_own_or_admin"
  on public.profiles for select
  using (id = auth.uid() or public.is_admin());

create policy "profiles_update_own_or_admin"
  on public.profiles for update
  using (id = auth.uid() or public.is_admin())
  with check (
    public.is_admin()
    or (id = auth.uid() and role = (select role from public.profiles where id = auth.uid()))
  );

-- EVENTS
create policy "events_select_public_or_team"
  on public.events for select
  using (
    is_published = true
    or public.can_operate_gate(id)
    or exists (
      select 1 from public.event_staff
      where event_id = events.id and user_id = auth.uid()
    )
  );

create policy "events_insert_organizer_or_admin"
  on public.events for insert
  with check (
    public.is_admin()
    or (
      organizer_id = auth.uid()
      and exists (select 1 from public.profiles where id = auth.uid() and role in ('organizer', 'admin'))
    )
  );

create policy "events_update_managers"
  on public.events for update
  using (public.can_manage_event(id));

create policy "events_delete_owner_or_admin"
  on public.events for delete
  using (public.is_admin() or organizer_id = auth.uid());

-- EVENT_STAFF
create policy "event_staff_select_team"
  on public.event_staff for select
  using (user_id = auth.uid() or public.can_manage_event(event_id));

create policy "event_staff_manage_managers"
  on public.event_staff for all
  using (public.can_manage_event(event_id))
  with check (public.can_manage_event(event_id));

-- TICKET_TIERS
create policy "ticket_tiers_select_public_or_team"
  on public.ticket_tiers for select
  using (
    exists (
      select 1 from public.events e
      where e.id = ticket_tiers.event_id
        and (e.is_published = true or public.can_operate_gate(e.id))
    )
  );

create policy "ticket_tiers_manage_managers"
  on public.ticket_tiers for all
  using (public.can_manage_event(event_id))
  with check (public.can_manage_event(event_id));

-- PROMOTERS & PROMO_CODES (v1.1)
create policy "promoters_manage_managers"
  on public.promoters for all
  using (public.can_manage_event(event_id))
  with check (public.can_manage_event(event_id));

create policy "promo_codes_manage_managers"
  on public.promo_codes for all
  using (public.can_manage_event(event_id))
  with check (public.can_manage_event(event_id));

-- ORDERS
create policy "orders_select_own_or_managers"
  on public.orders for select
  using (
    user_id = auth.uid()
    or public.can_manage_event(event_id)
  );

create policy "orders_update_managers"
  on public.orders for update
  using (public.can_manage_event(event_id));

-- TICKETS
create policy "tickets_select_own_or_gate_team"
  on public.tickets for select
  using (
    public.can_operate_gate(event_id)
    or exists (
      select 1 from public.orders o
      where o.id = tickets.order_id and o.user_id = auth.uid()
    )
  );

create policy "tickets_insert_managers"
  on public.tickets for insert
  with check (public.can_manage_event(event_id));

create policy "tickets_update_gate_team"
  on public.tickets for update
  using (public.can_operate_gate(event_id));

-- TICKET_AUDIT_LOGS
create policy "audit_logs_select_managers"
  on public.ticket_audit_logs for select
  using (public.can_manage_event(event_id));

create policy "audit_logs_insert_gate_team"
  on public.ticket_audit_logs for insert
  with check (public.can_operate_gate(event_id));