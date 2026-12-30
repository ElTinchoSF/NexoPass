# Comisiones configurables, acreditación, visibilidad pública y liquidación

Header: cerrar el manejo de comisiones (`fee_payer`, `mp_fee_rate`, `service_fee_rate`),
la información de acreditación en `/organizador`, la configuración desde `/admin` y
corregir la visibilidad pública de eventos sin sesión. Manteniendo la arquitectura
actual: GitHub Pages + Supabase Edge Functions + Marketplace Split de Mercado Pago.
Fuente: solicitud del usuario (Log L1).

Contexto validado en producción por el usuario:
- Acreditación al instante en Checkout Pro: MP cobra **7.77% IVA incluido** ($77.70 sobre $1.000).
- Acreditación a 18 días: MP cobró **4.19%** ($46.14 sobre $1.101.69).
- NexoPass cobra entre 3% y 5%; objetivo combinado ~10%-11%.
- El split ya funciona; el plazo depende de la config de la cuenta MP del organizador.
- `MP_WEBHOOK_SECRET` ya fue regenerado en MP y actualizado en Supabase: **no tocar la lógica HMAC de `mp-webhook`** ni rotarlo de nuevo. Si aparece un `401`, verificar con un pago nuevo antes de asumir desfasaje.

## Specs

### S1 — Base de datos / configuración en `/admin`
- Actualizar `DEFAULT_MP_FEE_RATE` (en `fee-rules.ts`) a **0.0777** (acreditación al instante).
- Leer `mp_fee_rate` (default `0.0777`) y `service_fee_rate` (default `0.03`, editable entre `0.03` y `0.05`) desde la tabla de configuración del proyecto (`platform_settings` o la equivalente; si no existe, crearla).
- Permitir que el administrador edite ambos porcentajes desde `/admin` **sin redeployar**.

### S2 — Selector de `fee_payer` en `/organizador` (por evento)
- Selector claro de quién absorbe el costo en cada evento:
  - `buyer`: el comprador paga el recargo y el organizador recibe el valor base completo de la entrada.
  - `organizer`: el comprador paga el precio nominal y se descuenta de lo que recibe el organizador.
- Vista previa en vivo en el formulario del evento con ejemplo numérico: si la entrada vale `$10.000`, cuánto paga el comprador, cuánto descuenta MP (~7,77%), cuánto recibe NexoPass y cuánto neto le queda al organizador.

### S3 — Aviso de acreditación al instante y tabla comparativa en `/organizador`
Bloque informativo (debajo de la conexión OAuth o en tarjeta desplegable "¿Cuándo recibo el dinero?") con este contenido exacto:

> **Título:** ¿Querés recibir tus ventas al instante?
>
> **Texto:** NexoPass transfiere cada venta directamente a tu cuenta de Mercado Pago, pero el plazo en el que el dinero queda disponible depende de la configuración de tu cuenta (por defecto, muchas cuentas vienen en 18 días).
>
> **Pasos:**
> 1. Entrá a tu cuenta de Mercado Pago (web o app) → Tu negocio → Costos y tasas (o Configuración → Plazos y comisiones).
> 2. En Checkout Pro / Cobros online, elegí el plazo "Al instante" (acreditación inmediata) y guardá.
>
> **Nota:** al activar la acreditación al instante, la comisión de Mercado Pago es mayor (alrededor del 7,77% con IVA incluido para dinero disponible en cuenta, más posibles impuestos provinciales según tu condición fiscal). Podés elegir un plazo más largo si preferís bajar ese costo.

Tabla comparativa compacta y dinámica que use el `service_fee_rate` vigente de `platform_settings` (3% por defecto, sin hardcodear):
- **Al instante:** Comisión MP ~7,77% | Fee NexoPass (ej. 3,00%) | Total combinado 10,77% | Por cada $10.000 vendidos recibís **$8.923**
- **18 días:** Comisión MP ~4,19% | Fee NexoPass (ej. 3,00%) | Total combinado 7,19% | Por cada $10.000 vendidos recibís **$9.281**

Notas debajo de la tabla:
- El plazo lo elegís vos en tu cuenta de Mercado Pago (Tu negocio → Costos y tasas).
- Los porcentajes de Mercado Pago incluyen IVA (pueden variar según el medio de pago elegido por el comprador y retenciones provinciales como Ingresos Brutos).
- Si activás la opción de que el comprador absorba el costo de servicio (`fee_payer: buyer`), recibís un monto mayor al neto indicado.

### S4 — Consistencia en backend y Resumen de Liquidación
- La Edge Function que crea la preferencia (`create-preference`) debe aplicar `fee_payer`, `mp_fee_rate` y `service_fee_rate` **exactamente igual** que el frontend.
- El Resumen de Liquidación debe reflejar el `mp_fee_rate` real configurado, **eliminando la estimación vieja de 5,23%**.

### S5 — Visibilidad pública de eventos sin sesión (`anon`)
- Revisar RLS en migraciones y las consultas del frontend de `events` y tablas públicas relacionadas (tandas, `platform_settings`, etc.).
- Corregir para que cualquier visitante **sin sesión (`anon`)** pueda listar y ver eventos publicados/activos y sus precios/tandas, sin loguearse con Google.
- Verificar que la compra como invitado (sin cuenta) no se bloquee por RLS ni por guardias de ruta, manteniendo protegidos solo los datos sensibles (órdenes de terceros, datos de organizadores, tokens OAuth y las rutas `/organizador`, `/admin`, `/puerta`).

### S6 — Verificación
- `tsc`, `build`, migración RLS si corresponde, deploy de Edge Functions modificadas.
- Probar la consulta pública con la **anon key** (sin JWT de usuario) y confirmar que devuelve los eventos publicados.
- **No tocar `MP_WEBHOOK_SECRET` ni la lógica HMAC de `mp-webhook`.**
- Resumen final: archivos modificados, causa raíz del bug de visibilidad `anon`, y desglose de un pago de ejemplo de `$10.000` para ambos modos (`buyer` y `organizer`).

## Tasks

| ID | Spec | Ruta | Commit |
|----|------|------|--------|
| T1 | S1 | `supabase/migrations/0014_platform_settings.sql` (o equivalente) | pendiente |
| T2 | S1 | `src/lib/fee-rules.ts` (`DEFAULT_MP_FEE_RATE=0.0777` + lectura de tasas) | pendiente |
| T3 | S1 | `src/pages/AdminDashboardPage.tsx` (editar `mp_fee_rate` / `service_fee_rate`) | pendiente |
| T4 | S2 | `src/pages/OrganizerDashboardPage.tsx` (selector `fee_payer` + vista previa) | pendiente |
| T5 | S3 | `src/pages/OrganizerDashboardPage.tsx` (aviso de acreditación + tabla) | pendiente |
| T6 | S4 | `supabase/functions/create-preference/index.ts` + Resumen de Liquidación | pendiente |
| T7 | S5 | Migración RLS + consultas frontend (`HomePage`, `EventDetailPage`, guards) | pendiente |
| T8 | S6 | `tsc`, `build`, migración, deploy, prueba con anon key, push | pendiente |

## Log

- **L1** (verbatim, solicitud original): "Necesito cerrar el manejo de comisiones, quién absorbe el costo (fee_payer), la información de acreditación en `/organizador` y corregir la visibilidad pública de eventos sin iniciar sesión en NexoPass (Suite_Entradas), manteniendo la arquitectura actual (GitHub Pages + Supabase Edge Functions + Marketplace Split de Mercado Pago)." + el contexto de tasas (7,77% / 4,19% / 3%-5%) y los puntos 1 a 6 con sus textos exactos.
