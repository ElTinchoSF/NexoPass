# Especificación Técnica y Plan de Desarrollo: Suite de Venta de Entradas y Control de Acceso (Salsa & Bachata)

## 1. Contexto y Objetivos del Sistema

Sistema integral, escalable y de bajo/nulo costo operativo para la gestión, venta automatizada de entradas, control de ingreso en puerta y módulo opcional de buffet/cantina para eventos bailables (capacidad típica: 60 a 350 asistentes, con capacidad de escalar).

* **Plazo objetivo MVP v1 (Core Entradas + Puerta + Recuperación + Reserva TTL):** 2 a 3 semanas (enero 2027).
* **Expansión v1.1 (Promotores/RRPP, Códigos de Descuento y Reglas Horarias):** Estructurada desde Fase 1 para activación rápida post-lanzamiento.
* **Expansión v2 (Módulo Buffet / Cantina):** Arquitectura preparada desde Fase 1 para acoplar sin refactorizaciones mayores.
* **Metodología y Entorno de Desarrollo:** Desarrollo **secuencial, controlado y paso a paso** (una feature por iteración, **sin ejecución paralela ni superposición de agentes**), utilizando **`gentle-shell`** como harness de ejecución y los modelos de IA de **OpenCode Go** como motor de generación y asistencia.

## 2. Arquitectura y Stack Tecnológico

| Capa | Tecnología | Justificación y Rol | 
| ----- | ----- | ----- | 
| **Frontend (SPA + PWA)** | **React 18 + Vite + TypeScript + Tailwind CSS** | Desplegable como sitio estático en **GitHub Pages**. Incluye Service Worker y **IndexedDB** (`idb`) para operación offline en puerta y barra. | 
| **Enrutamiento SPA** | `HashRouter` o fallback `404.html` en GitHub Pages | Evita errores 404 al recargar subrutas como `/admin`, `/scanner`, `/recover`, `/buffet` o `/order/:accessToken`. | 
| **Backend / BaaS** | **Supabase** (PostgreSQL + Auth + RLS + Edge Functions) | Capa gratuita robusta. Postgres garantiza transacciones atómicas y bloqueo de stock; RLS protege datos por rol; Edge Functions (Deno/TS) manejan secretos, rate-limiting y webhooks. | 
| **Pasarela de Pago** | **Mercado Pago (Checkout Pro / Marketplace OAuth + Webhooks)** | Soporte para cuenta centralizada o vinculación OAuth por organizador (split/cobro directo), con confirmación asíncrona firmada en Edge Function. | 
| **Generación y Lectura QR** | `qrcode` (generación PNG/Canvas) + `html5-qrcode` (escáner cámara) | Renderizado individual de cada entrada/retiro para descarga/captura y lectura rápida desde dispositivos móviles en puerta y barra. | 

## 3. Modelo de Roles, Permisos y Reglas de Negocio

### 3.1 Jerarquía de Roles

1. **`admin` (Administrador Global):**
   * Acceso total a toda la plataforma, todos los eventos, usuarios, métricas financieras globales, logs de auditoría, incidencias y estados de órdenes/entradas.
   * Único capaz de habilitar/promover cuentas de `organizer`, configurar el esquema de comisiones de plataforma e intervenir en cualquier evento para soporte.

2. **`organizer` (Organizador de Evento):**
   * Crea y administra sus propios eventos, tandas de precios, cupos, invitados, invitados especiales, promotores/códigos (v1.1) y activación del módulo opcional de Buffet/Cantina (v2).
   * Puede vincular su cuenta de Mercado Pago (si opera en modo multi-cuenta) y asignar equipo por evento: `co_organizer`, `collaborator` y `bar_staff`.
   * Define si los estados internos (`cancelled`, `refunded`) son visibles para el asistente.

3. **`co_organizer` (Co-organizador por Evento):**
   * Mismos permisos operativos que el organizador dentro del evento asignado (gestión de tandas, invitados, edición de titulares, escáner, buffet, reportes y exportación CSV), excepto eliminar el evento, desvincular Mercado Pago o revocar al organizador propietario.

4. **`collaborator` (Colaborador de Puerta/Operación por Evento):**
   * Acceso al escáner de puerta, consulta de padrón de asistentes del evento y **edición del nombre del titular (`holder_name`)** de una entrada antes de su ingreso. Sin acceso a configuración financiera, creación de tandas ni eliminación de registros.

5. **`bar_staff` (Personal de Barra / Cantina por Evento - v2):**
   * Acceso exclusivo al módulo de Buffet/Cantina del evento asignado (escaneo/validación de retiros en barra, canje de bebidas incluidas de `special_guest` y registro en modo POS rápido). Sin acceso a recaudación de entradas ni configuración del evento.

6. **`attendee` (Asistente / Comprador):**
   * Acceso público al catálogo de eventos, flujo de compra de entradas, recuperación de compras previas (por Email + DNI) y compra en buffet **sin registro obligatorio**.
   * Opción de iniciar sesión con **Google OAuth** (*Entrar con Google*) para vincular y consultar su historial de compras, sin bloquear ni entorpecer la compra rápida.

### 3.2 Reglas Críticas de Entradas, Reserva Temporal y Recuperación

* **Compra múltiple = N entradas individuales:** Si un comprador adquiere $N$ entradas, el formulario exige $N$ **nombres completos distintos** (1 por cada entrada).
* **Reserva temporal de cupo (Anti-sobreventa / TTL):**
  * Al iniciar el checkout (`orders.status = 'pending'`), se incrementa `reserved_count` en la tanda correspondiente y se fija `expires_at = now() + interval '15 minutes'`.
  * Disponibilidad real de una tanda: `quota - sold_count - active_reserved_count > 0`.
  * Si el pago no se acredita antes de `expires_at`, una rutina programada (`pg_cron` o liberación lazy al consultar/crear orden) pasa la orden a `expired` y libera el cupo reservado automáticamente.
* **Datos del comprador vs. asistente:**
  * `orders` guarda: `buyer_name`, `buyer_dni`, `buyer_email`, desglose financiero (`subtotal_amount`, `service_fee_amount`, `total_amount`) y opcionalmente `user_id` (si usó Google).
  * `tickets` guarda: `holder_name` (único por entrada dentro de la orden/evento) y un **`qr_token` único e independiente por cada entrada**.
* **Recuperación sin login obligatorio (`/recover`):**
  * El comprador puede recuperar sus órdenes ingresando `buyer_email` + `buyer_dni` (con rate-limiting estricto en Edge Function). El sistema valida coincidencia y devuelve acceso seguro a sus órdenes pagas (o envía enlace mágico de acceso al correo registrado).
* **Visualización y descarga:** Al aprobarse el pago, la pantalla muestra todas las entradas de la orden como tarjetas individuales con su QR, nombre del titular, evento y tanda, permitiendo **descargar cada entrada en imagen (PNG) por separado** o tomar captura de pantalla.
* **Edición de titular:** El asistente **NO** puede editar el nombre de la entrada una vez emitida. Solo `admin`, `organizer`, `co_organizer` o `collaborator` del evento pueden modificar `holder_name` (registrando auditoría del cambio).

### 3.3 Categorías de Entradas, Beneficios y Reglas Horarias

1. **`paid` (Entrada General / Paga):** Vinculada a una tanda (`ticket_tier`), opcionalmente a un código promocional/RRPP (v1.1) y a una orden aprobada por Mercado Pago.
2. **`guest` (Invitado):** Emisión directa sin costo (`amount = 0`) por `admin`, `organizer` o `co_organizer`. Genera QR individual vinculado a `holder_name`. Soporta `valid_until` opcional (ej. listas free válidas hasta la 01:00 AM en v1.1).
3. **`special_guest` (Invitado Especial):** Emisión directa sin costo (`amount = 0`) para docentes, artistas o invitados clave. Incluye campo estructurado `perks` (JSONB) para interoperabilidad con cantina y control operativo:
   * `free_drinks_total` (integer) y `free_drinks_redeemed` (integer) + `drink_details` (texto).
   * `has_cache` (boolean) + `cache_details` (visibles solo para `admin`, `organizer` y `co_organizer`; ocultos para `collaborator`, `bar_staff` y público).

### 3.4 Esquema de Cobros y Comisiones (Mercado Pago)

* **Soporte híbrido de recaudación por evento (`mp_collection_mode`):**
  * `platform_central`: El cobro ingresa a la cuenta principal de Mercado Pago del Administrador para posterior liquidación manual al organizador.
  * `organizer_oauth`: El organizador vincula su propia cuenta de Mercado Pago mediante OAuth (Marketplace), recibiendo el dinero directo y reteniendo opcionalmente `platform_fee_percent` para el Administrador.
* **Transparencia financiera:** Cada orden registra `subtotal_amount` (valor neto de entradas), `service_fee_amount` (cargo por servicio si aplica) y `total_amount` (total abonado por el asistente).

### 3.5 Tandas y Estados Ocultos

* **Tandas (`ticket_tiers`):** Permiten precios escalonados (ej. *Lote 1 Anticipada*, *Lote 2*, *Puerta*) con `price`, `quota` (cupo), `sold_count`, `reserved_count`, `starts_at`, `ends_at` y `is_active`.
* **Estados de Orden/Entrada:** `pending`, `paid`, `expired`, `cancelled`, `refunded`.
* **Visibilidad controlada:** Los estados `cancelled` y `refunded` están **ocultos por defecto** para el asistente (`is_status_public = false`). Solo si el organizador habilita explícitamente esa visibilidad en el evento o caso puntual, el asistente verá el estado actualizado en su vista de orden.

## 4. Arquitectura de Base de Datos (Esquema PostgreSQL / Supabase)

```sql
-- Extensiones necesarias
create extension if not exists "pgcrypto";

-- Enums de dominio
create type app_role as enum ('admin', 'organizer', 'attendee');
create type event_staff_role as enum ('co_organizer', 'collaborator', 'bar_staff');
create type ticket_category as enum ('paid', 'guest', 'special_guest');
create type payment_status as enum ('pending', 'paid', 'expired', 'cancelled', 'refunded');
create type ticket_status as enum ('active', 'used', 'cancelled', 'refunded');
create type mp_collection_mode as enum ('platform_central', 'organizer_oauth');
create type discount_type as enum ('percentage', 'fixed_amount');
create type buffet_order_status as enum ('pending', 'paid', 'partially_delivered', 'delivered', 'cancelled');

-- 1. Perfiles de usuario (vinculado a auth.users)
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text,
  role app_role not null default 'attendee',
  -- Credenciales OAuth de Mercado Pago (opcional para organizadores en modo multi-cuenta)
  mp_user_id text,
  mp_access_token_encrypted text,
  mp_refresh_token_encrypted text,
  mp_connected_at timestamptz,
  created_at timestamptz not null default now()
);

-- 2. Eventos (incluye flags preparatorios para v1.1 y v2 Buffet/Cantina)
create table public.events (
  id uuid primary key default gen_random_uuid(),
  organizer_id uuid not null references public.profiles(id),
  title text not null,
  slug text unique not null,
  description text,
  venue_name text not null,
  venue_address text,
  starts_at timestamptz not null,
  ends_at timestamptz,
  is_published boolean not null default false,
  show_cancelled_to_attendees boolean not null default false,
  -- Configuración de cobros y comisiones
  mp_mode mp_collection_mode not null default 'platform_central',
  service_fee_percent numeric(5,2) not null default 0 check (service_fee_percent >= 0),
  fee_paid_by_buyer boolean not null default true,
  -- Flags de módulos opcionales
  has_buffet_module boolean not null default false, -- Activa el módulo de cantina en v2
  created_at timestamptz not null default now()
);

-- 3. Equipo del evento (Co-organizadores, Colaboradores y Barra)
create table public.event_staff (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  staff_role event_staff_role not null,
  created_at timestamptz not null default now(),
  unique(event_id, user_id)
);

-- 4. Tandas / Precios escalonados (con soporte de reserva temporal TTL)
create table public.ticket_tiers (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null,
  price numeric(10,2) not null check (price >= 0),
  quota integer not null check (quota > 0),
  sold_count integer not null default 0 check (sold_count >= 0),
  reserved_count integer not null default 0 check (reserved_count >= 0),
  starts_at timestamptz,
  ends_at timestamptz,
  is_active boolean not null default true,
  sort_order integer not null default 0,
  check (sold_count + reserved_count <= quota)
);

-- ============================================================================
-- TABLAS EXPANSIÓN v1.1: PROMOTORES / RRPP Y CÓDIGOS PROMOCIONALES
-- ============================================================================

-- 5. Promotores / Escuelas / Profesores referidos
create table public.promoters (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null, -- Ej: "Escuela Bachata Flow" o "Profe Martín"
  referral_code text not null, -- Ej: "PROFE-MARTIN"
  commission_percent numeric(5,2) not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique(event_id, referral_code)
);

-- 6. Códigos promocionales / Descuentos por tanda o evento
create table public.promo_codes (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  promoter_id uuid references public.promoters(id) on delete set null,
  code text not null,
  discount_type discount_type not null default 'percentage',
  discount_value numeric(10,2) not null check (discount_value >= 0),
  max_uses integer, -- Null = ilimitado
  used_count integer not null default 0 check (used_count >= 0),
  expires_at timestamptz,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique(event_id, code)
);

-- 7. Órdenes de compra de entradas (Comprador + TTL + Desglose financiero)
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  user_id uuid references public.profiles(id), -- Opcional (si inició sesión con Google)
  promoter_id uuid references public.promoters(id) on delete set null, -- Tracking v1.1
  promo_code_id uuid references public.promo_codes(id) on delete set null, -- Tracking v1.1
  access_token uuid not null default gen_random_uuid(), -- Token secreto en URL para ver entradas sin login
  buyer_name text not null,
  buyer_dni text not null,
  buyer_email text not null,
  subtotal_amount numeric(10,2) not null,
  discount_amount numeric(10,2) not null default 0,
  service_fee_amount numeric(10,2) not null default 0,
  total_amount numeric(10,2) not null,
  status payment_status not null default 'pending',
  expires_at timestamptz, -- TTL de 15 minutos para órdenes 'pending'
  is_status_public boolean not null default false,
  mp_preference_id text,
  mp_payment_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 8. Entradas individuales (1 fila = 1 asistente = 1 QR único)
create table public.tickets (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references public.orders(id) on delete set null, -- Null si es invitado directo
  event_id uuid not null references public.events(id) on delete cascade,
  tier_id uuid references public.ticket_tiers(id),
  promoter_id uuid references public.promoters(id) on delete set null, -- Para listas de invitados de RRPP (v1.1)
  category ticket_category not null default 'paid',
  holder_name text not null,
  qr_token text unique not null, -- Payload firmado (HMAC / UUID + firma)
  status ticket_status not null default 'active',
  is_status_public boolean not null default false,
  valid_until timestamptz, -- Límite horario opcional (ej. lista free hasta 01:00 AM en v1.1)
  used_at timestamptz,
  used_by uuid references public.profiles(id),
  -- Beneficios estructurados para Invitado Especial (interoperable con Buffet/Cantina)
  perks jsonb not null default '{"free_drinks_total": 0, "free_drinks_redeemed": 0, "drink_details": null}'::jsonb,
  has_cache boolean not null default false,
  cache_details text,
  internal_notes text,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 9. Auditoría de escaneos, canjes y cambios de titularidad
create table public.ticket_audit_logs (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets(id) on delete cascade,
  event_id uuid not null references public.events(id) on delete cascade,
  actor_id uuid references public.profiles(id),
  action text not null, -- 'scanned_ok', 'scanned_duplicate', 'scanned_late_warning', 'offline_conflict', 'holder_renamed', 'status_changed', 'drink_perk_redeemed'
  previous_value text,
  new_value text,
  device_timestamp timestamptz,
  created_at timestamptz not null default now()
);

-- ============================================================================
-- TABLAS EXPANSIÓN v2: MÓDULO BUFFET / CANTINA (Opcional por evento)
-- ============================================================================

-- 10. Catálogo de productos de cantina por evento
create table public.buffet_items (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null,
  category text not null default 'bebidas', -- 'bebidas', 'tragos', 'comida', 'combos'
  price numeric(10,2) not null check (price >= 0),
  stock integer, -- Null = stock ilimitado
  is_available boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

-- 11. Pedidos de Buffet / Cantina (Online MP o POS Caja)
create table public.buffet_orders (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  ticket_id uuid references public.tickets(id) on delete set null, -- Opcional: vincula pedido al QR de la entrada
  access_token uuid not null default gen_random_uuid(),
  pickup_qr_token text unique not null,
  payment_method text not null default 'mercadopago', -- 'mercadopago', 'cash', 'transfer', 'courtesy'
  total_amount numeric(10,2) not null,
  status buffet_order_status not null default 'pending',
  mp_preference_id text,
  mp_payment_id text unique,
  served_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 12. Ítems de cada pedido de Buffet (soporta entrega parcial en barra)
create table public.buffet_order_items (
  id uuid primary key default gen_random_uuid(),
  buffet_order_id uuid not null references public.buffet_orders(id) on delete cascade,
  buffet_item_id uuid not null references public.buffet_items(id),
  quantity integer not null check (quantity > 0),
  delivered_quantity integer not null default 0 check (delivered_quantity >= 0),
  unit_price numeric(10,2) not null
);
```

## 5. Estrategia Offline-First y Seguridad de Endpoints

### 5.1 Control de Puerta y Barra sin Internet

1. **Firma Criptográfica en el QR:**
   * Cada `qr_token` (y `pickup_qr_token` en v2) contiene identificador + `event_id` + firma HMAC-SHA256 generada en el backend.
   * La app de escáner posee la clave de verificación del evento descargada al iniciar turno, permitiendo validar autenticidad del QR sin conexión a internet.
2. **Caché Local en IndexedDB:**
   * Al abrir el modo escáner con internet, se descarga el padrón activo del evento (`id`, `holder_name`, `category`, `status`, `used_at`, `valid_until`, `perks`) en IndexedDB.
3. **Validación Local y Cola de Sincronización (`sync_queue`):**
   * Sin red, el escáner verifica contra IndexedDB:
     * Si `status === 'active'` y no tiene marca local: marca `used_at = now()` en IndexedDB, encola el evento en `sync_queue` y muestra pantalla **VERDE** (con nombre del asistente, aviso de consumiciones si es `special_guest` o alerta **AMARILLA** si `valid_until` ya venció).
     * Si ya tiene `used_at` local o remoto: muestra pantalla **ROJA (YA INGRESÓ + hora)**.
4. **Reconciliación al Reconectar:**
   * Un *background sync* (o botón manual) envía `sync_queue` a la Edge Function `sync-gate-scans`.
   * El servidor ordena por `device_timestamp`: el primer escaneo consolida `used_at`; si dos dispositivos offline escanearon el mismo QR simultáneamente sin red, el segundo queda registrado como `offline_conflict` en `ticket_audit_logs` para alerta visual al organizador.

### 5.2 Protección Contra Abuso en Endpoints Públicos

* **Tokens opacos:** Todas las URLs públicas de órdenes (`/order/:accessToken`) usan `UUID v4` aleatorios no enumerables.
* **Rate Limiting en Edge Functions:** Límite por IP/identificador en `create-mp-preference` (máx. 10 intentos/min) y `recover-orders` (máx. 5 consultas/min por IP o email) para evitar saturación de reservas TTL o fuerza bruta sobre Email + DNI.

## 6. Arquitectura de Carpetas y Contratos Técnicos

Esta sección define la estructura exacta del repositorio y los contratos compartidos entre Frontend y Edge Functions para evitar inconsistencias durante el desarrollo secuencial.

### 6.1 Estructura de Carpetas del Repositorio

```text
/
├── AGENTS.md                         # Instrucciones base de contexto para gentle-shell + OpenCode Go
├── plan_desarrollo_suite_eventos.md  # Documento maestro de arquitectura y fases
├── package.json
├── vite.config.ts                    # Configurado con base dinámica para GitHub Pages + PWA
├── public/
│   └── 404.html                      # Fallback SPA para GitHub Pages
├── supabase/
│   ├── migrations/
│   │   └── 0001_initial_schema.sql   # Esquema completo + RLS + funciones RPC atómicas
│   └── functions/
│       ├── _shared/
│       │   ├── cors.ts               # Headers CORS estándar
│       │   ├── rate-limit.ts         # Control de abuso por IP/clave
│       │   └── qr-crypto.ts          # Firma y verificación HMAC-SHA256
│       ├── create-mp-preference/
│       │   └── index.ts              # Reserva TTL + Preferencia Mercado Pago
│       ├── mp-webhook/
│       │   └── index.ts              # Webhook idempotente de confirmación de pago
│       ├── recover-orders/
│       │   └── index.ts              # Recuperación pública por Email + DNI
│       └── sync-gate-scans/
│           └── index.ts              # Reconciliación de escaneos offline
└── src/
    ├── types/
    │   ├── database.ts               # Interfaces y enums exactos del esquema SQL
    │   └── api.ts                    # Payloads Request/Response de Edge Functions
    ├── lib/
    │   ├── supabase.ts               # Cliente Supabase singleton
    │   ├── indexeddb.ts              # Wrapper IndexedDB para padrón local y sync_queue
    │   └── qr-generator.ts           # Generación de tarjetas QR descargables en PNG
    ├── hooks/
    │   ├── useAuth.ts                # Sesión, perfil y permisos efectivos por evento
    │   └── useOfflineScanner.ts      # Lógica de validación online/offline + cola
    ├── features/
    │   ├── public-event/             # Landing del evento (/e/:slug) y checkout múltiple
    │   ├── order-tickets/            # Vista de entradas (/order/:token) y /recover
    │   ├── admin-panel/              # Consola Super-Admin (/admin)
    │   ├── organizer-dashboard/      # Gestión de eventos, tandas, invitados, RRPP y CSV
    │   ├── gate-scanner/             # Escáner móvil en puerta (/scanner/:eventId)
    │   └── buffet-module/            # Módulo opcional de cantina (v2)
    └── App.tsx                       # Router principal con guardas por rol
```

### 6.2 Contratos Compartidos de TypeScript (`src/types/database.ts` y `src/types/api.ts`)

```typescript
// src/types/database.ts
export type AppRole = 'admin' | 'organizer' | 'attendee';
export type EventStaffRole = 'co_organizer' | 'collaborator' | 'bar_staff';
export type TicketCategory = 'paid' | 'guest' | 'special_guest';
export type PaymentStatus = 'pending' | 'paid' | 'expired' | 'cancelled' | 'refunded';
export type TicketStatus = 'active' | 'used' | 'cancelled' | 'refunded';
export type MpCollectionMode = 'platform_central' | 'organizer_oauth';
export type DiscountType = 'percentage' | 'fixed_amount';

export interface SpecialGuestPerks {
  free_drinks_total: number;
  free_drinks_redeemed: number;
  drink_details: string | null;
}

export interface TicketRecord {
  id: string;
  order_id: string | null;
  event_id: string;
  tier_id: string | null;
  promoter_id: string | null;
  category: TicketCategory;
  holder_name: string;
  qr_token: string;
  status: TicketStatus;
  is_status_public: boolean;
  valid_until: string | null;
  used_at: string | null;
  used_by: string | null;
  perks: SpecialGuestPerks;
  has_cache: boolean;
  cache_details: string | null;
  internal_notes: string | null;
}

// src/types/api.ts
export interface CreatePreferenceItem {
  tier_id: string;
  holder_name: string; // Obligatorio y único por entrada
}

export interface CreatePreferenceRequest {
  event_id: string;
  buyer_name: string;
  buyer_dni: string;
  buyer_email: string;
  items: CreatePreferenceItem[];
  promo_code?: string;
  referral_code?: string;
}

export interface CreatePreferenceResponse {
  order_id: string;
  access_token: string;
  init_point: string;
  expires_at: string;
  total_amount: number;
}

export interface RecoverOrdersRequest {
  buyer_email: string;
  buyer_dni: string;
}

export interface RecoverOrdersResponse {
  orders: Array<{
    order_id: string;
    access_token: string;
    event_title: string;
    event_starts_at: string;
    ticket_count: number;
    status: PaymentStatus;
  }>;
}

export interface OfflineScanItem {
  ticket_id: string;
  qr_token: string;
  scanned_at: string; // ISO timestamp del dispositivo
  scanner_user_id: string;
}

export interface SyncGateScansRequest {
  event_id: string;
  scans: OfflineScanItem[];
}

export interface SyncGateScansResponse {
  synced_count: number;
  conflicts: Array<{
    ticket_id: string;
    holder_name: string;
    first_scanned_at: string;
    conflict_scanned_at: string;
  }>;
}
```

### 6.3 Contratos de Edge Functions (Supabase Deno)

1. **`POST /functions/v1/create-mp-preference`**
   * **Autenticación:** Pública (anónima o con JWT opcional si el usuario inició sesión con Google). Rate-limit: 10 req/min por IP.
   * **Proceso atómico:** Libera órdenes expiradas del evento -> valida `promo_code`/`referral_code` -> reserva cupo en `ticket_tiers` mediante RPC `reserve_tier_quota` (TTL 15 min) -> crea `order` (`pending`) y `tickets` (`pending`) -> solicita preferencia a Mercado Pago -> retorna `CreatePreferenceResponse`.
   * **Errores:** `400` (datos faltantes o nombres duplicados/vacíos), `409` (sin cupo disponible en la tanda), `429` (rate-limit excedido).

2. **`POST /functions/v1/mp-webhook`**
   * **Autenticación:** Firma de Mercado Pago (`x-signature`) + verificación directa `GET https://api.mercadopago.com/v1/payments/{id}`.
   * **Proceso idempotente:** Si el pago figura `approved` y la orden aún está `pending` (o incluso si expiró por segundos pero MP cobró y hay cupo), actualiza `order.status = 'paid'`, consolida `sold_count`, firma cada `qr_token` con HMAC-SHA256 y activa las entradas (`status = 'active'`).

3. **`POST /functions/v1/recover-orders`**
   * **Autenticación:** Pública. Rate-limit estricto: 5 req/min por IP/email.
   * **Proceso:** Busca órdenes con coincidencia exacta de `lower(trim(buyer_email))` y `regexp_replace(buyer_dni, '\D', '', 'g')` cuyo estado sea `paid` (o visible). Retorna `RecoverOrdersResponse` sin exponer datos sensibles de terceros.

4. **`POST /functions/v1/sync-gate-scans`**
   * **Autenticación:** JWT obligatorio de usuario con rol `admin`, `organizer`, `co_organizer` o `collaborator` del `event_id`.
   * **Proceso:** Procesa cada `OfflineScanItem` ordenado cronológicamente. Si `tickets.used_at IS NULL`, lo actualiza y registra `scanned_ok` en `ticket_audit_logs`. Si ya tenía `used_at` posterior al inicio del turno offline desde otro dispositivo, registra `offline_conflict` y lo devuelve en `conflicts`.

## 7. Plan de Desarrollo Paso a Paso (Segregado en Fases y Features)

Cada **Feature** está diseñada como una unidad de trabajo secuencial e independiente para ejecutar en `gentle-shell` con modelos de OpenCode Go.

### FASE 1: Infraestructura, Base de Datos y Seguridad (Días 1–3)

* **Feature 1.1: Inicialización del Repositorio y Pipeline de Despliegue**
  * **Objetivo:** Crear proyecto Vite + React + TypeScript + Tailwind CSS configurado para GitHub Pages (`base` path dinámico y fallback SPA `404.html`).
  * **Criterios de Aceptación:** Build limpio (`npm run build`), despliegue automático mediante GitHub Actions a `gh-pages`, estructura de carpetas de la Sección 6.1 y archivos base de tipos (`src/types/database.ts`, `src/types/api.ts`).
* **Feature 1.2: Esquema de Base de Datos, Funciones Atómicas y Migraciones**
  * **Objetivo:** Ejecutar el esquema SQL completo (`supabase/migrations/0001_initial_schema.sql`) y funciones RPC en Postgres para reserva atómica de cupo (`reserve_tier_quota`) y liberación de órdenes expiradas (`release_expired_orders`).
  * **Criterios de Aceptación:** Todas las tablas, enums, restricciones `UNIQUE` y `CHECK` creadas sin errores; trigger automático que crea registro en `public.profiles` al registrarse un usuario en `auth.users`.
* **Feature 1.3: Políticas de Seguridad (RLS) y Matriz de Permisos**
  * **Objetivo:** Implementar Row Level Security en todas las tablas según la matriz de roles (`admin`, `organizer`, `co_organizer`, `collaborator`, `bar_staff`, `attendee`).
  * **Criterios de Aceptación:** Un `collaborator` puede actualizar `holder_name` y `used_at` en `tickets` de su evento, pero recibe error `403` si intenta leer `cache_details`, tokens OAuth de MP o modificar `ticket_tiers`.
* **Feature 1.4: Autenticación Dual (Acceso Público + Google OAuth)**
  * **Objetivo:** Configurar Supabase Auth con proveedor Google y hook `useAuth.ts`.
  * **Criterios de Aceptación:** Navegación libre en vistas de compra y recuperación sin login; botón *"Entrar con Google"* funcional; redirección automática a paneles de gestión si el usuario tiene rol `admin`, `organizer` o pertenece a `event_staff`.

### FASE 2: Flujo de Compra, Reserva TTL, Mercado Pago y Recuperación (Días 4–8)

* **Feature 2.1: Landing Pública del Evento y Selector de Tandas**
  * **Objetivo:** Vista pública responsive (`/e/:slug`) con información del baile, tandas activas, precios y cupos reales (`quota - sold_count - active_reserved_count`).
  * **Criterios de Aceptación:** Muestra solo tandas activas con cupo disponible; refleja liberación automática de reservas expiradas.
* **Feature 2.2: Formulario de Compra Múltiple con Titularidad Individual**
  * **Objetivo:** Checkout en un solo paso donde el comprador ingresa sus datos (`buyer_name`, `buyer_dni`, `buyer_email`), opción de vincular cuenta con Google, desglose transparente de cargo por servicio (si aplica) y **un campo obligatorio de `holder_name` por cada entrada seleccionada**.
  * **Criterios de Aceptación:** Validación estricta de que ninguna entrada quede sin nombre completo; permite comprar $N$ entradas en una sola orden asignando un nombre distinto a cada una.
* **Feature 2.3: Edge Function `create-mp-preference` (Reserva TTL + Preferencia MP)**
  * **Objetivo:** Endpoint serverless siguiendo contrato de Sección 6.3 con rate-limiting que libera reservas vencidas, bloquea atómicamente el cupo por 15 minutos (`expires_at`), crea la `order` en `pending` y genera la preferencia en Mercado Pago.
  * **Criterios de Aceptación:** Imposible sobrevender el cupo de una tanda ante peticiones concurrentes; devuelve `CreatePreferenceResponse` sin exponer tokens secretos.
* **Feature 2.4: Edge Function `mp-webhook` (Confirmación Automática y Emisión de QRs)**
  * **Objetivo:** Recibir notificaciones IPN/Webhook de Mercado Pago, verificar autenticidad y estado `approved` contra la API de MP, pasar `order` a `paid`, convertir `reserved_count` en `sold_count` y generar los `qr_token` firmados para cada entrada.
  * **Criterios de Aceptación:** Idempotencia garantizada (si MP envía el webhook 2 veces, no duplica entradas ni suma doble cupo).
* **Feature 2.5: Pantalla de Entradas Emitidas, Descarga Individual y Recuperación (`/recover`)**
  * **Objetivo:** Vista `/order/:access_token` (más sección *"Mis Entradas"* para usuarios con Google) y pantalla pública `/recover` para recuperar compras ingresando `buyer_email` + `buyer_dni`.
  * **Criterios de Aceptación:** Cada entrada muestra su propio QR, `holder_name`, evento y tanda con botón **"Descargar Entrada (PNG)"** individual; `/recover` permite reencontrar entradas perdidas en segundos con rate-limiting activo.

### FASE 3: Paneles de Administración, Gestión de Eventos, Invitados y Reportes (Días 9–13)

* **Feature 3.1: Panel Super-Admin (`/admin`)**
  * **Objetivo:** Consola global para el administrador del sistema.
  * **Criterios de Aceptación:** Listado global de eventos, buscador transversal de órdenes/entradas por DNI, email o nombre para resolver incidencias, configuración de comisiones y gestión de roles de usuario (promover usuarios a `organizer`).
* **Feature 3.2: Panel de Organizador, Equipo y Configuración de Cobro (`/dashboard`)**
  * **Objetivo:** CRUD de eventos (incluyendo toggles `has_buffet_module` y `mp_mode`), vinculación OAuth opcional de Mercado Pago y asignación de `co_organizer`, `collaborator` y `bar_staff`.
  * **Criterios de Aceptación:** El organizador puede crear/editar eventos, configurar su método de cobro y agregar miembros de staff con su rol específico.
* **Feature 3.3: Gestión de Tandas Escalonadas**
  * **Objetivo:** Módulo dentro del evento para crear, ordenar, pausar o ajustar cupos de tandas de entradas.
  * **Criterios de Aceptación:** Activación/desactivación inmediata de tandas y visualización en tiempo real de entradas vendidas, reservadas en proceso de pago y cupo disponible.
* **Feature 3.4: Módulo de Invitados e Invitados Especiales**
  * **Objetivo:** Formulario para emitir entradas sin cargo (`guest` y `special_guest`) directamente desde el panel.
  * **Criterios de Aceptación:** Genera `qr_token` activo al instante y enlace/descarga directa de la credencial QR; para `special_guest`, permite cargar `perks` (cantidad de bebidas incluidas y detalles) y notas de caché.
* **Feature 3.5: Gestión de Padrón, Edición de Titulares, Estados Ocultos y Exportación CSV**
  * **Objetivo:** Tabla operativa de asistentes del evento con búsqueda rápida, edición de `holder_name`, control de estados (`cancelled`, `refunded`) y cierre de caja exportable.
  * **Criterios de Aceptación:** `organizer`, `co_organizer` y `collaborator` pueden editar el nombre de cualquier entrada antes de ser usada; estados cancelado/devuelto permanecen ocultos salvo toggle explícito; botón **"Exportar CSV"** descarga padrón completo, resumen financiero (Bruto / Comisiones / Neto) y tasa de asistencia (*vendidas vs. ingresadas*).

### FASE 4: Escáner de Puerta con Soporte Offline (Días 14–18)

* **Feature 4.1: Interfaz de Escáner Móvil (`/scanner/:eventId`)**
  * **Objetivo:** Vista optimizada para celulares en puerta usando `html5-qrcode` + búsqueda manual de respaldo por nombre del asistente.
  * **Criterios de Aceptación:** Lectura rápida por cámara trasera, feedback visual y sonoro inmediato (Verde = Válido, Amarillo = Advertencia horaria, Rojo = Ya usado / Inválido) y despliegue claro del `holder_name` y alertas de `special_guest`.
* **Feature 4.2: Motor de Caché Local (IndexedDB) y Validación Offline**
  * **Objetivo:** Sincronización inicial del padrón del evento en IndexedDB (`src/lib/indexeddb.ts`) y validación criptográfica/local cuando `navigator.onLine === false`.
  * **Criterios de Aceptación:** Con el teléfono en **Modo Avión**, el escáner valida entradas válidas, rechaza entradas ya escaneadas previamente y muestra indicador visual de *"Modo Offline - X escaneos pendientes de sincronizar"*.
* **Feature 4.3: Sincronización de Cola y Resolución de Conflictos (`sync-gate-scans`)**
  * **Objetivo:** Edge Function y worker en frontend que sube los escaneos acumulados al recuperar conexión.
  * **Criterios de Aceptación:** Envío en lote idempotente; detección de doble escaneo entre dos dispositivos offline distintos y alerta en el panel del organizador.

### FASE 5: QA Integral, Hardening y Salida a Producción MVP (Días 19–21)

* **Feature 5.1: Suite de Pruebas End-to-End (Sandbox Mercado Pago + Concurrencia + Modo Avión)**
  * **Objetivo:** Verificar flujo completo desde compra múltiple, expiración de reserva TTL de 15 min, recuperación por Email+DNI, hasta escaneo offline y reconciliación.
  * **Criterios de Aceptación:** Cero fugas de permisos entre roles; descarga correcta de múltiples QRs en iOS Safari y Android Chrome; webhook probado con pagos aprobados y rechazados.
* **Feature 5.2: Runbook Operativo para el Día del Evento**
  * **Objetivo:** Guía rápida integrada en el panel del organizador con protocolo de apertura de puerta (precarga de caché offline 15 min antes de abrir, manejo de cambios de nombre en puerta y contingencia sin batería/red).

### FASE 6 (Expansión v1.1): Promotores/RRPP, Códigos de Descuento y Reglas Horarias

Esta fase activa las tablas `promoters`, `promo_codes` y el campo `tickets.valid_until` ya creados en Fase 1.

* **Feature 6.1: Gestión de Promotores, Escuelas y Links de Referido**
  * **Objetivo:** Permitir al organizador dar de alta profesores, escuelas o RRPP con un `referral_code` único que genera links trackeables (`/e/:slug?ref=PROFE-MARTIN`).
  * **Criterios de Aceptación:** Captura automática del parámetro `ref` en el checkout y reporte en el dashboard de entradas vendidas y comisión acumulada por cada promotor.
* **Feature 6.2: Motor de Códigos Promocionales y Descuentos**
  * **Objetivo:** Alta de cupones (`percentage` o `fixed_amount`) con límite de usos (`max_uses`) y fecha de vencimiento (`expires_at`), aplicables en el checkout.
  * **Criterios de Aceptación:** Descuento atómico de `used_count` al confirmar pago y validación en servidor del monto final enviado a Mercado Pago.
* **Feature 6.3: Listas con Límite Horario (`valid_until`) y Alerta en Escáner**
  * **Objetivo:** Permitir emitir pases de `guest` o promociones con hora máxima de ingreso (ej. *"Válido hasta 01:00 AM"*).
  * **Criterios de Aceptación:** Si el QR se escanea después de `valid_until`, el escáner muestra alerta **AMARILLA ("Pase fuera de horario límite")** permitiendo al staff decidir el ingreso o cobro de diferencia.

### FASE 7 (Expansión v2): Módulo Opcional de Buffet / Cantina

Este módulo se activa únicamente en los eventos donde el organizador habilite `events.has_buffet_module = true` y reutiliza el flujo de Mercado Pago y la arquitectura offline de IndexedDB.

* **Feature 7.1: Migración de Tablas de Cantina y Políticas RLS**
  * **Objetivo:** Crear las tablas `buffet_items`, `buffet_orders` y `buffet_order_items` (Sección 4) y habilitar permisos para `organizer`, `co_organizer` y `bar_staff`.
  * **Criterios de Aceptación:** `bar_staff` solo puede operar pedidos y stock de cantina del evento asignado; sin visibilidad de la caja de entradas.
* **Feature 7.2: Gestión de Carta, Precios y Stock de Cantina**
  * **Objetivo:** Pantalla en el panel del organizador para cargar bebidas, tragos, comidas o combos con precio y stock opcional.
  * **Criterios de Aceptación:** Pausado rápido de productos agotados en tiempo real durante el evento.
* **Feature 7.3: Tienda de Cantina para Asistentes (Compra Anticipada o desde Mesa)**
  * **Objetivo:** Vista `/e/:slug/buffet` accesible desde el enlace del evento o QR en mesas. Permite armar pedido, vincularlo opcionalmente al QR de su entrada y pagar vía Mercado Pago generando un `pickup_qr_token`.
  * **Criterios de Aceptación:** Confirmación vía webhook de MP con descuento atómico de stock en `buffet_items` y emisión de QR de retiro en barra.
* **Feature 7.4: Escáner de Barra, Entrega Parcial y Canje de Cortesías (`special_guest`)**
  * **Objetivo:** Interfaz móvil para `bar_staff` (`/bar/:eventId`) que escanea tanto `pickup_qr_token` (pedidos pagos) como `qr_token` de entrada (para canjear bebidas incluidas de `special_guest` o pedidos vinculados).
  * **Criterios de Aceptación:** Permite marcar entrega total o parcial por ítem (ej. retira 1 de 3 bebidas y quedan 2 pendientes) y descuenta `perks.free_drinks_redeemed` registrando auditoría.
* **Feature 7.5: Modo POS Rápido de Caja y Reporte Unificado**
  * **Objetivo:** Pantalla táctil para cobro presencial en barra (efectivo, transferencia o QR estático) con descuento de stock y cierre de caja consolidado (Entradas + Buffet) en el dashboard del organizador.
  * **Criterios de Aceptación:** Soporte offline en IndexedDB para ventas en efectivo/canjes si cae internet en la barra y conciliación automática al reconectar.

## 8. Protocolo de Ejecución Secuencial (`gentle-shell` + Modelos OpenCode Go)

El desarrollo se realiza **estrictamente de forma secuencial** (sin paralelismo ni superposición de agentes) siguiendo este flujo en `gentle-shell`:

1. **Lectura de Contexto Base:** En cada sesión nueva, cargar `AGENTS.md` y este documento (`plan_desarrollo_suite_eventos.md`) como referencia única de verdad.
2. **Unidad Mínima de Trabajo:** Solicitar al modelo de OpenCode Go **una única Feature por iteración** (ej. *"Implementar Feature 1.2"*), respetando estrictamente la estructura de carpetas (Sección 6.1) y los contratos de tipos/API (Secciones 6.2 y 6.3).
3. **Prohibición de Deriva de Contrato:** No renombrar columnas SQL, estados (`enum`) ni rutas de Edge Functions sin actualizar primero la Sección 4 y la Sección 6 de este archivo.
4. **Checklist de Cierre de Cada Feature:**
   * Verificar compilación estricta de TypeScript (`npx tsc --noEmit`).
   * Verificar build de producción para GitHub Pages (`npm run build`).
   * Probar criterios de aceptación específicos de la Feature antes de pasar a la siguiente.