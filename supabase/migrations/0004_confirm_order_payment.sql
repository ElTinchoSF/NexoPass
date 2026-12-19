-- ============================================================================
-- 0004_confirm_order_payment.sql
-- Fase 5 (hallazgo del smoke test S08) — RPC de confirmación de pago para
-- supabase/functions/mp-webhook/index.ts. No modifica 0001, 0002 ni 0003.
--
-- Firma alineada con el llamado exacto de la Edge Function:
--   supabase.rpc('confirm_order_payment', { p_order_id, p_mp_payment_id? })
--   (PostgREST completa p_mp_payment_id con su DEFAULT cuando no llega).
--
-- Garantías:
--   * SECURITY DEFINER + search_path explícito (patrón de las RPC de 0001).
--   * Transaccional: todo el confirmado ocurre en una sola transacción.
--   * Idempotente: orden ya 'paid' → retorna sin duplicar tickets ni volver a
--     mover stock; una segunda entrega del webhook es un no-op.
--   * Indicador claro de no-confirmación: si la orden no existe o no está en
--     'pending' (p.ej. expirada y liberada), retorna jsonb con
--     confirmed:false + reason ('order_not_found' / 'order_not_pending');
--     mp-webhook lo registra con console.warn para no silenciar pagos sin
--     entrada (advisory R4-silent-nonconfirmation).
--   * Seguro ante concurrencia: FOR UPDATE sobre la orden serializa entregas
--     simultáneas de MP (la segunda ve 'paid' y sale por la rama idempotente).
--   * Permisos: solo backend (service_role) puede ejecutarla.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. tickets.qr_signature: columna que el flujo espera en BD (la insertan las
--    Edge Functions y la leen TicketCard/GateScannerPage; database.ts la tipa).
--    Ausente en 0001. Se backfillea con qr_token para filas existentes.
-- ----------------------------------------------------------------------------
alter table public.tickets
  add column if not exists qr_signature text;

update public.tickets
set qr_signature = coalesce(nullif(qr_signature, ''), qr_token)
where qr_signature is null or qr_signature = '';

-- ----------------------------------------------------------------------------
-- 2. confirm_order_payment(p_order_id, p_mp_payment_id)
-- ----------------------------------------------------------------------------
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

  -- Fuera de 'pending' (expired/cancelled/refunded) → sin cambios:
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
    'order_id', p_order_id,
    'status', 'paid',
    'tickets_activated', v_activated
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 3. Permisos: solo el backend (Edge Functions con service_role) puede
--    invocarla; anon/authenticated/público quedan fuera.
-- ----------------------------------------------------------------------------
revoke all on function public.confirm_order_payment(uuid, text)
  from public, anon, authenticated;

grant execute on function public.confirm_order_payment(uuid, text)
  to service_role;