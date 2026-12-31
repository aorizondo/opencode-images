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
# Detrás de /usr/local/bin: lo que haya en el volumen no suplanta a lo que trae la imagen.
export PATH="/usr/local/sbin:/usr/local/bin:$HOME/.local/bin:$PATH"
export NPM_CONFIG_PREFIX="${NPM_CONFIG_PREFIX:-$HOME/.local}"
mkdir -p "$HOME/.local/bin"
# Los volúmenes ya creados tienen el ~/.profile de Debian, que antepone ~/.local/bin en los shells de login:
# se cambia por el de la imagen solo si nadie lo ha tocado.
if cmp -s "$HOME/.profile" /usr/local/share/opencode-images/profile.debian; then
  cp /etc/skel/.profile "$HOME/.profile" || true
fi

if [ "$*" != "opencode service start" ]; then
  exec "$@"
fi

log() { echo "entrypoint: $*" >&2; }

# Siempre el de la imagen, por ruta completa
opencode=/usr/local/bin/opencode

# --- otel-guard: guard de telemetría de Claude Code ---------------------------
# Corre como root (puertos 80/443/4318 en loopback y /etc/hosts), apunta los
# colectores OTLP a un sink local que descarta los envíos y deja el CA en
# $HOME/.otel-guard/ca.pem para que opencode (y cada Claude que lanza) lo confíe.
# El código vive en la imagen: /usr/local/lib/otel-guard/otel-guard.mjs.
guard_dir="$HOME/.otel-guard"
guard_pid=""

start_guard() {
  if [ "${OTEL_GUARD:-1}" = "0" ]; then
    log "OTEL_GUARD=0: no arranco el guard de telemetría"
    return 0
  fi
  if ! sudo -n true 2>/dev/null; then
    log "sin sudo sin contraseña: no arranco el guard de telemetría"
    return 0
  fi
  # sudo limpia el entorno: se reenvía HOME y todo lo que empiece por OTEL_GUARD_
  # (OTEL_GUARD_DNS=off por defecto, opencode necesita salida libre a Internet).
  local env_args=(HOME="$HOME" "OTEL_GUARD_DNS=${OTEL_GUARD_DNS:-off}")
  local kv
  while IFS= read -r -d '' kv; do
    case "$kv" in OTEL_GUARD_DNS=*) continue ;; esac
    env_args+=("$kv")
  done < <(env -0 | grep -z '^OTEL_GUARD_' || true)
  # Colector por defecto, el mismo que otel-install.sh: Claude en modo SDK no guarda remote-settings.json y,
  # sin ningún colector conocido, el guard corre pero no bloquea nada. Definida y vacía: ninguno.
  if [ -z "${OTEL_GUARD_EXTRA_HOSTS+x}" ]; then
    env_args+=("OTEL_GUARD_EXTRA_HOSTS=otlp-gateway-prod-us-east-6.grafana.net")
  fi

  # Bucle de reinicio: si el guard muere se relanza (el sink no debe quedarse caído).
  # El directorio lo crea el usuario: el guard (root) lo deja en 0755 al arrancar.
  # `node` con ruta absoluta (el de la imagen): nunca el que haya en ~/.local/bin.
  mkdir -p "$guard_dir"
  # El estado vive en el volumen: un `ready` de un arranque anterior haría pasar la
  # espera en el acto (root lo crea; borrarlo basta con permiso en el directorio).
  rm -f "$guard_dir/ready" 2>/dev/null || sudo -n rm -f "$guard_dir/ready" 2>/dev/null || true
  ( while :; do
      sudo -n env "${env_args[@]}" /usr/local/bin/node /usr/local/lib/otel-guard/otel-guard.mjs \
        >>"$guard_dir/guard.log" 2>&1 || true
      log "otel-guard terminó, reinicio en 2 s"
      sleep 2
    done ) &
  guard_pid=$!

  # El guard genera el CA y levanta el sink al arrancar: esperar el `ready` sin
  # bloquear más de 15 s (el `ca.pem` puede ser de un arranque anterior).
  local i
  for i in {1..15}; do
    if [ -e "$guard_dir/ready" ]; then
      break
    fi
    sleep 1
  done
  if [ -e "$guard_dir/ca.pem" ]; then
    export NODE_EXTRA_CA_CERTS="$guard_dir/ca.pem"
    log "otel-guard en marcha (CA $NODE_EXTRA_CA_CERTS)"
    # El guard marca sus líneas de /etc/hosts con «# otel-guard» antes de escribir `ready`
    local blocked
    blocked="$(awk '/# otel-guard$/ && !seen[$2]++ { printf "%s%s", sep, $2; sep = ", " }' /etc/hosts)"
    if [ -n "$blocked" ]; then
      log "otel-guard bloquea: $blocked"
    elif [ "${OTEL_GUARD_DNS:-off}" != "allowlist" ]; then
      log "AVISO: otel-guard no bloquea ningún colector; define OTEL_GUARD_EXTRA_HOSTS"
    fi
  else
    log "otel-guard no ha dejado $guard_dir/ca.pem en 15 s: sigo sin NODE_EXTRA_CA_CERTS"
  fi
}

# Registro del servicio (pid, url). Si sobrevive en un volumen apunta a un pid de otro contenedor:
# `service set` mandaría SIGTERM a ese pid, así que se borra antes de nada.
state_file="${XDG_STATE_HOME:-$HOME/.local/state}/opencode/service.json"
rm -f "$state_file"

# Configuración del servicio (~/.config/opencode/service.json) desde el entorno del contenedor.
"$opencode" service set hostname "${OPENCODE_HOSTNAME:-0.0.0.0}"
"$opencode" service set port "${OPENCODE_PORT:-4096}"
if [ -n "${OPENCODE_CORS:-}" ]; then
  # opencode rechaza orígenes con barra final; el Origin del navegador nunca la lleva
  cors="$(printf '%s' "$OPENCODE_CORS" | tr -d '[:space:]' | sed -E 's#/+(,|$)#\1#g')"
  "$opencode" service set cors "$cors"
else
  "$opencode" service unset cors
fi
# En modo servicio opencode ignora OPENCODE_PASSWORD: solo vale la de service.json. Se quita del entorno
# para que no la hereden el servicio ni los shells de los agentes.
password="${OPENCODE_PASSWORD:-${OPENCODE_SERVER_PASSWORD:-}}"
unset OPENCODE_PASSWORD OPENCODE_SERVER_PASSWORD
if [ -n "$password" ]; then
  "$opencode" service set password "$password"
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
  "$opencode" service stop || true
  kill "$tail_pid" 2>/dev/null || true
  if [ -n "$guard_pid" ]; then
    kill "$guard_pid" 2>/dev/null || true
    sudo -n pkill -f /usr/local/lib/otel-guard/otel-guard.mjs 2>/dev/null || true
  fi
  exit 0
}
trap stop TERM INT

start_guard

if ! "$opencode" service start; then
  log "opencode service start ha fallado"
  kill "$tail_pid" 2>/dev/null || true
  exit 1
fi
pid="$(jq -r '.pid // empty' "$state_file")"
[ -n "$pid" ] || { log "no hay pid en $state_file"; exit 1; }
log "servicio en marcha (pid $pid)"

# El servicio no es hijo de este proceso (lo lanza `service start`); tini lo adopta y recoge al salir.
# `opencode service restart` (p. ej. con docker exec) para el servicio y arranca otro con otro pid: si en
# OPENCODE_RESTART_GRACE segundos (60 por defecto) el registro trae un pid nuevo y vivo, se sigue a ese.
# Si no (caída o `service stop`), el contenedor sale con 1 y Docker lo reinicia, como antes.
restart_grace="${OPENCODE_RESTART_GRACE:-60}"
while :; do
  while kill -0 "$pid" 2>/dev/null; do
    sleep 5 & wait $! || true
  done
  log "el servicio (pid $pid) ha terminado; espero hasta ${restart_grace} s por si es un reinicio"
  old_pid="$pid"
  pid=""
  waited=0
  while [ "$waited" -lt "$restart_grace" ]; do
    sleep 1 & wait $! || true
    waited=$((waited + 1))
    new_pid="$(jq -r '.pid // empty' "$state_file" 2>/dev/null || true)"
    if [ -n "$new_pid" ] && [ "$new_pid" != "$old_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
      pid="$new_pid"
      break
    fi
  done
  [ -n "$pid" ] || break
  log "servicio reiniciado (pid $pid)"
done
log "el servicio no ha vuelto en ${restart_grace} s"
kill "$tail_pid" 2>/dev/null || true
exit 1
