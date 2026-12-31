# opencode-images

Imagen Docker de [OpenCode](https://opencode.ai) V2 lista para Easypanel o Docker:

- **OpenCode V2** reciente (paquete oficial de npm, versión fijada por etiqueta), en su variante *baseline*: funciona en CPU sin AVX2 (necesita SSE4.2 y POPCNT).
- **Debian trixie-slim**, Node.js 24, git, gh, ripgrep, fd, python3, build-essential, ffmpeg, poppler, sqlite3…
- Usuario **no root `agent`** (uid/gid 1000) con **sudo sin contraseña**. Hasta 2026-12 se llamaba `opencode` (mismo uid: los volúmenes siguen siendo suyos; en `docker exec -u` usa `agent` o `1000`).
- `EXPOSE 4096`; arranca el servicio de OpenCode (`opencode service start`) en `0.0.0.0:4096`, configurado desde variables de entorno, y vuelca su log a stdout.

No incluye `@opencode/browse`: no hay navegador dentro de la imagen al que conectar el relay; los agentes usan el navegador por el MCP remoto `bf-browser`. Las imágenes antiguas con etiqueta `<opencode>-browse<v>` sí lo llevaban.

```
ghcr.io/aorizondo/opencode-images:latest
ghcr.io/aorizondo/opencode-images:<opencode>         # p. ej. 2.7.0 (flotante)
ghcr.io/aorizondo/opencode-images:<opencode>-<sha>   # p. ej. 2.7.0-1f74a67 (inmutable; fijar esta en producción)
ghcr.io/aorizondo/opencode-images:<opencode>-<sha>-<fecha>   # p. ej. 2.7.0-1f74a67-202701030352 (inmutable; reconstrucción del mismo commit)
```

`<opencode>` y `latest` se mueven con cada publicación. `<opencode>-<sha>` lleva los 7 primeros caracteres del commit que construyó la imagen, así que **cada push publica una etiqueta nueva** aunque OpenCode no cambie. Una etiqueta inmutable no se vuelve a escribir: si el mismo commit se reconstruye con la misma versión, la imagen nueva sale como `<opencode>-<sha>-<fecha>` (UTC, `AAAAMMDDhhmm`).

GitHub Actions publica en cada push a `main` que toque el `Dockerfile`, los scripts o el workflow, y revisa a diario si hay nueva versión de OpenCode (o si el repo cambió). Cada domingo reconstruye desde cero, sin caché y con la imagen base recién bajada, para recoger los parches de Debian y Node: si fijas una etiqueta inmutable, esos parches te llegan al cambiarla. También se lanza a mano (*Actions → build → Run workflow*).

La imagen se prueba en el runner antes de publicarse, y se sube exactamente la que ha pasado la prueba. Los pull requests construyen y prueban, sin publicar nada.

## Qué sobrevive a un redeploy

Un redeploy (o una nueva imagen) **recrea el contenedor**: solo persiste lo que está en un volumen.

| Ruta | ¿Persiste? | Contenido |
| --- | --- | --- |
| `/home/agent` (`$HOME`) | **Sí, si es volumen** (recomendado) | config `~/.config/opencode`, BD y sesiones `~/.local/share/opencode`, caché, `~/.ssh`, `~/.gitconfig`, credenciales de gh, binarios propios en `~/.local/bin`, paquetes `npm i -g` (prefijo `~/.local`), Claude Code, `pip install --user` |
| `/workspace` | **Sí, si es volumen** (recomendado) | proyectos y repos |
| Rutas `XDG_*` / `OPENCODE_*` que apunten a un volumen | Sí | si mueves config/BD fuera de `$HOME` |
| `/usr/local/bin/opencode` | **No** (viene de la imagen) | se actualiza cambiando la etiqueta de imagen, no con `opencode upgrade` (ver abajo) |
| `apt install`, `/etc`, `/usr`, `/opt`, `/tmp`, `/root` | **No** | si necesitas paquetes de sistema fijos, añádelos al `Dockerfile` |

Regla práctica: **lo del sistema viene de la imagen; lo del usuario va en `$HOME` y `/workspace`.**

**`opencode upgrade` no actualiza la imagen.** Sin `--method` termina con error, porque no reconoce cómo se instaló. Con `--method npm` o `--method curl` puede dejar otra copia en `~/.local/bin` o `~/.opencode/bin`, que **persiste** en el volumen pero no se usa: el servicio arranca siempre `/usr/local/bin/opencode`, y ese directorio va delante de `~/.local/bin` en el `PATH`. Si te quedó una de una imagen anterior, puedes borrarla.

## Docker

```bash
docker run -d --name opencode -p 4096:4096 \
  -v opencode-home:/home/agent -v opencode-ws:/workspace \
  -e OPENCODE_PASSWORD=cambia-esto \
  ghcr.io/aorizondo/opencode-images:latest
```

## Easypanel

1. Servicio App → *Source*: **Docker Image** `ghcr.io/aorizondo/opencode-images:<etiqueta>`.
2. *Mounts* → **Volume**: `home` → `/home/agent` y `workspace` → `/workspace`. Las imágenes anteriores usaban `/home/opencode`: al actualizar, cambia la ruta del montaje del volumen `home` (los datos son los mismos) o fija `HOME` a la ruta que ya montas.
3. *Domains* → puerto **4096**.
4. `docker exec` no pasa por el entrypoint: para ver `~/.local/bin` usa `docker exec -it <c> bash -l`.
5. *Deploy → Command*: **vacío**. Todo se ajusta con variables de entorno (ver abajo); no hace falta `tini` ni flags. Si aun así lo personalizas, ten en cuenta que en Easypanel el *Command* sustituye al `ENTRYPOINT`: empieza por `/usr/local/bin/entrypoint.sh` (él mismo se relanza bajo `tini`).
6. *Environment*: como mínimo `OPENCODE_PASSWORD` (el usuario de la API/web es siempre `opencode`, no el del sistema).
7. Actualizar = cambiar la etiqueta y *Deploy*. Los volúmenes se conservan. Con una etiqueta inmutable (`<opencode>-<sha>`) hay que poner la del build nuevo; `latest` y `<opencode>` se actualizan solas al redesplegar.

La interfaz web la sirve el propio servicio en el mismo dominio: **no necesita CORS**. `OPENCODE_CORS` solo hace falta si otra web (otro origen) llama a la API.

## Entrypoint

`/usr/local/bin/entrypoint.sh`:

- Si `$HOME`, los `XDG_*_HOME` o el directorio de trabajo no son del usuario (volúmenes nuevos llegan como root), hace `sudo chown -R` una sola vez. `FIX_PERMS=0` lo desactiva; `FIX_PERMS_EXTRA="/ruta1 /ruta2"` añade más.
- Añade `~/.local/bin` al `PATH`, detrás de `/usr/local/bin` y delante de `/usr/bin`, y pone `NPM_CONFIG_PREFIX=~/.local`, para que lo instalado por el usuario persista sin suplantar a `opencode`, `node` o `npm` de la imagen.
- Si `~/.profile` es el de Debian sin tocar (volúmenes de imágenes anteriores), lo cambia por el de la imagen: el original antepone `~/.local/bin` en los shells de login. Si lo has editado, no lo toca; revisa esa línea.
- Si es PID 1 sin `tini`, se relanza bajo `tini`.
- Con el comando por defecto `opencode service start`:
  1. Borra el registro del servicio (`$XDG_STATE_HOME/opencode/service.json`) que haya quedado de otro contenedor.
  2. `opencode service set hostname|port|cors|password` desde `OPENCODE_HOSTNAME`, `OPENCODE_PORT`, `OPENCODE_CORS` y `OPENCODE_PASSWORD` → `~/.config/opencode/service.json` (0600). El servicio **no** lee `OPENCODE_PASSWORD`: solo la de `service.json`. Por eso el entrypoint quita `OPENCODE_PASSWORD` y `OPENCODE_SERVER_PASSWORD` del entorno antes de arrancarlo (ver [Contraseña](#contraseña-y-shells-de-los-agentes)).
  3. `opencode service start` (lanza `opencode serve --service` en segundo plano, que hereda el entorno del contenedor, sin la contraseña, y hace `cd $HOME`).
  4. Sigue `~/.local/share/opencode/log/opencode.log` con `tail -F` hacia stdout mientras viva el servicio. Al parar el contenedor ejecuta `opencode service stop`.
  5. Si el servicio termina, espera hasta `OPENCODE_RESTART_GRACE` segundos (60 por defecto) a que el registro traiga un pid nuevo y vivo: así `opencode service restart` (p. ej. con `docker exec`) reinicia solo OpenCode y el contenedor sigue. Si no vuelve (caída o `opencode service stop`), el contenedor sale con 1 y Docker lo reinicia.
- Cualquier otro comando se ejecuta tal cual.

Dentro del contenedor: `opencode service status`, `opencode service get`, `opencode service get password`, `opencode service restart` (solo OpenCode; el contenedor sigue).

### Contraseña y shells de los agentes

Los shells que lanza el servicio no heredan `OPENCODE_PASSWORD` ni `OPENCODE_SERVER_PASSWORD`. Tampoco tras un `opencode service restart` desde `docker exec`, que sí ve las variables del contenedor: `/usr/local/bin/opencode` es un envoltorio que las quita, salvo con `opencode serve` y `--server`, que las usan. El binario real está en `/usr/local/lib/opencode/opencode`.

Esto evita que la contraseña acabe en la salida de un `env` o en un proceso hijo. **No** la esconde de un agente que la busque: corre con el mismo usuario y con sudo, así que puede leer `service.json`.

### Healthcheck

`HEALTHCHECK` pregunta a `/api/info` sin credenciales: `200` y `401` cuentan como sano. Da 180 s de margen al primer arranque. Si usas la imagen con un comando que no levanta el servidor, desactívalo con `--no-healthcheck`.

## Restos de otel-guard

Las imágenes anteriores arrancaban `otel-guard`; esta ya no lo lleva: su sitio es el servicio `acp-gateway`. Lo que dejó en el volumen y las variables `OTEL_GUARD*` no impiden arrancar, y el entrypoint no los toca. Para limpiarlo a mano:

1. En `~/.claude/settings.json`, borra `env.NODE_EXTRA_CA_CERTS` si apunta a `~/.otel-guard/ca.pem`.
2. Después, `sudo rm -rf ~/.otel-guard` (tiene ficheros de root) y quita del servicio las variables `OTEL_GUARD*`.

## Instalar opencode-apex

[`opencode-apex`](https://github.com/aorizondo/opencode-apex) no viene en la imagen y necesita **OpenCode 2.7.0 o posterior**. Añádelo a `plugins` en `~/.config/opencode/opencode.json` (dentro del volumen de `$HOME`, así que sobrevive a los redeploys):

```json
{
  "plugins": ["opencode-apex"]
}
```

O, con el contenedor en marcha, `docker exec <c> opencode plugin add opencode-apex`. OpenCode lo baja de npm con sus dependencias en la primera carga, que tarda unos segundos. Compruébalo con `docker exec <c> opencode plugin list` o escribiendo `/apex-tour` en una sesión.

## Variables útiles

| Variable | Por defecto | Uso |
| --- | --- | --- |
| `OPENCODE_PASSWORD` | — | contraseña de la API/web (Basic auth, usuario `opencode`); sin ella el servicio genera una y la guarda (`opencode service get password`) |
| `OPENCODE_HOSTNAME` | `0.0.0.0` | `service set hostname` |
| `OPENCODE_PORT` | `4096` | `service set port` |
| `OPENCODE_CORS` | — | `service set cors`: orígenes extra separados por comas (la barra final se quita) |
| `OPENCODE_LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARN`, `ERROR` |
| `HOME` | `/home/agent` | puede apuntar a otro volumen |
| `FIX_PERMS` | `1` | corregir dueño de volúmenes al arrancar |

## Construir otra versión

```bash
gh workflow run build -f force=true
```

`force` reconstruye desde cero, sin caché. El workflow resuelve la última versión de OpenCode y de Node 24 al construir y publica `latest`, `<opencode>` y la etiqueta inmutable. Para otra versión, construye la imagen tú; `OPENCODE_VERSION` es obligatoria:

```bash
docker build --build-arg OPENCODE_VERSION=2.7.0 -t opencode-images:2.7.0 .
```
