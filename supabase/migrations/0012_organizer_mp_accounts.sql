-- =============================================================================
-- 0012 — Estructura preparada para Mercado Pago Split (cuentas MP de organizadores)
--
-- Spec: odd/tasks/comercial-fees-settlement.md, T11, S3.3
--
-- Por qué: S3.3 pide dejar PREPARADA la estructura para que, cuando un
-- organizador conecte su cuenta de Mercado Pago vía OAuth (futuro), el
-- checkout se cree con SU access_token y se envíe `marketplace_fee` con el
-- fee de NexoPass. Hoy ningún organizador tiene cuenta conectada: la tabla
-- queda vacía y create-preference sigue usando MP_ACCESS_TOKEN como siempre.
--
-- Seguridad: `access_token` es un SECRETO (token OAuth de la cuenta de
-- Mercado Pago del organizador). La tabla es una tabla de credenciales:
-- RLS activo, ÚNICA policy SELECT para is_admin(), y CERO policies de
-- INSERT/UPDATE/DELETE — las filas solo se escriben con service role (futuro
-- Edge Function de OAuth). Desde el browser es ilegible e inmutable.
--
-- Idempotente: create table if not exists + drop policy if exists /
-- create policy. Re-correr el archivo es seguro.
-- =============================================================================

create table if not exists public.organizer_mp_accounts (
  id uuid primary key default gen_random_uuid(),
  organizer_id uuid not null unique references public.profiles(id) on delete cascade,
  mp_user_id text,
  access_token text not null,
  connected boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.organizer_mp_accounts is
  'Estructura preparada para Mercado Pago Split (S3.3): cuenta de Mercado Pago del organizador conectada vía OAuth. access_token es un SECRETO que nunca se expone a clientes; las filas se escriben solo con service role / futuro Edge Function de OAuth.';
comment on column public.organizer_mp_accounts.access_token is
  'Access token OAuth de la cuenta de Mercado Pago del organizador. Secreto: lectura solo is_admin(), escritura solo service role.';
comment on column public.organizer_mp_accounts.connected is
  'true = cuenta conectada y activa para MP Split. create-preference solo usa filas con connected = true.';
comment on column public.organizer_mp_accounts.mp_user_id is
  'user_id de Mercado Pago del organizador (informativo, resultado del flujo OAuth futuro).';

alter table public.organizer_mp_accounts enable row level security;

-- Única policy de la tabla: SELECT solo para admin. Sin policies de
-- INSERT/UPDATE/DELETE => RLS deniega toda escritura desde clientes (anon y
-- authenticated); el service role, que bypasea RLS, escribe las filas.
drop policy if exists organizer_mp_accounts_select_admin on public.organizer_mp_accounts;
create policy organizer_mp_accounts_select_admin
  on public.organizer_mp_accounts for select
  using (public.is_admin());

-- Defensa en profundidad además de RLS: ni anon ni authenticated pueden
-- escribir la credencial aunque una policy futura se agregue por error.
revoke insert, update, delete on public.organizer_mp_accounts from anon, authenticated;
