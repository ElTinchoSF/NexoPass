-- ============================================================================
-- 0008_organizer_requests.sql
-- Solicitud "ser organizador": cola priorizada en /admin + banner único de
-- bienvenida cuando se aprueba.
--
-- Nota de esquema: 0003 renombró profiles.role → global_role, así que el RPC
-- y las lecturas usan global_role (contrato src/types/database.ts).
-- Idempotente: create table/trigger if not exists + drop policy if exists.
-- ============================================================================

create table if not exists public.organizer_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected')),
  note text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references public.profiles(id),
  approval_seen_at timestamptz
);

-- Un usuario no puede tener más de una solicitud 'pending' al mismo tiempo
create unique index if not exists organizer_requests_one_pending
  on public.organizer_requests (user_id)
  where status = 'pending';

alter table public.organizer_requests enable row level security;

-- Lectura: las propias, o todas si es admin
drop policy if exists "organizer_requests_select_own_or_admin" on public.organizer_requests;
create policy "organizer_requests_select_own_or_admin"
  on public.organizer_requests for select
  using (user_id = auth.uid() or public.is_admin());

-- Alta: solo la propia y siempre 'pending'
drop policy if exists "organizer_requests_insert_own_pending" on public.organizer_requests;
create policy "organizer_requests_insert_own_pending"
  on public.organizer_requests for insert
  with check (user_id = auth.uid() and status = 'pending');

-- Actualización: fila propia aprobada (las columnas las acota el trigger de
-- abajo) o cualquier fila si es admin (rechazo / revisión)
drop policy if exists "organizer_requests_update_own_approved_or_admin" on public.organizer_requests;
create policy "organizer_requests_update_own_approved_or_admin"
  on public.organizer_requests for update
  using (public.is_admin() or (user_id = auth.uid() and status = 'approved'))
  with check (public.is_admin() or (user_id = auth.uid() and status = 'approved'));

-- Control a nivel de columna (RLS no puede restringir columnas): para no
-- admin, solo approval_seen_at puede cambiar y solo en su solicitud aprobada.
create or replace function public.protect_organizer_request_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then
    return new;
  end if;
  if old.user_id <> auth.uid()
     or old.status <> 'approved'
     or new.user_id is distinct from old.user_id
     or new.status is distinct from old.status
     or new.note is distinct from old.note
     or new.created_at is distinct from old.created_at
     or new.reviewed_at is distinct from old.reviewed_at
     or new.reviewed_by is distinct from old.reviewed_by
     or new.approval_seen_at is null then
    raise exception 'Solo podés marcar como visto tu aprobación';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_organizer_requests_protect on public.organizer_requests;
create trigger trg_organizer_requests_protect
  before update on public.organizer_requests
  for each row execute function public.protect_organizer_request_update();

-- Aprobación atómica (solo admin): aprueba la solicitud y promueve el rol.
create or replace function public.approve_organizer_request(request_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request public.organizer_requests%rowtype;
begin
  if not public.is_admin() then
    raise exception 'Solo un administrador puede aprobar solicitudes';
  end if;

  select * into v_request
  from public.organizer_requests
  where id = request_id
    for update;

  if not found then
    raise exception 'Solicitud no encontrada';
  end if;

  if v_request.status <> 'pending' then
    return; -- idempotente: ya revisada
  end if;

  update public.organizer_requests
  set status = 'approved',
      reviewed_at = now(),
      reviewed_by = auth.uid()
  where id = request_id;

  update public.profiles
  set global_role = 'organizer'
  where id = v_request.user_id;
end;
$$;

-- Ejecución: el panel admin (authenticated) y backend (service role).
-- El propio check de is_admin() dentro protege contra llamadas de usuarios.
revoke all on function public.approve_organizer_request(uuid) from public, anon;
grant execute on function public.approve_organizer_request(uuid) to authenticated, service_role;