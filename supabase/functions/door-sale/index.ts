import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';
import { generateQrToken } from '../_shared/qr.ts';
import { computePaidSale, type FeeConfig, type FeePayer } from '../_shared/fee-rules.ts';

// ============================================================================
// door-sale — Venta en puerta / Efectivo
// Spec: odd/tasks/comercial-fees-settlement.md, T6, S4.
//
// Las ventas en puerta NO se pueden insertar desde el navegador:
//   * public.orders no tiene política INSERT para browsers (default deny);
//   * confirm_order_payment solo es ejecutable por service_role;
//   * los QR se firman con QR_SIGNING_SECRET, que nunca puede llegar al cliente.
// Por eso el flujo pasa por esta Edge Function con el cliente service-role,
// igual que create-preference. La autorización se deriva SIEMPRE del JWT que
// llega en el header Authorization (nunca de un rol enviado por el cliente).
// ============================================================================

// ===== Types =====
type DoorSalePaymentMethod = 'cash' | 'door_transfer';

interface DoorSaleRequest {
  event_id: string;
  tier_id: string;
  quantity: number;
  payment_method: DoorSalePaymentMethod;
  /** Nombre del titular; default "Asistente en puerta" si el cliente lo omite. */
  holder_full_name?: string;
  buyer_email?: string;
  buyer_dni?: string;
  /** true = marcar las entradas como ingresadas ahora (status 'used'). */
  mark_used?: boolean;
}

interface DoorSaleTicket {
  id: string;
  holder_full_name: string;
  qr_token: string;
  qr_signature: string;
  status: string;
}

interface DoorSaleResponse {
  order_id: string;
  payment_method: DoorSalePaymentMethod;
  // Desglose congelado de la venta (S2/S3.1), mismos campos que public.orders
  subtotal_amount: number;
  platform_fee_amount: number;
  mp_fee_amount: number;
  total_amount: number;
  mark_used: boolean;
  tickets: DoorSaleTicket[];
}

/**
 * Fee de NexoPass por defecto (tanto por uno). Es el mismo valor que usan
 * `create-preference`, `EventDetailPage` y `OrganizerDashboardPage` cuando
 * `platform_settings` no se puede leer. Si cambia hay que cambiarlo en los
 * cuatro lugares (follow-up: subirlo a `_shared/fee-rules.ts`).
 */
const DEFAULT_SERVICE_FEE_RATE = 0.03;

/** Campos de `public.events` para autorizar y desglosar la venta. */
interface DoorSaleEventRow {
  organizer_id: string | null;
  created_by: string | null;
  fee_payer: FeePayer;
  guest_fee_percent: number | string;
  guest_fee_min: number | string;
  is_sponsored: boolean;
}

// ===== Deno Edge Function =====
Deno.serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return jsonResponse({}, 200);
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Método no permitido.' }, 405);
  }

  // Parse request
  let body: DoorSaleRequest;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'JSON inválido.' }, 400);
  }

  // ===== 1. Validar entrada =====
  if (!body.event_id || typeof body.event_id !== 'string') {
    return jsonResponse({ error: 'Falta el event_id de la venta.' }, 400);
  }
  if (!body.tier_id || typeof body.tier_id !== 'string') {
    return jsonResponse({ error: 'Falta el tier_id de la tanda a vender.' }, 400);
  }
  const quantity = Number(body.quantity);
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return jsonResponse(
      { error: 'La cantidad debe ser un número entero mayor a 0.', detail: `quantity recibido: ${JSON.stringify(body.quantity)}` },
      400
    );
  }
  const paymentMethod = body.payment_method;
  if (paymentMethod !== 'cash' && paymentMethod !== 'door_transfer') {
    return jsonResponse(
      {
        error: 'Método de pago inválido: usá "cash" (Efectivo) o "door_transfer" (Transferencia en puerta).',
        detail: `payment_method recibido: ${JSON.stringify(body.payment_method)}`,
      },
      400
    );
  }
  const markUsed = body.mark_used === true;
  const holderFullName = (body.holder_full_name ?? '').trim() || 'Asistente en puerta';
  const buyerEmail = (body.buyer_email ?? '').trim();
  const buyerDni = (body.buyer_dni ?? '').trim();

  // ===== Cliente admin (service_role) =====
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    return jsonResponse({ error: 'Faltan variables de entorno de Supabase.' }, 500);
  }
  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

  // ===== 2. Autorización desde el JWT verificado (nunca del body) =====
  const authHeader = req.headers.get('Authorization') ?? '';
  const jwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!jwt) {
    return jsonResponse(
      { error: 'No autorizado: falta el token de autenticación.', detail: 'Enviá el header "Authorization: Bearer <jwt>".' },
      401
    );
  }
  const { data: authData, error: authError } = await supabase.auth.getUser(jwt);
  if (authError || !authData?.user) {
    return jsonResponse(
      { error: 'No autorizado: token de autenticación inválido o vencido.', detail: authError?.message },
      401
    );
  }
  // Identidad del llamante SIEMPRE derivada del JWT verificado.
  const callerId = authData.user.id;

  // Rol global del perfil (admin / organizer / attendee).
  const { data: profileRow, error: profileError } = await supabase
    .from('profiles')
    .select('global_role')
    .eq('id', callerId)
    .maybeSingle();
  if (profileError) {
    return jsonResponse(
      { error: 'No se pudo verificar tu perfil.', detail: profileError.message },
      500
    );
  }

  // Evento: dueño + config de fees (S2/S3.1). También valida que exista.
  const { data: eventRow, error: eventError } = await supabase
    .from('events')
    .select('organizer_id, created_by, fee_payer, guest_fee_percent, guest_fee_min, is_sponsored')
    .eq('id', body.event_id)
    .maybeSingle();
  if (eventError) {
    return jsonResponse(
      { error: 'No se pudo cargar el evento.', detail: eventError.message },
      500
    );
  }
  if (!eventRow) {
    return jsonResponse({ error: `Evento no encontrado: ${body.event_id}` }, 404);
  }
  const event = eventRow as DoorSaleEventRow;

  // Membresía en event_staff para ESTE evento (rol que puede vender).
  const { data: staffRow, error: staffError } = await supabase
    .from('event_staff')
    .select('staff_role')
    .eq('event_id', body.event_id)
    .eq('user_id', callerId)
    .maybeSingle();
  if (staffError) {
    return jsonResponse(
      { error: 'No se pudo verificar tu membresía en el evento.', detail: staffError.message },
      500
    );
  }

  // Puede vender en puerta quien administra ESTE evento:
  //   * admin global (profiles.global_role = 'admin');
  //   * el organizador del evento (profiles.global_role = 'organizer' y es el
  //     dueño: events.organizer_id / events.created_by) — un organizer ajeno al
  //     evento NO vende, porque no "administra" ese event_id;
  //   * cualquier dueño del evento (aunque su rol global haya cambiado);
  //   * miembros de event_staff con rol que vende: co_organizer | collaborator.
  // bar_staff NO vende (es rol de buffet/cantina). Nunca se confía en un rol
  // enviado por el cliente: todo sale del JWT verificado + tablas de la BD.
  const globalRole = String(profileRow?.global_role ?? 'attendee');
  const ownsEvent = event.organizer_id === callerId || event.created_by === callerId;
  const staffRole = staffRow?.staff_role ?? null;
  const canSellAtDoor =
    globalRole === 'admin' ||
    (globalRole === 'organizer' && ownsEvent) ||
    ownsEvent ||
    staffRole === 'co_organizer' ||
    staffRole === 'collaborator';
  if (!canSellAtDoor) {
    return jsonResponse(
      {
        error: 'No tenés permiso para registrar ventas en puerta para este evento.',
        detail:
          'Se requiere ser admin, el organizador del evento o miembro del equipo con rol co_organizer / collaborator.',
      },
      403
    );
  }

  // Tasas globales (S4): el fee de NexoPass sale de `platform_settings`
  // (singleton id = 1), igual que en create-preference y en la vista previa
  // de EventDetailPage, para que lo cobrado en puerta y lo cobrado online no
  // puedan divergir. Nunca bloquea la venta: si la lectura falla se usa el
  // default y se avisa en el log (la tabla no tiene secretos).
  const { data: settingsData, error: settingsError } = await supabase
    .from('platform_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();
  let serviceFeePercent = DEFAULT_SERVICE_FEE_RATE * 100;
  if (settingsError || !settingsData) {
    console.warn(
      'door-sale: platform_settings no disponible, se usa el fee por defecto:',
      settingsError?.message ?? 'sin fila id = 1'
    );
  } else {
    const configured = Number(
      (settingsData as { service_fee_rate?: number | string }).service_fee_rate
    );
    if (Number.isFinite(configured) && configured >= 0.03 && configured <= 0.05) {
      serviceFeePercent = configured * 100;
    } else {
      console.warn('door-sale: service_fee_rate invalido, se usa el fee por defecto');
    }
  }

  // Config de fees del evento (desglose congelado, S2/S3.1).
  const rawPayer = String(event.fee_payer);
  const feePayer: FeePayer =
    rawPayer === 'organizer' || rawPayer === 'split' ? rawPayer : 'buyer';
  const feeConfig: FeeConfig = {
    fee_payer: feePayer,
    // Fee de NexoPass global (S4): ya NO sale de events.platform_fee_percent.
    platform_fee_percent: serviceFeePercent,
    guest_fee_percent: Number(event.guest_fee_percent ?? 3),
    guest_fee_min: Number(event.guest_fee_min ?? 300),
    is_sponsored: Boolean(event.is_sponsored),
  };

  // ===== 3. Tanda (debe pertenecer al evento) =====
  const { data: tierRow, error: tierError } = await supabase
    .from('ticket_tiers')
    .select('id, event_id, name, price, quota, sold_count, reserved_count')
    .eq('id', body.tier_id)
    .eq('event_id', body.event_id)
    .maybeSingle();
  if (tierError) {
    return jsonResponse(
      { error: 'No se pudo cargar la tanda.', detail: tierError.message },
      500
    );
  }
  if (!tierRow) {
    return jsonResponse({ error: 'La tanda no existe o no pertenece a este evento.' }, 404);
  }
  const tier = tierRow as {
    id: string;
    name: string;
    price: number | string;
    quota: number;
    sold_count: number;
    reserved_count: number;
  };

  // ===== 4. Liberar reservas vencidas y reservar cupo (mismo camino auditado
  //         que create-preference: la aritmética de stock vive en
  //         reserve_tier_quota, no acá) =====
  const { error: releaseError } = await supabase.rpc('release_expired_orders');
  if (releaseError) {
    console.error('release_expired_orders error:', releaseError);
    return jsonResponse(
      { error: 'No se pudieron liberar las reservas vencidas.', detail: releaseError.message },
      500
    );
  }

  const unitPrice = Number(tier.price);
  const remaining = Math.max(0, tier.quota - tier.sold_count - tier.reserved_count);
  if (tier.sold_count + tier.reserved_count + quantity > tier.quota) {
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

  const { data: reserved, error: reserveError } = await supabase.rpc('reserve_tier_quota', {
    p_tier_id: tier.id,
    p_quantity: quantity,
  });
  if (reserveError || !reserved) {
    console.error('reserve_tier_quota error:', reserveError);
    return jsonResponse(
      { error: `La tanda "${tier.name}" ya no tiene stock disponible.` },
      409
    );
  }

  // ===== 5. Orden con el desglose CONGELADO (S2/S3.1) =====
  // computePaidSale(subtotal, cfg, 0): mpFeeRate 0 porque no hay cobro online.
  // Si is_sponsored = true, platform_fee_amount ya sale en $0 del helper.
  const sale = computePaidSale(unitPrice * quantity, feeConfig, 0);

  // TTL de reserva: 15 minutos (si el flujo falla a mitad de camino,
  // release_expired_orders limpia la orden en la próxima venta).
  const reservedUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .insert({
      event_id: body.event_id,
      buyer_name: holderFullName,
      buyer_dni: buyerDni,
      buyer_email: buyerEmail,
      subtotal_amount: sale.subtotal_amount,
      discount_amount: 0,
      service_fee_amount: 0,
      mp_fee_amount: sale.mp_fee_amount,
      platform_fee_amount: sale.platform_fee_amount,
      total_amount: sale.total_amount,
      payment_method: paymentMethod,
      status: 'pending',
      expires_at: reservedUntil,
      show_status_to_attendee: false,
    })
    .select('id')
    .single();

  if (orderError || !order) {
    console.error('order insert error:', orderError);
    return jsonResponse(
      {
        error: 'No se pudo crear la orden de venta en puerta.',
        detail: orderError?.message,
        code: orderError?.code,
      },
      500
    );
  }

  // ===== 6. Entradas con QR firmado (igual que create-preference) =====
  const qrSecret = Deno.env.get('QR_SIGNING_SECRET');
  if (!qrSecret) {
    return jsonResponse({ error: 'Falta QR_SIGNING_SECRET en la Edge Function.' }, 500);
  }

  // 1 entrada = 1 nombre único (regla de negocio): con cantidad > 1 sobre el
  // mismo nombre se sufija " (n)" para que cada titular sea distinto y el
  // qr_token (payload orden|tanda|titular) no choque con tickets_qr_token_key.
  const ticketRows: Record<string, unknown>[] = [];
  for (let i = 0; i < quantity; i++) {
    const holderName = quantity === 1 ? holderFullName : `${holderFullName} (${i + 1})`;
    const { qr_token, qr_signature } = generateQrToken(
      body.event_id,
      `${order.id}|${tier.id}|${holderName}`,
      qrSecret
    );
    ticketRows.push({
      order_id: order.id,
      event_id: body.event_id,
      tier_id: tier.id,
      holder_full_name: holderName,
      qr_token,
      qr_signature,
      category: 'paid',
      status: 'pending',
    });
  }

  const { data: insertedTickets, error: ticketsError } = await supabase
    .from('tickets')
    .insert(ticketRows)
    .select('id, holder_full_name, qr_token, qr_signature, status');
  if (ticketsError || !insertedTickets) {
    console.error('tickets insert error:', ticketsError);
    return jsonResponse(
      {
        error: 'No se pudieron crear las entradas de la venta en puerta.',
        detail: ticketsError?.message,
        code: ticketsError?.code,
      },
      500
    );
  }

  // ===== 7. Confirmar la venta (status 'paid', reserved_count → sold_count,
  //         entradas 'pending' → 'valid'). Solo service_role puede ejecutarla. =====
  const { data: confirmData, error: confirmError } = await supabase.rpc(
    'confirm_order_payment',
    { p_order_id: order.id, p_mp_payment_id: null }
  );
  if (confirmError) {
    console.error('confirm_order_payment error:', confirmError);
    return jsonResponse(
      {
        error: 'No se pudo confirmar la venta en puerta.',
        detail: confirmError.message,
      },
      500
    );
  }
  const confirmResult = confirmData as { confirmed?: boolean; reason?: string } | null;
  if (!confirmResult?.confirmed) {
    const reason = confirmResult?.reason ?? 'sin detalle';
    return jsonResponse(
      {
        error: 'No se pudo confirmar la venta en puerta.',
        detail: `confirm_order_payment respondió confirmed=false (reason: ${reason}).`,
      },
      500
    );
  }

  // ===== 8. Marcar como ingresada ahora (opcional) =====
  let tickets: DoorSaleTicket[] = (insertedTickets as DoorSaleTicket[]) ?? [];
  if (markUsed) {
    const usedAt = new Date().toISOString();
    const { error: usedError } = await supabase
      .from('tickets')
      .update({ status: 'used', used_at: usedAt })
      .eq('order_id', order.id);
    if (usedError) {
      console.error('tickets mark used error:', usedError);
      return jsonResponse(
        {
          error: 'La venta quedó registrada, pero no se pudo marcar como ingresada.',
          detail: usedError.message,
        },
        500
      );
    }
    tickets = tickets.map((t) => ({ ...t, status: 'used' }));
  }

  // ===== 9. Respuesta: orden + entradas con qr_token para mostrar el QR ya =====
  return jsonResponse(
    {
      order_id: order.id,
      payment_method: paymentMethod,
      subtotal_amount: sale.subtotal_amount,
      platform_fee_amount: sale.platform_fee_amount,
      mp_fee_amount: sale.mp_fee_amount,
      total_amount: sale.total_amount,
      mark_used: markUsed,
      tickets,
    } as DoorSaleResponse,
    200
  );
});
