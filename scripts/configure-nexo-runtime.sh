#!/usr/bin/env bash
# configure-nexo-runtime.sh — Carga los runtime secrets de NexoPass:
#   1) Supabase Edge Functions (SUPABASE_URL, SERVICE_ROLE, MP_WEBHOOK_URL,
#      QR_SIGNING_SECRET aleatorio, SITE_URL, y MP_ACCESS_TOKEN solo si está
#      exportado en el shell — nunca se inventa).
#   2) GitHub Actions (VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY por stdin).
# NO imprime valores: todo pasa por variables de shell / stdin.
# Requisitos: `supabase` logueado, `gh` autenticado, correr desde la raíz del repo.
set -euo pipefail

REF="jbsxapjjivafbuzxztbq"
API="https://${REF}.supabase.co"
ENVF="/tmp/nexopass.env"
trap 'rm -f "$ENVF" /tmp/nx_keys.json' EXIT

# 1) Claves anon + service_role (si no las tenemos ya en el temporal)
if [ ! -s "$ENVF" ]; then
  echo "→ Obteniendo claves del proyecto (no se imprimen)..."
  NO_COLOR=1 supabase projects api-keys --remote="$REF" --output-format json > /tmp/nx_keys.json 2>/tmp/nx_keys.err || {
    echo "   ✗ Falló supabase projects api-keys:"; head -c 300 /tmp/nx_keys.err; exit 1;
  }
  node -e '
    const fs = require("fs");
    let raw = fs.readFileSync("/tmp/nx_keys.json", "utf8").replace(/\x1b\[[0-9;]*m/g, "");
    let anon, svc;
    // 1) Intentar JSON (substrings entre llaves/corchetes, tolerando ruido de progreso)
    const sO = raw.indexOf("{"), sA = raw.indexOf("[");
    const start = sO === -1 ? sA : (sA === -1 ? sO : Math.min(sO, sA));
    const end = Math.max(raw.lastIndexOf("}"), raw.lastIndexOf("]"));
    if (start !== -1 && end >= start) {
      try {
        const d = JSON.parse(raw.slice(start, end + 1));
        const arr = Array.isArray(d) ? d : (d.keys || d.api_keys || []);
        anon = (arr.find(k => k.name === "anon") || {}).api_key;
        svc  = (arr.find(k => k.name === "service_role") || {}).api_key;
      } catch (e) { /* cae al parser de tabla */ }
    }
    // 2) Respaldo: parser de tabla "NAME | KEY VALUE" (formato TTY de la CLI)
    if (!anon || !svc) {
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/\b(anon|service_role)\b\s*\|\s*([A-Za-z0-9._-]{20,})/);
        if (m) { if (m[1] === "anon") anon = m[2]; else svc = m[2]; }
      }
    }
    if (!anon || !svc) { console.error("No se encontraron las claves legacy anon/service_role."); process.exit(1); }
    fs.writeFileSync("/tmp/nexopass.env", `ANON_KEY=${anon}\nSERVICE_ROLE_KEY=${svc}\n`, { mode: 0o600 });
    console.log("   ✓ Claves leídas (no se muestran).");
  ' || { echo "   ✗ No se pudieron leer las claves (salida sin volcar):"; head -c 200 /tmp/nx_keys.json | sed 's/eyJ[A-Za-z0-9._-]*/[clave-oculta]/g'; exit 1; }
fi
set -a
. "$ENVF"
set +a
echo "→ Claves listas (no se muestran)."

# 2) Secrets de Supabase Edge Functions
echo "→ supabase secrets set (Supabase)..."
# MP_ACCESS_TOKEN: del entorno si existe; si no, pedirlo oculto (sin historial de shell)
if [ -z "${MP_ACCESS_TOKEN:-}" ] && [ -t 0 ]; then
  read -r -s -p "   MP_ACCESS_TOKEN (se oculta; Enter para omitir): " MP_INPUT || true
  echo
  if [ -n "${MP_INPUT:-}" ]; then MP_ACCESS_TOKEN="$MP_INPUT"; fi
fi
if [ -n "${MP_ACCESS_TOKEN:-}" ]; then
  echo "   MP_ACCESS_TOKEN: presente en el shell → se incluye."
  supabase secrets set \
    SUPABASE_URL="$API" \
    SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" \
    MP_WEBHOOK_URL="${API}/functions/v1/mp-webhook" \
    QR_SIGNING_SECRET="$(openssl rand -hex 32)" \
    SITE_URL="https://ElTinchoSF.github.io/NexoPass/" \
    MP_ACCESS_TOKEN="$MP_ACCESS_TOKEN" \
    --yes
else
  echo "   MP_ACCESS_TOKEN: no está exportado → queda PENDIENTE (no se inventa)."
  supabase secrets set \
    SUPABASE_URL="$API" \
    SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" \
    MP_WEBHOOK_URL="${API}/functions/v1/mp-webhook" \
    QR_SIGNING_SECRET="$(openssl rand -hex 32)" \
    SITE_URL="https://ElTinchoSF.github.io/NexoPass/" \
    --yes
fi
echo "   ✓ Secretos de Supabase cargados (solo nombres arriba, sin valores)."

# 3) Secrets de GitHub Actions (por stdin, jamás en la línea de comando)
echo "→ gh secret set (GitHub Actions)..."
printf '%s' "$API" | gh secret set VITE_SUPABASE_URL
printf '%s' "$ANON_KEY" | gh secret set VITE_SUPABASE_ANON_KEY
echo "   ✓ Secrets de GitHub cargados:"
gh secret list

echo "Listo. Temporales eliminados al salir."