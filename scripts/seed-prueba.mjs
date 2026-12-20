#!/usr/bin/env node
/**
 * scripts/seed-prueba.mjs — Siembra idempotente del evento de prueba de NexoPass.
 *
 * Uso (desde la raíz del repo):
 *   SUPABASE_URL=https://<ref>.supabase.co \
 *   SUPABASE_SERVICE_ROLE_KEY=<service_role> \
 *   node scripts/seed-prueba.mjs
 *
 * Crea/verifica:
 *   - Organizador: preferentemente un perfil admin existente; si no, el perfil
 *     más antiguo; si no hay ninguno, crea un usuario de auth de prueba
 *     (email_confirm, contraseña aleatoria no impresa) cuyo trigger crea el perfil.
 *   - Evento publicado  "Evento Prueba NexoPass" (slug evento-prueba-nexopass,
 *     +7 días, Salón de Prueba NexoPass, capacidad 50, status + is_published).
 *   - Tanda "General Prueba" (precio 100, cupo 20, activa).
 * Idempotente: re-ejecutar actualiza los mismos registros (la fecha se
 * re-empuja a +7 días). No imprime claves; solo ids/emails no sensibles.
 */
const SUPABASE_URL = (process.env.SUPABASE_URL ?? '').replace(/\/$/, '');
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
if (!SUPABASE_URL || !SERVICE) {
  console.error('Faltan SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY en el shell.');
  process.exit(2);
}

const REST = `${SUPABASE_URL}/rest/v1`;
const AUTH = `${SUPABASE_URL}/auth/v1`;
const HEADERS = {
  apikey: SERVICE,
  Authorization: `Bearer ${SERVICE}`,
  'Content-Type': 'application/json',
};

async function rest(path, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(`${REST}${path}`, {
    method,
    headers: { ...HEADERS, ...(prefer ? { Prefer: prefer } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json = null;
  try { json = await res.json(); } catch { /* sin cuerpo */ }
  return { status: res.status, json };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 1) Organizador: admin > perfil más antiguo > crear usuario de prueba
// ---------------------------------------------------------------------------
async function resolveOrganizer() {
  const { json: profiles, status } = await rest(
    '/profiles?select=id,email,global_role,created_at&order=created_at.asc'
  );
  if (status !== 200 || !Array.isArray(profiles)) {
    throw new Error(`No se pudieron leer profiles (HTTP ${status})`);
  }
  const admin = profiles.find((p) => p.global_role === 'admin');
  if (admin) return { profile: admin, created: false };

  const email = `organizador-nexopass@nexopass.test`;
  const existing = profiles.find((p) => p.email === email);
  if (existing) return { profile: existing, created: false };

  if (profiles.length > 0) return { profile: profiles[0], created: false };

  // Sin perfiles: crear usuario de auth de prueba (el trigger crea el perfil)
  const password = `Nx!${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const res = await fetch(`${AUTH}/admin/users`, {
    method: 'POST',
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  if (!res.ok) throw new Error(`admin/users falló: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
  const user = await res.json();

  for (let i = 0; i < 15; i++) {
    const { json: rows } = await rest(`/profiles?id=eq.${user.id}&select=id,email,global_role`);
    if (Array.isArray(rows) && rows.length === 1) return { profile: rows[0], created: true };
    await sleep(300);
  }
  throw new Error('El trigger handle_new_user no creó el perfil del usuario de prueba');
}

// ---------------------------------------------------------------------------
// 2) Evento de prueba (publicado, fecha futura) — idempotente
// ---------------------------------------------------------------------------
const EVENT = {
  title: 'Evento Prueba NexoPass',
  slug: 'evento-prueba-nexopass',
  description: 'Evento de prueba para validar compra, recuperación y escaneo en puerta.',
  venue_name: 'Salón de Prueba NexoPass',
  starts_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
  total_capacity: 50,
  status: 'published',
  is_published: true,
};

async function ensureEvent(organizerId) {
  const { json: found } = await rest(`/events?slug=eq.${EVENT.slug}&select=id`);
  const payload = { ...EVENT, organizer_id: organizerId, created_by: organizerId };

  if (Array.isArray(found) && found.length > 0) {
    const id = found[0].id;
    const { status } = await rest(`/events?id=eq.${id}`, { method: 'PATCH', body: payload });
    if (status >= 400) throw new Error(`PATCH del evento falló: HTTP ${status}`);
    return { id, created: false };
  }

  const { json, status } = await rest('/events', { method: 'POST', body: payload, prefer: 'return=representation' });
  if (status >= 400 || !Array.isArray(json) || !json[0]) {
    throw new Error(`INSERT del evento falló: HTTP ${status} ${JSON.stringify(json).slice(0, 200)}`);
  }
  return { id: json[0].id, created: true };
}

// ---------------------------------------------------------------------------
// 3) Tanda "General Prueba" — idempotente
// ---------------------------------------------------------------------------
async function ensureTier(eventId) {
  const { json: found } = await rest(
    `/ticket_tiers?event_id=eq.${eventId}&name=eq.General Prueba&select=id`
  );
  const payload = { event_id: eventId, name: 'General Prueba', price: 100, quota: 20, is_active: true, sort_order: 1 };

  if (Array.isArray(found) && found.length > 0) {
    const id = found[0].id;
    const { status } = await rest(`/ticket_tiers?id=eq.${id}`, { method: 'PATCH', body: payload });
    if (status >= 400) throw new Error(`PATCH de la tanda falló: HTTP ${status}`);
    return { id, created: false };
  }

  const { json, status } = await rest('/ticket_tiers', { method: 'POST', body: payload, prefer: 'return=representation' });
  if (status >= 400 || !Array.isArray(json) || !json[0]) {
    throw new Error(`INSERT de la tanda falló: HTTP ${status} ${JSON.stringify(json).slice(0, 200)}`);
  }
  return { id: json[0].id, created: true };
}

// ---------------------------------------------------------------------------
try {
  const { profile, created: orgCreated } = await resolveOrganizer();
  console.log(`Organizador: ${profile.email} (${profile.global_role})${orgCreated ? ' [usuario de prueba creado]' : ''}`);

  const event = await ensureEvent(profile.id);
  console.log(`Evento: ${event.created ? 'creado' : 'ya existía → actualizado'} · id=${event.id} · slug=${EVENT.slug}`);

  const tier = await ensureTier(event.id);
  console.log(`Tanda: ${tier.created ? 'creada' : 'ya existía → actualizada'} · id=${tier.id} · General Prueba (100 ARS, cupo 20, activa)`);
  console.log(`Fecha del evento: ${EVENT.starts_at}`);
  console.log(`EVENT_ID=${event.id}`);
  process.exit(0);
} catch (e) {
  console.error('SEED_ERROR:', e.message);
  process.exit(1);
}