# DEPLOY_CHECKLIST — GitHub Pages + Supabase

Orden exacto de ejecución. Cada paso es bloqueante para el siguiente.

## 1. Base de datos (Supabase → SQL Editor o CLI)

Aplicar **en este orden** (nunca al revés; `0002`-`0004` son idempotentes):

1. `supabase/migrations/0001_initial_schema.sql` — esquema completo + RLS + funciones RPC.
2. `supabase/migrations/0002_align_contracts.sql` — alineación de contratos:
   enum `ticket_status` (`pending`/`valid`), `tickets.has_sync_conflict`,
   `ticket_audit_logs.ticket_id` nullable.
3. `supabase/migrations/0003_align_events_and_enum.sql` — `events` alineado
   (`status`, `total_capacity`, `created_by`, `updated_at`), `SET DEFAULT
   'pending'` con guarda `DO` y `profiles.role → global_role`.
4. `supabase/migrations/0004_confirm_order_payment.sql` — RPC
   `confirm_order_payment` (idempotente, solo `service_role`) + columna
   `tickets.qr_signature`.
5. `supabase/migrations/0005_align_orders_tickets_trigger.sql` — trigger
   `handle_new_user` con `global_role` (plpgsql no se auto-renombra) +
   `orders.is_status_public → show_status_to_attendee` +
   `tickets.holder_name → holder_full_name`.
6. `supabase/migrations/0006_fix_is_admin_after_role_rename.sql` — `is_admin`
   reconstruida con `global_role` (el rename no reescribe cuerpos de funciones;
   sin esto el RLS administrativo fallaba con `column "role" does not exist`).
7. `supabase/migrations/0007_align_tickets_status_visibility.sql` —
   `tickets.is_status_public → show_status_to_attendee` (alta de invitados y
   cambio de estado del panel).

```bash
supabase db push --remote   # aplica 0001 → 0007 en orden
```

## 2. Secrets de Supabase Edge Functions

```bash
supabase secrets set \
  SUPABASE_URL=https://<proyecto>.supabase.co \
  SUPABASE_SERVICE_ROLE_KEY=<service_role_key> \
  MP_ACCESS_TOKEN=<token_de_mercado_pago> \
  MP_WEBHOOK_URL=https://<proyecto>.supabase.co/functions/v1/mp-webhook \
  QR_SIGNING_SECRET=<secreto_hmac_sha256> \
  SITE_URL=https://ElTinchoSF.github.io/NexoPass
```

Valores de referencia en `supabase/functions/.env.example` (no commitear `.env` real).

## 3. Deploy de las 4 Edge Functions

```bash
supabase functions deploy create-preference
supabase functions deploy recover-tickets
supabase functions deploy sync-offline-scans
supabase functions deploy mp-webhook --no-verify-jwt   # Mercado Pago la llama sin JWT
```

`mp-webhook` **debe** llevar `--no-verify-jwt` (el webhook de MP no envía
`Authorization`); las otras tres se llaman desde el cliente con la anon key.

## 4. GitHub Actions → GitHub Pages

Repositorio: `https://github.com/ElTinchoSF/NexoPass` (público) · sitio:
`https://ElTinchoSF.github.io/NexoPass/`

1. Repo → Settings → Pages → **Source: GitHub Actions**.
2. Secrets del repo (Settings → Secrets and variables → Actions):

| Secret | Valor |
| --- | --- |
| `VITE_SUPABASE_URL` | `https://<proyecto>.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | anon key pública |

3. Push a `main` → el workflow `.github/workflows/deploy.yml` corre
   `npm ci` → `npm run build` → publica `dist/`.
4. Verificar que el sitio carga y que las rutas SPA deep-link funcionan
   (recargar `/evento/<slug>` no debe dar 404 — el fallback `404.html`
   restaura la ruta con el flag one-shot `gh_spa_redirect_pending`).

## 5. Prueba real en modo sandbox (Mercado Pago test)

- [ ] **Compra:** crear evento publicado + tanda → comprar N entradas con N
      titulares distintos → redirige a Checkout Pro sandbox → pagar con
      usuario de prueba → `orders.status = 'paid'` y tickets `valid` con QR.
- [ ] **Webhook:** al aprobar el pago, `mp-webhook` deja la orden `paid`
      (revisar logs; si MP no llega, reenviar notificación desde el panel MP).
- [ ] **Recuperación Email+DNI:** en `/mis-entradas`, ingresar email + DNI del
      comprador → aparecen las entradas y cada QR se descarga en PNG.
- [ ] **Edición de nombre:** en `/organizador` → pestaña Entradas → renombrar
      un titular → verificar fila en `ticket_audit_logs`
      (`action = 'holder_renamed'`).
- [ ] **Offline en modo avión:** en `/puerta/:eventId` → "Precargar entradas
      (Snapshot)" con internet → activar modo avión → escanear un QR válido
      (verde, queda en "Pendientes") y uno ya usado (rojo) → reconectar →
      "Sincronizar ahora" (o el evento `online` lo hace solo) → resumen
      "Sincronizados: N · Conflictos: M" sin perder escaneos.
- [ ] **Doble escaneo offline:** escanear el mismo QR en dos dispositivos sin
      red → al sincronizar, el segundo queda en `conflicts` con
      `first_used_at` y `tickets.has_sync_conflict = true`.

## 6. Comandos exactos de Deploy y Verificación

### 6.1 Integrar las ramas en `main`

Las ramas están encadenadas (`main` ← `feat/fase3-panel-gestion` ←
`feat/fase4-gate-scanner` ← `feat/fase5-contratos-deploy`), así que mergear la
última integra todas las fases:

```bash
git checkout main
git merge feat/fase5-contratos-deploy
git push origin main
```

El push a `main` dispara `.github/workflows/deploy.yml` (si los secrets de
GitHub Actions ya están cargados, ver 6.4).

### 6.2 Migraciones — orden exacto en Supabase

En **SQL Editor**: pegar y ejecutar uno por uno, **en este orden** (nunca al
revés). Alternativa con CLI desde la raíz del repo:

```bash
supabase db push --remote   # aplica 0001 → 0002 → 0003 → 0004 → 0005 en orden
```

1. `supabase/migrations/0001_initial_schema.sql` — esquema + RLS + RPC.
2. `supabase/migrations/0002_align_contracts.sql` — enum `ticket_status`,
   `has_sync_conflict`, `ticket_id` nullable.
3. `supabase/migrations/0003_align_events_and_enum.sql` — `events` alineado
   (`status`, `total_capacity`, `created_by`, `updated_at`), `SET DEFAULT
   'pending'` con guarda `DO` y `profiles.role → global_role`.
4. `supabase/migrations/0004_confirm_order_payment.sql` — RPC
   `confirm_order_payment` (idempotente, ejecutable solo por `service_role`) y
   columna `tickets.qr_signature`.
5. `supabase/migrations/0005_align_orders_tickets_trigger.sql` — trigger
   `handle_new_user` con `global_role`, `orders.is_status_public →
   show_status_to_attendee` y `tickets.holder_name → holder_full_name`.
6. `supabase/migrations/0006_fix_is_admin_after_role_rename.sql` — `is_admin`
   reconstruida con `global_role` (requisito del RLS administrativo).
7. `supabase/migrations/0007_align_tickets_status_visibility.sql` —
   `tickets.is_status_public → show_status_to_attendee` (alta de invitados y
   cambio de estado del panel de organizador).

### 6.3 Promover tu usuario a `admin`

Con `0003` aplicada la columna se llama `global_role`:

```sql
update public.profiles
set global_role = 'admin'
where email = 'TU_EMAIL@ejemplo.com';
```

(Solo corriste `0001` sin `0003` → la columna se llama `role`; usá
`set role = 'admin'` en su lugar.)

### 6.4 Secrets — Supabase Edge Functions y GitHub Actions

Edge Functions (CLI, con placeholders):

```bash
supabase secrets set \
  SUPABASE_URL="https://TU_PROYECTO.supabase.co" \
  SUPABASE_SERVICE_ROLE_KEY="TU_SERVICE_ROLE_KEY" \
  MP_ACCESS_TOKEN="TU_MP_ACCESS_TOKEN" \
  MP_WEBHOOK_URL="https://TU_PROYECTO.supabase.co/functions/v1/mp-webhook" \
  QR_SIGNING_SECRET="TU_SECRETO_HMAC_SHA256" \
  SITE_URL="https://ElTinchoSF.github.io/NexoPass/"
```

GitHub Actions (Settings → Secrets and variables → Actions → New repository
secret), **obligatorios antes del primer push a `main`** (si faltan, el workflow
falla en el step "Validate Supabase secrets"):

| Secret | Valor |
| --- | --- |
| `VITE_SUPABASE_URL` | `https://TU_PROYECTO.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | anon key pública |

### 6.5 Deploy de las 4 Edge Functions

```bash
supabase functions deploy create-preference
supabase functions deploy recover-tickets
supabase functions deploy sync-offline-scans
supabase functions deploy mp-webhook --no-verify-jwt
```

`--no-verify-jwt` **solo en `mp-webhook`**: Mercado Pago notifica sin token de
usuario y la función debe recibir esas llamadas. Las otras tres se invocan desde
el cliente con la anon key.

### 6.6 QA final en celular (antes de abrir ventas)

- [ ] **Compra sandbox:** evento publicado + tanda → comprar N entradas con N
      titulares distintos → pagar en Checkout Pro sandbox → orden `paid`.
- [ ] **Recuperación Email+DNI:** en `/mis-entradas`, email + DNI del comprador
      listan las entradas sin login.
- [ ] **Descarga de QR individual:** cada tarjeta descarga su PNG con nombre y
      evento (uno por asistente en compra múltiple).
- [ ] **Edición de nombre:** desde `/organizador` → Entradas → renombrar un
      titular → fila nueva en `ticket_audit_logs` (`holder_renamed`).
- [ ] **Escaneo offline:** precargar snapshot → modo avión → escanear (verde
      queda en "Pendientes") → reconectar → "Sincronizar ahora" → resumen sin
      perder escaneos y conflictos visibles si hubo doble escaneo.

## Notas

- Los archivos `.env*` no se modifican por política; usar `supabase secrets set`
  para las Edge Variables y los secrets del repo para el build.
- `vite.config.ts` usa base absoluta `/NexoPass/` en build y `/` en dev
  (`vite preview` conserva la de build). Para publicar en la raíz de un
  dominio propio, exportar `VITE_BASE_PATH=/` en el build (junto con
  `pathSegmentsToKeep = 0` en `public/404.html`). Los assets salen absolutos, por lo que
  el `history.replaceState` del fallback `404.html` no los rompe al recargar
  una subruta. El basename del router se lee de `BASE_URL`
  (`src/App.tsx` → `resolveBasename`).
