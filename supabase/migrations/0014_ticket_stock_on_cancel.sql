-- ============================================================================
-- 0014_ticket_stock_on_cancel.sql
--
-- Bug: cancelar o reembolsar una entrada desde el panel del organizador
-- (OrganizerDashboardPage.tsx -> saveTicketStatus, updateRow('tickets', {status, ...}))
-- NO devolvía el cupo a la tanda. Disponibilidad = quota - sold_count -
-- reserved_count (AGENTS.md regla 3, EventDetailPage.tsx:149), así que la
-- entrada cancelada seguía descontando cupo para siempre.
--
-- Causa raíz: ningún trigger ni función desconta `ticket_tiers.sold_count` /
-- `reserved_count` cuando `tickets.status` pasa a 'cancelled'/'refunded'. Los
-- únicos movimientos de contadores eran:
--   * reserve_tier_quota        (0001)  -> +reserved  al crear la orden
--   * confirm_order_payment     (0004)  -> reserved -> sold  + tickets pending -> valid
--   * release_expired_orders    (0001/0010) -> -reserved de órdenes vencidas
--
-- Transiciones de `tickets.status` (enum: active|used|cancelled|refunded|pending|valid)
--
--   old \ new   | pending           | valid                         | used | cancelled / refunded
--   ------------+-------------------+-------------------------------+------+--------------------
--   pending     | (n/a)             | confirm_order_payment (0004)  |  -   | ESTE trigger: -1 reserved
--   valid       | ESTE trigger      | (n/a)                         | puerta | ESTE trigger: -1 sold
--               | +1 reserved       |                               | (no mueve)
--   used        | (no mueve)        | (no mueve)                    | (n/a)| ESTE trigger: -1 sold
--   active*     | (no mueve)        | (no mueve)                    | (no) | ESTE trigger: -1 sold
--   cancelled / | (no mueve)        | ESTE trigger: +1 sold         | (no) | nada (ya está liberada)
--   refunded    |                   |                               |      |
--
--   * 'active' es un valor legado de 0001 que el código actual no escribe. Se
--     trata igual que 'valid' (era una entrada emitida): cancelarla libera cupo
--     vendido. Es imposible de probar en remoto porque ninguna fila lo tiene.
--
-- DUEÑOS (explícito, para no contar dos veces):
--   * ESTE trigger (after update of status on public.tickets):
--       libera cupo  : valid|used|active -> cancelled|refunded  (sold_count -1)
--                      pending          -> cancelled|refunded  (reserved_count -1)
--       restaura cupo : cancelled|refunded -> valid             (sold_count +1)
--                       cancelled|refunded -> pending           (reserved_count +1)
--   * confirm_order_payment (0004) es el ÚNICO dueño de pending -> valid. El
--     trigger NO hace nada en esa transición (ni el UPDATE de tickets que hace
--     esa RPC), porque la RPC ya movió reserved -> sold en su propio UPDATE.
--   * release_expired_orders (0010, reemplazada más abajo) es el ÚNICO dueño de
--     la liberación por vencimiento de órdenes pendientes. El UPDATE de tickets
--     que hace esa función corre con la bandera de sesión
--     `nexopass.skip_ticket_stock = 'on'`, así que el trigger no vuelve a
--     descontar la misma reserva (antes: lo descontaban el CTE y el trigger).
--   * valid -> used (GateScannerPage, sync-offline-scans, door-sale) y
--     used -> valid NO mueven contadores: la entrada ya está en sold_count.
--   * INSERT de tickets no se toca (la reserva la hace reserve_tier_quota).
--   * Entradas sin tanda (`tier_id is null`: invitados) y `tier_id` sin fila en
--     ticket_tiers: no se mueve nada.
--
-- Nota sobre `greatest(0, ...)`: solo impide contadores negativos. El trigger
-- restaura cupo con `+1`; si sold_count + reserved_count ya llegaba a `quota`
-- (contador ya inflado por un reintegro previo al fix, o cupo vendido a mano),
-- reactivar la entrada aborta con el error del CHECK de 0001 en vez de romper
-- el invariante congelado sold_count + reserved_count <= quota.
--
-- Permisos: tickets_update_gate_team (0001) deja UPDATE de tickets a
-- `collaborator`, pero ticket_tiers_manage_managers (0001) usa
-- can_manage_event(), que NO incluye collaborator. Por eso la función es
-- SECURITY DEFINER con `set search_path = public` (mismo patrón que
-- reserve_tier_quota, release_expired_orders y confirm_order_payment): el
-- colaborador puede cancelar y el cupo se libera igual. Las policies RLS de
-- ticket_tiers no se modifican.
--
-- Atomicidad: la función corre en la MISMA transacción que el UPDATE de la
-- entrada. Si el UPDATE de la tanda falla (p. ej. el CHECK al reactivar una
-- cancelada en una tanda sin cupo libre), la cancelación entera se revierte.
--
-- Idempotente: create or replace function + drop trigger if exists / create
-- trigger. Re-ejecutar el archivo no cambia nada. No toca filas existentes (no
-- hay backfill: si una tanda tiene cupo trabado por cancelaciones anteriores,
-- se corrige a mano, ver informe). No modifica 0001-0013.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Guarda interna que usa release_expired_orders (sección 3) para que el
--    trigger no libere dos veces la misma reserva. Solo cambia estado mientras
--    corre esa RPC (la bandera se apaga antes de que la RPC retorne).
-- ----------------------------------------------------------------------------
create or replace function public.ticket_stock_sync_enabled()
returns boolean
language sql
stable
set search_path = public
as $$
  select coalesce(current_setting('nexopass.skip_ticket_stock', true), '') <> 'on';
$$;

-- ----------------------------------------------------------------------------
-- 2. Trigger: cupo atómico por entrada cuando cambia tickets.status.
--    Solo corre si old.status IS DISTINCT FROM new.status (y el WHEN del
--    trigger filtra igual), así que repetir la cancelación de una entrada ya
--    cancelada no mueve nada.
-- ----------------------------------------------------------------------------
create or replace function public.sync_ticket_tier_stock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sold_delta integer := 0;
  v_reserved_delta integer := 0;
  v_tier_id uuid;
  v_rows integer := 0;
begin
  if old.status is not distinct from new.status then
    return null;
  end if;

  -- release_expired_orders ya liberó la reserva por su cuenta (sección 3).
  if not public.ticket_stock_sync_enabled() then
    return null;
  end if;

  -- Entradas sin tanda (invitados) no tienen cupo que mover.
  v_tier_id := new.tier_id;
  if v_tier_id is null then
    return null;
  end if;

  if new.status in ('cancelled', 'refunded')
     and old.status in ('valid', 'used', 'active') then
    -- Entrada emitida (ya contaba en sold_count) que se cancela/reembolsa.
    v_sold_delta := -1;
  elsif new.status in ('cancelled', 'refunded')
     and old.status = 'pending' then
    -- Reserva no pagada que se cancela a mano: devuelve el cupo reservado.
    v_reserved_delta := -1;
  elsif old.status in ('cancelled', 'refunded')
     and new.status in ('valid', 'active') then
    -- Entrada cancelada/reembolsada que se reactiva: vuelve a contar como vendida.
    v_sold_delta := 1;
  elsif old.status in ('cancelled', 'refunded')
     and new.status = 'pending' then
    -- Entrada cancelada/reembolsada que vuelve a quedar reservada.
    v_reserved_delta := 1;
  else
    -- pending -> valid   : dueño confirm_order_payment (0004)
    -- valid -> used      : dueño la puerta (GateScannerPage / sync-offline-scans / door-sale)
    -- used -> valid, active -> pending/valid/used, used -> pending, etc.: sin efecto de cupo
    return null;
  end if;

  -- Un solo UPDATE sobre la única tanda de esta entrada. Incremento relativo
  -- (sold_count + delta) bajo el lock de fila de ese UPDATE: varias entradas
  -- canceladas en paralelo se serializan sin perder decrementos. El orden
  -- (sold primero, reserved después) deja sold + reserved <= quota válido en
  -- el estado intermedio: cada delta es -1 o +1 y a lo sumo uno de los dos es
  -- positivo, así que nunca se viola el CHECK en medio de la sentencia.
  update public.ticket_tiers tt
  set sold_count = greatest(0, tt.sold_count + v_sold_delta),
      reserved_count = greatest(0, tt.reserved_count + v_reserved_delta)
  where tt.id = v_tier_id;
  get diagnostics v_rows = row_count;

  -- greatest(0, ...) nunca esconde en silencio una liberación que no pudo
  -- descontar (la entrada no estaba contada en su contador): se avisa en el log.
  if v_rows = 0 then
    raise warning 'sync_ticket_tier_stock: la tanda % de la entrada % no existe; no se movió cupo', v_tier_id, new.id;
  elsif v_sold_delta = -1 and (select tt.sold_count from public.ticket_tiers tt where tt.id = v_tier_id) = 0 then
    raise warning 'sync_ticket_tier_stock: sold_count de la tanda % quedó en 0 al liberar la entrada % (puede haber entradas sin contar)', v_tier_id, new.id;
  elsif v_reserved_delta = -1 and (select tt.reserved_count from public.ticket_tiers tt where tt.id = v_tier_id) = 0 then
    raise warning 'sync_ticket_tier_stock: reserved_count de la tanda % quedó en 0 al liberar la entrada % (puede haber reservas sin contar)', v_tier_id, new.id;
  end if;

  return null;
end;
$$;

revoke all on function public.sync_ticket_tier_stock() from public, anon, authenticated;
revoke all on function public.ticket_stock_sync_enabled() from public, anon, authenticated;

drop trigger if exists trg_tickets_sync_tier_stock on public.tickets;
create trigger trg_tickets_sync_tier_stock
  after update of status on public.tickets
  for each row
  when (old.status is distinct from new.status)
  execute function public.sync_ticket_tier_stock();

-- ----------------------------------------------------------------------------
-- 3. release_expired_orders: sigue siendo el ÚNICO dueño de la liberación por
--    vencimiento. Dos correcciones respecto de 0010:
--
--    a) El CTE `tier_counts` contaba TODOS los tickets de la orden sin filtrar
--       status. En una orden que pasa de pending -> expired sus entradas son
--       'pending' (o 'active' legado), porque confirm_order_payment solo
--       confirma órdenes 'pending' y convierte esas entradas en 'valid' en la
--       misma transacción. Se filtra igual explícitamente: solo se libera lo
--       que realmente está reservado.
--    b) El UPDATE de abajo (pending/active -> cancelled) ahora SÍ encuentra las
--       entradas pendientes, y sin protección el trigger de la sección 2
--       restaría reserved_count una segunda vez. La bandera de sesión apaga el
--       trigger durante ese UPDATE. Además el WHERE se limita a las órdenes
--       que esta llamada acaba de expirar (antes: TODAS las órdenes 'expired'
--       del evento, incluidas las de corridas anteriores).
--
--    Misma firma, mismo retorno, mismo SECURITY DEFINER + search_path de 0001.
--    Idempotente: create or replace function.
-- ----------------------------------------------------------------------------
create or replace function public.release_expired_orders(p_event_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_released_orders integer := 0;
  v_expired_order_ids uuid[] := '{}';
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
      and t.status in ('pending', 'active')
    group by t.tier_id
  ),
  updated_tiers as (
    update public.ticket_tiers tt
    set reserved_count = greatest(0, tt.reserved_count - tc.qty)
    from tier_counts tc
    where tt.id = tc.tier_id
    returning tt.id
  )
  select count(*)::integer, coalesce(array_agg(id), '{}')
  into v_released_orders, v_expired_order_ids
  from expired;

  -- Cancelar internamente tickets no abonados de las órdenes recién expiradas.
  -- show_status_to_attendee reemplaza a is_status_public (rename de 0007).
  -- El cupo reservado ya se liberó arriba: el trigger de stock se silencia
  -- solo durante este UPDATE y la bandera se apaga enseguida.
  if v_released_orders > 0 then
    perform set_config('nexopass.skip_ticket_stock', 'on', true);

    update public.tickets
    set status = 'cancelled', show_status_to_attendee = false
    where order_id = any (v_expired_order_ids)
      and status in ('pending', 'active');

    perform set_config('nexopass.skip_ticket_stock', 'off', true);
  end if;

  return v_released_orders;
end;
$$;

-- ----------------------------------------------------------------------------
-- 4. Permisos. Las funciones de las secciones 1-2 no son RPC: nadie las invoca
--    (el trigger no necesita EXECUTE para dispararse). Supabase da EXECUTE a
--    service_role por default privileges, así que se revoca explícitamente.
--    release_expired_orders conserva su acceso actual (0001): create or replace
--    mantiene los GRANT y el ACL de producción se verificó sin cambios
--    (postgres, anon, authenticated, service_role). No se restringe acá para
--    no romper una llamada que hoy funciona (follow-up: 0014 la deja igual).
-- ----------------------------------------------------------------------------
revoke execute on function public.sync_ticket_tier_stock() from public, anon, authenticated, service_role;
revoke execute on function public.ticket_stock_sync_enabled() from public, anon, authenticated, service_role;

comment on function public.sync_ticket_tier_stock() is
  '0014: libera/restaura cupo de ticket_tiers cuando cambia tickets.status. No duplica confirm_order_payment (0004) ni release_expired_orders (0010+0014).';
