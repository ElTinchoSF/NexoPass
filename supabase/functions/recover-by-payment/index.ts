import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';

/**
 * recover-by-payment — Recuperación de entradas probando el pago con Mercado Pago.
 *
 * La URL de retorno de Checkout Pro trae `external_reference` (order_id) y
 * `payment_id`, ambos manipulables por quien arma la URL. Por eso este endpoint:
 *   1. Verifica contra la API de MP que el pago existe y está `approved`. La
 *      orden se toma del `external_reference` que MP devuelve para ese pago
 *      (prueba sólida, y además sirve cuando la URL de retorno no trae
 *      `external_reference`); si el cliente mandó `order_id`, se exige que
 *      coincida.
 *   2. Si la orden aún está `pending` (demora del webhook), la confirma con la
 *      misma RPC `confirm_order_payment` que usa mp-webhook.
 *   3. Si la orden quedó `paid`, devuelve sus entradas con el mismo shape que
 *      recover-tickets. Si aún no se confirma, responde `pending_confirmation`
 *      para que el cliente sondee (polling).
 * Responde siempre 200 con { ok, reason?, tickets? } salvo errores de entrada.
 */
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return jsonResponse({}, 200);
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  let body: { order_id?: string; payment_id?: string };
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON' }, 400);
  }
  // `order_id` es OPCIONAL: la URL de retorno de Checkout Pro a veces llega
  // solo con `payment_id` y `status`, y sin orden no había forma de arrancar
  // la recuperación (la pantalla se quedaba en "El pago todavía se está
  // confirmando"). Si falta, se resuelve desde el pago en MP.
  const orderId = body.order_id?.trim();
  const paymentId = body.payment_id?.trim();
  if (!paymentId) {
    return jsonResponse({ ok: false, reason: 'missing_params' }, 400);
  }

  const mpToken = Deno.env.get('MP_ACCESS_TOKEN');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!mpToken || !supabaseUrl || !serviceKey) {
    return jsonResponse({ ok: false, reason: 'server_config' }, 500);
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  // 1) Validar el pago contra Mercado Pago (evita aceptar parámetros forjados)
  //
  // Marketplace Split: el pago puede estar cobrado en la cuenta de un
  // organizador conectado, que es la única que lo lee. Se prueban en orden el
  // token propio de NexoPass y los de las cuentas conectadas (sólo de nuestra
  // propia base, deduplicados) hasta que uno lo lea — misma estrategia que
  // mp-webhook. Sin esto el botón "Reintentar" nunca podía confirmar un pago
  // Split.
  const tokens: string[] = [];
  const pushToken = (candidate: string | undefined) => {
    if (typeof candidate === 'string' && candidate.trim() && !tokens.includes(candidate)) {
      tokens.push(candidate);
    }
  };
  pushToken(mpToken);
  const { data: connectedRows, error: connectedError } = await supabase
    .from('organizer_mp_accounts')
    .select('access_token')
    .eq('connected', true);
  if (connectedError) {
    console.warn('recover-by-payment: no se pudieron leer las cuentas conectadas', {
      code: connectedError.code,
      message: connectedError.message,
    });
  }
  for (const row of connectedRows ?? []) {
    const candidate = (row as { access_token?: unknown }).access_token;
    pushToken(typeof candidate === 'string' ? candidate : undefined);
  }

  let mp: { status?: string; external_reference?: string; transaction_amount?: number } | null = null;
  let lastStatus = 0;
  try {
    for (const token of tokens) {
      const r = await fetch(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      lastStatus = r.status;
      if (r.ok) {
        mp = await r.json();
        break;
      }
      if (r.status !== 401 && r.status !== 404) break;
    }
  } catch {
    return jsonResponse({ ok: false, reason: 'mp_unavailable' }, 200);
  }

  if (!mp) {
    // Ningún token leyó el pago. No se cambia la respuesta de siempre; sólo
    // se deja constancia para no confundirlo con un pago inexistente.
    console.error(
      'recover-by-payment: ningun token leyo el pago (cuenta propia + conectadas)',
      { payment_id: paymentId, mp_status: lastStatus, tokens_tried: tokens.length }
    );
    return jsonResponse({ ok: false, reason: 'payment_not_found' }, 200);
  }

  if (mp.status !== 'approved') {
    return jsonResponse({ ok: false, reason: `payment_${mp.status ?? 'unknown'}` }, 200);
  }

  // La orden sale del pago mismo. Si el cliente mandó una, tiene que coincidir.
  const mpReference = (mp.external_reference ?? '').trim();
  if (!mpReference || (orderId && mpReference !== orderId)) {
    return jsonResponse({ ok: false, reason: 'reference_mismatch' }, 200);
  }
  const resolvedOrderId = mpReference;

  // 2) Si la orden todavía no está pagada, confirmarla (misma RPC del webhook)
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('id, status, total_amount')
    .eq('id', resolvedOrderId)
    .maybeSingle();
  if (orderError) return jsonResponse({ ok: false, reason: 'order_query_error' }, 500);
  if (!order) return jsonResponse({ ok: false, reason: 'order_not_found' }, 200);

  // Vinculación pago <-> orden (hallazgo R1-payment-binding): no alcanza con
  // que el external_reference coincida, porque cualquier pago aprobado con esa
  // referencia elegida a mano (p. ej. un pago propio de un organizador conectado)
  // activaría entradas que nadie pagó. Se exige ademas que el importe cobrado
  // sea el de la orden.
  const paidAmount = Number(mp.transaction_amount);
  const orderAmount = Number(order.total_amount);
  if (!Number.isFinite(paidAmount) || Math.abs(paidAmount - orderAmount) > 0.01) {
    console.error('recover-by-payment: el importe del pago no coincide con la orden', {
      payment_id: paymentId,
      order_id: resolvedOrderId,
      paid_amount: paidAmount,
      order_amount: orderAmount,
    });
    return jsonResponse({ ok: false, reason: 'amount_mismatch' }, 200);
  }

  if (order.status !== 'paid') {
    const { error: confirmError } = await supabase.rpc('confirm_order_payment', {
      p_order_id: resolvedOrderId,
      p_mp_payment_id: String(paymentId),
    });
    if (confirmError) console.error('confirm_order_payment (recover-by-payment):', confirmError);
  }

  // 3) Releer: si sigue sin ser paid, el cliente reintenta (webhook/confirmación)
  const { data: fresh } = await supabase
    .from('orders')
    .select('status')
    .eq('id', resolvedOrderId)
    .maybeSingle();
  if (!fresh || fresh.status !== 'paid') {
    return jsonResponse({ ok: false, reason: 'pending_confirmation' }, 200);
  }

  // 4) Devolver las entradas de ESA orden (mismo shape que recover-tickets)
  const { data: tickets, error: tixError } = await supabase
    .from('tickets')
    .select(
      'id, event_id, holder_full_name, category, status, qr_token, qr_signature, valid_until, events!inner(title, starts_at, venue_name)'
    )
    .eq('order_id', resolvedOrderId);
  if (tixError) {
    console.error('recover-by-payment tickets:', tixError);
    return jsonResponse({ ok: false, reason: 'tickets_query_error' }, 500);
  }

  const rows = (tickets ?? []) as Array<{
    id: string;
    event_id: string;
    holder_full_name: string;
    category: string;
    status: string;
    qr_token: string;
    qr_signature: string;
    valid_until: string | null;
    events: { title: string; starts_at: string; venue_name: string } | null;
  }>;

  return jsonResponse(
    {
      ok: true,
      tickets: rows.map((t) => ({
        ticket_id: t.id,
        event_id: t.event_id,
        event_title: t.events?.title ?? '',
        event_starts_at: t.events?.starts_at ?? '',
        venue_name: t.events?.venue_name ?? '',
        holder_full_name: t.holder_full_name,
        tier_name: null,
        category: t.category,
        status: t.status,
        qr_token: t.qr_token,
        qr_signature: t.qr_signature,
        valid_until: t.valid_until,
      })),
    },
    200
  );
});