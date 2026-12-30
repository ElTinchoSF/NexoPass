import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';
import { generateQrToken } from '../_shared/qr.ts';
import { computeTierStatuses, type TierStatusSource } from '../_shared/tier-status.ts';
import {
  computePaidSale,
  DEFAULT_MP_FEE_RATE,
  round2,
  type FeeConfig,
  type FeePayer,
} from '../_shared/fee-rules.ts';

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
  // Desglose congelado de la venta (S3.1), mismos campos que public.orders
  subtotal_amount: number;
  platform_fee_amount: number;
  mp_fee_amount: number;
}

/** Campos de `public.events` que definen el desglose de fees (S2/S3.1).
 *  `organizer_id`: para el MP Split condicional (S3.3).
 *
 *  `platform_fee_percent` del evento YA NO se usa para el fee de NexoPass:
 *  lo reemplaza `platform_settings.service_fee_rate` (S4 de
 *  odd/tasks/comisiones-acreditacion-visibilidad.md, decisión del humano). */
interface EventFeeRow {
  organizer_id: string;
  fee_payer: FeePayer;
  guest_fee_percent: number | string;
  guest_fee_min: number | string;
  is_sponsored: boolean;
}

/** Tasas globales vigentes (`public.platform_settings`, singleton id = 1).
 *  `numeric` de Postgres puede llegar como número o string según el cliente. */
interface PlatformSettingsRow {
  mp_fee_rate: number | string;
  service_fee_rate: number | string;
}

/** Tasas globales ya normalizadas para el cálculo de la venta. */
interface GlobalFeeRates {
  /** Tasa de Mercado Pago en tanto por uno (0.0777 = 7,77%). */
  mpFeeRate: number;
  /** Fee de NexoPass en PORCENTAJE (3 = 3%), formato de `FeeConfig.platform_fee_percent`. */
  serviceFeePercent: number;
}

/** Fallback si `platform_settings` no se puede leer: misma comisión de MP de
 *  referencia (DEFAULT_MP_FEE_RATE) y el 3% de NexoPass del default del esquema. */
const DEFAULT_SERVICE_FEE_RATE = 0.03;

function isRate(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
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

  // `orders.user_id` sale SIEMPRE del JWT del request, nunca del body: el body
  // lo controla el cliente y aceptarlo seria falsificar la identidad.
  // Sin Authorization, o con un JWT anónimo/inválido/expirado, queda null y la
  // compra de invitados sigue funcionando igual (nunca se rechaza por esto).
  let buyerUserId: string | null = null;
  const authHeader = req.headers.get('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const { data: authData, error: authError } = await supabase.auth.getUser(
        authHeader.slice('Bearer '.length)
      );
      if (!authError && authData?.user?.id) {
        buyerUserId = authData.user.id;
      }
    } catch {
      // Un fallo de GoTrue no debe impedir la compra: se deja user_id en null.
      buyerUserId = null;
    }
  }

  // Fee config del evento (Spec: odd/tasks/comercial-fees-settlement.md, S3.1).
  // Define quién absorbe cada comisión y, por lo tanto, el monto que cobra
  // Mercado Pago. También valida que el evento exista antes de reservar cupo.
  const { data: feeEventData, error: feeEventError } = await supabase
    .from('events')
    .select('organizer_id, fee_payer, guest_fee_percent, guest_fee_min, is_sponsored')
    .eq('id', body.event_id)
    .single();
  if (feeEventError || !feeEventData) {
    return jsonResponse({ error: `Event not found: ${body.event_id}` }, 404);
  }
  // El cliente sin tipar devuelve `any`; se normaliza a FeeConfig con los
  // defaults del esquema por si algún campo llegara nulo.
  const feeEvent = feeEventData as EventFeeRow;
  const rawPayer = String(feeEvent.fee_payer);
  const feePayer: FeePayer =
    rawPayer === 'organizer' || rawPayer === 'split' ? rawPayer : 'buyer';

  // Tasas globales (S4): la comisión de MP y el fee de NexoPass salen de
  // `public.platform_settings` (singleton id = 1), que es lo mismo que lee la
  // vista previa de EventDetailPage, para que el total mostrado y el cobrado no
  // puedan divergir. Nunca bloquea la compra: si la lectura falla se usan los
  // defaults y se avisa en el log (la tabla no tiene secretos).
  const { data: settingsData, error: settingsError } = await supabase
    .from('platform_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();
  const settings = settingsData as PlatformSettingsRow | null;
  const fallbackRates: GlobalFeeRates = {
    mpFeeRate: DEFAULT_MP_FEE_RATE,
    serviceFeePercent: DEFAULT_SERVICE_FEE_RATE * 100,
  };
  let globalRates: GlobalFeeRates = fallbackRates;
  if (settingsError || !settings) {
    console.warn(
      'platform_settings no disponible, se usan las tasas por defecto (MP ' +
        `${DEFAULT_MP_FEE_RATE}, NexoPass ${DEFAULT_SERVICE_FEE_RATE * 100}%): `,
      settingsError?.message ?? 'sin fila id = 1'
    );
  } else {
    const mpFeeRate = Number(settings.mp_fee_rate);
    const serviceFeeRate = Number(settings.service_fee_rate);
    // `service_fee_rate` viene en tanto por uno (0.03) y `computePaidSale`
    // espera el porcentaje (3) en `FeeConfig.platform_fee_percent`.
    globalRates = {
      mpFeeRate: isRate(mpFeeRate) ? mpFeeRate : fallbackRates.mpFeeRate,
      serviceFeePercent: isRate(serviceFeeRate)
        ? serviceFeeRate * 100
        : fallbackRates.serviceFeePercent,
    };
    if (!isRate(mpFeeRate) || !isRate(serviceFeeRate)) {
      console.warn(
        'platform_settings con tasas inválidas, se usa el valor por defecto en los campos inválidos (fila id = 1).'
      );
    }
  }

  const feeConfig: FeeConfig = {
    fee_payer: feePayer,
    platform_fee_percent: globalRates.serviceFeePercent,
    guest_fee_percent: Number(feeEvent.guest_fee_percent ?? 3),
    guest_fee_min: Number(feeEvent.guest_fee_min ?? 300),
    is_sponsored: Boolean(feeEvent.is_sponsored),
  };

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
  let subtotalAmount = 0;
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
    subtotalAmount += tier.price * qty;
  }

  // Desglose de la venta paga, congelado en la orden (S3.1). Con
  // fee_payer = 'buyer' el total sale grossed-up (total = neto / (1 - tasas)):
  // el `amount` de la preferencia de Mercado Pago tiene que ser
  // sale.total_amount, NO el subtotal — con el subtotal se cobra de menos y el
  // organizador no recibe el neto intacto.
  const sale = computePaidSale(subtotalAmount, feeConfig, globalRates.mpFeeRate);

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
      user_id: buyerUserId,
      buyer_name: body.buyer_full_name,
      buyer_dni: body.buyer_dni,
      buyer_email: body.buyer_email,
      subtotal_amount: sale.subtotal_amount,
      discount_amount: 0,
      service_fee_amount: 0,
      mp_fee_amount: sale.mp_fee_amount,
      platform_fee_amount: sale.platform_fee_amount,
      total_amount: sale.total_amount,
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
  //
  // MP Split (Spec: odd/tasks/comercial-fees-settlement.md, S3.3): si el
  // organizador del evento tiene su cuenta de Mercado Pago conectada
  // (organizer_mp_accounts con connected = true), la preferencia se crea CON
  // SU access_token y se le envía `marketplace_fee` con el fee de NexoPass de
  // esta venta. Hoy ningún organizador tiene cuenta conectada (la tabla está
  // vacía), así que este camino es INALCANZABLE en la práctica y el flujo
  // actual queda idéntico: mismo MP_ACCESS_TOKEN y mismo cuerpo de
  // preferencia, sin marketplace_fee.
  //
  // Si la lectura falla (p. ej. la migración 0012 todavía no está aplicada),
  // se IGNORA el error y se sigue con la cuenta propia de NexoPass: mientras
  // no haya cuentas conectadas, el flujo actual no puede romperse. Cuando se
  // active el flujo OAuth, reevaluar si este fallback debe pasar a fail-closed.
  let organizerMpToken: string | null = null;
  let marketplaceFee: number | null = null;
  const { data: mpAccountData, error: mpAccountError } = await supabase
    .from('organizer_mp_accounts')
    .select('access_token')
    .eq('organizer_id', feeEvent.organizer_id)
    .eq('connected', true)
    .maybeSingle();
  const mpAccount = mpAccountData as { access_token: string } | null;
  if (mpAccountError) {
    console.error('organizer_mp_accounts lookup error (se usa la cuenta propia):', mpAccountError);
  } else if (mpAccount && typeof mpAccount.access_token === 'string' && mpAccount.access_token.length > 0) {
    organizerMpToken = mpAccount.access_token;
    // Fee de NexoPass de esta venta: EXACTAMENTE sale.platform_fee_amount,
    // el monto congelado en la orden ($0 si el evento es sponsor, caso en el
    // que marketplace_fee se OMITE por completo).
    if (sale.platform_fee_amount > 0) {
      marketplaceFee = sale.platform_fee_amount;
    }
  }

  const mpAccessToken = organizerMpToken ?? Deno.env.get('MP_ACCESS_TOKEN');
  if (!mpAccessToken) {
    return jsonResponse({ error: 'Missing MP_ACCESS_TOKEN' }, 500);
  }

  // SITE_URL puede traer barra final (…/NexoPass/); sin normalizar, los
  // back_urls quedaban con doble barra (…/NexoPass//mis-entradas) y React
  // Router no matcheaba la ruta (pantalla en blanco).
  const siteUrl = (Deno.env.get('SITE_URL') ?? '').replace(/\/+$/, '');

  // El total de la preferencia DEBE ser sale.total_amount (S3.1): la suma de
  // las tandas da el subtotal, así que cuando el total es mayor (gross-up de
  // buyer o cargo de servicio de split) se agrega una línea de diferencia.
  // Con fee_payer = 'organizer' la diferencia es $0 y no se agrega nada.
  const feeLineAmount = round2(sale.total_amount - sale.subtotal_amount);

  const mpPayload = {
    items: [
      ...body.items.map((item) => {
        const tier = tiers.find((t) => t.id === item.tier_id)!;
        return {
          title: `${tier.name}`,
          quantity: item.holder_names.length,
          unit_price: tier.price,
          currency_id: 'ARS',
        };
      }),
      ...(feeLineAmount > 0
        ? [
            {
              title: 'Gastos de servicio y comisiones',
              quantity: 1,
              unit_price: feeLineAmount,
              currency_id: 'ARS',
            },
          ]
        : []),
    ],
    external_reference: order.id,
    back_urls: {
      success: `${siteUrl}/mis-entradas`,
      failure: `${siteUrl}/mis-entradas?error=1`,
      pending: `${siteUrl}/mis-entradas?pending=1`,
    },
    notification_url: Deno.env.get('MP_WEBHOOK_URL'),
    // MP Split (S3.3) — BLOQUE SIN PROBAR (UNTESTED): sin cuentas conectadas
    // hoy, este camino es inalcanzable y nunca se probó contra la API real.
    //
    // Forma exacta usada (documentación Checkout Pro, preferencia):
    //   "marketplace_fee": <number ARS, 2 decimales>
    // como campo numérico a nivel RAÍZ del body de la preferencia, en la
    // misma moneda que la preferencia (currency_id 'ARS'), creado con el
    // access_token del ORGANIZADOR como Bearer. Mercado Pago lo descuenta del
    // pago y lo transfiere a la cuenta de la plataforma (NexoPass).
    // NOTA: versiones alternativas de API/SDK usan "application_fee" en
    // Payments API (checkout custom) — CONFIRMAR la forma exacta con el
    // humano antes de activar el flujo OAuth.
    // Si el fee es $0 (evento sponsor) el campo se OMITE por completo.
    ...(marketplaceFee !== null ? { marketplace_fee: marketplaceFee } : {}),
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
    total_amount: sale.total_amount,
    subtotal_amount: sale.subtotal_amount,
    platform_fee_amount: sale.platform_fee_amount,
    mp_fee_amount: sale.mp_fee_amount,
  } as CreatePreferenceResponse, 200);
});