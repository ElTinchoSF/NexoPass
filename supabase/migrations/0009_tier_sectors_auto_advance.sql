-- =============================================================================
-- 0009 — Sector/Categoría + activación automática en cadena de tandas
--
-- Spec: odd/tasks/tandas-sectores-auto-advance.md, T1, S1
--
-- Relevamiento: `ticket_tiers` ya declaraba `starts_at`, `ends_at` y `sort_order`
-- desde 0001 (lineas 81-84). Solo `sector` y `auto_advance` eran nuevas.
-- Todas las sentencias siguientes son idempotentes (`if not exists`) y no
-- modifican valores existentes: `starts_at`/`ends_at` quedan en `null` para los
-- registros ya creados, y `auto_advance` toma `true` (el default pedido).
-- Las politicas RLS de 0001 (`ticket_tiers_select_public_or_team`,
-- `ticket_tiers_manage_managers`) cubren las columnas nuevas sin cambios.
-- =============================================================================

alter table public.ticket_tiers
  add column if not exists sector text not null default 'General';

alter table public.ticket_tiers
  add column if not exists auto_advance boolean not null default true;

-- Refuerzo idempotente de las columnas ya declaradas en 0001:41-84.
alter table public.ticket_tiers
  add column if not exists starts_at timestamptz;

alter table public.ticket_tiers
  add column if not exists ends_at timestamptz;

alter table public.ticket_tiers
  add column if not exists sort_order integer not null default 0;

-- Lectura tipica del backend y de la UI: tandas de un sector en orden de preventa.
create index if not exists idx_ticket_tiers_event_sector
  on public.ticket_tiers(event_id, sector, sort_order);

comment on column public.ticket_tiers.sector is
  'Sector / Categoria visual para agrupar las tandas (ej. General, VIP).';

comment on column public.ticket_tiers.auto_advance is
  'Si es true, la tanda se activa anticipadamente cuando la tanda previa del mismo sector se agota o finaliza.';
