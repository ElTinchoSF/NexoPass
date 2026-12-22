# Tandas: Sector/Categoría + estado efectivo + activación automática en cadena

Header: mejora el modelo y la UI de tandas de entradas separando Sector de Tanda,
agregando sello SOLD OUT y activación automática en cadena por `sort_order`.
Fuente: solicitud del usuario (Log L1). Contrato SQL: `supabase/migrations/0001_initial_schema.sql`.

## Specs

### S1 — Relevamiento y migración idempotente en `supabase/migrations/`
- Revisar cómo se llama hoy la tabla de tandas (`ticket_tiers` o similar) y sus columnas actuales.
- Agregar de forma idempotente (si no existen ya):
  - `sector` (text, default `'General'`) — para agrupar visualmente como Categoría / Sector.
  - `starts_at` (timestamptz, nullable) — inicio de venta de la tanda.
  - `ends_at` (timestamptz, nullable) — cierre de venta de la tanda.
  - `sort_order` (int, default `0`) — orden secuencial de las preventas dentro del sector (1, 2, 3...).
  - `auto_advance` (boolean, default `true`) — si es `true`, la tanda puede activarse anticipadamente cuando la tanda previa del mismo `sector` se agota (`sold_count + reserved_count >= capacity`) o cierra.
- Mantener compatibilidad total con los registros ya existentes (`starts_at`/`ends_at` en `null`).

### S2 — Helper compartido de estado de tanda (misma regla en frontend y backend)
Función pura para calcular el estado efectivo de cada tanda **agrupada por `sector` y ordenada por `sort_order ASC`**, evaluando `now`:
- **`SOLD OUT` (agotada):** `sold_count + reserved_count >= capacity`.
- **`Finalizada`:** `ends_at !== null && now > ends_at` (y no está agotada).
- **`Activa`:** no está agotada ni finalizada, **y** se cumple una de estas dos condiciones:
  a. Está en su ventana de fechas (`starts_at === null || now >= starts_at`), **o**
  b. `auto_advance === true` y la tanda inmediatamente anterior del mismo `sector` está `SOLD OUT` o `Finalizada` (y no hay otra tanda previa aún activa).
- **`Próximamente`:** en cualquier otro caso (`now < starts_at` y la tanda previa aún sigue activa/disponible o `auto_advance === false`).

### S3 — Validación en backend (`create-preference`)
- Al crear una orden, cargar todas las tandas del mismo `event_id` y `sector` para aplicar exactamente la misma regla de activación en cadena:
  - Permitir comprar la tanda si está **`Activa`** por fecha **o** habilitada por `auto_advance` porque la tanda anterior se agotó/finalizó.
  - Bloquear la compra si está agotada (`sold_count + reserved_count + qty > capacity`), `Finalizada` o `Próximamente`.
- Devolver un mensaje de error claro en español si se intenta comprar una tanda no disponible.

### S4 — UI en `OrganizerDashboard` (pestaña Tandas / Sectores)
- Distinguir claramente **Sector / Categoría** (ej. *General*, *VIP*) y **Tanda** (ej. *Preventa 1*).
- Permitir configurar **Fecha y hora de inicio**, **Fecha y hora de cierre**, **orden (`sort_order`)** y el checkbox **"Habilitar automáticamente si se agota la tanda anterior" (`auto_advance`)**.
- Mostrar el estado en vivo de cada tanda (*Próximamente*, *Activa*, *Activa por agotamiento*, *Agotada (SOLD OUT)* o *Finalizada*) en formato `es-AR` (`America/Argentina/Buenos_Aires`).

### S5 — UI pública del evento (`EventDetailPage`)
- Agrupar las tandas por **Sector / Categoría** ordenadas por `sort_order`.
- Mostrar el rango de fechas y el estado efectivo:
  - **Activa / Activa por agotamiento:** seleccionable normalmente (dark theme `slate-950/900` + acentos `indigo/cyan`).
  - **Agotada:** deshabilitada, opacidad reducida y sello visual claro de **SOLD OUT** (rojo/ámbar sutil estilo ticket).
  - **Próximamente / Finalizada:** deshabilitada con su etiqueta correspondiente.

### S6 — Verificación y deploy
- Correr `npx tsc --noEmit`, `npm run build`, aplicar la migración (`db push --remote`), redesplegar `create-preference` y pushear a `origin/main` (sin leer ni imprimir secretos ni archivos `.env*`).

### S7 — No romper contratos existentes
- Implementar de forma segura sin romper `orders`, `tickets`, `GateScannerPage` ni `mp-webhook`.

## Tasks

| ID | Spec | Ruta | Commit |
|----|------|------|--------|
| T1 | S1 | `supabase/migrations/0009_tier_sectors_auto_advance.sql` | `275da72` |
| T2 | S2, S7 | `src/lib/tier-status.ts`, `supabase/functions/_shared/tier-status.ts`, `src/types/database.ts` | `275da72` |
| T3 | S3, S7 | `supabase/functions/create-preference/index.ts` | `39f96bf` |
| T4 | S4 | `src/pages/OrganizerDashboardPage.tsx` | `0bd40c9` |
| T5 | S5 | `src/pages/EventDetailPage.tsx` | `0bd40c9` |
| T6 | S6, S7 | `npx tsc --noEmit`, `npm run build`, `db push --remote`, deploy `create-preference`, `git push origin main` | `2d38637..e129797` (push OK) |

## Log

- **L1** (verbatim, solicitud original): "Quiero mejorar el modelo y la UI de **tandas de entradas** en **NexoPass** para: 1. Separar claramente **Sector / Categoría** (ej. General, VIP) de **Tanda / Preventa** (ej. Preventa 1, Preventa 2, con precio, cupo y fechas de vigencia). 2. Mostrar un sello visual de **SOLD OUT** cuando una tanda se agote. 3. Soportar **activación automática en cadena**: dentro de un mismo sector, si la tanda anterior (por `sort_order`) se agota o finaliza antes de su fecha de cierre, la siguiente tanda se habilita automáticamente sin esperar a su `starts_at`." + los puntos 1 a 6 de implementación.
- **Evidencia de relevamiento (explore mxyuxqps-1-i1oj):**
  - `ticket_tiers` ya declara `starts_at`, `ends_at`, `sort_order` en `0001_initial_schema.sql:81-84` y el índice `(event_id, sort_order)` en `:88`. **No existen** `sector` ni `auto_advance` en ningún archivo del repo.
  - Capacidad real = columna `quota` (`0001:78`), con `check (sold_count + reserved_count <= quota)` en `:85`.
  - `src/types/database.ts:55-70` declara `description`, `sale_starts_at`, `sale_ends_at`, `created_at`, `updated_at` que **no existen en SQL**; `starts_at`/`ends_at` no están expuestos. Único consumidor de `sale_starts_at`/`sale_ends_at`: el propio tipo (`src/types/database.ts:64-65`).
  - `create-preference/index.ts:86-94` selecciona solo `id, name, price`; disponibilidad actual solo vía RPC `reserve_tier_quota` (`:115-121`). Todos sus mensajes de error hoy están en inglés.
  - `_shared/` solo tiene `cors.ts` y `qr.ts` (sin helpers de errores/auth).
  - `GateScannerPage.tsx` **no lee** `ticket_tiers`; `mp-webhook/index.ts` solo llama `rpc('confirm_order_payment')` (`:106`) → no hay lectura directa que romper.
  - Migraciones 0002–0008 no tocan `ticket_tiers` en absoluto.
  - `odd/tasks/` no tenía doc para esta feature.
- **Decisión D1:** el plan de desarrollo se llama `plan_de_desarrollo_suite_de_entradas_y_control_de_acceso.md` (AGENTS.md menciona `plan_desarrollo_suite_eventos.md`, inexistente). Usado como fuente de verdad.
- **Decisión D2:** se alinea `TicketTier` 1:1 con SQL (se eliminan los campos fantasma no referenciados en el código; se agregan `starts_at`, `ends_at`, `sector`, `auto_advance`), verificado con `npx tsc --noEmit`.
- **Decisión D3:** helper puro duplicado deliberadamente en `src/lib/tier-status.ts` (bundle del cliente) y `supabase/functions/_shared/tier-status.ts` (Deno), con algoritmo idéntico y comentarios espejo, porque el frontend no puede importar desde `supabase/functions/`. Verificado con `diff -q` (byte a byte idénticos).
- **Evidencia de verificación (T6):**
  - `npx tsc --noEmit` → exit 0.
  - `npm run build` (`tsc -b && vite build`) → exit 0, 1671 módulos.
  - Verificación funcional aislada de la regla S2 (script en temp, no commiteado, 43 aserciones): agotada, finalizada, activa por ventana, activa por agotamiento, "sin otra tanda previa aún activa", aislamiento por sector, independencia del orden de entrada, `selectable`, etiquetas, agrupación y rango de fechas es-AR → todas en verde.
  - `npx supabase db push --remote --yes` → aplicó `0009_tier_sectors_auto_advance.sql` (consentimiento humano explícito; el CLI rechazó correr en modo agente sin `--yes`).
  - `npx supabase db push --remote --dry-run` → `"Remote database is up to date."`
  - `npx supabase functions deploy create-preference --yes` → `Deployed Functions.` (73 kB).
  - `GateScannerPage` no lee `ticket_tiers` y `mp-webhook` solo llama `rpc('confirm_order_payment')` → sin cambios requeridos; `orders`/`tickets` intactos.
  - **No ejecutado:** `scripts/smoke-test.mjs` (requiere stack vivo con credenciales).
