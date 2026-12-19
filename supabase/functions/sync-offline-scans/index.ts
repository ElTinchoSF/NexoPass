import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';

// ===== Types (contract from src/types/api.ts) =====
type ScanResultType =
  | 'valid'
  | 'already_used'
  | 'invalid'
  | 'expired_time_window'
  | 'cancelled_or_refunded'
  | 'conflict';

interface OfflineScanEntry {
  local_scan_id: string;
  qr_token: string;
  scanned_at: string;
  device_id: string;
  local_result: ScanResultType;
}

interface SyncOfflineScansRequest {
  event_id: string;
  scans: OfflineScanEntry[];
}

interface SyncOfflineScansResponse {
  synced_count: number;
  conflicts: Array<{
    qr_token: string;
    reason: string;
    first_used_at: string | null;
  }>;
}

// ===== Local DB row shapes (0001_initial_schema.sql + 0002_align_contracts.sql) =====
interface TicketScanRow {
  id: string;
  status: string;
  used_at: string | null;
}

interface TicketAuditLogInsert {
  ticket_id: string | null; // nullable desde 0002: permite auditar qr_token inexistentes
  event_id: string;
  actor_id: null;
  action: string;
  previous_value: string | null;
  new_value: string | null;
  device_timestamp: string | null;
}

type SupabaseAdmin = ReturnType<typeof createClient>;

// Límite de longitud para tokens crudos de qr_token persistidos en auditoría
// (blindaje pedido en Fase 5 S6: máximo 120 caracteres en new_value)
const SAFE_QR_TOKEN_MAX = 120;

// Log de auditoría: cualquier fallo (constraint, red, esquema) se loguea y NUNCA
// se propaga — un fallo de auditoría no puede abortar el bucle de sync ni
// devolver HTTP 500 en plena puerta (blindaje pedido en Fase 5 S6).
async function insertAuditLog(supabase: SupabaseAdmin, row: TicketAuditLogInsert): Promise<void> {
  try {
    const { error } = await supabase.from('ticket_audit_logs').insert(row);
    if (error) {
      console.error('sync-offline-scans audit log insert error:', error);
    }
  } catch (auditError) {
    console.error('sync-offline-scans audit log exception:', auditError);
  }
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

  try {
    // Parse request
    let body: SyncOfflineScansRequest;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON' }, 400);
    }

    // Validate required fields
    if (typeof body.event_id !== 'string' || body.event_id.trim() === '' || !Array.isArray(body.scans)) {
      return jsonResponse({ error: 'Missing or invalid event_id or scans' }, 400);
    }

    // Initialize Supabase client (service role — server-side only)
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseServiceRoleKey) {
      console.error('Missing Supabase env vars');
      return jsonResponse({ error: 'Supabase env vars missing' }, 500);
    }

    const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

    let syncedCount = 0;
    const conflicts: SyncOfflineScansResponse['conflicts'] = [];

    // Procesar secuencialmente: cada UPDATE condicional es la disputa atómica de cupo de uso
    for (const scan of body.scans) {
      try {
        // 1. Buscar la entrada por qr_token + event_id
        const { data, error: ticketError } = await supabase
          .from('tickets')
          .select('id, status, used_at')
          .eq('qr_token', scan.qr_token)
          .eq('event_id', body.event_id)
          .maybeSingle();

        if (ticketError) {
          console.error('sync-offline-scans ticket query error:', ticketError);
          continue;
        }

        const ticket = data as TicketScanRow | null;

        // 2. No existe: desde 0002_align_contracts.sql ticket_id es nullable en
        //    ticket_audit_logs, así que el intento con qr_token inexistente se audita.
        if (!ticket) {
          // Tolerancia total al tipo: null/undefined/valor raro nunca lanza
          // TypeError (el slice corre sobre un string ya coercido y acotado),
          // y el mismo token acotado se usa en el log para no exponerlo completo.
          const safeToken = String(scan.qr_token ?? '').slice(0, SAFE_QR_TOKEN_MAX);
          await insertAuditLog(supabase, {
            ticket_id: null,
            event_id: body.event_id,
            actor_id: null,
            action: 'scanned_invalid',
            previous_value: null,
            new_value: `qr_token inexistente: ${safeToken}`,
            device_timestamp: scan.scanned_at,
          });
          console.warn(`sync-offline-scans: ticket not found for qr_token=${safeToken}`);
          continue;
        }

        // 3. Estado distinto de 'valid' Y sin uso previo: solo registrar el
        //    intento. Un ticket 'used' (o con used_at) cae abajo, en la ruta de
        //    conflicto — era un doble escaneo/offline, no un QR inválido.
        if (ticket.status !== 'valid' && ticket.used_at === null) {
          await insertAuditLog(supabase, {
            ticket_id: ticket.id,
            event_id: body.event_id,
            actor_id: null,
            action: 'scanned_invalid',
            previous_value: ticket.status,
            new_value: scan.local_result,
            device_timestamp: scan.scanned_at,
          });
          continue;
        }

        // 4. 'valid' sin usar: reclamo atómico en una sola sentencia condicional
        if (ticket.used_at === null) {
          const { data: claimed, error: claimError } = await supabase
            .from('tickets')
            .update({ status: 'used', used_at: scan.scanned_at })
            .eq('id', ticket.id)
            .eq('status', 'valid')
            .is('used_at', null)
            .select('id');

          if (claimError) {
            console.error('sync-offline-scans claim update error:', claimError);
            continue;
          }

          if (claimed && claimed.length > 0) {
            syncedCount++;
            await insertAuditLog(supabase, {
              ticket_id: ticket.id,
              event_id: body.event_id,
              actor_id: null,
              action: 'scanned_ok',
              previous_value: null,
              new_value: 'offline_sync', // sustituto del flag inexistente is_offline_sync
              device_timestamp: scan.scanned_at,
            });
            continue;
          }
          // 0 filas: otro dispositivo la reclamó primero → conflicto
        }

        // 5. Conflicto: ya usada antes de sincronizar (o reclamada por otro dispositivo)
        // Si el SELECT inicial no la vio usada pero el reclamo perdió 0 filas, releer
        // used_at para reportar el primer ingreso real (lo escribió el otro dispositivo).
        let firstUsedAt = ticket.used_at;
        if (firstUsedAt === null) {
          const { data: freshRow } = await supabase
            .from('tickets')
            .select('used_at')
            .eq('id', ticket.id)
            .maybeSingle();
          firstUsedAt = (freshRow as { used_at: string | null } | null)?.used_at ?? null;
        }

        // has_sync_conflict está garantizado por 0002_align_contracts.sql: esta
        // actualización ya no es best-effort por esquema. Un error aquí es una
        // falla real de la BD; se loguea y no aborta la sync (el conflicto ya
        // queda reportado en la respuesta y en ticket_audit_logs).
        const { error: conflictFlagError } = await supabase
          .from('tickets')
          .update({ has_sync_conflict: true })
          .eq('id', ticket.id);
        if (conflictFlagError) {
          console.error('sync-offline-scans has_sync_conflict update error:', conflictFlagError);
        }

        await insertAuditLog(supabase, {
          ticket_id: ticket.id,
          event_id: body.event_id,
          actor_id: null,
          action: 'offline_conflict',
          previous_value: firstUsedAt,
          new_value: scan.scanned_at,
          device_timestamp: scan.scanned_at,
        });

        conflicts.push({
          qr_token: scan.qr_token,
          reason: 'Entrada ya usada antes de sincronizar',
          first_used_at: firstUsedAt,
        });
      } catch (scanError) {
        // 6. Un escaneo con error no aborta el resto de la cola
        console.error('sync-offline-scans scan processing error:', scanError);
      }
    }

    return jsonResponse({ synced_count: syncedCount, conflicts } as SyncOfflineScansResponse, 200);
  } catch (error) {
    console.error('sync-offline-scans unexpected error:', error);
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
});
