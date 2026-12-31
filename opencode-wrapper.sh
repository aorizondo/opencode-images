#!/bin/sh
# `opencode` de la imagen: lanza el binario real sin la contraseña en el entorno.
# `docker exec` hereda las variables del contenedor, y un `opencode service restart` (o cualquier comando
# que arranque el servicio) se las pasaría al servicio y este a los shells de los agentes. El servicio lee
# la contraseña de service.json, así que ahí no hace falta. Solo la usan `opencode serve` y `--server`.
keep=0
for arg in "$@"; do
  case "$arg" in
    serve|--server|--server=*) keep=1 ;;
    --) break ;;
  esac
done
[ "$keep" = "1" ] || unset OPENCODE_PASSWORD OPENCODE_SERVER_PASSWORD
exec /usr/local/lib/opencode/opencode "$@"
