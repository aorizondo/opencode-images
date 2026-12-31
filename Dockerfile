# OpenCode V2 sobre Debian slim, usuario no root "agent" con sudo sin contraseña.
# Sin @opencode/browse: no hay navegador en la imagen; los agentes usan un MCP remoto.
FROM debian:trixie-slim

# Sin valor por defecto: una versión olvidada aquí acabaría publicada
ARG OPENCODE_VERSION
ARG NODE_VERSION=24.22.3
ARG USERNAME=agent
ARG USER_UID=1000
ARG USER_GID=1000

LABEL org.opencontainers.image.source="https://github.com/aorizondo/opencode-images" \
      org.opencontainers.image.description="OpenCode V2 on Debian trixie-slim (non-root user with sudo)" \
      org.opencontainers.image.licenses="MIT"

RUN [ -n "${OPENCODE_VERSION}" ] || { echo "ERROR: falta OPENCODE_VERSION; usa --build-arg OPENCODE_VERSION=<x.y.z>" >&2; exit 1; }

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils findutils grep sed gawk diffutils less procps util-linux tzdata sudo tini \
      git git-lfs openssh-client gh curl ca-certificates openssl jq xz-utils unzip zip file \
      python3 python3-pip python3-venv build-essential pkg-config sqlite3 \
      ripgrep fd-find ffmpeg poppler-utils \
    && rm -rf /var/lib/apt/lists/* \
    && ln -sf "$(command -v fdfind)" /usr/local/bin/fd

# Node.js (glibc, oficial)
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1 \
    && node --version && npm --version

# OpenCode V2 (paquete oficial de npm, versión fijada), variante baseline: no necesita AVX2 (sí SSE4.2 y POPCNT).
# El instalador oficial no deja elegirla: mira /proc/cpuinfo de la máquina que construye, no de la que ejecuta.
# `npm pack` comprueba la integridad del paquete. /usr/local/bin/opencode es un envoltorio, ver opencode-wrapper.sh.
COPY --chmod=0755 opencode-wrapper.sh /usr/local/bin/opencode
RUN mkdir -p /tmp/opencode /usr/local/lib/opencode && cd /tmp/opencode \
    && npm pack --silent "@opencode/cli-linux-x64-baseline@${OPENCODE_VERSION#v}" \
    && tar -xzf opencode-cli-linux-x64-baseline-*.tgz --no-same-owner --strip-components=2 \
         -C /usr/local/lib/opencode package/bin/opencode \
    && chmod 0755 /usr/local/lib/opencode/opencode \
    && rm -rf /tmp/opencode /root/.npm \
    && opencode --version

# El ~/.profile de Debian antepone ~/.local/bin al PATH: que vaya detrás, como en el resto de la imagen.
# Se guarda el original para que el entrypoint reconozca el de los volúmenes ya creados.
RUN install -D -m 0644 /etc/skel/.profile /usr/local/share/opencode-images/profile.debian \
    && sed -i 's#PATH="\$HOME/\.local/bin:\$PATH"#PATH="$PATH:$HOME/.local/bin"#' /etc/skel/.profile \
    && ! cmp -s /etc/skel/.profile /usr/local/share/opencode-images/profile.debian

# Usuario no root "agent" con sudo sin contraseña (HOME /home/agent)
RUN groupadd --gid "${USER_GID}" "${USERNAME}" \
    && useradd --uid "${USER_UID}" --gid "${USER_GID}" --create-home --home-dir /home/agent --shell /bin/bash "${USERNAME}" \
    && echo "${USERNAME} ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/${USERNAME}" \
    && chmod 0440 "/etc/sudoers.d/${USERNAME}" \
    && mkdir -p /workspace && chown "${USER_UID}:${USER_GID}" /workspace

COPY --chmod=0755 entrypoint.sh healthcheck.sh /usr/local/bin/
# Guard de telemetría de Claude Code (copia vendorizada de acp-openai-gateway; lo
# arranca el entrypoint como root, con el node de la imagen, antes del servicio)
# Se copia el directorio entero: con un fichero suelto, BuildKit aplicaba el --chmod también al
# directorio padre que crea (0644, sin x) y el usuario no podía entrar en él.
COPY --chmod=0755 otel-guard/ /usr/local/lib/otel-guard/
# Shells de login (bash -l, docker exec … bash -l) reinician PATH desde /etc/profile: recuperar ~/.local/bin.
# Siempre detrás de /usr/local/bin: un opencode (o node) en el volumen no debe suplantar al de la imagen.
RUN printf '%s\n' 'export PATH="/usr/local/sbin:/usr/local/bin:$HOME/.local/bin:$PATH"' \
      > /etc/profile.d/10-local-bin.sh

ENV SHELL=/bin/bash \
    HOME=/home/agent \
    PATH=/usr/local/sbin:/usr/local/bin:/home/agent/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    OPENCODE_HOSTNAME=0.0.0.0 \
    OPENCODE_PORT=4096

USER ${USERNAME}
WORKDIR /workspace
EXPOSE 4096
VOLUME ["/home/agent", "/workspace"]

# Primer arranque: chown de volúmenes, hasta 15 s del guard y hasta 120 s de `opencode service start`.
# Con 3 fallos cada 30 s, un `opencode service restart` no llega a marcarlo como enfermo.
HEALTHCHECK --interval=30s --timeout=10s --start-period=180s --start-interval=3s --retries=3 \
  CMD ["/usr/local/bin/healthcheck.sh"]

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
# El entrypoint configura el servicio (service.json) desde OPENCODE_HOSTNAME/PORT/CORS/PASSWORD,
# lo arranca y vuelca su log a stdout
CMD ["opencode", "service", "start"]
