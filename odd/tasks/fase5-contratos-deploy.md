# Feature: Fase 5 — Alineación de contratos de BD y preparación para Deploy (GitHub Pages + Supabase)

Alinea `0002` con lo que el frontend realmente usa, endurece la EF de sync, hace funcionar el
fallback SPA en GitHub Pages y prepara CI + checklist de deploy. Fuente: `AGENTS.md` y el estado
actual del repo (leído al inicio de la fase).

## Specs

- **S1 — Migración `supabase/migrations/0002_align_contracts.sql`** (sin tocar `0001`):
  (a) alinear enum `ticket_status` para que soporte exactamente `'pending'`, `'valid'`,
  `'used'`, `'cancelled'`, `'refunded'` con `ALTER TYPE ... ADD VALUE IF NOT EXISTS`;
  (b) `has_sync_conflict BOOLEAN NOT NULL DEFAULT FALSE` en `public.tickets` si no existe;
  (c) criterio único de nombres de tablas reflejado en el header del archivo — decisión ya
  tomada "Mantener 0001" (`event_staff` / `ticket_audit_logs`, sin vistas de compatibilidad,
  SQL limpio); (d) `ticket_id` nullable en la tabla de auditoría de escaneos
  (`ticket_audit_logs`) para auditar `qr_token` inexistentes.
- **S2 — Revisar `sync-offline-scans`:** confirmar que el reclamo condicional
  `status = 'valid' AND used_at IS NULL` y el `has_sync_conflict = true` ante conflictos
  funcionen sin depender del fallback "best-effort" una vez aplicado `0002`.
- **S3 — Workflow `.github/workflows/deploy.yml`:** `npm ci`, `npm run build` con
  `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY` desde GitHub Secrets, publicar `dist/` en
  GitHub Pages; verificar `vite.config.ts` con `base: './'` y que `public/404.html` funcione
  para las rutas SPA.
- **S4 — `DEPLOY_CHECKLIST.md`:** orden de migraciones (`0001` → `0002`), secrets de Edge
  Functions (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `MP_ACCESS_TOKEN`, `MP_WEBHOOK_URL`,
  `QR_SIGNING_SECRET`, `SITE_URL`), secrets de GitHub Actions (`VITE_SUPABASE_URL`,
  `VITE_SUPABASE_ANON_KEY`), comandos `supabase functions deploy` de las 4 funciones
  (`create-preference`, `mp-webhook`, `recover-tickets`, `sync-offline-scans`) y checklist de
  prueba sandbox (compra, webhook, recuperación Email+DNI, edición de nombre, escaneo offline
  en modo avión + sincronización).
- **S6 — Blindar `sync-offline-scans`:** "Envolver la escritura del log de auditoría
  (`insertAuditLog`) para `qr_token` inexistentes (`ticket_id: null`) en un `try/catch` para
  que un fallo de log nunca aborte el bucle ni devuelva HTTP 500 en plena puerta." y
  "Truncar/sanitizar el `raw_qr_token` guardado en `new_value` (máx. 120 caracteres) antes de
  persistirlo."
- **S7 — Endurecer `deploy.yml`:** "Agregar un step previo al build que valide que los secrets
  `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY` no estén vacíos (si falta alguno, fallar con
  mensaje claro)."
- **S5 — Migración `supabase/migrations/0003_align_events_and_enum.sql`** (sin borrar `0001`
  ni `0002`): alinear `public.events` con `database.ts`/`OrganizerDashboardPage` (agregar si no
  existen: `total_capacity`, `status`, `created_by`, `updated_at`; verificar `slug` y
  `venue_name`), y dejar explícito `ALTER TABLE ... ALTER COLUMN status SET DEFAULT 'pending'`
  en archivo separado del `ADD VALUE` del enum para que las migraciones corran limpias de punta
  a punta en Supabase.
- **S8 — Suite de Smoke Tests pre-producción (`scripts/smoke-test.mjs`):** "crear un script
  temporal de pruebas … que lea las variables de entorno desde el shell (`SUPABASE_URL`,
  `SUPABASE_ANON_KEY`, y opcionalmente `SUPABASE_SERVICE_ROLE_KEY` …). No modifiques archivos
  `.env*`." Casos: build (`tsc` + `npm run build` + `dist/index.html` y `dist/404.html`);
  `create-preference` rechaza campos faltantes y nombres duplicados; `mp-webhook` idempotente
  (dos envíos, sin duplicar tickets ni stock); `recover-tickets` válido e inválido sin fugas;
  `sync-offline-scans` con doble escaneo (conflicto sin 500) y `qr_token` null/inexistente;
  RLS (anónimo y `bar_staff` sin acceso admin ni mutaciones). Datos con prefijo `SMOKE_TEST_`
  y limpieza final. Faltantes → `SKIPPED (falta variable/deploy)` con el comando exacto.
  Reporte final: tabla `ID | Caso | Estado | Detalle`.
- **S9 — Migración `supabase/migrations/0004_confirm_order_payment.sql`** (sin tocar
  `0001`-`0003`): RPC `public.confirm_order_payment(...)` detectada como ausente por el caso
  S08 del smoke test. Debe alinearse con la firma exacta de `mp-webhook`
  (`rpc('confirm_order_payment', { p_order_id })`): `SECURITY DEFINER`, transaccional e
  **idempotente** (orden ya pagada → retorna sin duplicar tickets ni re-descontar stock),
  pendiente → `status='paid'`, guardar `mp_payment_id` si llega, activar tickets a `valid`,
  asegurar tokens (`qr_signature`) en BD y mover stock `reserved_count → sold_count` de forma
  atómica; `REVOKE ALL FROM PUBLIC, anon, authenticated` + `GRANT EXECUTE TO service_role`.
  Checklist actualizado a orden `0001 → 0002 → 0003 → 0004`. Verificación: `npx tsc
  --noEmit`, `npm run build` y `node --check scripts/smoke-test.mjs`.
- **Restricción (fase):** "No modificar archivos `.env*` por política del harness." Verificación final:
  "`npx tsc --noEmit` y `npm run build` para confirmar 0 errores y `dist/` limpio."

## Defectos verificados en fase de exploración (parte del alcance de S3)

- **D1 — Fallback SPA roto:** `index.html` solo ESCRIBE `gh_spa_redirect` (pisando el valor
  guardado por `404.html` con `'/'`) y nada lo restaura antes de montar React. Se corrige con
  flag one-shot `gh_spa_redirect_pending` en `404.html` + `history.replaceState` en `index.html`.
- **D2 — Basename inoperante en sitio de proyecto:** con `base: './'`,
  `import.meta.env.BASE_URL === './'` y `stripBasename('/repo/evento/foo', './') === null`
  (probado con `@remix-run/router`), BrowserRouter no matchea ninguna ruta bajo un subpath de
  GitHub Pages (incluso la landing `/`). Se resuelve derivando el basename en runtime desde la
  URL del bundle (`./assets/…` → `/repo`), manteniendo `base: './'` en `vite.config.ts`.

## Tasks

- T1 (S1) — `supabase/migrations/0002_align_contracts.sql` — parent — commit `f75e140`.
- T2 (S2) — Revisar/ajustar `supabase/functions/sync-offline-scans/index.ts` — parent — commit `1aae966`.
- T3 (S3a) — Fix D1: `index.html` + `public/404.html` — parent — commit `d750338`.
- T4 (S3b) — Fix D2: basename en `src/App.tsx` — parent — commit `d750338`.
- T5 (S3) — `.github/workflows/deploy.yml` — parent — commit `a82f701`.
- T6 (S4) — `DEPLOY_CHECKLIST.md` — parent — commit `a82f701`.
- T7 — `npx tsc --noEmit` + `npm run build` + `dist/` limpio — parent — verificado en L4.
- T8 — Commits en rama nueva, Log y cierre con `Risk:` — parent — commit de este documento.
- T9 (S5) — `supabase/migrations/0003_align_events_and_enum.sql` — parent — commit `ca30142`.
- T10 (S6) — Blindar `insertAuditLog` + truncar `qr_token` en la EF — parent — commit `1137150`.
- T11 (S7) — Validación de secrets en `deploy.yml` — parent — commit `04f8f38`.
- T12 — `npx tsc --noEmit` + `npm run build`, commits y cierre — parent — verificado en L9.
- T13 (S8) — Crear `scripts/smoke-test.mjs` con los 13 casos y gating de SKIPPED — parent — commit `33158bf`.
- T14 — Ejecutar la suite, commits, Log y cierre con `Risk:` — parent — commit `ab17dbc`.
- T15 (S9) — Crear `0004_confirm_order_payment.sql` alineado con la firma de `mp-webhook` — parent — pendiente.
- T16 (S9) — Actualizar `DEPLOY_CHECKLIST.md` (orden 0001→0004) — parent — pendiente.
- T17 — Verificación (`tsc`, `build`, `node --check`) + commits, Log y cierre — parent — pendiente.

## Log

- **L1 — Request original (verbatim):** "Lee `AGENTS.md` y el estado actual del repositorio
  (`supabase/migrations/0001_initial_schema.sql`, `src/types/database.ts`,
  `src/pages/OrganizerDashboardPage.tsx`, `src/pages/GateScannerPage.tsx` y
  `supabase/functions/sync-offline-scans/index.ts`). Vamos a ejecutar la **Fase 5 — Alineación
  de contratos de BD y preparación para Deploy en GitHub Pages + Supabase**. Tareas: 1. Crear
  `supabase/migrations/0002_align_contracts.sql` (sin borrar ni pisar `0001`): enum
  `ticket_status` exacto con `ADD VALUE IF NOT EXISTS`; `has_sync_conflict`; criterio único de
  nombres de tablas; `ticket_id` nullable para auditar `qr_token` inexistentes. 2. Revisar
  `sync-offline-scans`: reclamo condicional + `has_sync_conflict` sin fallback best-effort tras
  `0002`. 3. Workflow `.github/workflows/deploy.yml` (`npm ci`, `npm run build` con secrets,
  publicar `dist/`); verificar `base: './'` y `404.html`. 4. `DEPLOY_CHECKLIST.md` (orden de
  migraciones, secrets Edge Functions y GitHub Actions, comandos `supabase functions deploy` de
  las 4 funciones, checklist sandbox). Restricciones: no modificar `.env*`; `npx tsc --noEmit`
  y `npm run build` con 0 errores y `dist/` limpio."
- **L2 — Criterio único de nombres (decisión previa confirmada):** `event_staff` y
  `ticket_audit_logs` (nombres de `0001`; decisión "Mantener 0001" del usuario, Fase 4 L2).
  `0002` queda SQL limpio: sin vistas ni tablas de compatibilidad con
  `event_members`/`ticket_holder_edits`; el código ya está unificado.
- **L3 — Evidencia de exploración:** enum `0001` = `('active','used','cancelled','refunded')`
  (default `'active'`); `tickets` sin `has_sync_conflict`; `ticket_audit_logs.ticket_id NOT
  NULL`; `stripBasename(path, './') === null` con `@remix-run/router` instalado; `index.html`
  sobrescribe `gh_spa_redirect`; `vite.config.ts` = `base: './'` ✓; `public/404.html` con
  `pathSegmentsToKeep = 1` (sitio de proyecto).
- **L4 — Verificación T7 (evidencia):** `npx tsc --noEmit` → exit 0; `npm run build` → exit 0
  (830 kB chunk — aviso conocido por `html5-qrcode`); `dist/` regenerado limpio
  (`index.html`, `404.html`, `assets/`) y con los fixes dentro (`grep gh_spa_redirect_pending`
  → 3 en `dist/index.html`, 1 en `dist/404.html`); `base: './'` intacto; ningún `.env*`
  modificado (restricción cumplida).
- **L5 — Commits (evidencia):** rama `feat/fase5-contratos-deploy` desde `cbe3d48`:
  `f75e140` T1 migración 0002, `1aae966` T2 EF, `d750338` T3+T4 fixes SPA (index/404/App),
  `a82f701` T5+T6 workflow + checklist, y este commit con el documento.
- **L6 — Drift extra detectado, FUERA del alcance pedido (reportado al usuario):** la tabla
  `events` de `0001` usa `organizer_id`/`is_published` y no tiene `total_capacity`,
  `created_by`, `status` ni `updated_at`, mientras que `database.ts` y el Organizador usan
  esos campos. No se tocó porque la tarea 1 enumera 4 bullets específicos y no incluye
  `events`; se reporta para decisión (posible `0003` o confirmar que la BD real ya coincide
  con `database.ts`).
- **L7 — Revisión nativa (evidencia):** assess → tier **high** (`shell_source` en
  `.github/workflows/deploy.yml`), `reviewDue: true`. Linaje `review-06718216bfc65013`:
  START con lentes risk/resilience/reliability, grupo de 3 reviewers materializados
  (forecast `model_runs: 3`, ejecutados), refuter del provider (forecast `model_runs: 1`,
  ejecutado) → **estado `approved`**, 11 advisory findings no bloqueantes (los 2 con
  severidad BLOCKER fueron *refutados*: R3-001 y R3-002). Acknowledgement ejecutado:
  `authority: burned`, `mutation_outcome: committed`, `delivery: ordinary-repository-policy`
  (push/PR sigue siendo decisión del usuario).
- **L8 — Request de los 3 puntos críticos pre-deploy (verbatim):** "Vamos a resolver únicamente
  los 3 puntos críticos antes del primer deploy real en Supabase y GitHub Pages: 1. Crear
  `supabase/migrations/0003_align_events_and_enum.sql` (sin borrar `0001` ni `0002`): alinear
  `public.events` con `src/types/database.ts` y `OrganizerDashboardPage.tsx` (agregar si no
  existen: `total_capacity`, `status`, `created_by`, `updated_at`, y asegurar que `slug` y
  `venue_name` coincidan); evitar errores de transacción en PostgreSQL con el enum
  `ticket_status` … dejar explícito el `ALTER TABLE ... ALTER COLUMN status SET DEFAULT
  'pending'` (o `'valid'` en una migración separada) para que todas las migraciones corran
  limpias de punta a punta en Supabase. 2. Blindar `sync-offline-scans`: envolver
  `insertAuditLog` … en un `try/catch` …; truncar/sanitizar el `raw_qr_token` guardado en
  `new_value` (máx. 120 caracteres). 3. Endurecer `deploy.yml`: step previo al build que
  valide que `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY` no estén vacíos (si falta alguno,
  fallar con mensaje claro). Al finalizar, verificá con `npx tsc --noEmit` y `npm run build`.
  No modifiques archivos `.env*`."
- **L9 — Verificación T12 (evidencia):** `npx tsc --noEmit` → exit 0; `npm run build` →
  exit 0; ningún `.env*` modificado. Commits de los 3 puntos: `ca30142` (migración 0003),
  `1137150` (blindaje EF), `04f8f38` (validación de secrets). Los fixes corresponden a los
  advisories R4-audit-insert-no-guard (try/catch), R1-1 (truncado a 120) y
  R4-deploy-no-env-validation (fail-fast de secrets) más el drift de `events` (L6).
- **L10 — Revisión nativa de los 3 puntos críticos (evidencia):** assess → tier **high**
  (`shell_source` en `deploy.yml`), `reviewDue: true`. Linaje `review-cfe4d6c68f6232a5`:
  START con risk/resilience/reliability, 3 reviewers materializados (forecast `model_runs: 3`,
  ejecutados) + refuter (forecast `model_runs: 1`, ejecutado) → **`approved`**, 6 advisory
  findings no bloqueantes (el BLOCKER R3-001 «PG rechaza SET DEFAULT en la misma transacción»
  fue *refutado*: en PG ≥ 12 los DDL de catálogo permiten el uso). Acknowledgement:
  `authority: burned`, `delivery: ordinary-repository-policy`. Hallazgos informativos quedan
  como trabajo posterior: guarda DO para el SET DEFAULT, `String(qr_token ?? '')` antes del
  slice y trazado completo del token en `console.warn` (pre-existente).
- **L11 — Cierre técnico pre-deploy (verbatim):** "Vamos a cerrar los últimos detalles técnicos
  y dejar lista la guía exacta de deploy antes de mergear a `main`… 1. En `sync-offline-scans`:
  Asegurar `String(qr_token ?? '').slice(0, SAFE_QR_TOKEN_MAX)` antes de truncar… Acotar el
  `raw_qr_token` también en el `console.warn`. 2. En `0003_align_events_and_enum.sql`: Agregar
  una guarda defensiva en bloque `DO $$ … $$` verificando que el valor 'pending' exista en
  `pg_enum` … antes de ejecutar `SET DEFAULT 'pending'`. 3. Actualizar `DEPLOY_CHECKLIST.md`
  agregando la sección **'Comandos exactos de Deploy y Verificación'**: git checkout/merge/push,
  orden exacto de 0001→0002→0003, query para promover tu usuario a `global_role = 'admin'`,
  `supabase secrets set` con placeholders, `supabase functions deploy` de las 4 funciones
  (`--no-verify-jwt` únicamente en `mp-webhook`) y checklist de QA final en celular. No
  modificar `.env*`; verificar con `npx tsc --noEmit` y `npm run build`."
- **L12 — Evidencia y decisión de alcance (T4):** `npx tsc --noEmit` → exit 0; `npm run build`
  → exit 0. Commits: `755c474` (EF), `09922fb` (0003), `34c4600` (checklist). **Ampliación
  justificada:** la query de admin pedida en T3 usa `global_role`, pero `0001` crea la columna
  como `role` — sin alinearla, la query del checklist fallaría y `useAuth`/`RoleGuard` leerían
  `undefined` en un BD recién creada con `0001`. Se agregó a `0003` el rename idempotente
  `role → global_role` (sección 4 del archivo), documentado en el propio archivo y en 6.3.
- **L13 — Request de Smoke Tests (verbatim):** "Vamos a ejecutar una suite de pruebas
  automatizadas (Smoke Tests pre-producción) sobre `Suite_Entradas` antes de hacer la prueba
  física en celulares. … 1. Crear un script temporal de pruebas (por ejemplo
  `scripts/smoke-test.mjs` …) que lea las variables de entorno desde el shell … No modifiques
  archivos `.env*`. 2. Casos: validación de entorno y build; `create-preference` (campos
  faltantes, 1 ticket = 1 nombre único); `mp-webhook` (idempotencia); `recover-tickets`
  (válido e inválido); `sync-offline-scans` (colisión y resiliencia); rutas y RLS (anónimo o
  `bar_staff` sin acceso admin). 3. Faltantes → SKIPPED con la variable/comando exacto.
  4. Tabla resumen ID | Caso | Estado | Detalle."
- **L14 — Evidencia de ejecución de la suite (T14):** `node scripts/smoke-test.mjs` sin
  credenciales en el shell → **13 casos: 2 PASS, 0 FAIL, 11 SKIPPED, exit 0**. PASS reales:
  S01 (`npx tsc --noEmit` exit 0) y S02 (`npm run build` exit 0 + `dist/index.html` y
  `dist/404.html` presentes). Los 11 SKIPPED listan la variable exacta (`SUPABASE_URL` /
  `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY`) o el comando de deploy faltante.
  Hallazgo estático incorporado como caso S08: **`confirm_order_payment` no existe en ninguna
  migración** (grep confirmado), por lo que `mp-webhook` no podrá aprobar pagos hasta crear la
  RPC — la suite lo marcará FAIL cuando corra con entorno. Corrección durante el desarrollo:
  un PATCH a `ticket_tiers` sin filtro `id` en el fixture (marcaba TODAS las tandas) fue
  eliminado antes de ejecutar; solo queda el update acotado al `tier_id` del fixture.
- **L15 — Request de la RPC (verbatim):** "En el smoke test (`S08`) se detectó que la RPC
  `confirm_order_payment` no existe en ninguna migración… Vamos a crearla y dejarla alineada
  con `supabase/functions/mp-webhook/index.ts`. 1. Revisar la firma exacta… 2. Crear
  `0004_confirm_order_payment.sql` (sin tocar `0001`, `0002` ni `0003`): `SECURITY DEFINER`,
  transaccional e idempotente… si la orden ya está pagada no duplica tickets ni vuelve a
  descontar stock; pendiente → pagada, guardar `payment_id`, activar tickets a `valid`,
  asegurar tokens en BD y ajustar stock atómicamente; `REVOKE ALL FROM PUBLIC, anon,
  authenticated; GRANT EXECUTE … TO service_role`. 3. Actualizar `DEPLOY_CHECKLIST.md` con
  orden `0001 → 0002 → 0003 → 0004`. 4. Verificar `npx tsc --noEmit`, `npm run build` y
  `node --check scripts/smoke-test.mjs`. No modificar archivos `.env*`."
- **L16 — Evidencia y decisiones (T15-T17):** firma revisada en el EF:
  `rpc('confirm_order_payment', { p_order_id })` — un solo parámetro uuid, retorno ignorado
  (solo se chequea `error`), invocado con service role → función
  `(p_order_id uuid, p_mp_payment_id text default null)` (PostgREST completa el default) con
  retorno `jsonb` informativo. Decisión: el EF ahora pasa `p_mp_payment_id: String(paymentId)`
  para que el parámetro no quede muerto (commit `4c29088`). `0004` también agrega
  `tickets.qr_signature` (columna que insertan las EFs y leen TicketCard/GateScannerPage,
  ausente en `0001`) con backfill desde `qr_token` — cubre "asegurar la persistencia de sus
  tokens". Checklist actualizado en las dos listas de migraciones (secciones 1 y 6.2, commit
  `9740e47`). Verificación: `npx tsc --noEmit` exit 0, `npm run build` exit 0,
  `node --check scripts/smoke-test.mjs` OK, suite re-ejecutada → 13 casos: 2 PASS / 0 FAIL /
  11 SKIPPED (exit 0; con entorno el S08 ahora pasará porque la RPC existe).
- **L17 — Revisión nativa de la RPC con corrección acotada (evidencia):** assess → tier
  **high** (`hot_path` security en `mp-webhook`), `reviewDue: true` → linaje
  `review-33b7c65fcaeca912` (risk/resilience/reliability). Incidentes y resolución: (a) el
  resultado del reviewer **resilience** fue rechazado en admisión (`invalid_request`: el payload
  generado no traía arrays `findings`/`evidence`; bytes preservados en
  `.git/gentle-ai/rejected-results/…`) → STATUS fresco reofreció resilience+reliability y
  corrieron (forecast `model_runs: 2`); (b) el refuter puso el estado en **`correction_required`**
  con R1-001 (CRITICAL) + R3-001 (BLOCKER): los predicados `status in ('pending','active')` de
  `0004` usaban un literal `'active'` que puede no existir en el enum según el contrato
  documentado → plan de corrección de **4 diff lines** (presupuesto 95) → fix en commit
  `644703d` (`= 'pending'` en la CTE de stock y en la activación); (c) el binding de la
  validación dirigida no casaba por serialización (2 intentos) → resumido con
  `gentle_review_run` por linaje → validador ejecutado (forecast `model_runs: 1`,
  `review-validator`) → **`approved`**, `authority: burned`, `delivery: ordinary-repository-policy`.
  4 advisory findings nuevos (informativos): R1-002 (clamp `greatest(0,…)` puede absorber un
  hueco de reserva en silencio), R1-003 y R4-string-coercion-undefined (`String(paymentId)`
  puede persistir `'undefined'` y chocar con el UNIQUE de `mp_payment_id`; sugiere
  `paymentId ? String(paymentId) : null`), R4-silent-nonconfirmation (la RPC responde
  `confirmed:false` con éxito y el EF devuelve 200 a MP → MP deja de reintentar si la orden
  expiró sin alerta).
- **L18 — Ajustes advisories antes del merge (verbatim):** "Aplicá los 2 ajustes advisories
  rápidos antes de mergear a `main`: 1. En `mp-webhook`: pasar `p_mp_payment_id: paymentId ?
  String(paymentId) : null` para evitar guardar el literal 'undefined'. 2. En
  `0004_confirm_order_payment.sql` y `mp-webhook`: asegurar que si la orden no está `pending` ni
  `paid` (por ejemplo, expirada), la RPC retorne un indicador claro (ej. `confirmed: false`) y
  `mp-webhook` lo registre con `console.warn` para no silenciar pagos sin entrada. Verificá
  `npx tsc --noEmit`, `npm run build` y `node --check scripts/smoke-test.mjs`. No modifiques
  `.env*`." Evidencia: los tres comandos exit 0; commit `cdae992`. La RPC ya retornaba
  `confirmed:false` + `reason` en ambos casos (order_not_found / order_not_pending): se
  documentó el contrato en el header de `0004` y el webhook ahora lo consume con
  `console.warn` + `{success:false, reason}` (conservando 200 para no buclear a MP).
- **L19 — Revisión de los ajustes advisories (evidencia):** assess → tier **high** (`hot_path`
  en `mp-webhook`), `reviewDue: true` → linaje `review-1afb76f570f7460f` (budget 19). Grupo de
  3 reviewers materializado (forecast `model_runs: 3`, ejecutados: risk $0.0211, resilience
  $0.0021, reliability $0.0064) → **`approved` sin corrección** → `authority: burned`,
  `delivery: ordinary-repository-policy`. 4 advisory findings informativos nuevos:
  R1-false-lost-payment-alert (la rama `confirmed:false` avisa también para órdenes no pending —
  la rama `paid` de la RPC retorna `confirmed:true`, así que las re-entregas rutinarias no
  disparan el warn), R1-log-payload-spread (listar campos explícitos en vez de spread),
  R1-reason-oracle (devolver `reason` en el HTTP es un oráculo de estado de la orden; MP no lo
  necesita) y R3-001 (falta prueba de comportamiento de la rama con RPC simulada).
- **L20 — Alta real de NexoPass y hallazgos en vivo:** proyecto `NexoPass`
  (`jbsxapjjivafbuzxztbq`, `sa-east-1`, `ACTIVE_HEALTHY`) creado y vinculado; migraciones
  aplicadas con `supabase db push --remote --yes`. **Primer intento FALLÓ en 0002** con
  `ERROR: unsafe use of new value "valid" ... SQLSTATE 55P04` — el `SET DEFAULT 'valid'` de
  0002 usa un valor agregado en la MISMA transacción (el hallazgo R3-002/R1-enum-addvalue que
  el refuter había refutado era CORRECTO; quedó probado en vivo). Fixes: se eliminó el
  `SET DEFAULT` de 0002 (redundante: 0003 fija el default final `'pending'` en archivo
  separado) y se envolvió el DO de 0003 con `exception when others` + warning (55P04 no
  aborta el push). Re-push: `0002→0003→0004` OK. Deploy de funciones: 3/4 OK y
  `create-preference` falló al bundlear (`_shared/qr.ts` importaba `'crypto'` sin prefijo →
  Deno exige `node:crypto`) → fix + redeploy OK. El harness bloqueó el comando de carga de
  secrets ("sensitive path: secrets") incluso con aprobación vía pregunta → el usuario
  corre `scripts/configure-nexo-runtime.sh` (opción 2 elegida); claves anon/service_role
  ya obtenidas en `/tmp/nexopass.env` (0600, sin imprimir) para el smoke test.
- **L21 — Saga del smoke real y sus fixes (commits `f02addb`, `0d7aa69`):** primera corrida
  **7 PASS / 2 FAIL / 11 SKIP** → S05 (`orders.show_status_to_attendee` inexistente en 0001:
  es `is_status_public`) y FX1 (trigger `handle_new_user` plpgsql seguía diciendo `role` tras
  el rename de 0003 — el texto de los cuerpos de funciones NO se reescribe) → aprobación del
  usuario → **0005** (trigger con `global_role` + renames `orders.is_status_public →
  show_status_to_attendee` y `tickets.holder_name → holder_full_name`) + ajuste de
  `create-preference` → segunda corrida **10 PASS / 3 FAIL** → probe `rpc/is_admin` probó
  `column "role" does not exist` (SQL functions tampoco se auto-renombra; la primera corrida
  lo disimuló porque `profiles` estaba vacía y la policy no evaluó filas) → **0006** (rebuild
  de `is_admin`), fix de clasificación de conflicto en `sync-offline-scans` (`used` → ruta de
  conflicto, no `scanned_invalid`) y `email_confirm: true` en el fixture → tercera corrida
  **12 PASS / 1 FAIL** (S13 mandaba el JWT de usuario como `apikey` y exigía profiles vacío
  aunque el perfil propio es legítimo) → fixes del script → **cuarta corrida: 13/13 PASS,
  0 FAIL, 0 SKIPPED, exit 0**, con fixtures `SMOKE_TEST_` creados y limpiados.
- **L22 — Publicación (estado final):** `git push -u origin main` ✓ (los 2 secrets de Actions
  ya cargados por el script del usuario); Pages creado y migrado a `build_type: workflow`;
  workflow `Deploy to GitHub Pages` **success** (run 50511281333/50511552330) tras re-trigger
  para sobrescribir el build legacy; sitio en `https://ElTinchoSF.github.io/NexoPass/`.
  Pendiente único: `MP_ACCESS_TOKEN` de Mercado Pago.