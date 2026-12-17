import type { ScanResultType, TicketCategory, TicketStatus } from './database';

export interface CreatePreferenceItem {
  tier_id: string;
  holder_names: string[]; // Longitud exacta = cantidad solicitada en esa tanda
}

export interface CreatePreferenceRequest {
  event_id: string;
  buyer_full_name: string;
  buyer_email: string;
  buyer_dni: string;
  items: CreatePreferenceItem[];
  promo_code?: string;
  ref_code?: string;
}

export interface CreatePreferenceResponse {
  order_id: string;
  init_point: string;
  sandbox_init_point: string;
  reserved_until: string;
  total_amount: number;
}

export interface RecoverTicketsRequest {
  buyer_email: string;
  buyer_dni: string;
  event_id?: string;
}

export interface RecoveredTicketView {
  ticket_id: string;
  event_id: string;
  event_title: string;
  event_starts_at: string;
  venue_name: string;
  holder_full_name: string;
  tier_name: string | null;
  category: TicketCategory;
  status: TicketStatus;
  qr_token: string;
  qr_signature: string;
  valid_until: string | null;
}

export interface RecoverTicketsResponse {
  tickets: RecoveredTicketView[];
}

export interface OfflineScanEntry {
  local_scan_id: string;
  qr_token: string;
  scanned_at: string;
  device_id: string;
  local_result: ScanResultType;
}

export interface SyncOfflineScansRequest {
  event_id: string;
  scans: OfflineScanEntry[];
}

export interface SyncOfflineScansResponse {
  synced_count: number;
  conflicts: Array<{
    qr_token: string;
    reason: string;
    first_used_at: string | null;
  }>;
}
