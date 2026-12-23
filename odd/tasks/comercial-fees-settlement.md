# Paquete comercial: fees configurables, invitados, evento sponsor, venta en puerta y liquidación

Header: mejora comercial completa de NexoPass — fees configurables por evento,
cargo por QR de invitado, evento sponsor con fees en $0, venta en efectivo/puerta,
panel admin de sponsor/liquidación y resumen de liquidación por evento.
Fuente: solicitud del usuario (Log L1). Contratos SQL: `supabase/migrations/0001..0010`.

## Specs

### S1 — Footer: ícono de WhatsApp
En `src/components/Footer.tsx`:
- Agregar el logo/ícono de WhatsApp (SVG inline minimalista `w-3.5 h-3.5`, `fill="currentColor"`, `aria-hidden="true"`) inmediatamente a la izquierda de `+54 342 542 7450`, alineado con `inline-flex items-center gap-1.5` y un sutil `hover:text-emerald-400 transition-colors`.

### S2 — Esquema de fees, invitados y evento sponsor (`supabase/migrations/`)
Migración nueva **idempotente**.

En `public.events`:
- `fee_payer` (`text`, default `'buyer'`, check en `('buyer', 'organizer', 'split')`): quién asume el fee total en ventas pagas.
- `platform_fee_percent` (`numeric(5,2)`, default `4.00`): comisión de NexoPass sobre entradas pagas.
- `guest_fee_percent` (`numeric(5,2)`, default `3.00`): porcentaje sobre la tanda paga más barata para QR de Invitado / Invitado Especial.
- `guest_fee_min` (`numeric(10,2)`, default `300.00`): monto mínimo por QR de Invitado / Invitado Especial.
- `is_sponsored` (`boolean`, default `false`): **solo editable por rol `admin`**. Cuando es `true`, `platform_fee` y `guest_fee` son **$0** (aunque el evento tenga entradas pagas; la comisión propia de Mercado Pago se sigue aplicando normal).
- `settlement_status` (`text`, default `'pending'`, check en `('pending', 'paid', 'waived')`): estado de la liquidación del evento.

En `public.orders`:
- `payment_method` (`text`, default `'mercadopago'`, check en `('mercadopago', 'cash', 'door_transfer')`).
- `subtotal_amount` (`numeric(10,2)`), `mp_fee_amount` (`numeric(10,2)`), `platform_fee_amount` (`numeric(10,2)`), `total_amount` (`numeric(10,2)`): congelar el desglose exacto al crear la orden para que el resumen de liquidación nunca se altere si luego cambian los precios o porcentajes.

En `public.tickets`:
- `platform_fee_amount` (`numeric(10,2)`, default `0`): congelar el cargo de plataforma de cada QR de invitado/especial al momento de emitirlo.
- Asegurar que exista un indicador/tipo o etiqueta clara para diferenciar **Invitado** e **Invitado Especial** (VIP/Prensa/Artista/Sponsor) en la generación y en el escáner `/puerta/:eventId` (badge visual distintivo).

### S3 — Reglas de negocio (Frontend + Backend)
1. **Cálculo de fee en ventas pagas (`create-preference` y vista previa en checkout):**
   - Si `is_sponsored = true`, `platform_fee_amount = 0` (solo se aplica comisión de Mercado Pago si corresponde).
   - Si `fee_payer = 'buyer'`: aplicar *gross-up* (`total = neto / (1 - tasa_total)`) para que el organizador reciba el neto intacto.
   - Si `fee_payer = 'organizer'`: el asistente paga el precio de la tanda y los fees se descuentan del neto.
   - Si `fee_payer = 'split'`: el asistente paga el cargo de servicio de la plataforma y el organizador absorbe la comisión de MP.
2. **Cargo por QR de Invitado e Invitado Especial:**
   - Nunca se le cobra al invitado (el QR se emite gratis para el asistente).
   - Fórmula al organizador: si `is_sponsored = true` → **`$0`**. Si no → `MAX(guest_fee_min, ROUND(precio_tanda_paga_mas_barata * (guest_fee_percent / 100)))`. Si el evento no tiene tandas pagas, aplica el mínimo (`$300`).
3. **Soporte de Mercado Pago Split (`marketplace_fee`) opcional:**
   - Dejar preparada la estructura (`organizer_mp_accounts` o columnas en `profiles`/tabla dedicada + lógica condicional en `create-preference`) para que, cuando un organizador conecte su cuenta vía OAuth en el futuro, se use su `access_token` y se envíe `marketplace_fee` con el fee de NexoPass; mientras no esté conectada, sigue funcionando el flujo actual sin romperse.

### S4 — Venta en efectivo / en puerta (`cash` / `door_transfer`)
En `/organizador` y/o `/puerta/:eventId` (solo para `organizer`, `co_organizer`, `collaborator` y `admin`):
- Modal/sección rápida **"Venta en puerta / Efectivo"**:
  - Seleccionar tanda, cantidad, método (`Efectivo` / `Transferencia en puerta`), nombre (default opcional `"Asistente en puerta"` si hay fila larga), email/DNI opcionales.
  - Checkbox **"Marcar como ingresada ahora"** para no tener que escanear el QR si la persona entra en el momento.
  - Al confirmar: descuenta cupo de la tanda, crea la `order` con `status = 'paid'` y `payment_method = 'cash' | 'door_transfer'`, genera el QR al instante, congela `platform_fee_amount` (o `$0` si `is_sponsored = true`) y lo suma al Resumen de Liquidación del evento.

### S5 — Panel `/admin` y Resumen de Liquidación
- En **`/admin`**: permitir activar/desactivar el switch **`Evento Sponsor NexoPass` (`is_sponsored`)** y marcar `settlement_status` como `pending` / `paid` / `waived`.
- En **`/organizador`** (por evento): tarjeta **"Resumen de liquidación"** que muestre:
  - Recaudación bruta online (MP) + en puerta (Efectivo/Transferencia).
  - Comisión Mercado Pago estimada/retenida.
  - Fee NexoPass (entradas pagas + efectivo).
  - Cantidad de QR de Invitados / Especiales emitidos y su cargo acumulado.
  - Total a pagar a NexoPass (o badge verde **`Bonificado — Sponsor NexoPass ($0)`** si `is_sponsored = true`, mostrando el ahorro estimado).
  - Estado de liquidación (`pending` / `paid` / `waived`).

### S6 — Verificación y entrega
1. Aplicar la migración nueva en Supabase remoto (verificando idempotencia y que no rompa `create-preference` ni el flujo actual).
2. Redesplegar `create-preference` (y cualquier otra Edge Function modificada).
3. Correr `npx tsc --noEmit` y `npm run build`.
4. Pushear a `origin/main` y dejar un resumen claro de los archivos tocados y qué quedó listo.

### S7 — Restricciones
- Sin leer ni imprimir secretos ni archivos `.env*`.
- Migraciones idempotentes; no romper `orders`, `tickets`, `GateScannerPage` ni `mp-webhook`.

## Tasks

| ID | Spec | Ruta | Commit |
|----|------|------|--------|
| T1 | S2 | `supabase/migrations/0011_commercial_fees_settlement.sql` | pendiente |
| T2 | S2 | `src/types/database.ts` (EventRecord/OrderRecord/TicketRecord) | pendiente |
| T3 | S1 | `src/components/Footer.tsx` | pendiente |
| T4 | S3.1, S3.2 | `src/lib/fee-rules.ts` + `supabase/functions/_shared/fee-rules.ts` (espejo) | pendiente |
| T5 | S3.1, S3.3 | `supabase/functions/create-preference/index.ts` + `src/pages/EventDetailPage.tsx` (vista previa) | pendiente |
| T6 | S4 | `src/pages/OrganizerDashboardPage.tsx` (modal venta en puerta) | pendiente |
| T7 | S5 | `src/pages/AdminDashboardPage.tsx` (switch sponsor + settlement) | pendiente |
| T8 | S5 | `src/pages/OrganizerDashboardPage.tsx` (tarjeta Resumen de liquidación) | pendiente |
| T9 | S2, S4 | `src/pages/GateScannerPage.tsx` (badge Invitado / Invitado Especial) | pendiente |
| T10 | S6 | migración remota, deploy de Edge Functions, `tsc`, `build`, push | pendiente |

## Log

- **L1** (verbatim, solicitud original): "Necesito implementar en NexoPass el paquete completo de mejoras comerciales, de facturación/liquidación, venta en puerta y el ajuste visual del footer." + los puntos 1 a 6 con todos los valores exactos (`fee_payer` default `'buyer'`; `platform_fee_percent` default `4.00`; `guest_fee_percent` default `3.00`; `guest_fee_min` default `300.00`; `settlement_status` en `('pending','paid','waived')`; `payment_method` en `('mercadopago','cash','door_transfer')`; fórmula `MAX(guest_fee_min, ROUND(precio_tanda_paga_mas_barata * (guest_fee_percent / 100)))`; gross-up `total = neto / (1 - tasa_total)`; badge `Bonificado — Sponsor NexoPass ($0)`).

## Commits

| ID | Spec | Commit |
|----|------|--------|
| T1 | S2 | `d4ddfa8` (migración `0011`, aplicada e idempotente) |
| T2 | S2 | `d4ddfa8` |
| T3 | S1 | `d4ddfa8` |
| T4 | S3 | `d4ddfa8` (`src/lib/fee-rules.ts` + `_shared/fee-rules.ts`, paridad byte a byte) |
| T5 | S3.1 | `d26db4d` |
| T6 | S4 | `2ffc602` (Edge Function `door-sale`) + `91f5c62` (UI) |
| T7 | S5 | `d36e1d9` |
| T8 | S5 | `91f5c62` |
| T9 | S2 | `d36e1d9` |
| T11 | S3.3 | `d26db4d` (migración `0012`, aplicada e idempotente) |
| T12 | S4 | `91f5c62` (`visibleEvents` incluye `collaborator`, decisión del usuario) |
| T10 | S6 | `097589e..abf8972` (push a `origin/main`) |

## Evidencia de verificación (T6/T10)

- `npx tsc --noEmit` → exit 0 · `npm run build` → exit 0.
- Migración `0011` y `0012` aplicadas en remoto y **re-ejecutadas sin errores** (idempotencia comprobada, no asumida).
- Postura RLS de `organizer_mp_accounts` verificada con `has_table_privilege` en remoto: INSERT solo `service_role`/`postgres`, SELECT con policy `is_admin()`; `anon` y `authenticated` sin escritura.
- Matemática de fees verificada de forma independiente con 19 aserciones contra las fórmulas del S3 (gross-up `buyer`, `organizer`, `split`, `sponsored`, `MAX(guest_fee_min, ROUND(...))`, caso sin tandas pagas): 19/19 OK.
- Paridad frontend/backend confirmada: ambos llaman a `computePaidSale` con `DEFAULT_MP_FEE_RATE`, y el backend congela y cobra el mismo `sale.total_amount`.
- **No ejecutado:** `scripts/smoke-test.mjs` (requiere credenciales que no debo leer) y prueba end-to-end de checkout con Mercado Pago.
