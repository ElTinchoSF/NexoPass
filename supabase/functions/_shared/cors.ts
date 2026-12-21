// Headers CORS canónicos del SDK de Supabase — deben mantenerse en sincronía
// con los headers que envía supabase-js en cada request (authorization,
// x-client-info, apikey, content-type, x-retry-count, traceparent, tracestate,
// baggage; ver módulo cors de @supabase/supabase-js).
//
// Con la lista incompleta (solo Authorization,Content-Type) el preflight del
// navegador fallaba por el header `apikey` y supabase-js devolvía
// "Failed to send a request to the Edge Function".
//
// Access-Control-Allow-Origin: * cubre https://eltinchosf.github.io (GitHub
// Pages) y http://localhost:5173 (Vite dev) sin necesidad de lista blanca.
const ALLOWED_HEADERS =
  'authorization, x-client-info, apikey, content-type, x-retry-count, traceparent, tracestate, baggage';

export function jsonResponse(data: any, status: number) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': ALLOWED_HEADERS,
      'Access-Control-Max-Age': '86400',
    },
  });
}