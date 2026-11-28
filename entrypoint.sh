#!/usr/bin/env bash
# Prepara HOME y volúmenes para el usuario actual y lanza el comando.
set -euo pipefail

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

exec "$@"
