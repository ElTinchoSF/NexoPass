#!/usr/bin/env node
/**
 * scripts/smoke-test.mjs — Smoke Tests pre-producción (Suite_Entradas)
 *
 * Uso (desde la raíz del repo, sin tocar archivos .env*):
 *   SUPABASE_URL=https://TU_PROYECTO.supabase.co \
 *   SUPABASE_ANON_KEY=TU_ANON_KEY \
 *   SUPABASE_SERVICE_ROLE_KEY=TU_SERVICE_ROLE_KEY \   # opcional: habilita tests con fixture
 *   node scripts/smoke-test.mjs
 *
 * - Lee variables SOLO del shell. Si falta una, el caso sale SKIPPED con el
 *   comando/variable exacta que falta (nunca un FAIL falso por entorno).
 * - Los datos creados usan prefijo SMOKE_TEST_ y se limpian al finalizar.
 * - Exit code: 0 = sin FAIL, 1 = hay al menos un FAIL, 2 = error de uso.
 */
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SUPABASE_URL = process.env.SUPABASE_URL ?? '';
const ANON = process.env.SUPABASE_ANON_KEY ?? '';
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const PREFIX = 'SMOKE_TEST_';
const HAS_HTTP = Boolean(SUPABASE_URL && ANON);
const HAS_SVC = Boolean(HAS_HTTP && SERVICE);

if (typeof fetch !== 'function') {
  console.error('Se requiere Node.js >= 18 (fetch global).');
  process.exit(2);
}

/** @type {{id:string, caso:string, estado:'PASS'|'FAIL'|'SKIPPED', detalle:string}[]> */
const results = [];
const pass = (id, caso, detalle) => results.push({ id, caso, estado: 'PASS', detalle });
const fail = (id, caso, detalle) => results.push({ id, caso, estado: 'FAIL', detalle });
const skip = (id, caso, detalle) => results.push({ id, caso, estado: 'SKIPPED', detalle });

function run(cmd) {
  try {
    execSync(cmd, { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' });
    return { ok: true, out: '' };
  } catch (e) {
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}`.slice(-800) };
  }
}

/** POST a una Edge Function con la anon key (como hace el cliente del navegador). */
async function fn(name, body, { token = ANON } = {}) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* respuesta no JSON */ }
  return { status: res.status, json };
}

/** Cliente REST de PostgREST (service role por defecto; pasa ANON para tests RLS). */
async function rest(path, { method = 'GET', token = SERVICE || ANON, apikey, body, headers = {} } = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      // apikey siempre es la clave del proyecto (anon/service); el JWT de un
      // usuario va únicamente en Authorization (S13 usa un token de sesión).
      apikey: apikey ?? (SERVICE || ANON),
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json = null;
  try { json = await res.json(); } catch { /* sin cuerpo JSON */ }
  return { status: res.status, json };
}

const NOT_DEPLOYED = (fnName) =>
  `falta deploy: supabase functions deploy ${fnName} (o falta SUPABASE_URL/SUPABASE_ANON_KEY en el shell)`;
const NEED_URL = 'falta variable en el shell: SUPABASE_URL y SUPABASE_ANON_KEY (y deploy de las Edge Functions)';
const NEED_SVC = 'falta variable en el shell: SUPABASE_SERVICE_ROLE_KEY (habilita fixture y verificación de estado)';

const is404 = (r) => r.status === 404;
const isMissingColumn = (r) => /column .* does not exist|42703/i.test(JSON.stringify(r.json ?? {}));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Fixture SMOKE_TEST_ (requiere SERVICE_ROLE): usuario auth → perfil (trigger)
// → evento → tanda → tickets → órdenes. Se limpia en finally.
// ---------------------------------------------------------------------------
const fixture = {
  email: `${PREFIX}${Date.now()}@smoke.test`,
  password: `Sm0ke!${randomUUID().slice(0, 8)}`,
  userId: null,
  barUserId: null,
  barEmail: `${PREFIX}bar_${Date.now()}@smoke.test`,
  eventId: null,
  tierId: null,
  orderPaidId: null,
  orderPendingId: null,
  scanQr: `${PREFIX}qr_${randomUUID()}`,
};

async function adminCreateUser(email, password) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  if (!res.ok) throw new Error(`admin/users ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).id;
}

async function login(email, password) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) return null;
  return (await res.json()).access_token ?? null;
}

/** INSERT con fallback de esquema: database.ts (holder_full_name/qr_signature) → 0001 (holder_name). */
async function insertCompat(table, payload) {
  const alt = { ...payload };
  delete alt.qr_signature;
  if ('holder_full_name' in alt) {
    alt.holder_name = alt.holder_full_name;
    delete alt.holder_full_name;
  }
  if ('buyer_full_name' in alt) {
    alt.buyer_name = alt.buyer_full_name;
    delete alt.buyer_full_name;
  }
  for (const body of [payload, alt]) {
    const r = await rest(table, { method: 'POST', body, headers: { Prefer: 'return=representation' } });
    if (r.status < 400 && Array.isArray(r.json) && r.json[0]) return r.json[0];
    if (r.status >= 400 && !isMissingColumn(r)) throw new Error(`${table}: ${r.status} ${JSON.stringify(r.json)}`);
  }
  throw new Error(`${table}: columna no alineada entre database.ts y 0001 (probable falta de migración 0004)`);
}

async function buildFixture() {
  fixture.userId = await adminCreateUser(fixture.email, fixture.password);

  // El trigger on_auth_user_created crea el perfil; esperarlo.
  let profile = null;
  for (let i = 0; i < 10 && !profile; i++) {
    const r = await rest(`profiles?id=eq.${fixture.userId}&select=id`);
    if (Array.isArray(r.json) && r.json.length) profile = r.json[0];
    else await sleep(300);
  }
  if (!profile) throw new Error('el trigger handle_new_user no creó el perfil en profiles');

  const ev = await insertCompat('events', {
    title: `${PREFIX} Evento`,
    slug: `${PREFIX.toLowerCase()}${Date.now()}`,
    venue_name: `${PREFIX} Sede`,
    starts_at: new Date(Date.now() + 3600_000).toISOString(),
    total_capacity: 100,
    status: 'draft',
    is_published: false,
    created_by: profile.id,
    organizer_id: profile.id,
  });
  fixture.eventId = ev.id;

  const tier = await insertCompat('ticket_tiers', {
    event_id: fixture.eventId,
    name: `${PREFIX} Tanda`,
    price: 0,
    quota: 50,
    sort_order: 1,
  });
  fixture.tierId = tier.id;

  const mkTicket = (extra) => insertCompat('tickets', {
    event_id: fixture.eventId,
    tier_id: fixture.tierId,
    holder_full_name: `${PREFIX} Asistente`,
    qr_token: `${PREFIX}qr_${randomUUID()}`,
    qr_signature: randomUUID(),
    category: 'paid',
    status: 'valid',
    is_status_public: false,
    ...extra,
  });

  const scanTicket = await mkTicket({ qr_token: fixture.scanQr });
  fixture.scanTicketId = scanTicket.id;

  const paidOrder = await insertCompat('orders', {
    event_id: fixture.eventId,
    buyer_name: `${PREFIX} Comprador`,
    buyer_email: fixture.email,
    buyer_dni: '99999999',
    subtotal_amount: 0,
    total_amount: 0,
    status: 'paid',
  });
  fixture.orderPaidId = paidOrder.id;
  const paidTicket = await mkTicket({
    order_id: fixture.orderPaidId,
    holder_full_name: `${PREFIX} Recupera`,
    qr_token: `${PREFIX}qr_${randomUUID()}`,
    qr_signature: randomUUID(),
  });
  fixture.paidTicketId = paidTicket.id;

  const pendingOrder = await insertCompat('orders', {
    event_id: fixture.eventId,
    buyer_name: `${PREFIX} Pendiente`,
    buyer_email: `${PREFIX}pendiente@smoke.test`,
    buyer_dni: '88888888',
    subtotal_amount: 0,
    total_amount: 0,
    status: 'pending',
  });
  fixture.orderPendingId = pendingOrder.id;
  await mkTicket({ order_id: fixture.orderPendingId, holder_full_name: `${PREFIX} Webhook` });

  // Reserva simulada en la tanda (stock reservado que el webhook no debe corromper)
  await rest(`ticket_tiers?id=eq.${fixture.tierId}`, { method: 'PATCH', body: { reserved_count: 1 } });

  // Usuario bar_staff para el test RLS
  fixture.barUserId = await adminCreateUser(fixture.barEmail, fixture.password);
  await rest('event_staff', {
    method: 'POST',
    body: { event_id: fixture.eventId, user_id: fixture.barUserId, staff_role: 'bar_staff' },
  });
}

async function cleanupFixture() {
  if (!HAS_SVC || !fixture.eventId) return;
  try {
    await rest(`tickets?event_id=eq.${fixture.eventId}`, { method: 'DELETE' });
    await rest(`orders?event_id=eq.${fixture.eventId}`, { method: 'DELETE' });
    await rest(`ticket_tiers?event_id=eq.${fixture.eventId}`, { method: 'DELETE' });
    await rest(`event_staff?event_id=eq.${fixture.eventId}`, { method: 'DELETE' });
    await rest(`events?id=eq.${fixture.eventId}`, { method: 'DELETE' });
    for (const uid of [fixture.userId, fixture.barUserId].filter(Boolean)) {
      const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${uid}`, {
        method: 'DELETE',
        headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
      });
      if (!res.ok) console.error(`cleanup: no se pudo borrar usuario ${uid}: ${res.status}`);
    }
    console.error(`[cleanup] datos ${PREFIX} eliminados del evento ${fixture.eventId}`);
  } catch (e) {
    console.error(`[cleanup] revisar manualmente: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Casos
// ---------------------------------------------------------------------------
async function main() {
  // S01 — typecheck
  const tsc = run('npx tsc --noEmit');
  tsc.ok
    ? pass('S01', 'Typecheck (npx tsc --noEmit)', 'exit 0, sin errores de tipos')
    : fail('S01', 'Typecheck (npx tsc --noEmit)', `exit != 0: ${tsc.out.replace(/\s+/g, ' ').slice(0, 300)}`);

  // S02 — build + artefactos SPA
  const build = run('npm run build');
  const hasIndex = existsSync(join(ROOT, 'dist', 'index.html'));
  const has404 = existsSync(join(ROOT, 'dist', '404.html'));
  if (build.ok && hasIndex && has404) {
    pass('S02', 'Build de producción y artefactos SPA', 'npm run build exit 0; dist/index.html y dist/404.html presentes');
  } else {
    const detail = [
      build.ok ? null : `build falló: ${build.out.replace(/\s+/g, ' ').slice(0, 200)}`,
      hasIndex ? null : 'falta dist/index.html',
      has404 ? null : 'falta dist/404.html',
    ].filter(Boolean).join(' | ');
    fail('S02', 'Build de producción y artefactos SPA', detail);
  }

  if (!HAS_HTTP) {
    skip('S03', 'create-preference: campos obligatorios faltantes → 400', NEED_URL);
    skip('S04', 'create-preference: 1 ticket = 1 nombre único (duplicado → 400)', NEED_URL);
    skip('S05', 'recover-tickets: caso inválido no filtra datos de terceros', NEED_URL);
    skip('S06', 'recover-tickets: caso válido devuelve las entradas', `${NEED_SVC} y fixture ${PREFIX}`);
    skip('S07', 'mp-webhook: idempotencia (2 envíos sin duplicar tickets/stock)', `${NEED_SVC} y fixture ${PREFIX}`);
    skip('S08', 'mp-webhook: RPC confirm_order_payment disponible', NEED_URL);
    skip('S09', 'sync-offline-scans: doble escaneo → conflicto sin HTTP 500', `${NEED_SVC} y fixture ${PREFIX}`);
    skip('S10', 'sync-offline-scans: qr_token null/inexistente no rompe el bucle', NEED_URL);
    skip('S11', 'RLS: anónimo no lee datos administrativos (profiles)', NEED_URL);
    skip('S12', 'RLS: anónimo no muta eventos', NEED_SVC);
    skip('S13', 'RLS: bar_staff no muta eventos ni lee profiles de terceros', NEED_SVC);
    return;
  }

  // S03 — campos faltantes
  {
    const cases = [
      ['sin email/DNI/comprador', { event_id: 'x', items: [{ tier_id: 't', holder_names: ['SMOKE_TEST Persona'] }] }],
      ['sin items', { event_id: 'x', buyer_full_name: 'SMOKE', buyer_email: 'a@b.c', buyer_dni: '1', items: [] }],
      ['item sin holder_names', { event_id: 'x', buyer_full_name: 'SMOKE', buyer_email: 'a@b.c', buyer_dni: '1', items: [{ tier_id: 't' }] }],
    ];
    const wrong = [];
    for (const [label, body] of cases) {
      const r = await fn('create-preference', body);
      if (is404(r)) { skip('S03', 'create-preference: campos obligatorios faltantes → 400', NOT_DEPLOYED('create-preference')); break; }
      if (r.status !== 400) wrong.push(`${label}: esperaba 400, llegó ${r.status}`);
    }
    if (results.some((x) => x.id === 'S03' && x.estado === 'SKIPPED')) { /* ya salteado */ }
    else if (wrong.length) fail('S03', 'create-preference: campos obligatorios faltantes → 400', wrong.join(' | '));
    else pass('S03', 'create-preference: campos obligatorios faltantes → 400', 'los 3 payloads incompletos (email/DNI, items vacíos, item sin holder_names) respondieron 400');
  }

  // S04 — 1 ticket = 1 nombre único
  {
    const r = await fn('create-preference', {
      event_id: 'smoke',
      buyer_full_name: `${PREFIX} Comprador`,
      buyer_email: `${PREFIX}@smoke.test`,
      buyer_dni: '99999999',
      items: [{ tier_id: 't', holder_names: [`${PREFIX} Persona A`, `${PREFIX} Persona A`] }],
    });
    if (is404(r)) skip('S04', 'create-preference: 1 ticket = 1 nombre único (duplicado → 400)', NOT_DEPLOYED('create-preference'));
    else if (r.status === 400 && /duplicate/i.test(String(r.json?.error ?? '')))
      pass('S04', 'create-preference: 1 ticket = 1 nombre único (duplicado → 400)', `400 con "${r.json.error}"`);
    else fail('S04', 'create-preference: 1 ticket = 1 nombre único (duplicado → 400)', `esperaba 400 "Duplicate holder_name", llegó ${r.status}: ${JSON.stringify(r.json)?.slice(0, 150)}`);
  }

  // S05 — recover inválido sin fugas
  {
    const r = await fn('recover-tickets', { buyer_email: `no-existe-${randomUUID()}@smoke.test`, buyer_dni: '00000000' });
    if (is404(r)) skip('S05', 'recover-tickets: caso inválido no filtra datos de terceros', NOT_DEPLOYED('recover-tickets'));
    else if (r.status === 200 && Array.isArray(r.json?.tickets) && r.json.tickets.length === 0 && Object.keys(r.json).every((k) => k === 'tickets'))
      pass('S05', 'recover-tickets: caso inválido no filtra datos de terceros', '200 con { tickets: [] } y ninguna otra clave en la respuesta');
    else fail('S05', 'recover-tickets: caso inválido no filtra datos de terceros', `esperaba 200 + tickets vacío, llegó ${r.status}: ${JSON.stringify(r.json)?.slice(0, 150)}`);
  }

  // S07 y siguientes necesitan fixture
  let fixtureReady = false;
  if (HAS_SVC) {
    try {
      await buildFixture();
      fixtureReady = true;
    } catch (e) {
      fail('FX1', `Fixture ${PREFIX} (service role)`, `no se pudo crear: ${e.message}`);
    }
  }

  if (!HAS_SVC) {
    skip('S06', 'recover-tickets: caso válido devuelve las entradas', `${NEED_SVC} — además hace falta una orden pagada ${PREFIX}`);
    skip('S07', 'mp-webhook: idempotencia (2 envíos sin duplicar tickets/stock)', `${NEED_SVC} — se verifica el estado en BD antes/después`);
    skip('S09', 'sync-offline-scans: doble escaneo → conflicto sin HTTP 500', NEED_SVC);
    skip('S12', 'RLS: anónimo no muta eventos', NEED_SVC);
    skip('S13', 'RLS: bar_staff no muta eventos ni lee profiles de terceros', NEED_SVC);
  } else if (!fixtureReady) {
    for (const [id, caso] of [
      ['S06', 'recover-tickets: caso válido devuelve las entradas'],
      ['S07', 'mp-webhook: idempotencia (2 envíos sin duplicar tickets/stock)'],
      ['S09', 'sync-offline-scans: doble escaneo → conflicto sin HTTP 500'],
      ['S12', 'RLS: anónimo no muta eventos'],
      ['S13', 'RLS: bar_staff no muta eventos ni lee profiles de terceros'],
    ]) skip(id, caso, `fixture ${PREFIX} no disponible (ver fila FX1)`);
  }

  // S06 — recover válido
  if (fixtureReady) {
    const r = await fn('recover-tickets', { buyer_email: fixture.email, buyer_dni: '99999999' });
    if (r.status === 200 && Array.isArray(r.json?.tickets) && r.json.tickets.some((t) => String(t.holder_full_name ?? '').startsWith(PREFIX)))
      pass('S06', 'recover-tickets: caso válido devuelve las entradas', `200 con ${r.json.tickets.length} entrada(s); incluye el titular ${PREFIX}`);
    else if (r.status === 500)
      fail('S06', 'recover-tickets: caso válido devuelve las entradas', 'HTTP 500 "Database error" — probable columna no alineada (holder_full_name/qr_signature); falta migración de alineación de tickets');
    else fail('S06', 'recover-tickets: caso válido devuelve las entradas', `esperaba 200 con entradas ${PREFIX}, llegó ${r.status}: ${JSON.stringify(r.json)?.slice(0, 150)}`);
  }

  // S07 — idempotencia del webhook
  if (fixtureReady) {
    const snap = async () => {
      const [o, t, tier] = await Promise.all([
        rest(`orders?id=eq.${fixture.orderPendingId}&select=status`),
        rest(`tickets?event_id=eq.${fixture.eventId}&select=id,status,used_at&order=id`),
        rest(`ticket_tiers?id=eq.${fixture.tierId}&select=sold_count,reserved_count`),
      ]);
      return JSON.stringify({ o: o.json, t: t.json, tier: tier.json });
    };
    const payload = {
      topic: 'payment',
      type: 'payment',
      data: { id: `${PREFIX}pay_${randomUUID()}`, status: 'approved' },
      external_reference: fixture.orderPendingId,
    };
    const r1 = await fn('mp-webhook', payload);
    const s1 = await snap();
    const r2 = await fn('mp-webhook', payload);
    const s2 = await snap();
    if (is404(r1)) skip('S07', 'mp-webhook: idempotencia (2 envíos sin duplicar tickets/stock)', NOT_DEPLOYED('mp-webhook'));
    else if (r1.status === r2.status && s1 === s2)
      pass('S07', 'mp-webhook: idempotencia (2 envíos sin duplicar tickets/stock)', `ambas respuestas ${r1.status}; estado idéntico tras los 2 envíos (tickets, orden y stock sin duplicar)`);
    else fail('S07', 'mp-webhook: idempotencia (2 envíos sin duplicar tickets/stock)', `estado distinto tras el 2º envío: r1=${r1.status} r2=${r2.status}; snap1=${s1.slice(0, 120)} snap2=${s2.slice(0, 120)}`);
  }

  // S08 — RPC confirm_order_payment
  {
    const r = await rest('rpc/confirm_order_payment', { method: 'POST', body: { p_order_id: randomUUID() } });
    if (r.status === 404 && /could not find|PGRST202|not exist/i.test(JSON.stringify(r.json ?? {})))
      fail('S08', 'mp-webhook: RPC confirm_order_payment disponible', 'AUSENTE en las migraciones — el webhook no puede aprobar pagos; crear la RPC del plan (Sección 6.3) en una migración 0004');
    else if (r.status === 401 || r.status === 403)
      skip('S08', 'mp-webhook: RPC confirm_order_payment disponible', 'la función existe pero el rol no tiene EXECUTE; verificar grants con SERVICE_ROLE_KEY');
    else if (is404(r))
      skip('S08', 'mp-webhook: RPC confirm_order_payment disponible', 'PostgREST no responde (falta deploy del esquema: supabase db push)');
    else
      pass('S08', 'mp-webhook: RPC confirm_order_payment disponible', `la RPC existe (respuesta ${r.status} al invocarla con order inexistente)`);
  }

  // S09 — doble escaneo con conflicto
  if (fixtureReady) {
    const mkScan = () => ({
      local_scan_id: randomUUID(),
      qr_token: fixture.scanQr,
      scanned_at: new Date().toISOString(),
      device_id: `${PREFIX}device`,
      local_result: 'valid',
    });
    const r1 = await fn('sync-offline-scans', { event_id: fixture.eventId, scans: [mkScan()] });
    if (is404(r1)) {
      skip('S09', 'sync-offline-scans: doble escaneo → conflicto sin HTTP 500', NOT_DEPLOYED('sync-offline-scans'));
    } else {
      const after1 = await rest(`tickets?id=eq.${fixture.scanTicketId}&select=status,used_at,has_sync_conflict`);
      const r2 = await fn('sync-offline-scans', { event_id: fixture.eventId, scans: [mkScan()] });
      const after2 = await rest(`tickets?id=eq.${fixture.scanTicketId}&select=status,used_at,has_sync_conflict`);
      const problems = [];
      if (r1.status !== 200 || r1.json?.synced_count !== 1) problems.push(`1er escaneo: esperaba 200/synced_count=1, llegó ${r1.status}/${r1.json?.synced_count}`);
      if (!after1.json?.[0]?.used_at) problems.push('tras el 1er escaneo used_at sigue vacío');
      if (isMissingColumn(after1)) { skip('S09', 'sync-offline-scans: doble escaneo → conflicto sin HTTP 500', 'falta correr supabase/migrations/0002_align_contracts.sql (columna has_sync_conflict)'); }
      else if (r2.status !== 200) problems.push(`2º escaneo: esperaba 200 (conflicto), llegó ${r2.status}`);
      else if ((r2.json?.conflicts ?? []).length !== 1) problems.push(`2º escaneo: conflicts[] debería tener 1 elemento, tiene ${r2.json?.conflicts?.length}`);
      if (after2.json?.[0]?.has_sync_conflict !== true) problems.push('has_sync_conflict no quedó en true');
      if (problems.length === 0) pass('S09', 'sync-offline-scans: doble escaneo → conflicto sin HTTP 500', '1er escaneo marcó used_at; 2º devolvió conflicts[1] con 200 y has_sync_conflict=true; ningún HTTP 500');
      else if (!results.some((x) => x.id === 'S09' && x.estado === 'SKIPPED')) fail('S09', 'sync-offline-scans: doble escaneo → conflicto sin HTTP 500', problems.join(' | '));
    }
  }

  // S10 — qr_token null / inexistente
  {
    const iso = new Date().toISOString();
    const r = await fn('sync-offline-scans', {
      event_id: fixture.eventId ?? randomUUID(),
      scans: [
        { local_scan_id: randomUUID(), qr_token: null, scanned_at: iso, device_id: `${PREFIX}d`, local_result: 'valid' },
        { local_scan_id: randomUUID(), qr_token: `${PREFIX}NOPE_${randomUUID()}`, scanned_at: iso, device_id: `${PREFIX}d`, local_result: 'valid' },
      ],
    });
    if (is404(r)) skip('S10', 'sync-offline-scans: qr_token null/inexistente no rompe el bucle', NOT_DEPLOYED('sync-offline-scans'));
    else if (r.status === 200)
      pass('S10', 'sync-offline-scans: qr_token null/inexistente no rompe el bucle', `200 con ${JSON.stringify(r.json)} — ni el null ni el token inexistente abortaron el lote (auditoría tolerante)`);
    else fail('S10', 'sync-offline-scans: qr_token null/inexistente no rompe el bucle', `esperaba 200, llegó ${r.status}: ${JSON.stringify(r.json)?.slice(0, 150)}`);
  }

  // S11 — anónimo no lee profiles
  {
    const r = await rest('profiles?select=id,email&limit=5', { token: ANON });
    if (r.status === 200 && Array.isArray(r.json) && r.json.length === 0)
      pass('S11', 'RLS: anónimo no lee datos administrativos (profiles)', 'GET /profiles con anon key → 200 y lista vacía (RLS own-or-admin)');
    else if (r.status === 200 && Array.isArray(r.json) && r.json.length > 0)
      fail('S11', 'RLS: anónimo no lee datos administrativos (profiles)', `FUGA: la anon key leyó ${r.json.length} perfil(es)`);
    else pass('S11', 'RLS: anónimo no lee datos administrativos (profiles)', `acceso denegado con HTTP ${r.status}`);
  }

  // S12 — anónimo no muta eventos
  if (fixtureReady) {
    const before = await rest(`events?id=eq.${fixture.eventId}&select=title`);
    const r = await rest(`events?id=eq.${fixture.eventId}`, {
      token: ANON, method: 'PATCH', body: { title: `${PREFIX} HACK` }, headers: { Prefer: 'return=representation' },
    });
    const after = await rest(`events?id=eq.${fixture.eventId}&select=title`);
    if (Array.isArray(r.json) && r.json.length === 0 && after.json?.[0]?.title === before.json?.[0]?.title)
      pass('S12', 'RLS: anónimo no muta eventos', 'PATCH con anon key afectó 0 filas y el título no cambió');
    else fail('S12', 'RLS: anónimo no muta eventos', `el PATCH anónimo afectó ${Array.isArray(r.json) ? r.json.length : '?'} fila(s): ${JSON.stringify(r.json)?.slice(0, 120)}`);
  }

  // S13 — bar_staff sin acceso admin ni mutaciones
  if (fixtureReady) {
    const token = await login(fixture.barEmail, fixture.password);
    if (!token) {
      fail('S13', 'RLS: bar_staff no muta eventos ni lee profiles de terceros', 'no se pudo obtener token con password grant para el usuario bar_staff');
    } else {
      const rEvent = await rest(`events?id=eq.${fixture.eventId}`, { token, apikey: ANON, method: 'PATCH', body: { title: `${PREFIX} HACK_BAR` }, headers: { Prefer: 'return=representation' } });
      const rProfiles = await rest('profiles?select=id,email&limit=5', { token, apikey: ANON });
      const after = await rest(`events?id=eq.${fixture.eventId}&select=title`);
      const problems = [];
      if (!(Array.isArray(rEvent.json) && rEvent.json.length === 0)) problems.push(`bar_staff mutó el evento: ${JSON.stringify(rEvent.json)?.slice(0, 100)}`);
      // own-or-admin: leer SU propio perfil es legítimo; lo prohibido es ver perfiles ajenos
      const foreign =
        rProfiles.status === 200 && Array.isArray(rProfiles.json)
          ? rProfiles.json.filter((r) => r.id !== fixture.barUserId)
          : null;
      if (foreign === null) problems.push(`profiles: HTTP ${rProfiles.status}`);
      else if (foreign.length > 0) problems.push(`bar_staff leyó perfiles ajenos: ${JSON.stringify(foreign)?.slice(0, 100)}`);
      if (after.json?.[0]?.title?.startsWith(`${PREFIX} HACK_BAR`)) problems.push('el título del evento quedó modificado');
      if (problems.length === 0) pass('S13', 'RLS: bar_staff no muta eventos ni lee profiles de terceros', 'PATCH de evento afectó 0 filas, profiles vacío y el evento intacto');
      else fail('S13', 'RLS: bar_staff no muta eventos ni lee profiles de terceros', problems.join(' | '));
    }
  }
}

async function printReport() {
  const cols = ['ID', 'Caso', 'Estado', 'Detalle'];
  const trunc = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const rows = results.map((r) => [r.id, r.caso, r.estado, trunc(r.detalle, 150)]);
  const widths = cols.map((c, i) => Math.max(c.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ');
  console.log(`\n${line(cols)}`);
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(line(r));
  const counts = { PASS: 0, FAIL: 0, SKIPPED: 0 };
  for (const r of results) counts[r.estado]++;
  console.log(`\nTotal: ${results.length} | PASS: ${counts.PASS} | FAIL: ${counts.FAIL} | SKIPPED: ${counts.SKIPPED}`);
  console.log(`Entorno: SUPABASE_URL=${SUPABASE_URL ? 'sí' : 'NO'} · SUPABASE_ANON_KEY=${ANON ? 'sí' : 'NO'} · SUPABASE_SERVICE_ROLE_KEY=${SERVICE ? 'sí' : 'NO'}`);
}

try {
  await main();
} finally {
  await cleanupFixture();
  await printReport();
}
process.exit(results.some((r) => r.estado === 'FAIL') ? 1 : 0);