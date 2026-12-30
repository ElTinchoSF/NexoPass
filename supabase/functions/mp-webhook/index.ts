import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';

// ===== Validación de la firma del webhook (Mercado Pago `x-signature`) =====
//
// Mercado Pago envía dos headers:
//   x-signature:  ts=<unix>,v1=<hex>
//   x-request-id: <id>
//
// El "manifest" que hay que firmar, siguiendo la documentación de MP, es:
//   id:<data.id>;request-id:<x-request-id>;ts:<ts>;
// y v1 = HMAC-SHA256(manifest, MP_WEBHOOK_SECRET) en hexadecimal.
//
// NOTA: si este template no coincide con el que emite MP en tu cuenta, TODOS
// los webhooks van a caer en 401. Por eso el chequeo de que el secret exista
// está acá y el log deja el request-id para depurar sin filtrar el secreto.
function parseSignature(header: string): { ts: string; v1: string } | null {
  const parts: Record<string, string> = {};
  for (const pair of header.split(',')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    parts[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return parts.ts && parts.v1 ? { ts: parts.ts, v1: parts.v1 } : null;
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Comparación en tiempo constante: no filtrar por timing si el hash difiere. */
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyMpSignature(
  signatureHeader: string,
  requestId: string,
  dataId: string | undefined,
  secret: string
): Promise<boolean> {
  const sig = parseSignature(signatureHeader);
  if (!sig) return false;
  const manifest = `id:${dataId ?? ''};request-id:${requestId};ts:${sig.ts};`;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(manifest));
  return timingSafeEqualHex(toHex(mac), sig.v1);
}

// ===== Deno Edge Function =====
Deno.serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return jsonResponse({}, 200);
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  // --- Firma ---
  // El IPN clásico de MP (form-urlencoded / query, topic=payment&id=…) no trae
  // x-signature ni x-request-id: exigirle la firma lo descartaría con 401 y
  // rompería pagos válidos (R3-001). Sólo ese formato queda exento; aun así se
  // verifica el pago contra la API de MP y se cruza su external_reference.
  const signatureHeader = req.headers.get('x-signature');
  const requestId = req.headers.get('x-request-id');
  const mpWebhookSecret = Deno.env.get('MP_WEBHOOK_SECRET');
  const exemptFromSignature = !(req.headers.get('content-type') ?? '')
    .includes('application/json') && !signatureHeader && !requestId;

  if (!exemptFromSignature) {
    if (!mpWebhookSecret) {
      console.error('mp-webhook: MP_WEBHOOK_SECRET no esta configurado');
      return jsonResponse({ error: 'Webhook secret not configured' }, 500);
    }
    if (!signatureHeader || !requestId) {
      // Un IPN que llegara como application/json sin firma cae acá: MP no lo
      // vuelve a firmar, así que el reintento no lo arregla. Se registra el
      // content-type para poder distinguirlo de un webhook moderno mal
      // configurado (follow-up de la review).
      console.warn('mp-webhook: request sin firma rechazado', {
        content_type: req.headers.get('content-type'),
        request_id: requestId,
      });
      return jsonResponse({ error: 'Missing webhook signature' }, 401);
    }
  }

  // Endurecimiento del IPN clásico (follow-up de la review): sin firma que
  // verificar, el ancla de autenticidad es que el pago pertenezca a nuestra
  // cuenta. Si falta MP_ACCOUNT_ID no se puede comprobar nada, así que se
  // responde 503 (reintentable) en vez de 2xx, que descartaría la notificación.
  const mpAccountId = Deno.env.get('MP_ACCOUNT_ID');
  if (exemptFromSignature && !mpAccountId) {
    console.error(
      'mp-webhook: MP_ACCOUNT_ID no esta configurado; no se puede validar el IPN clasico'
    );
    return jsonResponse({ error: 'MP account id not configured' }, 503);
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

  // Check if it's a payment event
  const topic = payload.topic ?? payload.type;
  const paymentId = payload.data?.id;

  // --- Firma: HMAC-SHA256 del manifest contra MP_WEBHOOK_SECRET (401 si no coincide) ---
  if (exemptFromSignature) {
    console.warn('mp-webhook: IPN clasico sin firma; se verifica contra la API de MP', {
      topic: topic ?? null,
      payment_id: paymentId ?? null,
    });
  } else if (!signatureHeader || !requestId) {
    return jsonResponse({ error: 'Missing webhook signature' }, 401);
  } else if (
    !(await verifyMpSignature(signatureHeader, requestId, paymentId, mpWebhookSecret ?? ''))
  ) {
    console.warn('mp-webhook: firma invalida', { request_id: requestId, topic: topic ?? null });
    return jsonResponse({ error: 'Invalid webhook signature' }, 401);
  }

  if (!paymentId || !topic) {
    return jsonResponse({ error: 'Missing payment id or topic' }, 200);
  }

  // Query actual payment status from Mercado Pago API.
  // Se guarda también external_reference para cruzarlo con la orden más abajo.
  const mpAccessToken = Deno.env.get('MP_ACCESS_TOKEN');
  let paymentStatus: string | null = null;
  let mpExternalReference: string | null = null;
  let mpCollectorId: string | null = null;

  if (mpAccessToken) {
    try {
      const mpResponse = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
        headers: { Authorization: `Bearer ${mpAccessToken}` },
      });
      if (mpResponse.ok) {
        const paymentData = await mpResponse.json();
        paymentStatus = paymentData.status;
        mpExternalReference = paymentData.external_reference ?? null;
        mpCollectorId = paymentData.collector_id ?? paymentData.site_id ?? null;
      } else {
        console.error('MP payment fetch failed:', await mpResponse.text());
        return jsonResponse({ error: 'Failed to verify payment with MP' }, 200);
      }
    } catch (e) {
      console.error('MP payment fetch exception:', e);
      return jsonResponse({ error: 'Failed to verify payment with MP' }, 200);
    }
  } else {
    // Sin access token no se puede consultar el pago: no se confirma nada.
    // 503 en vez de 200 (R3-002): un 2xx suprime los reintentos de MP y un
    // error de configuración perdería pagos aprobados en forma permanente.
    console.error('mp-webhook: MP_ACCESS_TOKEN no esta configurado');
    return jsonResponse({ error: 'MP access token not configured' }, 503);
  }

  // Endurecimiento del IPN clásico: al ir sin firma, el pago tiene que ser de
  // nuestra cuenta. collector_id identifica al cobrador y site_id es el
  // respaldo cuando MP no lo trae. Si es de otra cuenta se acusa recibo sin
  // confirmar nada (200: reintentar no lo va a volver válido).
  if (exemptFromSignature) {
    if (mpCollectorId === null) {
      console.warn('mp-webhook: el pago no trae collector_id ni site_id', {
        request_id: requestId,
        payment_id: paymentId,
      });
      return jsonResponse({ error: 'Payment has no collector id' }, 503);
    }
    if (mpCollectorId !== mpAccountId) {
      console.warn('mp-webhook: pago de otra cuenta; se ignora', {
        request_id: requestId,
        payment_id: paymentId,
      });
      return jsonResponse({ error: 'Payment does not belong to this account' }, 200);
    }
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

  // --- Cruce pago <-> orden (antes se tomaba el external_reference del payload
  // a ciegas: un solo pago aprobado podia confirmar otra orden si conocian su
  // UUID). Ahora el pago devuelto por MP tiene que ser el de ESTA orden. ---
  // R3-003: 200 y no 400. Son condiciones permanentes (reintentar no las vuelve
  // válidas) y un 4xx hace que MP reintente contra la API de pagos en bucle; se
  // acusa recibo sin confirmar la orden ni emitir entradas.
  if (mpExternalReference === null) {
    console.warn('mp-webhook: el pago no trae external_reference', { payment_id: paymentId });
    return jsonResponse({ error: 'Payment has no external_reference' }, 200);
  }
  if (mpExternalReference !== orderId) {
    console.warn('mp-webhook: external_reference no coincide', {
      request_id: requestId,
      order_id: orderId,
      mp_external_reference: mpExternalReference,
    });
    return jsonResponse({ error: 'external_reference mismatch' }, 200);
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
