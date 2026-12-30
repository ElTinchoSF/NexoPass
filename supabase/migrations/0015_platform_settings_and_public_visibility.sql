-- =============================================================================
-- 0014 — platform_settings (tasas globales) + visibilidad pública de eventos
--
-- Spec: odd/tasks/comisiones-acreditacion-visibilidad.md, T1 y S5.
--
-- Por qué:
--  (a) No existía NINGUNA tabla de configuración global: ni `platform_settings`
--      ni `mp_fee_rate` / `service_fee_rate`. Las tasas estaban hardcodeadas
--      (`DEFAULT_MP_FEE_RATE = 0.0523`) y no se podían editar sin redeploy.
--  (b) Bug de visibilidad anon: `HomePage` filtra eventos por `status='published'`
--      pero la policy RLS filtraba por `is_published = true`. Son dos columnas
--      distintas que se desincronizaron porque `handleSaveEvent` nunca enviaba
--      `is_published` (quedaba en el default false). El organizador logueado veía
--      el evento vía `can_operate_gate`; el visitante sin sesión, no.
--
-- Idempotente: create table if not exists + insert on conflict do nothing +
-- drop policy if exists / create policy + update con guarda.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- (a) Configuración global de comisiones. Singleton: una sola fila (id = 1).
-- ---------------------------------------------------------------------------
create table if not exists public.platform_settings (
  id smallint primary key default 1 check (id = 1),
  -- Comisión de Mercado Pago usada para estimar el descuento. 0.0777 = 7.77%
  -- IVA incluido (acreditación al instante), que es lo que MP cobra hoy.
  mp_fee_rate numeric(5,4) not null default 0.0777
    check (mp_fee_rate >= 0 and mp_fee_rate < 1),
  -- Fee de NexoPass sobre las entradas pagas. Default 3%, editable 3%-5%.
  service_fee_rate numeric(5,4) not null default 0.03
    check (service_fee_rate >= 0.03 and service_fee_rate <= 0.05),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id)
);

comment on table public.platform_settings is
  'Configuración global de comisiones de NexoPass (singleton id=1). mp_fee_rate: estimación de la comisión de MP. service_fee_rate: fee de NexoPass sobre entradas pagas, editable entre 3% y 5% desde /admin.';

-- Sembrar el singleton si la tabla vino recién creada vacía.
insert into public.platform_settings (id) values (1)
on conflict (id) do nothing;

alter table public.platform_settings enable row level security;

-- Lectura pública: el checkout y la vista previa de fees la necesitan sin sesión.
drop policy if exists platform_settings_select_all on public.platform_settings;
create policy platform_settings_select_all
  on public.platform_settings for select
  using (true);

-- Escritura sólo para admin (se edita desde /admin, sin redeploy).
drop policy if exists platform_settings_admin_all on public.platform_settings;
create policy platform_settings_admin_all
  on public.platform_settings for all
  using (public.is_admin())
  with check (public.is_admin());

-- ---------------------------------------------------------------------------
-- (b) Visibilidad pública: aceptar AMBAS representaciones de "publicado".
--     El frontend usa `status = 'published'` (enum de 0003) y la policy
--     original de 0001 usaba `is_published`. Cualquiera de las dos debe
--     abrir el evento al visitante sin sesión, para que no vuelvan a
--     desincronizarse.
-- ---------------------------------------------------------------------------
drop policy if exists "events_select_public_or_team" on public.events;
create policy "events_select_public_or_team"
  on public.events for select
  using (
    is_published = true
    or status = 'published'
    or public.can_operate_gate(id)
    or exists (
      select 1 from public.event_staff
      where event_id = events.id and user_id = auth.uid()
    )
  );

drop policy if exists "ticket_tiers_select_public_or_team" on public.ticket_tiers;
create policy "ticket_tiers_select_public_or_team"
  on public.ticket_tiers for select
  using (
    exists (
      select 1 from public.events e
      where e.id = ticket_tiers.event_id
        and (e.is_published = true or e.status = 'published' or public.can_operate_gate(e.id))
    )
  );

-- ---------------------------------------------------------------------------
-- Datos existentes: el evento creado desde /organizador tenía status='published'
-- pero is_published=false. Se alinean los dos sentidos para que el catálogo
-- inmediatamente visible coincida con lo que el panel ya mostraba.
-- Idempotente: sólo toca las filas que realmente difieren.
-- ---------------------------------------------------------------------------
update public.events
   set is_published = true
 where status = 'published'
   and is_published = false;
