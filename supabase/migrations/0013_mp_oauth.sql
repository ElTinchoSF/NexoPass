-- =============================================================================
-- 0013 — OAuth de Mercado Pago para Marketplace Split
--
-- Spec: flujo OAuth completo (mp-oauth-start / mp-oauth-callback / tarjeta en
-- /organizador).
--
-- Por qué: `organizer_mp_accounts` (0012) tiene UNICA policy de SELECT para
-- is_admin(), así que el organizador no puede leer su propia fila desde el
-- navegador — y aunque pudiera, la fila contiene `access_token`, que jamás
-- debe llegar al cliente. El estado de conexión se expone por RPC
-- SECURITY DEFINER que sólo devuelve `connected` y `mp_user_id`.
--
-- Igual que 0012, `refresh_token` / `token_expires_at` quedan preparados para
-- renovar tokens en el futuro; hoy nada los escribe.
--
-- Idempotente: ADD COLUMN IF NOT EXISTS + create or replace function.
-- =============================================================================

alter table public.organizer_mp_accounts
  add column if not exists refresh_token text;

alter table public.organizer_mp_accounts
  add column if not exists token_expires_at timestamptz;

comment on column public.organizer_mp_accounts.refresh_token is
  'Refresh token OAuth de Mercado Pago. Secreto: nunca se devuelve al cliente; solo lo escribe el callback con service role.';
comment on column public.organizer_mp_accounts.token_expires_at is
  'Vencimiento del access_token actual (preparado para renovacion futura).';

-- ---------------------------------------------------------------------------
-- Estado de conexión del organizador autenticado.
-- Devuelve 0 filas si no conectó nada nunca, 1 fila si tiene cuenta.
-- Nunca expone access_token ni refresh_token.
-- ---------------------------------------------------------------------------
create or replace function public.get_my_mp_connection()
returns table (connected boolean, mp_user_id text)
language sql
stable
security definer
set search_path to public
as $$
  select a.connected, a.mp_user_id
  from public.organizer_mp_accounts a
  where a.organizer_id = auth.uid();
$$;

comment on function public.get_my_mp_connection() is
  'Estado de conexion MP del usuario autenticado. Solo connected y mp_user_id: jamas access_token.';

-- ---------------------------------------------------------------------------
-- Desconectar: marca connected = false sin borrar la fila ni el token, para
-- poder reconectar sin repetir el alta. Devuelve true si había algo que desconectar.
-- ---------------------------------------------------------------------------
create or replace function public.disconnect_mp_account()
returns boolean
language plpgsql
security definer
set search_path to public
as $$
begin
  update public.organizer_mp_accounts
     set connected = false,
         updated_at = now()
   where organizer_id = auth.uid()
     and connected;
  return found;
end;
$$;

comment on function public.disconnect_mp_account() is
  'Desconecta la cuenta MP del usuario autenticado (connected = false). No borra la fila.';

-- ---------------------------------------------------------------------------
-- Privilegios explícitos: en este proyecto no todas las functions nuevas quedan
-- con EXECUTE por defecto para authenticated (confirm_order_payment, por
-- ejemplo, no lo tiene), así que se fija a mano. anon queda sin acceso.
-- ---------------------------------------------------------------------------
revoke execute on function public.get_my_mp_connection() from public, anon;
revoke execute on function public.disconnect_mp_account() from public, anon;

grant execute on function public.get_my_mp_connection() to authenticated, service_role;
grant execute on function public.disconnect_mp_account() to authenticated, service_role;
