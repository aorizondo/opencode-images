#!/usr/bin/env bash
# Prepara HOME y volúmenes para el usuario actual y lanza el comando.
# Con `opencode service start` configura el servicio desde el entorno, lo arranca y vuelca su log a stdout.
set -euo pipefail

# Si arrancamos como PID 1 sin tini (p. ej. un Command de Easypanel que sustituye al ENTRYPOINT), relanzar bajo tini.
if [ "$$" = "1" ] && [ -x /usr/bin/tini ]; then
  exec /usr/bin/tini -- "$0" "$@"
fi

uid="$(id -u)"; gid="$(id -g)"

# Directorios que deben ser del usuario (volúmenes recién creados por Docker/Easypanel llegan como root).
# Se corrige solo si la raíz del directorio no es del usuario; FIX_PERMS=0 lo desactiva.
dirs=("$HOME" "${XDG_CONFIG_HOME:-}" "${XDG_DATA_HOME:-}" "${XDG_STATE_HOME:-}" "${XDG_CACHE_HOME:-}" "$PWD")
if [ "${FIX_PERMS:-1}" = "1" ] && [ "$uid" != "0" ]; then
  for d in "${dirs[@]}" ${FIX_PERMS_EXTRA:-}; do
    [ -n "$d" ] || continue
    sudo mkdir -p "$d"
    if [ "$(stat -c %u "$d")" != "$uid" ]; then
      echo "entrypoint: chown -R ${uid}:${gid} $d" >&2
      sudo chown -R "${uid}:${gid}" "$d"
    fi
  done
fi

# Binarios y paquetes npm instalados por el usuario viven en $HOME/.local (persisten si HOME es un volumen).
export PATH="$HOME/.local/bin:$PATH"
export NPM_CONFIG_PREFIX="${NPM_CONFIG_PREFIX:-$HOME/.local}"
mkdir -p "$HOME/.local/bin"

if [ "$*" != "opencode service start" ]; then
  exec "$@"
fi

log() { echo "entrypoint: $*" >&2; }

# Registro del servicio (pid, url). Si sobrevive en un volumen apunta a un pid de otro contenedor:
# `service set` mandaría SIGTERM a ese pid, así que se borra antes de nada.
state_file="${XDG_STATE_HOME:-$HOME/.local/state}/opencode/service.json"
rm -f "$state_file"

# Configuración del servicio (~/.config/opencode/service.json) desde el entorno del contenedor.
opencode service set hostname "${OPENCODE_HOSTNAME:-0.0.0.0}"
opencode service set port "${OPENCODE_PORT:-4096}"
if [ -n "${OPENCODE_CORS:-}" ]; then
  # opencode rechaza orígenes con barra final; el Origin del navegador nunca la lleva
  cors="$(printf '%s' "$OPENCODE_CORS" | tr -d '[:space:]' | sed -E 's#/+(,|$)#\1#g')"
  opencode service set cors "$cors"
else
  opencode service unset cors
fi
# En modo servicio opencode ignora OPENCODE_PASSWORD: solo vale la de service.json
password="${OPENCODE_PASSWORD:-${OPENCODE_SERVER_PASSWORD:-}}"
if [ -n "$password" ]; then
  opencode service set password "$password"
else
  log "sin OPENCODE_PASSWORD: el servicio genera una y la guarda; verla con 'opencode service get password'"
fi
unset password

# Los logs del servicio van a fichero (su stdout es /dev/null y su stderr muere con `service start`):
# PID 1 los sigue con tail. OPENCODE_PRINT_LOGS haría escribir al servicio en un stderr ya cerrado.
unset OPENCODE_PRINT_LOGS
log_file="${XDG_DATA_HOME:-$HOME/.local/share}/opencode/log/opencode.log"
mkdir -p "$(dirname "$log_file")"
touch "$log_file"
tail -n 0 -F "$log_file" &
tail_pid=$!

stop() {
  log "parando el servicio"
  opencode service stop || true
  kill "$tail_pid" 2>/dev/null || true
  exit 0
}
trap stop TERM INT

if ! opencode service start; then
  log "opencode service start ha fallado"
  kill "$tail_pid" 2>/dev/null || true
  exit 1
fi
pid="$(jq -r '.pid // empty' "$state_file")"
[ -n "$pid" ] || { log "no hay pid en $state_file"; exit 1; }
log "servicio en marcha (pid $pid)"

# El servicio no es hijo de este proceso (lo lanza `service start`); tini lo adopta y recoge al salir.
while kill -0 "$pid" 2>/dev/null; do
  sleep 5 & wait $! || true
done
log "el servicio (pid $pid) ha terminado"
kill "$tail_pid" 2>/dev/null || true
exit 1
