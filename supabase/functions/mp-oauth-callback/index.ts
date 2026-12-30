import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// ============================================================================
// mp-oauth-callback — Vuelta del OAuth de Mercado Pago (Marketplace Split)
//
// Mercado Pago redirige el navegador del organizador hasta acá con
// `?code=...&state=...`. Esta función es PÚBLICA (verify_jwt = false): el
// navegador llega sin header Authorization, así que la única prueba de
// identidad es el `state` firmado que emitió mp-oauth-start. Por eso:
//
//   * el `state` se valida ANTES que cualquier otra cosa (estructura, HMAC en
//     tiempo constante y vencimiento de 10 minutos);
//   * el organizer_id que se guarda sale del `state` YA VERIFICADO, jamás de la
//     query string ni del body — esa es la protección contra CSRF.
//
// Nunca devuelve JSON: TODOS los caminos terminan en un redirect 302 sin body a
// `${SITE_URL}/organizador?mp=connected` o `?mp=error`. La URL de error es fija:
// nunca se ecoa el code, el state, los tokens ni el mensaje crudo de MP.
//
// IMPORTANTE al desplegar: esta función es pública, así que hay que
// desplegarla con verify_jwt = false (`supabase functions deploy
// mp-oauth-callback --no-verify-jwt`), porque el redirect de Mercado Pago no
// trae Authorization. (El repo todavía no tiene supabase/config.toml.)
// ============================================================================

/** Respuesta de https://api.mercadopago.com/oauth/token (campos usados). */
interface MpTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  user_id?: number | string;
  public_key?: string;
  live_mode?: boolean;
  expires_in?: number | string;
}

/** `state` ya verificado: la única fuente válida del organizer_id. */
interface VerifiedState {
  organizerId: string;
  expiresAtMs: number;
  hmac: string;
}

// ===== Redirects (siempre 302, sin body, sin datos sensibles en la URL) =====

/** Base del sitio sin barra final; '' => Location relativo si falta SITE_URL. */
function siteBaseUrl(): string {
  const siteUrl = Deno.env.get('SITE_URL');
  if (!siteUrl) {
    console.error('mp-oauth-callback: SITE_URL no esta configurado; se usa un Location relativo');
    return '';
  }
  // SITE_URL puede traer barra final (…/NexoPass/): sin normalizar queda //.
  return siteUrl.replace(/\/+$/, '');
}

/** 302 sin body a `${SITE_URL}/organizador?mp=<result>`. */
function redirectToOrganizer(result: 'connected' | 'error'): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: `${siteBaseUrl()}/organizador?mp=${result}` },
  });
}

/** Loguea el motivo (nunca tokens) y redirige a ?mp=error. */
function errorRedirect(reason: string, detail?: Record<string, unknown>): Response {
  if (detail) {
    console.error(`mp-oauth-callback: ${reason}`, detail);
  } else {
    console.error(`mp-oauth-callback: ${reason}`);
  }
  return redirectToOrganizer('error');
}

// ===== Firma del `state` (mismo patrón que verifyMpSignature / mp-webhook) =====

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Comparación en tiempo constante: no filtrar por timing si el hash difiere. */
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** HMAC-SHA256(message, secret) en hexadecimal. */
async function hmacHex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toHex(mac);
}

/**
 * Parsea `state` = "<organizer_id>.<expires_at_ms>.<hmac_hex>".
 * Devuelve null si no tiene exactamente 3 partes o si el vencimiento no es un
 * entero de milisegundos.
 */
function parseState(raw: string): VerifiedState | null {
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  const [organizerId, expiresAtRaw, hmac] = parts;
  if (!organizerId || !expiresAtRaw || !hmac) return null;
  if (!/^\d{1,15}$/.test(expiresAtRaw)) return null;
  const expiresAtMs = Number(expiresAtRaw);
  if (!Number.isSafeInteger(expiresAtMs)) return null;
  return { organizerId, expiresAtMs, hmac };
}

/**
 * Verifica el `state` sin sesión de servidor: recalcula
 * HMAC-SHA256(QR_SIGNING_SECRET, "<organizer_id>.<expires_at_ms>") y lo compara
 * en tiempo constante contra el hmac recibido. El vencimiento se recién
 * comprueba después de que la firma dio válida.
 */
async function verifyState(parsed: VerifiedState, secret: string, nowMs: number): Promise<boolean> {
  const payload = `${parsed.organizerId}.${parsed.expiresAtMs}`;
  const expected = await hmacHex(secret, payload);
  // El hmac propio es hex en minúsculas; se normaliza el recibido por las dudas.
  if (!timingSafeEqualHex(expected, parsed.hmac.toLowerCase())) return false;
  // Vencido: el TTL (10 min) lo emite mp-oauth-start dentro del propio state.
  return parsed.expiresAtMs > nowMs;
}

// ===== Redacción de secretos en logs =====

/**
 * Mercado Pago puede devolver texto libre en sus errores y Postgres puede
 * citar la fila que falló: se redacta cualquier valor con pinta de token antes
 * de loguear, y se recorta el largo.
 */
function redactSecrets(raw: string): string {
  return raw
    .replace(
      /("?(?:access_token|refresh_token|id_token|client_secret|authorization)"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|[^,&}\s]+)/gi,
      '$1"[REDACTED]"'
    )
    .slice(0, 500);
}

// ===== Deno Edge Function =====
Deno.serve(async (req) => {
  const url = new URL(req.url);
  const code = url.searchParams.get('code') ?? '';
  const rawState = url.searchParams.get('state') ?? '';

  // ===== 1. Validar el `state` ANTES que cualquier otra cosa =====
  // Nada de env vars, red ni base de datos hasta que el state sea auténtico.
  if (!rawState) {
    return errorRedirect('falta el parámetro state');
  }
  const parsedState = parseState(rawState);
  if (!parsedState) {
    return errorRedirect('state con formato inválido');
  }
  const qrSigningSecret = Deno.env.get('QR_SIGNING_SECRET');
  if (!qrSigningSecret) {
    console.error('mp-oauth-callback: QR_SIGNING_SECRET no esta configurado');
    return redirectToOrganizer('error');
  }
  if (!(await verifyState(parsedState, qrSigningSecret, Date.now()))) {
    return errorRedirect('state con firma inválida o vencido');
  }
  // organizer_id auténtico: viene del state firmado, NO de la query/body.
  const organizerId = parsedState.organizerId;

  // ===== 2. Parámetros del redirect =====
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return errorRedirect('método no permitido', { method: req.method });
  }
  if (!code) {
    // Mercado Pago también manda ?error=access_denied cuando el organizador
    // cancela la autorización; se registra el motivo, nunca el code.
    return errorRedirect('falta el parámetro code', {
      mp_error: url.searchParams.get('error'),
      mp_error_description: url.searchParams.get('error_description')?.slice(0, 200) ?? null,
    });
  }

  // ===== 3. Configuración (se nombra la variable faltante, jamás su valor) =====
  const mpClientId = Deno.env.get('MP_CLIENT_ID');
  if (!mpClientId) {
    console.error('mp-oauth-callback: MP_CLIENT_ID no esta configurado');
    return redirectToOrganizer('error');
  }
  const mpClientSecret = Deno.env.get('MP_CLIENT_SECRET');
  if (!mpClientSecret) {
    console.error('mp-oauth-callback: MP_CLIENT_SECRET no esta configurado');
    return redirectToOrganizer('error');
  }
  const mpOauthRedirectUri = Deno.env.get('MP_OAUTH_REDIRECT_URI');
  if (!mpOauthRedirectUri) {
    console.error('mp-oauth-callback: MP_OAUTH_REDIRECT_URI no esta configurado');
    return redirectToOrganizer('error');
  }
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    console.error('mp-oauth-callback: faltan SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
    return redirectToOrganizer('error');
  }

  // ===== 4. Canjear el code por tokens OAuth =====
  const tokenBody = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: mpClientId,
    client_secret: mpClientSecret,
    code,
    redirect_uri: mpOauthRedirectUri,
  });

  let tokenData: MpTokenResponse;
  try {
    const tokenResponse = await fetch('https://api.mercadopago.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: tokenBody.toString(),
    });

    if (!tokenResponse.ok) {
      const errorText = await tokenResponse.text();
      console.error(
        'mp-oauth-callback: Mercado Pago rechazó el canje del code',
        tokenResponse.status,
        redactSecrets(errorText)
      );
      return redirectToOrganizer('error');
    }

    tokenData = (await tokenResponse.json()) as MpTokenResponse;
  } catch (e) {
    console.error(
      'mp-oauth-callback: error al llamar a la API de Mercado Pago',
      e instanceof Error ? e.message : String(e)
    );
    return redirectToOrganizer('error');
  }

  // La respuesta 200 de MP igual puede venir incompleta: sin access_token o sin
  // user_id no hay nada que guardar (String(undefined) guardaría el literal
  // 'undefined' en mp_user_id — advisory R4-string-coercion-undefined).
  const accessToken = tokenData.access_token;
  const mpUserId = tokenData.user_id;
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    return errorRedirect('la respuesta de Mercado Pago no trajo access_token');
  }
  if (typeof mpUserId !== 'string' && typeof mpUserId !== 'number') {
    return errorRedirect('la respuesta de Mercado Pago no trajo user_id');
  }

  // ===== 5. Guardar la cuenta conectada (service_role, bypasea RLS) =====
  const expiresInSeconds = Number(tokenData.expires_in);
  const tokenExpiresAt =
    tokenData.expires_in !== undefined && Number.isFinite(expiresInSeconds) && expiresInSeconds > 0
      ? new Date(Date.now() + expiresInSeconds * 1000).toISOString()
      : null;

  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);
  const { error: upsertError } = await supabase.from('organizer_mp_accounts').upsert(
    {
      organizer_id: organizerId,
      mp_user_id: String(mpUserId),
      access_token: accessToken,
      refresh_token: tokenData.refresh_token ?? null,
      token_expires_at: tokenExpiresAt,
      connected: true,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'organizer_id' }
  );

  if (upsertError) {
    // Solo code + message: Postgres cita la fila completa en `details`, y esa
    // fila contiene access_token / refresh_token. NUNca se loguea `details`.
    console.error(
      'mp-oauth-callback: no se pudo guardar la cuenta de Mercado Pago',
      upsertError.code ?? null,
      upsertError.message
    );
    return redirectToOrganizer('error');
  }

  // Nunca se loguea ni se devuelve access_token / refresh_token.
  console.log('mp-oauth-callback: cuenta de Mercado Pago conectada', {
    organizer_id: organizerId,
    mp_user_id: String(mpUserId),
    token_expires_at: tokenExpiresAt,
  });

  return redirectToOrganizer('connected');
});
