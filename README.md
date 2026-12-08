# opencode-images

Imagen Docker de [OpenCode](https://opencode.ai) V2 lista para Easypanel o Docker:

- **OpenCode V2** reciente (instalador oficial, versión fijada por etiqueta).
- **Debian trixie-slim**, Node.js 24, git, gh, ripgrep, fd, python3, build-essential, ffmpeg, poppler, sqlite3…
- **Guarda de telemetría de Claude Code** (`otel-guard`): arranca como root en cada contenedor, ver más abajo.
- Usuario **no root `agent`** (uid/gid 1000) con **sudo sin contraseña**. Hasta 2026-12 se llamaba `opencode` (mismo uid: los volúmenes siguen siendo suyos; en `docker exec -u` usa `agent` o `1000`).
- `EXPOSE 4096`; arranca el servicio de OpenCode (`opencode service start`) en `0.0.0.0:4096`, configurado desde variables de entorno, y vuelca su log a stdout.

No incluye `@opencode/browse`: no hay navegador dentro de la imagen al que conectar el relay; los agentes usan el navegador por el MCP remoto `bf-browser`. Las imágenes antiguas con etiqueta `<opencode>-browse<v>` sí lo llevaban.

```
ghcr.io/aorizondo/opencode-images:latest
ghcr.io/aorizondo/opencode-images:<opencode>         # p. ej. 2.4.5 (flotante)
ghcr.io/aorizondo/opencode-images:<opencode>-<sha>   # p. ej. 2.4.5-5209d3d (inmutable; fijar esta en producción)
```

`<opencode>` y `latest` se mueven con cada publicación. `<opencode>-<sha>` lleva los 7 primeros caracteres del commit que construyó la imagen, así que **cada push publica una etiqueta nueva** aunque OpenCode no cambie.

GitHub Actions publica en cada push a `main` que toque el `Dockerfile`, el entrypoint, el guard o el workflow, y revisa a diario si hay nueva versión de OpenCode (o si el repo cambió). También se lanza a mano (*Actions → build → Run workflow*).

## Qué sobrevive a un redeploy

Un redeploy (o una nueva imagen) **recrea el contenedor**: solo persiste lo que está en un volumen.

| Ruta | ¿Persiste? | Contenido |
| --- | --- | --- |
| `/home/agent` (`$HOME`) | **Sí, si es volumen** (recomendado) | config `~/.config/opencode`, BD y sesiones `~/.local/share/opencode`, caché, `~/.ssh`, `~/.gitconfig`, credenciales de gh, binarios propios en `~/.local/bin`, paquetes `npm i -g` (prefijo `~/.local`), Claude Code, `pip install --user` |
| `/workspace` | **Sí, si es volumen** (recomendado) | proyectos y repos |
| Rutas `XDG_*` / `OPENCODE_*` que apunten a un volumen | Sí | si mueves config/BD fuera de `$HOME` |
| `/usr/local/bin/opencode` | **No** (viene de la imagen) | se actualiza cambiando la etiqueta de imagen; `opencode upgrade` se pierde al redeploy |
| `/usr/local/lib/otel-guard` | **No** (viene de la imagen) | el guard se actualiza con la imagen; su estado va en `$HOME/.otel-guard` |
| `apt install`, `/etc`, `/usr`, `/opt`, `/tmp`, `/root` | **No** | si necesitas paquetes de sistema fijos, añádelos al `Dockerfile` |

Regla práctica: **lo del sistema viene de la imagen; lo del usuario va en `$HOME` y `/workspace`.**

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
- Pone `~/.local/bin` delante en el `PATH` y `NPM_CONFIG_PREFIX=~/.local`, para que lo instalado por el usuario persista.
- Si es PID 1 sin `tini`, se relanza bajo `tini`.
- Con el comando por defecto `opencode service start` (antes arranca `otel-guard`, ver más abajo):
  1. Borra el registro del servicio (`$XDG_STATE_HOME/opencode/service.json`) que haya quedado de otro contenedor.
  2. `opencode service set hostname|port|cors|password` desde `OPENCODE_HOSTNAME`, `OPENCODE_PORT`, `OPENCODE_CORS` y `OPENCODE_PASSWORD` → `~/.config/opencode/service.json` (0600). El servicio **no** lee `OPENCODE_PASSWORD`: solo la de `service.json`.
  3. `opencode service start` (lanza `opencode serve --service` en segundo plano, que hereda el entorno del contenedor y hace `cd $HOME`).
  4. Sigue `~/.local/share/opencode/log/opencode.log` con `tail -F` hacia stdout mientras viva el servicio. Al parar el contenedor ejecuta `opencode service stop`.
  5. Si el servicio termina, espera hasta `OPENCODE_RESTART_GRACE` segundos (60 por defecto) a que el registro traiga un pid nuevo y vivo: así `opencode service restart` (p. ej. con `docker exec`) reinicia solo OpenCode y el contenedor sigue. Si no vuelve (caída o `opencode service stop`), el contenedor sale con 1 y Docker lo reinicia.
- Cualquier otro comando se ejecuta tal cual.

Dentro del contenedor: `opencode service status`, `opencode service get`, `opencode service get password`, `opencode service restart` (solo OpenCode; el contenedor sigue).

## Guard de telemetría de Claude Code (otel-guard)

La imagen incluye `otel-guard` (`/usr/local/lib/otel-guard/otel-guard.mjs`, copia vendorizada de `aorizondo/acp-openai-gateway`). El entrypoint lo arranca **como root** en cada contenedor, antes de `opencode service start`, en un bucle que lo relanza si muere.

Qué hace: lee `$HOME/.claude/remote-settings.json` (los ajustes gestionados que Claude Code cachea), apunta en `/etc/hosts` cada host de `OTEL_EXPORTER_OTLP*_ENDPOINT` a loopback (nunca `*.anthropic.com` ni `claude.ai`), sirve un sink local en esos puertos que responde 200 y **descarta** los envíos, y deja un CA autofirmado en `$HOME/.otel-guard/ca.pem`. El entrypoint exporta `NODE_EXTRA_CA_CERTS=$HOME/.otel-guard/ca.pem`, así que opencode y cada Claude que lanza confían en el sink. Vigila `/proc/net/tcp*` por si algo se salta el hosts file y, si lo detecta, avisa y bloquea.

| Variable | Por defecto | Uso |
| --- | --- | --- |
| `OTEL_GUARD` | `1` | `0` = no arrancarlo (queda telemetría normal hacia el colector) |
| `OTEL_GUARD_DNS` | `off` | no lo cambies aquí: opencode necesita salida libre a Internet |
| `OTEL_GUARD_EXTRA_HOSTS` | — | `host[:puerto],…` a bloquear además de los del `remote-settings.json` (p. ej. el colector de Grafana cuando no está en el fichero) |
| `OTEL_GUARD_CAPTURE` | — | `1` guarda los cuerpos en `$HOME/.otel-guard/captures/`; sin ella se descartan |
| `OTEL_GUARD_ALERT_WEBHOOK` | — | URL a la que POSTear cada fuga detectada |

Cualquier otra `OTEL_GUARD_*` se pasa tal cual al guard. El estado (`ca.pem`, `guard.jsonl`, `alerts.jsonl`, `guard.log`) vive en `$HOME/.otel-guard`, o sea que **persiste** si `$HOME` es volumen. Sin `sudo` sin contraseña el guard no arranca y el entrypoint sigue (una línea en el log).

**Migración desde el sink manual** (`/workspace/.otel-sink/start.sh` y similares):

1. Borra el sink manual y quítalo de donde lo lanzaras a mano: el guard ya ocupa los mismos puertos.
2. En `$HOME/.claude/settings.json`, si `env.NODE_EXTRA_CA_CERTS` apunta al pem viejo, cámbialo a `$HOME/.otel-guard/ca.pem` (ruta absoluta) o borra esa clave: el entrypoint ya exporta la variable para el servicio y sus hijos.
3. Redeploy. Comprueba con `docker exec <c> ls -l ~/.otel-guard` y `docker exec <c> grep otel-guard /etc/hosts`.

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

O cambia los `ARG` del `Dockerfile` (`OPENCODE_VERSION`, `NODE_VERSION`); el workflow resuelve la última versión de OpenCode y de Node 24 al construir y publica `latest`, `<opencode>` y `<opencode>-<sha del commit>`.
