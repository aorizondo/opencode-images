# opencode-images

Imagen Docker de [OpenCode](https://opencode.ai) V2 lista para Easypanel o Docker:

- **OpenCode V2** reciente (instalador oficial, versión fijada por etiqueta).
- **browse** de opencode.ai (`@opencode/browse`, comandos `browse` / `opencode-browser`).
- **Debian trixie-slim**, Node.js 24, git, gh, ripgrep, fd, python3, build-essential, ffmpeg, poppler, sqlite3…
- Usuario **no root `opencode`** (uid/gid 1000) con **sudo sin contraseña**.
- `EXPOSE 4096`; arranca el servicio de OpenCode (`opencode service start`) en `0.0.0.0:4096`, configurado desde variables de entorno, y vuelca su log a stdout.

```
ghcr.io/aorizondo/opencode-images:latest
ghcr.io/aorizondo/opencode-images:<opencode>            # p. ej. 2.4.2
ghcr.io/aorizondo/opencode-images:<opencode>-browse<v>  # p. ej. 2.4.2-browse0.1.5 (fijar esta en producción)
```

GitHub Actions revisa a diario si hay nueva versión de OpenCode o de browse y publica la imagen. También se lanza a mano (*Actions → build → Run workflow*).

## Qué sobrevive a un redeploy

Un redeploy (o una nueva imagen) **recrea el contenedor**: solo persiste lo que está en un volumen.

| Ruta | ¿Persiste? | Contenido |
| --- | --- | --- |
| `/home/opencode` (`$HOME`) | **Sí, si es volumen** (recomendado) | config `~/.config/opencode`, BD y sesiones `~/.local/share/opencode`, caché, `~/.ssh`, `~/.gitconfig`, credenciales de gh, binarios propios en `~/.local/bin`, paquetes `npm i -g` (prefijo `~/.local`), Claude Code, `pip install --user` |
| `/workspace` | **Sí, si es volumen** (recomendado) | proyectos y repos |
| Rutas `XDG_*` / `OPENCODE_*` que apunten a un volumen | Sí | si mueves config/BD fuera de `$HOME` |
| `/usr/local/bin/opencode` | **No** (viene de la imagen) | se actualiza cambiando la etiqueta de imagen; `opencode upgrade` se pierde al redeploy |
| `/usr/local/lib/node_modules` (browse) | **No** | ídem: actualizar con la imagen |
| `apt install`, `/etc`, `/usr`, `/opt`, `/tmp`, `/root` | **No** | si necesitas paquetes de sistema fijos, añádelos al `Dockerfile` |

Regla práctica: **lo del sistema viene de la imagen; lo del usuario va en `$HOME` y `/workspace`.**

## Docker

```bash
docker run -d --name opencode -p 4096:4096 \
  -v opencode-home:/home/opencode -v opencode-ws:/workspace \
  -e OPENCODE_PASSWORD=cambia-esto \
  ghcr.io/aorizondo/opencode-images:latest
```

## Easypanel

1. Servicio App → *Source*: **Docker Image** `ghcr.io/aorizondo/opencode-images:<etiqueta>`.
2. *Mounts* → **Volume**: `home` → `/home/opencode` y `workspace` → `/workspace`.
3. *Domains* → puerto **4096**.
4. `docker exec` no pasa por el entrypoint: para ver `~/.local/bin` usa `docker exec -it <c> bash -l`.
5. *Deploy → Command*: **vacío**. Todo se ajusta con variables de entorno (ver abajo); no hace falta `tini` ni flags. Si aun así lo personalizas, ten en cuenta que en Easypanel el *Command* sustituye al `ENTRYPOINT`: empieza por `/usr/local/bin/entrypoint.sh` (él mismo se relanza bajo `tini`).
6. *Environment*: como mínimo `OPENCODE_PASSWORD` (usuario fijo `opencode`).
7. Actualizar = cambiar la etiqueta y *Deploy*. Los volúmenes se conservan.

La interfaz web la sirve el propio servicio en el mismo dominio: **no necesita CORS**. `OPENCODE_CORS` solo hace falta si otra web (otro origen) llama a la API.

## Entrypoint

`/usr/local/bin/entrypoint.sh`:

- Si `$HOME`, los `XDG_*_HOME` o el directorio de trabajo no son del usuario (volúmenes nuevos llegan como root), hace `sudo chown -R` una sola vez. `FIX_PERMS=0` lo desactiva; `FIX_PERMS_EXTRA="/ruta1 /ruta2"` añade más.
- Pone `~/.local/bin` delante en el `PATH` y `NPM_CONFIG_PREFIX=~/.local`, para que lo instalado por el usuario persista.
- Si es PID 1 sin `tini`, se relanza bajo `tini`.
- Con el comando por defecto `opencode service start`:
  1. Borra el registro del servicio (`$XDG_STATE_HOME/opencode/service.json`) que haya quedado de otro contenedor.
  2. `opencode service set hostname|port|cors|password` desde `OPENCODE_HOSTNAME`, `OPENCODE_PORT`, `OPENCODE_CORS` y `OPENCODE_PASSWORD` → `~/.config/opencode/service.json` (0600). El servicio **no** lee `OPENCODE_PASSWORD`: solo la de `service.json`.
  3. `opencode service start` (lanza `opencode serve --service` en segundo plano, que hereda el entorno del contenedor y hace `cd $HOME`).
  4. Sigue `~/.local/share/opencode/log/opencode.log` con `tail -F` hacia stdout mientras viva el servicio; si muere, el contenedor sale con 1. Al parar el contenedor ejecuta `opencode service stop`.
- Cualquier otro comando se ejecuta tal cual.

Dentro del contenedor: `opencode service status`, `opencode service get`, `opencode service get password`.

## Variables útiles

| Variable | Por defecto | Uso |
| --- | --- | --- |
| `OPENCODE_PASSWORD` | — | contraseña de la API/web (Basic auth, usuario `opencode`); sin ella el servicio genera una y la guarda (`opencode service get password`) |
| `OPENCODE_HOSTNAME` | `0.0.0.0` | `service set hostname` |
| `OPENCODE_PORT` | `4096` | `service set port` |
| `OPENCODE_CORS` | — | `service set cors`: orígenes extra separados por comas (la barra final se quita) |
| `OPENCODE_LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARN`, `ERROR` |
| `HOME` | `/home/opencode` | puede apuntar a otro volumen |
| `OPENCODE_BROWSER_AUTO_UPDATE` | `off` | browse no se autoactualiza (se actualiza con la imagen) |
| `FIX_PERMS` | `1` | corregir dueño de volúmenes al arrancar |

## Construir otra versión

```bash
gh workflow run build -f force=true
```

O cambia los `ARG` del `Dockerfile` (`OPENCODE_VERSION`, `BROWSE_VERSION`, `NODE_VERSION`); el workflow resuelve las últimas versiones al construir.
