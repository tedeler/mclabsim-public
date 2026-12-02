# syntax=docker/dockerfile:1
# ------------------------------------------------------------------------------------------------
# renode4mc-haw web console – one container with four layers:
#   Node.js/Express (entry point, upload, process management, WebSocket bridges, static SPA)
#   Renode 1.17.0 portable (headless, TM4C1294 models from sim/)
#   React frontend (built at build time, as static files in /app/public)
#   IDE: OpenVSCode Server + Cortex-Debug + clangd, arm-none-eabi-gcc, gdb-multiarch (docs/IDE.md);
#        the projects of the students live in the volume /data
#
# The build context is the repository root (sim/ is copied into the image as well):
#   docker build -f webconsole/Dockerfile -t renode4mc-webconsole \
#     --build-arg GIT_COMMIT=$(git rev-parse HEAD) --build-arg GIT_DATE=$(git log -1 --format=%cI) .
#   docker run --rm --init -p 127.0.0.1:3000:3000 -p 127.0.0.1:3333:3333 -p 127.0.0.1:3334:3334 \
#     -v renode4mc-data:/data renode4mc-webconsole
# ------------------------------------------------------------------------------------------------
ARG NODE_IMAGE=node:20-bookworm-slim

# ---------- Stage 1: build the React frontend --------------------------------------------------
FROM ${NODE_IMAGE} AS frontend
WORKDIR /build
COPY webconsole/frontend/package.json webconsole/frontend/package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY webconsole/frontend/ ./
# Git version for the About dialog (.git is not in the build context):
#   docker build --build-arg GIT_COMMIT=$(git rev-parse HEAD) --build-arg GIT_DATE=$(git log -1 --format=%cI) ...
ARG GIT_COMMIT=""
ARG GIT_BRANCH=""
ARG GIT_DATE=""
ARG GIT_VERSION=""
RUN GIT_COMMIT="$GIT_COMMIT" GIT_BRANCH="$GIT_BRANCH" GIT_DATE="$GIT_DATE" GIT_VERSION="$GIT_VERSION" npm run build

# ---------- Stage 2: backend dependencies (production only) ------------------------------------
FROM ${NODE_IMAGE} AS backend
WORKDIR /app
COPY webconsole/backend/package.json webconsole/backend/package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY webconsole/backend/ ./

# ---------- Stage 3: Renode (portable, same version as in docs/INSTALL_LINUX.md) --------------
FROM ${NODE_IMAGE} AS renode
ARG RENODE_VERSION=1.17.0
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
RUN case "${TARGETARCH:-amd64}" in \
      amd64) PKG=linux-portable ;; \
      arm64) PKG=linux-arm64-portable ;; \
      *) echo "Architecture ${TARGETARCH} is not supported by Renode" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/renode.tar.gz \
      "https://github.com/renode/renode/releases/download/v${RENODE_VERSION}/renode-${RENODE_VERSION}.${PKG}.tar.gz" \
 && mkdir -p /opt/renode \
 && tar xf /tmp/renode.tar.gz -C /opt/renode --strip-components=1 \
 && rm /tmp/renode.tar.gz

# ---------- Stage 3b: reference solutions for the "Reference solution" button ------------------
# tools/build-solutions.sh builds the reference solutions from solutions/ (only in the private
# repository). In the public copy for students there are no sources; then the ready-made ELFs from
# sim/solutions/ are used. The build context is
# only read via a bind mount: the sources of the reference solutions end up in no image layer, only the
# ELF files in /out.
FROM ${NODE_IMAGE} AS solutions
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc-arm-none-eabi binutils-arm-none-eabi libnewlib-arm-none-eabi \
 && rm -rf /var/lib/apt/lists/*
RUN --mount=type=bind,target=/ctx \
    OUT=/out sh /ctx/tools/build-solutions.sh

# ---------- Stage 3c: IDE (OpenVSCode Server + extensions), docs/IDE.md --------------------------
# Extensions come from Open VSX (the gallery of OpenVSCode Server) and stay in the image, not in the
# volume – a new image brings new versions. The helper extension (status bar buttons) is copied in
# before the first install, so that it is registered in extensions.json as well.
FROM ${NODE_IMAGE} AS ide
ARG OPENVSCODE_VERSION=1.105.1
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
RUN case "${TARGETARCH:-amd64}" in \
      amd64) ARCH=x64 ;; \
      arm64) ARCH=arm64 ;; \
      *) echo "Architecture ${TARGETARCH} is not supported by OpenVSCode Server" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/ovs.tar.gz \
      "https://github.com/gitpod-io/openvscode-server/releases/download/openvscode-server-v${OPENVSCODE_VERSION}/openvscode-server-v${OPENVSCODE_VERSION}-linux-${ARCH}.tar.gz" \
 && mkdir -p /opt/openvscode-server \
 && tar xf /tmp/ovs.tar.gz -C /opt/openvscode-server --strip-components=1 \
 && rm /tmp/ovs.tar.gz
COPY webconsole/ide /opt/r4mc-ide
RUN node /opt/r4mc-ide/patch-product.js /opt/openvscode-server \
 && mkdir -p /opt/openvscode-extensions \
 && cp -r /opt/r4mc-ide/extension /opt/openvscode-extensions/renode4mc.r4mc-helper-1.0.0 \
 && /opt/openvscode-server/bin/openvscode-server --extensions-dir /opt/openvscode-extensions \
      --install-extension marus25.cortex-debug \
      --install-extension llvm-vs-code-extensions.vscode-clangd \
 && ls /opt/openvscode-extensions

# ---------- Stage 3d: TI register description (SVD) for the debugger's peripheral view ----------
# From TI's device family pack (CMSIS pack Keil.TM4C_DFP). If the download fails, the image is built
# anyway – the debugger then has no peripheral view (the IDE says so in its help).
FROM ${NODE_IMAGE} AS svd
ARG TM4C_DFP_VERSION=1.1.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /out \
 && for url in "https://www.keil.com/pack/Keil.TM4C_DFP.${TM4C_DFP_VERSION}.pack" \
               "https://keilpack.azureedge.net/pack/Keil.TM4C_DFP.${TM4C_DFP_VERSION}.pack"; do \
      { curl -fsSL --retry 2 -o /tmp/tm4c.pack "$url" && break; } || rm -f /tmp/tm4c.pack; \
    done \
 && if [ -s /tmp/tm4c.pack ] && unzip -j -o /tmp/tm4c.pack '*TM4C1294NCPDT.svd' -d /out; then \
      echo "SVD: $(ls /out)"; \
    else \
      echo "WARNING: TI SVD file not available – the debugger has no peripheral view" >&2; \
    fi \
 && rm -f /tmp/tm4c.pack

# ---------- Stage 4: Runtime ---------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
# libssl3: loaded by .NET (Renode) at run time; procps: pkill.
# IDE: compiler + newlib, make, gdb-multiarch (Cortex-Debug), clangd (code completion), git (version
# control in the editor), curl/less/nano for the terminal.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libssl3 procps \
      gcc-arm-none-eabi binutils-arm-none-eabi libnewlib-arm-none-eabi make gdb-multiarch clangd \
      git ca-certificates curl less nano \
 && rm -rf /var/lib/apt/lists/*

COPY --from=renode /opt/renode /opt/renode
RUN ln -s /opt/renode/renode /usr/local/bin/renode

WORKDIR /app
COPY --from=backend /app /app
COPY --from=frontend /build/dist /app/public
# Simulator from the repository: models, platform, experiments (Renode working directory)
COPY sim /opt/renode4mc/sim
# common/ (header, start-up code, linker command file) and tools/ (tm4c.mk, gcc/, r4mc) for the
# students' projects (Makefile: R4MC_ROOT=/opt/renode4mc)
COPY common /opt/renode4mc/common
COPY tools/tm4c.mk tools/r4mc.mjs /opt/renode4mc/tools/
COPY tools/gcc /opt/renode4mc/tools/gcc
COPY tools/bin /opt/renode4mc/tools/bin
RUN chmod +x /opt/renode4mc/tools/bin/r4mc /opt/renode4mc/tools/r4mc.mjs \
 && ln -s /opt/renode4mc/tools/bin/r4mc /usr/local/bin/r4mc
# IDE
COPY --from=ide /opt/openvscode-server /opt/openvscode-server
COPY --from=ide --chown=node:node /opt/openvscode-extensions /opt/openvscode-extensions
COPY --from=svd /out /opt/renode4mc/svd
COPY webconsole/ide /app/ide
# History service (second container of docker-compose.yml, same image): snapshots of the projects
COPY webconsole/history /app/history
# Volumes: projects + editor settings (renode4mc-data), history (renode4mc-history, only the
# history container has it)
RUN mkdir -p /data /history && chown node:node /data /history
# Reference solutions for the "Reference solution" button in the web console
COPY --from=solutions /out /opt/renode4mc/sim/solutions

ENV NODE_ENV=production \
    PORT=3000 \
    UART_WS_PORT=3333 \
    CONTROL_WS_PORT=3334 \
    RENODE_BIN=renode \
    RENODE_HEADLESS_FLAG=--disable-gui \
    RENODE_MONITOR_PORT=1234 \
    RENODE_UART_PORT=3335 \
    RENODE_GDB_PORT=3030 \
    SIM_DIR=/opt/renode4mc/sim \
    HEADER_PATH=/opt/renode4mc/common/tm4c1294ncpdt.h \
    ELF_PATH=/tmp/app.elf \
    PUBLIC_DIR=/app/public \
    R4MC_ROOT=/opt/renode4mc \
    IDE_BIN=/opt/openvscode-server/bin/openvscode-server \
    IDE_EXTENSIONS_DIR=/opt/openvscode-extensions \
    IDE_ASSETS_DIR=/app/ide \
    IDE_GDB=gdb-multiarch \
    IDE_CLANGD=clangd \
    SVD_PATH=/opt/renode4mc/svd/TM4C1294NCPDT.svd \
    WORKSPACE_DIR=/data/projects \
    IDE_DATA_DIR=/data/vscode \
    HISTORY_SOURCE=/data/projects \
    HISTORY_DIR=/history

# Run without root rights (user "node" from the Node image)
USER node

VOLUME /data

# 3000 = HTTP (SPA, POST /upload, /api, IDE under /ide/, WebSockets also under /ws/uart and /ws/control),
# 3333 = UART WebSocket, 3334 = control WebSocket,
# 3030 = GDB server of the simulation (target remote localhost:3030).
# Internal (not exposed): 1234 Renode monitor, 1235 query port, 3335 UART TCP, 9000 LED bridge,
# 3100 OpenVSCode Server (reached through 3000/ide/).
EXPOSE 3000 3333 3334 3030

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+(process.env.BASE_PATH||'').replace(/\\/+$/,'')+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Platform mode (mclabsim-platform, docs/PLATFORM.md): BASE_PATH=/s/<session>, UART_WS_PORT=0,
# CONTROL_WS_PORT=0, AUTO_PAUSE_SECONDS=120 – everything through port 3000 under the prefix.
ENTRYPOINT ["node", "server.js"]
