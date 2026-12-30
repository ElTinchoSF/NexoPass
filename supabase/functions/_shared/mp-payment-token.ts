// Resolución del access_token con el que leer un pago de Mercado Pago (S3.3,
// Marketplace Split).
//
// Un pago hecho con Checkout Pro + Marketplace Split pertenece a la cuenta
// COBRADORA del organizador (collector_id = su cuenta). `GET /v1/payments/{id}`
// hecho con el `MP_ACCESS_TOKEN` propio de NexoPass puede no verlo (404/401),
// así que cuando se conoce la orden hay que leer el pago con el token del
// organizador dueño del evento.
//
// Cadena: orders.event_id → events.organizer_id → organizer_mp_accounts.access_token
// (sólo con connected = true, mismo criterio que create-preference).
//
// Seguridad: el token es un SECRETO. Este módulo nunca lo loguea ni lo devuelve
// en errores; sólo se informa el `source` ('organizer' | 'fallback').

/** De dónde salió el token resuelto. Es lo ÚNICO que se puede loguear. */
export type MpPaymentTokenSource = 'organizer' | 'fallback';

export interface ResolvedMpPaymentToken {
  /** Access token a usar como Bearer. Puede ser '' si tampoco hay fallback. */
  token: string;
  source: MpPaymentTokenSource;
}

/**
 * Subconjunto estructural del cliente supabase-js que este módulo necesita.
 * Estructural a propósito: así sirve igual el cliente de Edge Functions (esm.sh)
 * y el del proyecto, sin importar tipos de un módulo remoto.
 */
export interface SupabaseQueryError {
  code?: string | null;
  message?: string | null;
}

interface QueryResult {
  data: unknown;
  error: SupabaseQueryError | null;
}

export interface SupabaseClientLike {
  from(table: string): {
    select(columns: string): SupabaseFilterBuilder;
  };
}

/**
 * Cadena mínima de filtros que se usa: `.eq(...).maybeSingle()`, y también
 * `.eq(...).eq(...).maybeSingle()` para organizer_mp_accounts. Cada `.eq`
 * devuelve el mismo builder (como en PostgrestFilterBuilder), así que el
 * cliente real de supabase-js encaja sin cast.
 */
export interface SupabaseFilterBuilder {
  eq(column: string, value: string | boolean): SupabaseFilterBuilder;
  maybeSingle(): PromiseLike<QueryResult>;
}

/** Token propio de NexoPass. '' si la variable no está configurada. */
function fallbackToken(): ResolvedMpPaymentToken {
  return { token: Deno.env.get('MP_ACCESS_TOKEN') ?? '', source: 'fallback' };
}

/**
 * Log de error de lectura SIN `details`/`hint`: los errores de Postgres pueden
 * citar filas (p. ej. el valor de `access_token` en un error de casteo) y eso
 * sería filtrar el secreto. Sólo código y mensaje.
 */
function logLookupError(step: string, orderId: string, error: SupabaseQueryError): void {
  console.error('mp-payment-token: lookup error, se usa MP_ACCESS_TOKEN (fallback)', {
    step,
    order_id: orderId,
    code: error.code ?? null,
    message: error.message ?? null,
  });
}

/**
 * Resuelve el token de MP para LEER un pago asociado a `orderId`.
 *
 * - orderId vacío / ausente → fallback inmediato (sin tocar la base).
 * - Cadena completa, la fila de `organizer_mp_accounts` tiene `connected = true`
 *   (filtrado en la query, igual que create-preference) y access_token no vacío
 *   → ese token, `source: 'organizer'`.
 * - Cualquier otro caso (orden inexistente, sin organizador, cuenta no conectada,
 *   token vacío o CUALQUIER error de lectura o excepción) → `MP_ACCESS_TOKEN`,
 *   `source: 'fallback'`. Un fallo de lectura nunca corta la confirmación del
 *   pago: se degrada exactamente al comportamiento anterior.
 * - Si tampoco hay `MP_ACCESS_TOKEN`, devuelve `token: ''`; el caller conserva
 *   su propio guard de "token no configurado".
 *
 * Nunca lanza. Nunca loguea ni devuelve el valor del token. Los logs de error
 * incluyen sólo paso, order_id, `code` y `message` de Postgres: nunca `details`
 * ni `hint`, que pueden citar filas (incluido `access_token`).
 */
export async function resolvePaymentToken(
  supabase: SupabaseClientLike,
  orderId: string | null | undefined
): Promise<ResolvedMpPaymentToken> {
  const id = typeof orderId === 'string' ? orderId.trim() : '';
  if (!id) return fallbackToken();

  let eventId: string | null = null;
  let organizerId: string | null = null;

  try {
    const orderRes = await supabase.from('orders').select('event_id').eq('id', id).maybeSingle();
    if (orderRes.error) {
      logLookupError('orders', id, orderRes.error);
      return fallbackToken();
    }
    const order = orderRes.data as { event_id?: unknown } | null;
    eventId = typeof order?.event_id === 'string' && order.event_id ? order.event_id : null;
    if (!eventId) return fallbackToken();

    const eventRes = await supabase.from('events').select('organizer_id').eq('id', eventId).maybeSingle();
    if (eventRes.error) {
      logLookupError('events', id, eventRes.error);
      return fallbackToken();
    }
    const event = eventRes.data as { organizer_id?: unknown } | null;
    organizerId =
      typeof event?.organizer_id === 'string' && event.organizer_id ? event.organizer_id : null;
    if (!organizerId) return fallbackToken();

    const accountRes = await supabase
      .from('organizer_mp_accounts')
      .select('access_token')
      .eq('organizer_id', organizerId)
      .eq('connected', true)
      .maybeSingle();
    if (accountRes.error) {
      logLookupError('organizer_mp_accounts', id, accountRes.error);
      return fallbackToken();
    }
    const account = accountRes.data as { access_token?: unknown } | null;
    const token = account?.access_token;
    if (typeof token === 'string' && token.trim().length > 0) {
      return { token, source: 'organizer' };
    }
    return fallbackToken();
  } catch (e) {
    // Excepción inesperada (red, cliente roto): nunca corta la confirmación.
    const message = e instanceof Error ? e.message : String(e);
    console.error('mp-payment-token: excepcion resolviendo token, se usa MP_ACCESS_TOKEN (fallback)', {
      order_id: id,
      message,
    });
    return fallbackToken();
  }
}
