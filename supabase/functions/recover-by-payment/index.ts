import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';

/**
 * recover-by-payment — Recuperación de entradas probando el pago con Mercado Pago.
 *
 * La URL de retorno de Checkout Pro trae `external_reference` (order_id) y
 * `payment_id`, ambos manipulables por quien arma la URL. Por eso este endpoint:
 *   1. Verifica contra la API de MP que el pago existe, está `approved` y que su
 *      `external_reference` coincide con la `order_id` recibida (prueba sólida).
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
  const orderId = body.order_id?.trim();
  const paymentId = body.payment_id?.trim();
  if (!orderId || !paymentId) {
    return jsonResponse({ ok: false, reason: 'missing_params' }, 400);
  }

  const mpToken = Deno.env.get('MP_ACCESS_TOKEN');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!mpToken || !supabaseUrl || !serviceKey) {
    return jsonResponse({ ok: false, reason: 'server_config' }, 500);
  }

  // 1) Validar el pago contra Mercado Pago (evita aceptar parámetros forjados)
  //
  // NOTA Marketplace Split: acá se lee SIEMPRE con el token propio de NexoPass.
  // En este punto lo único que se conoce es `payment_id`; el external_reference
  // (y por lo tanto la orden, su evento y su organizador) sólo se conoce DESPUÉS
  // de leer el pago, así que no hay forma legítima de resolver antes el token del
  // organizador dueño del cobro (ver el log de abajo). mp-webhook sí lo resuelve,
  // porque recibe el external_reference en la notificación.
  let mp: {
    status?: string;
    external_reference?: string;
  };
  try {
    const r = await fetch(
      `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
      { headers: { Authorization: `Bearer ${mpToken}` } }
    );
    if (!r.ok) {
      if (r.status === 404 || r.status === 401) {
        // Posible pago cobrado en la cuenta de un organizador conectado (MP
        // Split): el token propio de NexoPass no puede leerlo. No se cambia el
        // comportamiento (misma respuesta de siempre); sólo se deja constancia
        // clara para no confundirlo con un pago inexistente.
        console.error(
          'recover-by-payment: MP rechazo la lectura del pago con la cuenta propia; ' +
            'el pago puede pertenecer a la cuenta de un organizador conectado (MP Split) ' +
            'y esta funcion solo tiene payment_id, asi que no puede resolver su token; ' +
            'mp-webhook es el camino que resuelve el token del organizador y confirma la orden',
          // Sin order_id: en este punto la variable todavía no fue asignada
          // (se llena recién desde mp.external_reference). Referenciarla acá
          // lanzaba un ReferenceError que el catch convertía en mp_unavailable
          // en vez del payment_not_found de siempre (R3-001).
          { payment_id: paymentId, mp_status: r.status }
        );
      }
      return jsonResponse({ ok: false, reason: 'payment_not_found' }, 200);
    }
    mp = await r.json();
  } catch {
    return jsonResponse({ ok: false, reason: 'mp_unavailable' }, 200);
  }

  if (mp.status !== 'approved') {
    return jsonResponse({ ok: false, reason: `payment_${mp.status ?? 'unknown'}` }, 200);
  }
  if ((mp.external_reference ?? '').trim() !== orderId) {
    return jsonResponse({ ok: false, reason: 'reference_mismatch' }, 200);
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  // 2) Si la orden todavía no está pagada, confirmarla (misma RPC del webhook)
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('id, status')
    .eq('id', orderId)
    .maybeSingle();
  if (orderError) return jsonResponse({ ok: false, reason: 'order_query_error' }, 500);
  if (!order) return jsonResponse({ ok: false, reason: 'order_not_found' }, 200);

  if (order.status !== 'paid') {
    const { error: confirmError } = await supabase.rpc('confirm_order_payment', {
      p_order_id: orderId,
      p_mp_payment_id: String(paymentId),
    });
    if (confirmError) console.error('confirm_order_payment (recover-by-payment):', confirmError);
  }

  // 3) Releer: si sigue sin ser paid, el cliente reintenta (webhook/confirmación)
  const { data: fresh } = await supabase
    .from('orders')
    .select('status')
    .eq('id', orderId)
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
    .eq('order_id', orderId);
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