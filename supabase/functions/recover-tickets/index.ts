import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';

// ===== Types (contract from src/types/api.ts) =====
interface RecoverTicketsRequest {
  buyer_email: string;
  buyer_dni: string;
  event_id?: string;
}

interface RecoveredTicketView {
  ticket_id: string;
  event_id: string;
  event_title: string;
  event_starts_at: string;
  venue_name: string;
  holder_full_name: string;
  tier_name: string | null;
  category: string;
  status: string;
  qr_token: string;
  qr_signature: string;
  valid_until: string | null;
}

interface RecoverTicketsResponse {
  tickets: RecoveredTicketView[];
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
  let body: RecoverTicketsRequest;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON' }, 400);
  }

  // Validate required fields
  if (!body.buyer_email || !body.buyer_dni) {
    return jsonResponse({ error: 'Missing buyer_email or buyer_dni' }, 400);
  }

  // Initialize Supabase client (service role)
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    console.error('Missing Supabase env vars');
    return jsonResponse({ error: 'Supabase env vars missing' }, 500);
  }

  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

  // Query orders paid matching buyer email and dni (case-insensitive)
  let ordersQuery = supabase
    .from('orders')
    .select('id, event_id, buyer_email, buyer_dni, show_status_to_attendee')
    .eq('status', 'paid')
    .ilike('buyer_email', body.buyer_email.toLowerCase());

  if (body.event_id) {
    ordersQuery = ordersQuery.eq('event_id', body.event_id);
  }

  const { data: orders, error: ordersError } = await ordersQuery;

  if (ordersError) {
    console.error('recover-tickets orders query error:', ordersError);
    return jsonResponse({ error: 'Database error' }, 500);
  }

  if (!orders || orders.length === 0) {
    return jsonResponse({ tickets: [] } as RecoverTicketsResponse, 200);
  }

  // DNI match: normalize to digits only
  const dniDigits = body.buyer_dni.replace(/\D/g, '');
  const matchingOrderIds: string[] = [];
  const ordersMap = new Map<string, { show_status_to_attendee: boolean }>();

  for (const order of orders) {
    const orderDniDigits = order.buyer_dni.replace(/\D/g, '');
    if (orderDniDigits !== dniDigits) continue;
    matchingOrderIds.push(order.id);
    ordersMap.set(order.id, { show_status_to_attendee: order.show_status_to_attendee ?? false });
  }

  if (matchingOrderIds.length === 0) {
    return jsonResponse({ tickets: [] } as RecoverTicketsResponse, 200);
  }

  // Query tickets belonging to matching orders, joined with event and tier
  const { data: tickets, error: ticketsError } = await supabase
    .from('tickets')
    .select(`
      id,
      event_id,
      holder_full_name,
      category,
      status,
      qr_token,
      qr_signature,
      valid_until,
      tier_id,
      events!inner (id, title, starts_at, venue_name)
    `)
    .in('order_id', matchingOrderIds);

  if (ticketsError) {
    console.error('recover-tickets tickets query error:', ticketsError);
    return jsonResponse({ error: 'Database error' }, 500);
  }

  if (!tickets || tickets.length === 0) {
    return jsonResponse({ tickets: [] } as RecoverTicketsResponse, 200);
  }

  // Filter statuses: only valid/used, or cancelled/refunded if show_status_to_attendee=true
  const visibleStatuses = ['valid', 'used'];
  const recovered: RecoveredTicketView[] = [];

  for (const ticket of tickets as any) {
    const orderInfo = ordersMap.get(ticket.order_id);
    const showStatus = orderInfo?.show_status_to_attendee ?? false;
    const isVisible = visibleStatuses.includes(ticket.status) || (showStatus && (ticket.status === 'cancelled' || ticket.status === 'refunded'));

    if (!isVisible) continue;

    const event = ticket.events ?? null;
    recovered.push({
      ticket_id: ticket.id,
      event_id: ticket.event_id,
      event_title: event?.title ?? '',
      event_starts_at: event?.starts_at ?? '',
      venue_name: event?.venue_name ?? '',
      holder_full_name: ticket.holder_full_name,
      tier_name: null, // tier_name not fetched; would require join with ticket_tiers
      category: ticket.category,
      status: ticket.status,
      qr_token: ticket.qr_token,
      qr_signature: ticket.qr_signature,
      valid_until: ticket.valid_until,
    });
  }

  return jsonResponse({ tickets: recovered } as RecoverTicketsResponse, 200);
});