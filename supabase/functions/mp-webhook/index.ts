import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';

// ===== Deno Edge Function =====
Deno.serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return jsonResponse({}, 200);
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  // Parse webhook payload: acepta JSON (webhooks modernos) y también
  // x-www-form-urlencoded / query string (IPN clásico de MP:
  // topic=payment&id=…&external_reference=…). Antes solo se parseaba JSON y
  // una notificación IPN clásica quedaba como "Invalid JSON" en silencio.
  let payload: any;
  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      payload = await req.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON' }, 200); // MP retries on non-200; keep 200
    }
  } else {
    const text = await req.text();
    const params = new URLSearchParams(text);
    const search = new URL(req.url).searchParams;
    const get = (k: string) => params.get(k) ?? search.get(k) ?? undefined;
    const dataId = get('data.id') ?? get('id') ?? get('data_id');
    payload = {
      topic: get('topic'),
      type: get('type'),
      data: dataId ? { id: dataId } : undefined,
      external_reference: get('external_reference'),
    };
    // Fallback: a veces el body es JSON con otro content-type
    if (!payload.topic && !payload.type && text.trim().startsWith('{')) {
      try {
        payload = JSON.parse(text);
      } catch {
        /* se queda con lo parseado de arriba */
      }
    }
  }

  // Validate webhook source (optional but recommended)
  const mpAccessToken = Deno.env.get('MP_ACCESS_TOKEN');

  // Check if it's a payment event
  const topic = payload.topic ?? payload.type;
  const paymentId = payload.data?.id;

  if (!paymentId || !topic) {
    return jsonResponse({ error: 'Missing payment id or topic' }, 200);
  }

  // Query actual payment status from Mercado Pago API
  let paymentStatus: string | null = null;
  if (mpAccessToken) {
    try {
      const mpResponse = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
        headers: { Authorization: `Bearer ${mpAccessToken}` },
      });
      if (mpResponse.ok) {
        const paymentData = await mpResponse.json();
        paymentStatus = paymentData.status;
      } else {
        console.error('MP payment fetch failed:', await mpResponse.text());
        return jsonResponse({ error: 'Failed to verify payment with MP' }, 200);
      }
    } catch (e) {
      console.error('MP payment fetch exception:', e);
      return jsonResponse({ error: 'Failed to verify payment with MP' }, 200);
    }
  } else {
    // Fallback: trust webhook payload status
    paymentStatus = payload.data?.status ?? payload.status;
  }

  // Only process approved payments
  if (paymentStatus !== 'approved') {
    return jsonResponse({ error: 'Payment not approved' }, 200);
  }

  // Extract order_id from external_reference
  const orderId = payload.external_reference ?? payload.data?.external_reference;
  if (!orderId) {
    return jsonResponse({ error: 'Missing external_reference' }, 200);
  }

  // Call supabase rpc to confirm order payment (idempotent)
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    console.error('Missing Supabase env vars');
    return jsonResponse({ error: 'Supabase env vars missing' }, 500);
  }

  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

  // paymentId condicional: String(undefined/null) guardaría el literal
  // 'undefined' en mp_payment_id (UNIQUE) — advisory R4-string-coercion-undefined
  const { data: confirmResult, error: confirmError } = await supabase.rpc('confirm_order_payment', {
    p_order_id: orderId,
    p_mp_payment_id: paymentId ? String(paymentId) : null,
  });

  if (confirmError) {
    console.error('confirm_order_payment error:', confirmError);
    return jsonResponse({ error: 'Failed to confirm payment' }, 200); // Still 200 to avoid MP retries
  }

  // La RPC responde confirmed:false cuando la orden no existe o no está en
  // 'pending' (p.ej. expirada y liberada por release_expired_orders): se registra
  // con warn para NO silenciar un pago aprobado que no emitió entradas
  // (advisory R4-silent-nonconfirmation). Se responde 200 para no meter a MP en
  // un bucle de reintentos sobre un estado que no va a cambiar solo.
  if (confirmResult && confirmResult.confirmed === false) {
    console.warn(
      'confirm_order_payment: pago aprobado sin confirmar',
      JSON.stringify({ order_id: orderId, payment_id: paymentId ?? null, ...confirmResult })
    );
    return jsonResponse({ success: false, reason: confirmResult.reason ?? 'not_confirmed' }, 200);
  }

  // Respond 200 OK to MP to avoid retries
  return jsonResponse({ success: true }, 200);
});