# OpenCode V2 sobre Debian slim, usuario no root "agent" con sudo sin contraseña.
# Sin @opencode/browse: no hay navegador en la imagen; los agentes usan un MCP remoto.
FROM debian:trixie-slim

ARG OPENCODE_VERSION=2.4.2
ARG NODE_VERSION=24.22.3
ARG USERNAME=agent
ARG USER_UID=1000
ARG USER_GID=1000

LABEL org.opencontainers.image.source="https://github.com/aorizondo/opencode-images" \
      org.opencontainers.image.description="OpenCode V2 on Debian trixie-slim (non-root user with sudo)" \
      org.opencontainers.image.licenses="MIT"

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

# OpenCode V2 (instalador oficial, versión fijada)
RUN curl -fsSL https://opencode.ai/v2/install -o /tmp/opencode-install.sh \
    && bash /tmp/opencode-install.sh --no-modify-path --version "${OPENCODE_VERSION}" \
    && mv /root/.opencode/bin/opencode /usr/local/bin/opencode \
    && rm -rf /root/.opencode /tmp/opencode-install.sh /root/.npm \
    && opencode --version

# Usuario no root "agent" con sudo sin contraseña (HOME /home/agent)
RUN groupadd --gid "${USER_GID}" "${USERNAME}" \
    && useradd --uid "${USER_UID}" --gid "${USER_GID}" --create-home --home-dir /home/agent --shell /bin/bash "${USERNAME}" \
    && echo "${USERNAME} ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/${USERNAME}" \
    && chmod 0440 "/etc/sudoers.d/${USERNAME}" \
    && mkdir -p /workspace && chown "${USER_UID}:${USER_GID}" /workspace

COPY --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh
# Guard de telemetría de Claude Code (copia vendorizada de acp-openai-gateway; lo
# arranca el entrypoint como root, con el node de la imagen, antes del servicio)
# Se copia el directorio entero: con un fichero suelto, BuildKit aplicaba el --chmod también al
# directorio padre que crea (0644, sin x) y el usuario no podía entrar en él.
COPY --chmod=0755 otel-guard/ /usr/local/lib/otel-guard/
# Shells de login (bash -l, docker exec … bash -l) reinician PATH desde /etc/profile: recuperar ~/.local/bin
RUN printf '%s\n' 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac' \
      'case ":$PATH:" in *":/usr/local/sbin:"*) ;; *) PATH="/usr/local/sbin:$PATH" ;; esac' 'export PATH' \
      > /etc/profile.d/10-local-bin.sh

ENV SHELL=/bin/bash \
    HOME=/home/agent \
    PATH=/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    OPENCODE_HOSTNAME=0.0.0.0 \
    OPENCODE_PORT=4096

USER ${USERNAME}
WORKDIR /workspace
EXPOSE 4096
VOLUME ["/home/agent", "/workspace"]

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
# El entrypoint configura el servicio (service.json) desde OPENCODE_HOSTNAME/PORT/CORS/PASSWORD,
# lo arranca y vuelca su log a stdout
CMD ["opencode", "service", "start"]
