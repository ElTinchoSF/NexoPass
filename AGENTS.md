# AGENTS.md — Instrucciones de Arquitectura y Ejecución

Este repositorio implementa una Suite de Venta de Entradas, Control de Acceso Offline y Módulo Opcional de Buffet/Cantina para eventos de Salsa y Bachata.

## 1. Modo de Trabajo (Secuencial — Sin Superposición)
- **Harness:** `gentle-shell`
- **Modelos:** OpenCode Go
- **Regla de Ejecución:** Trabajar **exclusivamente una Feature por iteración** siguiendo `plan_desarrollo_suite_eventos.md` (Sección 7). No implementar features futuras ni refactorizar módulos fuera del alcance de la tarea actual.
- **Fuente de Verdad:** Antes de escribir código, verificar `plan_desarrollo_suite_eventos.md` (Secciones 4, 6 y 7). Prohibido inventar nombres de columnas SQL, estados (`enum`) o endpoints que no coincidan con el contrato.

## 2. Stack Técnico y Despliegue
- **Frontend:** React 18 + Vite + TypeScript + Tailwind CSS (alojado en **GitHub Pages**).
- **Routing SPA:** Usar `HashRouter` (o `BrowserRouter` con `basename` + fallback `public/404.html`) para evitar 404 al recargar rutas en GitHub Pages.
- **Backend / BD:** Supabase (PostgreSQL + Auth + RLS + Edge Functions en Deno/TypeScript).
- **Offline:** IndexedDB (`idb`) para padrón local de puerta (`scanner`) y cola `sync_queue`.
- **Pagos:** Mercado Pago Checkout Pro + Webhooks firmados en Edge Functions. Nunca exponer `MP_ACCESS_TOKEN` ni `SUPABASE_SERVICE_ROLE_KEY` en el cliente.

## 3. Reglas de Negocio Inquebrantables
1. **1 Entrada = 1 Nombre Único:** Comprar $N$ entradas exige $N$ `holder_name` completos y distintos en la orden; cada entrada genera su propio `qr_token`. DNI y email pertenecen al comprador (`orders`).
2. **Sin Registro Obligatorio:** El asistente compra y recupera sus entradas (`/recover` con Email + DNI) sin necesidad de crear cuenta. "Entrar con Google" es estrictamente opcional.
3. **Reserva Temporal de Cupo (TTL 15 min):** Toda orden `pending` bloquea cupo en `ticket_tiers.reserved_count` por 15 minutos (`expires_at`). Disponibilidad = `quota - sold_count - reserved_count`.
4. **Edición de Titular:** El asistente nunca puede editar `holder_name`. Solo `admin`, `organizer`, `co_organizer` y `collaborator` del evento pueden hacerlo (registrando auditoría en `ticket_audit_logs`).
5. **Estados Ocultos:** `cancelled` y `refunded` están ocultos al asistente salvo que `is_status_public = true` o `events.show_cancelled_to_attendees = true`.
6. **Permisos Sensibles:** `cache_details` (Invitado Especial) y credenciales OAuth de Mercado Pago solo son accesibles para `admin`, `organizer` y `co_organizer` (nunca `collaborator`, `bar_staff` ni público).

## 4. Estructura Estricta de Archivos
- `src/types/database.ts` — Tipos y enums alineados 1:1 con `supabase/migrations/0001_initial_schema.sql`.
- `src/types/api.ts` — Contratos Request/Response de Edge Functions.
- `src/lib/` — Clientes singleton (`supabase.ts`, `indexeddb.ts`, `qr-generator.ts`).
- `src/hooks/` — Hooks de dominio (`useAuth.ts`, `useOfflineScanner.ts`).
- `src/features/` — Vistas y lógica aisladas por dominio (`public-event`, `order-tickets`, `admin-panel`, `organizer-dashboard`, `gate-scanner`, `buffet-module`).
- `supabase/functions/` — Edge Functions Deno con utilidades compartidas en `_shared/`.

## 5. Checklist Obligatorio Antes de Cerrar Cada Tarea
1. Ejecutar `npx tsc --noEmit` y corregir cualquier error de tipos (prohibido usar `any` injustificado).
2. Ejecutar `npm run build` para verificar compatibilidad con el bundle estático de GitHub Pages.
3. Verificar que toda tabla nueva o modificada respete las políticas RLS y el contrato de `plan_desarrollo_suite_eventos.md`.