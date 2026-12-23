-- ============================================================================
-- 0010_fix_release_expired_orders.sql
--
-- Síntoma: el checkout falla con "Failed to release expired orders".
-- Error real de Postgres (verificado en remoto antes de esta migración):
--
--   42703: column "is_status_public" of relation "tickets" does not exist
--   CONTEXT: PL/pgSQL function release_expired_orders(uuid) line 31
--
-- Causa raíz: 0007 renombró tickets.is_status_public -> show_status_to_attendee.
-- Un ALTER TABLE ... RENAME COLUMN NO reescribe los cuerpos de las funciones
-- plpgsql, así que release_expired_orders quedó apuntando a una columna que ya
-- no existe y fallaba en el primer UPDATE de tickets.
--
-- Corrección del mismo statement: los tickets se crean con status 'pending'
-- (0003 cambió el default y create-preference inserta 'pending'), mientras que
-- el filtro original era `status = 'active'` (valor legado de 0001). Sin este
-- ajuste la función dejaría de fallar pero no cancelaría ningún ticket.
--
-- Idempotente: `create or replace function`. No toca tablas, RLS ni la
-- configuración de ticket_tiers. Alcance único de esta migración.
-- ============================================================================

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

  -- Cancelar internamente tickets no abonados de órdenes expiradas.
  -- `show_status_to_attendee` reemplaza a `is_status_public` (rename de 0007).
  -- Se cancelan 'pending' (estado real actual) y 'active' (valor legado).
  update public.tickets
  set status = 'cancelled', show_status_to_attendee = false
  where order_id in (
    select id from public.orders
    where status = 'expired'
      and (p_event_id is null or event_id = p_event_id)
  )
  and status in ('pending', 'active');

  return v_released_orders;
end;
$$;
