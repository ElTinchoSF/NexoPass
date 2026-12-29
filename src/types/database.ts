export type UserGlobalRole = 'admin' | 'organizer' | 'attendee';
export type EventMemberRole = 'organizer' | 'co_organizer' | 'collaborator' | 'bar_staff';
export type EventStatus = 'draft' | 'published' | 'paused' | 'finished' | 'cancelled';
export type MpPaymentMode = 'centralized' | 'organizer_oauth';
export type OrderStatus = 'pending' | 'paid' | 'expired' | 'cancelled' | 'refunded';
export type TicketCategory = 'paid' | 'guest' | 'special_guest';
export type TicketStatus = 'pending' | 'valid' | 'used' | 'cancelled' | 'refunded';
export type ScanResultType =
  | 'valid'
  | 'already_used'
  | 'invalid'
  | 'expired_time_window'
  | 'cancelled_or_refunded'
  | 'conflict';
export type DiscountType = 'percentage' | 'fixed_amount';
/** Quién asume el fee en ventas pagas (`events.fee_payer`). */
export type FeePayer = 'buyer' | 'organizer' | 'split';
/** Estado de la liquidación del evento (`events.settlement_status`). */
export type SettlementStatus = 'pending' | 'paid' | 'waived';
/** Cómo se pagó la orden (`orders.payment_method`). */
export type OrderPaymentMethod = 'mercadopago' | 'cash' | 'door_transfer';

export interface SpecialGuestPerks {
  free_drinks?: number;
  drinks_redeemed?: number;
  cache_amount?: number;
  notes?: string;
}

export interface Profile {
  id: string;
  email: string;
  full_name: string | null;
  dni: string | null;
  global_role: UserGlobalRole;
  mp_user_id: string | null;
  created_at: string;
  updated_at: string;
}

/** Alineado 1:1 con `public.events` (`0001` + `0003` + `0011`). */
export interface EventRecord {
  id: string;
  organizer_id: string;
  slug: string;
  title: string;
  description: string | null;
  venue_name: string;
  venue_address: string | null;
  starts_at: string;
  ends_at: string;
  total_capacity: number;
  status: EventStatus;
  is_published: boolean;
  mp_mode: MpPaymentMode;
  service_fee_percent: number;
  fee_paid_by_attendee: boolean;
  fee_payer: FeePayer;
  platform_fee_percent: number;
  guest_fee_percent: number;
  guest_fee_min: number;
  is_sponsored: boolean;
  settlement_status: SettlementStatus;
  has_buffet_module: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/** Alineado 1:1 con `public.ticket_tiers` (`supabase/migrations/0001_initial_schema.sql` + `0009`). */
export interface TicketTier {
  id: string;
  event_id: string;
  name: string;
  price: number;
  quota: number;
  sold_count: number;
  reserved_count: number;
  starts_at: string | null;
  ends_at: string | null;
  is_active: boolean;
  sector: string;
  sort_order: number;
  auto_advance: boolean;
}

/**
 * Alineado 1:1 con `public.orders`. Los campos que existían acá y no en la DB
 * (`buyer_user_id`, `buyer_full_name`, `reserved_until`, `mp_status_detail`,
 * `status_reason`) fueron removidos: `buyer_full_name` y `reserved_until`
 * siguen existiendo pero en el contrato de `src/types/api.ts` (request/response
 * de create-preference), que es donde corresponde.
 */
export interface OrderRecord {
  id: string;
  event_id: string;
  user_id: string | null;
  buyer_name: string;
  buyer_email: string;
  buyer_dni: string;
  subtotal_amount: number;
  discount_amount: number;
  service_fee_amount: number;
  mp_fee_amount: number;
  platform_fee_amount: number;
  payment_method: OrderPaymentMethod;
  total_amount: number;
  status: OrderStatus;
  show_status_to_attendee: boolean;
  expires_at: string | null;
  mp_preference_id: string | null;
  mp_payment_id: string | null;
  promoter_id: string | null;
  promo_code_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface TicketRecord {
  id: string;
  order_id: string | null;
  event_id: string;
  tier_id: string | null;
  holder_full_name: string;
  category: TicketCategory;
  status: TicketStatus;
  show_status_to_attendee: boolean;
  qr_token: string;
  qr_signature: string;
  perks: SpecialGuestPerks;
  platform_fee_amount: number;
  valid_until: string | null;
  promoter_id: string | null;
  used_at: string | null;
  used_by: string | null;
  has_sync_conflict: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface Database {
  public: {
    Tables: {
      profiles: { Row: Profile; Insert: Partial<Profile> & { id: string; email: string }; Update: Partial<Profile> };
      events: { Row: EventRecord; Insert: Partial<EventRecord>; Update: Partial<EventRecord> };
      ticket_tiers: { Row: TicketTier; Insert: Partial<TicketTier>; Update: Partial<TicketTier> };
      orders: { Row: OrderRecord; Insert: Partial<OrderRecord>; Update: Partial<OrderRecord> };
      tickets: { Row: TicketRecord; Insert: Partial<TicketRecord>; Update: Partial<TicketRecord> };
    };
  };
}
