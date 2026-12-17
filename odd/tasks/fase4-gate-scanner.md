# Feature: Fase 4 — Escáner QR en puerta con soporte offline (IndexedDB + sync de conflictos)

Implementa `GateScannerPage` (cámara + validación local + cola offline), la Edge Function
`sync-offline-scans` y el wrapper IndexedDB `offlineScannerDb`, y conecta `/puerta/:eventId`.
Fuente de verdad: `AGENTS.md` + `plan_de_desarrollo_suite_eventos.md` (Fase 4, Secciones 4/5/6).

## Specs

- **S1 — Alineación de tablas (OMITIDA por decisión del usuario):** la tarea pedía renombrar
  `event_staff` → `event_members` y `ticket_audit_logs` → `ticket_holder_edits` "según
  `0001_initial_schema.sql`", pero verificado con grep: `0001` define `event_staff` y
  `ticket_audit_logs` y NO contiene `event_members`, `ticket_holder_edits`, `gate_scan_logs`,
  `previous_holder_name`, `new_holder_name`, `edited_by` ni `edited_at`. El usuario respondió
  **"Mantener 0001"**: la tarea se omite (el código ya está alineado) y los logs de escaneo van a
  `ticket_audit_logs`. Ver Log L2.
- **S2 — Edge Function `sync-offline-scans`:** "Recibe `SyncOfflineScansRequest` (`event_id`,
  `scans: OfflineScanEntry[]`). Por cada escaneo: busca la entrada por `qr_token` y `event_id`.
  Si no existe o no es válida/está cancelada, registra el log … Si está `valid` y aún no tiene
  `used_at`, marca `status = 'used'`, `used_at = scan.scanned_at`, y registra el log … con
  `is_offline_sync = true`. Si ya fue usada antes por otro escaneo (`used_at` previo), marca
  `has_sync_conflict = true` en `tickets` y agrega la entrada al arreglo `conflicts` de la
  respuesta `SyncOfflineScansResponse`. Devuelve `SyncOfflineScansResponse`." — Mapeos por S1:
  el log es en `ticket_audit_logs` (`action` `scanned_ok`/`scanned_invalid`/`offline_conflict`,
  `new_value='offline_sync'` como sustituto de `is_offline_sync`), y el caso "no existe" no se
  loguea (`ticket_id` es NOT NULL y no hay tabla `gate_scan_logs`).
- **S3 — `src/lib/offlineScannerDb.ts` con `idb`:** stores `tickets_snapshot` (key `qr_token`,
  índice `event_id`; campos `id`, `event_id`, `holder_full_name`, `category`, `status`,
  `qr_token`, `qr_signature`, `valid_until`, `perks`, `used_at`) y `pending_scans` (key
  `local_scan_id`). Helpers exportados: `saveEventSnapshot()`, `getLocalTicketByToken()`,
  `markLocalTicketUsed()`, `enqueueOfflineScan()`, `getPendingScans()`, `clearSyncedScans()`
  (más `getEventSnapshot()` para el contador de caché y la búsqueda por nombre).
- **S4 — `src/pages/GateScannerPage.tsx`:** "Protegida para `admin`, `organizer`,
  `co_organizer` y `collaborator` del evento." Indicador Online/Offline + entradas en caché +
  escaneos pendientes; botón "Precargar entradas (Snapshot)"; cámara con `html5-qrcode`
  (iniciar/detener + input manual por `qr_token` y búsqueda por nombre); feedback grande:
  **VERDE** válido (nombre, categoría, `perks` de `special_guest`; marca `used_at` online o
  local+cola offline), **AMARILLO** (`valid_until < now()`), **ROJO** ya ingresó (hora previa) o
  inválido/cancelado; botón "Sincronizar ahora" + auto-sync en `window 'online'` con resumen de
  conflictos.
- **S5 — `src/App.tsx`:** "reemplazar el placeholder de `/puerta/:eventId` por `GateScannerPage`."
- **S6 — Verificación:** "`npx tsc --noEmit` y `npm run build` que todo compile con 0 errores y
  sin archivos residuales en `src/`." + "Diseño mobile-first de alto contraste para operar con
  una sola mano en la puerta."
- **Restricciones:** no modificar `src/types/database.ts`, `src/types/api.ts`,
  `src/lib/supabase.ts` ni `supabase/migrations/0001_initial_schema.sql`; reutilizar
  `withRowType<T>()`, `insertRow` y `updateRow` de `src/lib/query-result.ts`.

## Tasks

- T1 (S1) — Decisión de esquema: mantener `0001` — parent — resuelta (L2), sin commit propio.
- T2 (S2) — `supabase/functions/sync-offline-scans/index.ts` — writer `gentle-ai-worker` — commit `4d9676c`.
- T3 (S3) — `src/lib/offlineScannerDb.ts` — writer `gentle-ai-worker` — commit `e81b2fe`.
- T4 (S4) — `src/pages/GateScannerPage.tsx` — writer `gentle-ai-worker` (misma unidad que T3) — commit `9923c98`.
- T5 (S5) — Conectar `GateScannerPage` en `src/App.tsx` — parent — commit `ecbe928`.
- T6 (S6) — `npx tsc --noEmit` + `npm run build` + barrido de residuos — parent — verificado en L4.
- T7 — Commits en rama nueva, Log y cierre con `Risk:` — parent — commit de este documento.

## Log

- **L1 — Request original (verbatim):** "Lee `AGENTS.md` y `plan_desarrollo_suite_eventos.md` (Fase 4 — Escáner QR en puerta con soporte offline en IndexedDB y sincronización de conflictos). … 1. Alinear nombres de tablas con la migración real `0001_initial_schema.sql`: … reemplazar `event_staff` por `event_members` y `ticket_audit_logs` por `ticket_holder_edits` (ajustando los campos … `previous_holder_name`, `new_holder_name`, `edited_by`, `edited_at`). 2. Crear Edge Function `sync-offline-scans` … 3. Crear `src/lib/offlineScannerDb.ts` usando `idb` … 4. Crear `src/pages/GateScannerPage.tsx` y conectarla a `/puerta/:eventId` … 5. Actualizar `src/App.tsx` … Verificar con `npx tsc --noEmit` y `npm run build`."
- **L2 — Decisión del usuario (verbatim):** pregunta "La migración 0001 contiene event_staff/ticket_audit_logs y NO event_members/ticket_holder_edits/gate_scan_logs. ¿Con qué esquema trabaja la Fase 4?" → respuesta **"Mantener 0001"**. Consecuencias: T1 omitida; logs de escaneo en `ticket_audit_logs` (acciones del vocabulario del plan Sección 4); "no existe" no se loguea; `has_sync_conflict` se escribe best-effort (existe en `database.ts` pero no en `0001`, y la instrucción S2 lo pide explícitamente).
- **L3 — Contratos leídos antes de escribir:** `api.ts` `OfflineScanEntry { local_scan_id, qr_token, scanned_at, device_id, local_result }`, `SyncOfflineScansRequest { event_id, scans }`, `SyncOfflineScansResponse { synced_count, conflicts: [{ qr_token, reason, first_used_at }] }`; `ScanResultType = 'valid' | 'already_used' | 'invalid' | 'expired_time_window' | 'cancelled_or_refunded' | 'conflict'`.
- **L4 — Verificación T6 (evidencia):** `npx tsc --noEmit` → exit 0, 0 errores; `npm run build` → exit 0 (830 kB chunk — aviso de tamaño por `html5-qrcode`, code-splitting como optimización futura, no es error); barrido sin residuales en `src/`. Deno no está instalado en la máquina: la EF se verificó por revisión integral del parent contra `api.ts`, `_shared/cors.ts` y las columnas de `0001` (los EF quedan fuera del tsconfig del frontend). Writers en background: `mxrs1buq-3-wvu5` (EF) y `mxrs1bur-4-o5gw` (lib+página).
- **L5 — Commits (evidencia):** rama `feat/fase4-gate-scanner` desde `f80efda`: `4d9676c` T2 EF sync-offline-scans (217 líneas), `e81b2fe` T3 offlineScannerDb (107), `9923c98` T4 GateScannerPage (706 — **frontera de slice registrada**: supera la guía de ~400; se mantiene atómico por unidad de comportamiento y para que cada árbol intermedio compile), `ecbe928` T5 App.tsx, y el commit de este documento.
- **L6 — Drift de enum detectado (reportado, no modificado):** `0001` define `ticket_status = ('active','used','cancelled','refunded')` pero `database.ts` (protegido) y TODO el código de Fases 2-4 usan `'pending' | 'valid' | …` (create-preference inserta `pending`, el escáner y el Organizador usan `valid`). El código es consistente con `database.ts`; alinear el enum exige tocar archivos protegidos — decisión del usuario. También: `has_sync_conflict` existe en `database.ts` pero no en `0001` (la EF lo escribe best-effort).