# Feature: Fase 3 — Panel de gestión, tandas, invitados y estados controlados

Implementa `OrganizerDashboardPage` (pestañas Tandas, Invitados, Entradas, Equipo, Cierre/CSV)
y `AdminDashboardPage` (eventos globales + gestión de `global_role`), y los conecta en `App.tsx`.
Fuente de verdad: `AGENTS.md` + `plan_de_desarrollo_suite_eventos.md` (Fase 3, Secciones 4/6).

## Specs

- **S1 — Lista de eventos del organizador:** "Lista los eventos donde el usuario es `created_by`, miembro en `event_members` (`organizer`, `co_organizer`), o todos si `globalRole === 'admin'`." Decisión de contrato: `event_members` NO existe en el repo; se usa la tabla del contrato `event_staff` (`event_id`, `user_id`, `staff_role`), siendo `organizer` = `created_by` del evento y `co_organizer` = fila en `event_staff`.
- **S2 — Formulario de eventos:** "Formulario/modal para **crear y editar eventos** (`title`, `slug`, `description`, `venue_name`, `venue_address`, `starts_at`, `ends_at`, `total_capacity`, `status`, `has_buffet_module`)."
- **S3 — Pestaña Tandas:** "CRUD de `ticket_tiers` (nombre, precio, cupo, orden, activar/pausar, mostrando `sold_count`, `reserved_count` y disponible real)."
- **S4 — Pestaña Invitados:** "alta directa de `tickets` con `category = 'guest'` o `'special_guest'` (`holder_full_name`, `qr_token` único generado con `crypto.randomUUID()`, y para `special_guest` formulario de `perks`: `free_drinks`, `cache_amount`, `notes`). Botón para ver/descargar el QR de cada invitado reutilizando `TicketCard`."
- **S5 — Pestaña Entradas:** "listado buscable por nombre/categoría/estado de todas las entradas del evento. Permite a organizador/co-organizador **editar `holder_full_name`** (insertando también el registro de auditoría en `ticket_holder_edits`) y cambiar `status` (`valid`, `cancelled`, `refunded`) con un toggle explícito para `show_status_to_attendee`." Decisión de contrato: `ticket_holder_edits` NO existe; se inserta en `ticket_audit_logs` con `action = 'holder_renamed'` (acción definida en Sección 4 del plan).
- **S6 — Pestaña Equipo:** "agregar/quitar miembros en `event_members` por email de perfil con rol `co_organizer`, `collaborator` o `bar_staff`." Decisión: tabla real `event_staff`; los tres roles coinciden con el enum `event_staff_role` del contrato.
- **S7 — Pestaña Cierre/CSV:** "resumen rápido (entradas vendidas, cortesías, ingresadas, no-show, recaudación bruta) y botón para **exportar CSV** de asistentes y estado."
- **S8 — Admin:** "Lista todos los eventos de la plataforma (con enlace directo para gestionarlos en `/organizador`)." y "Gestión de `profiles`: permite cambiar `global_role` entre `'attendee'`, `'organizer'` y `'admin'` para habilitar nuevos organizadores."
- **S9 — App.tsx:** "Reemplazar los placeholders inline de `/admin` y `/organizador` por `AdminDashboardPage` y `OrganizerDashboardPage`, manteniéndolos protegidos con `RoleGuard`."
- **S10 — Verificación:** "Verificar al finalizar con `npx tsc --noEmit` y `npm run build` que todo compile con 0 errores y sin archivos residuales en `src/`."
- **Restricciones:** "No modifiques `src/types/database.ts`, `src/types/api.ts`, `src/lib/supabase.ts` ni `supabase/migrations/0001_initial_schema.sql`. Si necesitás tipar respuestas de Supabase, reutilizá `withRowType<T>()` de `src/lib/query-result.ts`." + "Diseño mobile-first limpio con Tailwind CSS."

## Tasks

- T1 (S1-S10) — Infra compartida: `insertRow()`/`updateRow()` en `src/lib/query-result.ts` — parent — commit `d438ce8` (baseline).
- T2 (S1-S7) — `src/pages/OrganizerDashboardPage.tsx` — writer `gentle-ai-worker` — commit `51a8ce3`.
- T3 (S8) — `src/pages/AdminDashboardPage.tsx` — writer `gentle-ai-worker` — commit `37203d0`.
- T4 (S9) — Conectar páginas en `src/App.tsx` — parent — commit `8630cb2`.
- T5 (S10) — `npx tsc --noEmit` + `npm run build` + barrido de residuos — parent — verificado en L4, sin commit propio.
- T6 — Log (L4-L6), reporte de riesgo y cierre — parent — commit de este documento.

## Log

- **L1 — Request original del usuario (verbatim):** "Lee `AGENTS.md` y `plan_desarrollo_suite_eventos.md` (Fase 3 — Panel de gestión, tandas, invitados y estados controlados). No modifiques `src/types/database.ts`, `src/types/api.ts`, `src/lib/supabase.ts` ni `supabase/migrations/0001_initial_schema.sql`. Si necesitás tipar respuestas de Supabase, reutilizá `withRowType<T>()` de `src/lib/query-result.ts`. Tareas a realizar: 1. Crear `src/pages/OrganizerDashboardPage.tsx` y conectarla a `/organizador`: lista de eventos (created_by / event_members / admin), formulario crear-editar eventos, pestañas Tandas/Invitados/Entradas/Equipo/Cierre-CSV. 2. Crear `src/pages/AdminDashboardPage.tsx` y conectarla a `/admin`: lista global de eventos + gestión de `global_role`. 3. Actualizar `src/App.tsx`: reemplazar placeholders inline por las páginas nuevas con `RoleGuard`. Restricciones: mobile-first Tailwind; `npx tsc --noEmit` y `npm run build` con 0 errores y sin archivos residuales en `src/`."
- **L2 — Decisión de contrato:** `event_members` y `ticket_holder_edits` no existen en el repo (grep 0 resultados; migración `0001` define `event_staff` y `ticket_audit_logs`; `database.ts` solo tipa 5 tablas). Por AGENTS.md ("Prohibido inventar nombres de columnas SQL... que no coincidan con el contrato") se implementa contra `event_staff` y `ticket_audit_logs`.
- **L3 — Evidencia de sondeo (`src/__probe.ts`, typecheck):** selects e inserts en tablas tipadas compilan; `insert()` sobre tablas sin tipo falla con `TS2353 ... type 'never[]'` → se agrega `insertUntyped()`. La sonda se elimina al cerrar T1.
- **L4 — Verificación T5 (evidencia):** `npx tsc --noEmit` → exit 0, 0 errores; `npm run build` → exit 0 (85 módulos, dist/ regenerado); barrido sin residuales en `src/` (solo `vite-env.d.ts` legítimo). Los dos writers corrieron en background (`gentle-ai-worker`: `mxrr05e5-1-2gbx` Organizer 1860 líneas, `mxrr05e7-2-pqoq` Admin 277 líneas) con superficies de edición disjuntas.
- **L5 — Commits (evidencia):** baseline en `main`: `ff32f91` (scaffold+auth+tipos+0001) y `d438ce8` (páginas Fase 2+Edge Functions). Feature branch `feat/fase3-panel-gestion`: `51a8ce3` T2 OrganizerDashboardPage (1860 líneas), `37203d0` T3 AdminDashboardPage (277 líneas), `8630cb2` T4 App.tsx+spec, y este commit F4 con el log. **Frontera de slice registrada:** el slice de T2 (1860 líneas) supera la guía de ~400; se mantiene atómico porque dividirlo rompería la compilación intermedia (los writers entregaron por archivo y App.tsx se conecta al final).
- **L6 — Límite detectado:** la política de seguridad del harness bloqueó `.env.example` en `git add` (queda como único untracked); el usuario creó ese archivo manualmente con solo placeholders.