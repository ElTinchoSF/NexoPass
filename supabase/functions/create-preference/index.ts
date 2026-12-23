import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';
import { generateQrToken } from '../_shared/qr.ts';
import { computeTierStatuses, type TierStatusSource } from '../_shared/tier-status.ts';

// ===== Types (contrato: src/types/api.ts) =====
interface CreatePreferenceItem {
  tier_id: string;
  holder_names: string[]; // Longitud exacta = cantidad solicitada en esa tanda
}

interface CreatePreferenceRequest {
  event_id: string;
  buyer_full_name: string;
  buyer_email: string;
  buyer_dni: string;
  items: CreatePreferenceItem[];
  promo_code?: string;
  referral_code?: string;
}

interface CreatePreferenceResponse {
  order_id: string;
  init_point: string;
  sandbox_init_point: string;
  reserved_until: string;
  total_amount: number;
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

  // Parse request
  let body: CreatePreferenceRequest;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON' }, 400);
  }

  // Validate required fields
  if (!body.event_id || !body.buyer_full_name || !body.buyer_email || !body.buyer_dni || !body.items?.length) {
    return jsonResponse({ error: 'Missing required fields' }, 400);
  }

  // Validate each item has non-empty holder_names (array of strings)
  const holderNamesSet = new Set<string>();
  for (const item of body.items) {
    if (!item.tier_id || !Array.isArray(item.holder_names) || item.holder_names.length === 0) {
      return jsonResponse({ error: 'Each ticket must have a tier_id and non-empty holder_names array' }, 400);
    }
    for (const name of item.holder_names) {
      const nameStr = name.trim();
      if (!nameStr) {
        return jsonResponse({ error: 'holder_names cannot contain empty strings' }, 400);
      }
      if (holderNamesSet.has(nameStr)) {
        return jsonResponse({ error: `Duplicate holder_name: ${nameStr}` }, 400);
      }
      holderNamesSet.add(nameStr);
    }
  }

  // Initialize Supabase admin client
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return jsonResponse({ error: 'Missing Supabase environment variables' }, 500);
  }
  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

  // 1. Release expired orders (libera cupo de reservas vencidas)
  const { data: releaseResult, error: releaseError } = await supabase.rpc('release_expired_orders');
  if (releaseError) {
    console.error('release_expired_orders error:', releaseError);
    // Se devuelve el detalle real de Postgres además del mensaje genérico:
    // sin `detail` el cliente solo ve "Failed to release expired orders" y la
    // causa raíz queda invisible. EventDetailPage muestra `detail` antes que
    // `error` (contrato src/types/api.ts / lectura de error.context).
    return jsonResponse(
      { error: 'Failed to release expired orders', detail: releaseError.message },
      500
    );
  }

  // 2. Fetch ALL tiers of this event so the chain-activation rule can be applied
  //    across the whole sector (Spec: odd/tasks/tandas-sectores-auto-advance.md, T3, S3).
  //    Filtering by `event_id` also rejects tiers belonging to another event.
  const { data: tiers, error: tiersError } = await supabase
    .from('ticket_tiers')
    .select(
      'id, event_id, name, price, quota, sold_count, reserved_count, starts_at, ends_at, sector, sort_order, auto_advance'
    )
    .eq('event_id', body.event_id);
  if (tiersError || !tiers) {
    return jsonResponse({ error: 'Failed to fetch ticket tiers' }, 500);
  }

  // Effective status per tier: the SAME pure rule the frontend renders
  // (src/lib/tier-status.ts), grouped by sector and ordered by sort_order.
  const now = Date.now();
  const tierStatuses = computeTierStatuses(tiers as unknown as TierStatusSource[], now);

  // Compute subtotal and validate that every tier is actually purchasable now.
  let totalAmount = 0;
  for (const item of body.items) {
    const tier = tiers.find((t) => t.id === item.tier_id);
    if (!tier) {
      return jsonResponse({ error: `Tier not found: ${item.tier_id}` }, 404);
    }
    const qty = item.holder_names.length;
    const view = tierStatuses.get(tier.id);
    const remaining = Math.max(0, tier.quota - tier.sold_count - tier.reserved_count);

    if (tier.sold_count + tier.reserved_count + qty > tier.quota) {
      return jsonResponse(
        {
          error:
            remaining === 0
              ? `La tanda "${tier.name}" está agotada (SOLD OUT).`
              : `La tanda "${tier.name}" no tiene stock suficiente: quedan ${remaining} entrada(s).`,
        },
        409
      );
    }
    if (view?.status === 'finalized') {
      return jsonResponse(
        { error: `La tanda "${tier.name}" finalizó su venta y ya no está disponible.` },
        409
      );
    }
    if (!view?.selectable) {
      return jsonResponse(
        { error: `La tanda "${tier.name}" todavía no está disponible para la venta.` },
        409
      );
    }
    totalAmount += tier.price * qty;
  }

  // 3. Reserve stock atomically for each tier using reserve_tier_quota
  for (const item of body.items) {
    const tier = tiers.find((t) => t.id === item.tier_id);
    if (!tier) {
      return jsonResponse({ error: `Tier not found: ${item.tier_id}` }, 404);
    }
    // Reserve first, then set the expires_at on the order (TTL de reserva: 15 minutos)
    const { data: reserved, error: reserveError } = await supabase.rpc('reserve_tier_quota', {
      p_tier_id: item.tier_id,
      p_quantity: item.holder_names.length,
    });
    if (reserveError || !reserved) {
      console.error('reserve_tier_quota error:', reserveError);
      return jsonResponse(
        { error: `La tanda "${tier.name}" ya no tiene stock disponible.` },
        409
      );
    }
  }

  // 4. Create order in pending status with reserved_until = now + 15 min
  const reservedUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .insert({
      event_id: body.event_id,
      buyer_name: body.buyer_full_name,
      buyer_dni: body.buyer_dni,
      buyer_email: body.buyer_email,
      subtotal_amount: totalAmount,
      discount_amount: 0,
      service_fee_amount: 0,
      total_amount: totalAmount,
      status: 'pending',
      expires_at: reservedUntil,
      show_status_to_attendee: false,
    })
    .select()
    .single();

  if (orderError || !order) {
    console.error('order insert error:', orderError);
    return jsonResponse(
      { error: 'Failed to create order', detail: orderError?.message, code: orderError?.code },
      500
    );
  }

  // 5. Create tickets (pending) with signed QR tokens
  const qrSecret = Deno.env.get('QR_SIGNING_SECRET');
  if (!qrSecret) {
    return jsonResponse({ error: 'Missing QR_SIGNING_SECRET' }, 500);
  }

  // Un qr_token POR ENTRADA (constraint tickets_qr_token_key): el payload
  // orden+tanda+titular es único porque los titulares son únicos en la orden
  // (validado arriba). Antes se generaba uno solo por tanda y fallaba con ≥2.
  const ticketRows: any[] = [];
  for (const item of body.items) {
    for (const holderName of item.holder_names) {
      const { qr_token, qr_signature } = generateQrToken(
        body.event_id,
        `${order.id}|${item.tier_id}|${holderName.trim()}`,
        qrSecret
      );
      ticketRows.push({
        order_id: order.id,
        event_id: body.event_id,
        tier_id: item.tier_id,
        holder_full_name: holderName.trim(),
        qr_token,
        qr_signature,
        category: 'paid',
        status: 'pending',
      });
    }
  }

  const { error: ticketsError } = await supabase.from('tickets').insert(ticketRows);
  if (ticketsError) {
    console.error('tickets insert error:', ticketsError);
    return jsonResponse(
      { error: 'Failed to create tickets', detail: ticketsError.message, code: ticketsError.code },
      500
    );
  }

  // 6. Create Mercado Pago preference (Checkout Pro)
  const mpAccessToken = Deno.env.get('MP_ACCESS_TOKEN');
  if (!mpAccessToken) {
    return jsonResponse({ error: 'Missing MP_ACCESS_TOKEN' }, 500);
  }

  // SITE_URL puede traer barra final (…/NexoPass/); sin normalizar, los
  // back_urls quedaban con doble barra (…/NexoPass//mis-entradas) y React
  // Router no matcheaba la ruta (pantalla en blanco).
  const siteUrl = (Deno.env.get('SITE_URL') ?? '').replace(/\/+$/, '');

  const mpPayload = {
    items: body.items.map((item) => {
      const tier = tiers.find((t) => t.id === item.tier_id)!;
      return {
        title: `${tier.name}`,
        quantity: item.holder_names.length,
        unit_price: tier.price,
        currency_id: 'ARS',
      };
    }),
    external_reference: order.id,
    back_urls: {
      success: `${siteUrl}/mis-entradas`,
      failure: `${siteUrl}/mis-entradas?error=1`,
      pending: `${siteUrl}/mis-entradas?pending=1`,
    },
    notification_url: Deno.env.get('MP_WEBHOOK_URL'),
  };

  const mpResponse = await fetch('https://api.mercadopago.com/checkout/preferences', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${mpAccessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(mpPayload),
  });

  if (!mpResponse.ok) {
    const err = await mpResponse.text();
    console.error('Mercado Pago preference error:', err);
    // Detalle de MP (sin secretos: los errores de la API no incluyen el token)
    // para poder diagnosticar desde el cliente.
    return jsonResponse(
      {
        error: 'Failed to create Mercado Pago preference',
        mp_status: mpResponse.status,
        mp_detail: err.slice(0, 400),
      },
      500
    );
  }

  const mpData = await mpResponse.json();

  // Guardar mp_preference_id en la orden
  const { error: updateError } = await supabase
    .from('orders')
    .update({ mp_preference_id: mpData.id })
    .eq('id', order.id);
  if (updateError) {
    console.error('update order mp_preference_id error:', updateError);
    // No crítico
  }

  // 7. Respond with CreatePreferenceResponse (contrato)
  return jsonResponse({
    order_id: order.id,
    init_point: mpData.init_point,
    sandbox_init_point: mpData.sandbox_init_point,
    reserved_until: reservedUntil,
    total_amount: totalAmount,
  } as CreatePreferenceResponse, 200);
});