-- ============================================================================
-- 0016_honor_payment_after_expiry.sql
--
-- Un pago APROBADO por Mercado Pago puede llegar DESPUÉS de que la orden
-- venció (TTL 15 min). En ese caso release_expired_orders (0010/0014) ya puso
-- la orden en 'expired' y sus entradas en 'cancelled', liberando el cupo, pero
-- el dinero se cobró igualmente.
--
-- confirm_order_payment (0004) rechazaba toda orden que no fuera 'pending'
-- (reason = 'order_not_pending'), así que NI el webhook NI el botón
-- "Reintentar" de /mis-entradas podían confirmarla: el asistente pagaba y se
-- quedaba sin entradas, con la orden en 'expired' y el ticket en 'cancelled'.
--
-- Esta versión agrega la rama 'expired', sin tocar el comportamiento de las
-- demás ramas:
--
--   * entradas 'cancelled' de ESA orden -> 'valid'. El trigger
--     sync_ticket_tier_stock (0014, sección 2) detecta
--     old.status in ('cancelled','refunded') and new.status in ('valid','active')
--     y suma sold_count, así que el cupo vuelve a quedar consistente solo, sin
--     decrementos manuales que pudieran desincronizarse.
--   * entradas 'pending' (reserva que nunca se liberó) mueven el cupo con la
--     MISMA sentencia atómica que la rama 'pending': sold_count + qty,
--     reserved_count - qty. El trigger no hace nada en pending -> valid, así
--     que no hay doble movimiento.
--   * la orden pasa a 'paid' con su mp_payment_id.
--
-- Idempotencia: si la orden ya está 'paid' entra por la rama de siempre
-- (already_confirmed) y NO toca cupo dos veces. Las órdenes 'cancelled' y
-- 'refunded' siguen rechazándose exactamente igual que antes: una orden
-- cancelada a mano o reembolsada no se revive por un webhook tardío.
--
-- Las entradas 'refunded' NO se reactivan (se filtraron arriba): un
-- reembolso es una decisión distinta de un vencimiento.
-- ============================================================================

create or replace function public.confirm_order_payment(
  p_order_id uuid,
  p_mp_payment_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_activated integer := 0;
begin
  -- Serializa entregas concurrentes del webhook sobre la misma orden
  select * into v_order from public.orders where id = p_order_id for update;

  if not found then
    return jsonb_build_object(
      'confirmed', false,
      'reason', 'order_not_found',
      'order_id', p_order_id
    );
  end if;

  -- Idempotencia: ya confirmada → no toca tickets ni stock, solo informa
  if v_order.status = 'paid' then
    return jsonb_build_object(
      'confirmed', true,
      'already_confirmed', true,
      'order_id', v_order.id,
      'status', v_order.status
    );
  end if;

  -- --------------------------------------------------------------------------
  -- Rama nueva (0016): el pago se aprobó en Mercado Pago después de vencer
  -- la orden. El dinero ya se cobró, así que se honra.
  -- --------------------------------------------------------------------------
  if v_order.status = 'expired' then
    -- CAPACIDAD (hallazgos R1-expired-capacity / R3-001): el cupo liberado por
    -- el vencimiento pudo ser vendido o reservado por otra orden mientras tanto.
    -- Sin este chequeo, reactivar excedería el quota y abortaría contra el CHECK
    -- (sold_count + reserved_count) <= quota de 0001, dejando a un asistente
    -- cobrado y sin entradas en vez de informarlo. Devuelve un motivo propio.
    --
    -- Se cuentan SOLO las entradas 'cancelled': son las que hoy no están en
    -- ningún contador y que van a pasar a sumar en sold_count. Las 'pending'
    -- ya están dentro de reserved_count, así que contarlas de nuevo
    -- sobre-contaría y podría rechazar con capacity_exhausted una orden que
    -- en realidad entra (pending -> valid sólo mueve reserved_count a
    -- sold_count, dejando sold + reserved sin cambios).
    if exists (
      select 1
      from (
        select tk.tier_id, count(*)::integer as qty
        from public.tickets tk
        where tk.order_id = p_order_id
          and tk.tier_id is not null
          and tk.status = 'cancelled'
        group by tk.tier_id
      ) need
      join public.ticket_tiers tt on tt.id = need.tier_id
      where tt.sold_count + tt.reserved_count + need.qty > tt.quota
    ) then
      return jsonb_build_object(
        'confirmed', false,
        'reason', 'capacity_exhausted',
        'order_id', v_order.id,
        'status', v_order.status
      );
    end if;

    -- a) Reserva que nunca llegó a liberarse (raro): mismo movimiento de cupo
    --    que la rama 'pending'. El trigger 0014 no actúa en pending -> valid.
    with tier_qty as (
      select tier_id, count(*)::integer as qty
      from public.tickets
      where order_id = p_order_id
        and tier_id is not null
        and status = 'pending'
      group by tier_id
    )
    update public.ticket_tiers tt
    set sold_count = tt.sold_count + tq.qty,
        reserved_count = greatest(0, tt.reserved_count - tq.qty)
    from tier_qty tq
    where tt.id = tq.tier_id;

    -- b) Entradas de la orden: 'cancelled' (liberadas por el vencimiento) y
    --    'pending' (reserva nunca liberada) pasan a 'valid' — hallazgo R3-002:
    --    antes sólo se movía el cupo de las 'pending' sin activarlas, y el
    --    early-return de 'paid' las dejaba inutilizables para siempre.
    --    En cancelled -> valid el trigger 0014 suma sold_count; en pending ->
    --    valid no hace nada porque el cupo ya se movió en (a). Nunca se toca
    --    cupo a mano acá. 'refunded' queda fuera: un reembolso no se revive.
    update public.tickets
    set status = 'valid',
        qr_signature = coalesce(nullif(qr_signature, ''), qr_token)
    where order_id = p_order_id
      and status in ('cancelled', 'pending');
    get diagnostics v_activated = row_count;

    update public.orders
    set status = 'paid',
        mp_payment_id = coalesce(p_mp_payment_id, mp_payment_id)
    where id = p_order_id;

    return jsonb_build_object(
      'confirmed', true,
      'already_confirmed', false,
      'order_id', v_order.id,
      'status', 'paid',
      'tickets_activated', v_activated,
      'recovered_from_expired', true
    );
  end if;

  -- Fuera de 'pending' (cancelled/refunded) → sin cambios:
  -- el stock ya lo gestionó release_expired_orders u otra operación.
  if v_order.status <> 'pending' then
    return jsonb_build_object(
      'confirmed', false,
      'reason', 'order_not_pending',
      'order_id', v_order.id,
      'status', v_order.status
    );
  end if;

  -- Stock atómico por tanda: reserved_count → sold_count SOLO por las entradas
  -- de esta orden que todavía estaban pendientes de activar. La suma
  -- sold_count + reserved_count por tanda queda invariante (CHECK de 0001).
  with tier_qty as (
    select tier_id, count(*)::integer as qty
    from public.tickets
    where order_id = p_order_id
      and tier_id is not null
      and status = 'pending'
    group by tier_id
  )
  update public.ticket_tiers tt
  set sold_count = tt.sold_count + tq.qty,
      reserved_count = greatest(0, tt.reserved_count - tq.qty)
  from tier_qty tq
  where tt.id = tq.tier_id;

  -- Activar las entradas y asegurar la persistencia de su firma de QR
  update public.tickets
  set status = 'valid',
      qr_signature = coalesce(nullif(qr_signature, ''), qr_token)
  where order_id = p_order_id
    and status = 'pending';
  get diagnostics v_activated = row_count;

  -- Orden → pagada (+ payment_id de MP si llegó; UNIQUE en mp_payment_id)
  update public.orders
  set status = 'paid',
      mp_payment_id = coalesce(p_mp_payment_id, mp_payment_id)
  where id = p_order_id;

  return jsonb_build_object(
    'confirmed', true,
    'already_confirmed', false,
    'order_id', v_order.id,
    'status', 'paid',
    'tickets_activated', v_activated
  );
end;
$$;

-- Mismos permisos que 0004: solo el backend (service_role) la invoca.
revoke all on function public.confirm_order_payment(uuid, text)
  from public, anon, authenticated;

grant execute on function public.confirm_order_payment(uuid, text)
  to service_role;
