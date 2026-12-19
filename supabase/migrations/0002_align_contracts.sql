-- ============================================================================
-- 0002_align_contracts.sql
-- Fase 5 — Alineación de contratos de BD con el frontend (src/types/database.ts)
--
-- CRITERIO ÚNICO DE NOMBRES DE TABLAS: se mantienen los nombres de 0001
-- (`event_staff` y `ticket_audit_logs`). NO se crean vistas ni tablas de
-- compatibilidad con `event_members` / `ticket_holder_edits` (no existen en el
-- esquema): el código ya está unificado sobre los nombres de 0001 — decisión
-- del usuario "Mantener 0001" registrada en odd/tasks/fase4-gate-scanner.md (L2).
-- Este archivo es SQL limpio, idempotente y no modifica 0001.
--
-- Nota sobre el enum: PostgreSQL no permite eliminar valores de un enum sin
-- recrear el tipo (con riesgo de reescritura de tablas). `ticket_status` queda
-- con 'active' como valor legado inerte; el código solo usa los 5 valores
-- objetivo. Todas las operaciones son seguras de repetir (IF NOT EXISTS).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. enum public.ticket_status: agregar los valores que usa el frontend
--    (src/types/database.ts: 'pending' | 'valid' | 'used' | 'cancelled' | 'refunded').
--    0001 lo crea como ('active', 'used', 'cancelled', 'refunded').
--    PG >= 12 permite ADD VALUE dentro de la transacción de la migración siempre
--    que el valor nuevo no se use en la misma transacción (acá no se usa).
-- ----------------------------------------------------------------------------
alter type public.ticket_status add value if not exists 'pending';
alter type public.ticket_status add value if not exists 'valid';

-- ----------------------------------------------------------------------------
-- 2. tickets.has_sync_conflict: lo usan sync-offline-scans y GateScannerPage
--    (database.ts TicketRecord). Ausente en 0001.
-- ----------------------------------------------------------------------------
alter table public.tickets
  add column if not exists has_sync_conflict boolean not null default false;

-- ----------------------------------------------------------------------------
-- 3. (DEFAULT de tickets.status) ELIMINADO en este archivo: PostgreSQL rechaza
--    usar un valor de enum recién agregado en la MISMA transacción
--    (ERROR: unsafe use of new value "valid" ... SQLSTATE 55P04, observado en
--    vivo durante el primer `supabase db push` de NexoPass). Además, el default
--    final lo fija 0003_align_events_and_enum.sql en un archivo/transacción
--    separado, con el valor correcto ('pending'), por lo que este cambio era
--    redundante. (Las altas del código siempre envían status explícito.)
-- ----------------------------------------------------------------------------

-- ----------------------------------------------------------------------------
-- 4. ticket_audit_logs.ticket_id nullable: permite auditar intentos de escaneo
--    con qr_token inexistente (sin fila en tickets que referenciar).
--    Lo usa sync-offline-scans (action = 'scanned_invalid', ticket_id = null).
-- ----------------------------------------------------------------------------
alter table public.ticket_audit_logs alter column ticket_id drop not null;