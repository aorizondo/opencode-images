#!/bin/sh
# HEALTHCHECK: sano si el servidor de OpenCode responde. Pregunta sin credenciales, así que lo normal es un 401.
# La URL sale del registro del servicio; sin él (p. ej. `opencode serve`), del puerto configurado.
state_file="${XDG_STATE_HOME:-$HOME/.local/state}/opencode/service.json"
url="$(jq -r '.url // empty' "$state_file" 2>/dev/null)"
url="${url:-http://127.0.0.1:${OPENCODE_PORT:-4096}}"
code="$(curl -s -m 8 --noproxy '*' -o /dev/null -w '%{http_code}' "${url%/}/api/info")"
case "$code" in
  200|401) exit 0 ;;
esac
echo "HTTP $code en ${url%/}/api/info" >&2
exit 1
