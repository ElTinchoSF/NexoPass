# DEPLOY_CHECKLIST — GitHub Pages + Supabase

Orden exacto de ejecución. Cada paso es bloqueante para el siguiente.

## 1. Base de datos (Supabase → SQL Editor o CLI)

Aplicar **en este orden** (nunca al revés; `0002` es idempotente):

1. `supabase/migrations/0001_initial_schema.sql` — esquema completo + RLS + funciones RPC.
2. `supabase/migrations/0002_align_contracts.sql` — alineación de contratos:
   enum `ticket_status` (`pending`/`valid`), `tickets.has_sync_conflict`,
   default `status = 'valid'`, `ticket_audit_logs.ticket_id` nullable.

```bash
supabase db push   # aplica ambas en orden
```

## 2. Secrets de Supabase Edge Functions

```bash
supabase secrets set \
  SUPABASE_URL=https://<proyecto>.supabase.co \
  SUPABASE_SERVICE_ROLE_KEY=<service_role_key> \
  MP_ACCESS_TOKEN=<token_de_mercado_pago> \
  MP_WEBHOOK_URL=https://<proyecto>.supabase.co/functions/v1/mp-webhook \
  QR_SIGNING_SECRET=<secreto_hmac_sha256> \
  SITE_URL=https://<usuario>.github.io/<repo>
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

## Notas

- Los archivos `.env*` no se modifican por política; usar `supabase secrets set`
  para las Edge Variables y los secrets del repo para el build.
- `vite.config.ts` usa `base: './'` (assets relativos) y el basename del router
  se deriva en runtime (`src/App.tsx` → `resolveBasename`), por lo que funciona
  tanto en sitio de proyecto (`/repo/`) como en dominio en raíz.
