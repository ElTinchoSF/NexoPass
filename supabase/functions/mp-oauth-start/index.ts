import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { jsonResponse } from '../_shared/cors.ts';

// ============================================================================
// mp-oauth-start — Inicio del flujo OAuth de Mercado Pago (Marketplace Split)
//
// Devuelve la URL de autorización de Mercado Pago a la que el navegador del
// organizador debe ir para conectar SU cuenta. No guarda nada: la identidad
// del organizador viaja firmada dentro del parámetro `state`, de modo que
// mp-oauth-callback puede verificarla sin sesión de servidor.
//
// Autenticada (verify_jwt = true, el default): el organizador sale SIEMPRE del
// JWT verificado, nunca del body ni de la query string.
//
// Contrato:
//   request : GET o POST con header `Authorization: Bearer <jwt>`
//   200     : { url } → URL de autorización de Mercado Pago
//   401     : falta el JWT o no corresponde a un usuario válido
//   405     : método no soportado
//   500     : falta una variable de entorno obligatoria (se nombra, nunca se
//             muestra su valor)
// ============================================================================

/** Vida del `state` firmado: 10 minutos (suficiente para autorizar en MP). */
const STATE_TTL_MS = 10 * 60 * 1000;

/** Respuesta del endpoint (contrato: src/types/api.ts cuando se agregue). */
interface MpOauthStartResponse {
  url: string;
}

// ===== Firma del `state` (mismo estilo que verifyMpSignature en mp-webhook) =====

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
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
 * `state` = "<organizer_id>.<expires_at_ms>.<hmac_hex>", donde
 * hmac_hex = HMAC-SHA256(QR_SIGNING_SECRET, "<organizer_id>.<expires_at_ms>").
 *
 * El payload que se firma es EXACTAMENTE lo que va antes del último punto, así
 * el callback recalcula el HMAC sin ambigüedad. El organizer_id es un UUID (sin
 * puntos) y expires_at_ms son dígitos, por lo que el separador no es ambiguo.
 */
async function buildSignedState(
  organizerId: string,
  secret: string,
  nowMs: number
): Promise<string> {
  const expiresAtMs = nowMs + STATE_TTL_MS;
  const payload = `${organizerId}.${expiresAtMs}`;
  const hmac = await hmacHex(secret, payload);
  return `${payload}.${hmac}`;
}

// ===== Deno Edge Function =====
Deno.serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return jsonResponse({}, 200);
  }

  // supabase-js `functions.invoke()` manda POST desde el navegador, y un link
  // directo puede llegar como GET: se aceptan los dos.
  if (req.method !== 'GET' && req.method !== 'POST') {
    return jsonResponse(
      {
        error: 'Método no permitido.',
        detail: `mp-oauth-start acepta GET o POST (recibido: ${req.method}).`,
      },
      405
    );
  }

  // ===== 1. Cliente admin (service_role) =====
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !supabaseServiceRoleKey) {
    console.error('mp-oauth-start: faltan SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
    return jsonResponse(
      {
        error: 'Faltan variables de entorno de Supabase.',
        detail: 'Se requieren SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en la Edge Function.',
      },
      500
    );
  }
  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

  // ===== 2. Autenticación desde el JWT verificado (nunca desde el body) =====
  const authHeader = req.headers.get('Authorization') ?? '';
  const jwt = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
  if (!jwt) {
    return jsonResponse(
      {
        error: 'No autorizado: falta el token de autenticación.',
        detail: 'Enviá el header "Authorization: Bearer <jwt>".',
      },
      401
    );
  }

  let callerId: string | null = null;
  let authDetail = 'El token no corresponde a un usuario válido.';
  try {
    const { data: authData, error: authError } = await supabase.auth.getUser(jwt);
    if (authError) {
      // El mensaje de GoTrue describe el problema del JWT (expirado, firma
      // inválida); no incluye el valor del token.
      authDetail = authError.message;
    } else if (authData?.user?.id) {
      callerId = authData.user.id;
    }
  } catch (e) {
    authDetail = e instanceof Error ? e.message : 'Error inesperado al validar el JWT.';
  }

  if (!callerId) {
    return jsonResponse(
      {
        error: 'No autorizado: token de autenticación inválido o vencido.',
        detail: authDetail,
      },
      401
    );
  }

  // ===== 3. Configuración de Mercado Pago (se nombra la variable, nunca su valor) =====
  const mpClientId = Deno.env.get('MP_CLIENT_ID');
  if (!mpClientId) {
    console.error('mp-oauth-start: MP_CLIENT_ID no esta configurado');
    return jsonResponse(
      {
        error: 'Falta la variable de entorno MP_CLIENT_ID.',
        detail:
          'Configurá MP_CLIENT_ID (APP ID de NexoPass) en los secrets de las Edge Functions.',
      },
      500
    );
  }

  const mpOauthRedirectUri = Deno.env.get('MP_OAUTH_REDIRECT_URI');
  if (!mpOauthRedirectUri) {
    console.error('mp-oauth-start: MP_OAUTH_REDIRECT_URI no esta configurado');
    return jsonResponse(
      {
        error: 'Falta la variable de entorno MP_OAUTH_REDIRECT_URI.',
        detail:
          'Configurá MP_OAUTH_REDIRECT_URI con la URL canónica de mp-oauth-callback (la misma declarada en la app de Mercado Pago).',
      },
      500
    );
  }

  const qrSigningSecret = Deno.env.get('QR_SIGNING_SECRET');
  if (!qrSigningSecret) {
    console.error('mp-oauth-start: QR_SIGNING_SECRET no esta configurado');
    return jsonResponse(
      {
        error: 'Falta la variable de entorno QR_SIGNING_SECRET.',
        detail:
          'QR_SIGNING_SECRET es la clave HMAC con la que se firma el state del flujo OAuth.',
      },
      500
    );
  }

  // ===== 4. `state` firmado + URL de autorización =====
  // organizer_id = profiles.id del usuario logueado (profiles.id = auth.users.id).
  const state = await buildSignedState(callerId, qrSigningSecret, Date.now());

  const url =
    'https://auth.mercadopago.com.ar/authorization' +
    `?client_id=${mpClientId}` +
    '&response_type=code' +
    '&platform_id=mp' +
    `&state=${encodeURIComponent(state)}` +
    `&redirect_uri=${encodeURIComponent(mpOauthRedirectUri)}`;

  return jsonResponse({ url } as MpOauthStartResponse, 200);
});
