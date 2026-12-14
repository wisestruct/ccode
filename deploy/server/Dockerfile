ARG BUN_IMAGE=oven/bun:1.4.3-debian
ARG APP_VERSION=0.9.3-docker
ARG INSTALL_CHROMIUM=0
ARG INSTALL_H5=1
ARG NODE_VERSION=22.14.0
ARG CN_MIRROR=1
ARG APT_MIRROR=http://repo.huaweicloud.com
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG NODE_MIRROR=https://npmmirror.com/mirrors/node

FROM ${BUN_IMAGE} AS deps
ARG INSTALL_H5=1
ARG NODE_VERSION=22.14.0
ARG CN_MIRROR=1
ARG APT_MIRROR=http://repo.huaweicloud.com
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG NODE_MIRROR=https://npmmirror.com/mirrors/node

# Only install build toolchain + Node 22 LTS when building the browser UI bundle.
# API-only builds (`INSTALL_H5=0`) only need `bun install` and skip apt completely.
RUN if [ "$INSTALL_H5" = "1" ]; then \
      set -eu; \
      MIRROR="$APT_MIRROR"; \
      if [ -z "$MIRROR" ] && [ "$CN_MIRROR" = "1" ]; then \
        MIRROR="https://mirrors.aliyun.com"; \
      fi; \
      if [ -n "$MIRROR" ]; then \
        MIRROR="${MIRROR%/}"; \
        for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
          if [ -f "$f" ]; then \
            sed -i "s|http://deb.debian.org|${MIRROR}|g; s|https://deb.debian.org|${MIRROR}|g; s|http://security.debian.org|${MIRROR}|g; s|https://security.debian.org|${MIRROR}|g" "$f"; \
          fi; \
        done; \
      fi; \
      DEBIAN_FRONTEND=noninteractive apt-get update && \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        python3 \
        build-essential \
        xz-utils && \
      ARCH="$(dpkg --print-architecture)"; \
      case "$ARCH" in \
        amd64) NODE_ARCH="x64" ;; \
        arm64) NODE_ARCH="arm64" ;; \
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;; \
      esac; \
      NODE_BASE="$NODE_MIRROR"; \
      if [ -z "$NODE_BASE" ]; then \
        if [ "$CN_MIRROR" = "1" ]; then \
          NODE_BASE="https://npmmirror.com/mirrors/node"; \
        else \
          NODE_BASE="https://nodejs.org/dist"; \
        fi; \
      fi; \
      curl -fsSL "${NODE_BASE%/}/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
        | tar -xJ -C /usr/local --strip-components=1 && \
      rm -rf /var/lib/apt/lists/*; \
    fi

WORKDIR /app

COPY package.json bun.lock ./
RUN set -eu; \
    REG="$NPM_REGISTRY"; \
    if [ -z "$REG" ] && [ "$CN_MIRROR" = "1" ]; then REG="https://registry.npmmirror.com"; fi; \
    if [ -n "$REG" ]; then \
      bun install --frozen-lockfile --registry="$REG"; \
    else \
      bun install --frozen-lockfile; \
    fi

COPY adapters/package.json adapters/bun.lock* ./adapters/
RUN set -eu; \
    REG="$NPM_REGISTRY"; \
    if [ -z "$REG" ] && [ "$CN_MIRROR" = "1" ]; then REG="https://registry.npmmirror.com"; fi; \
    cd adapters; \
    if [ -n "$REG" ]; then \
      bun install --registry="$REG"; \
    else \
      bun install; \
    fi

COPY mobile/package.json mobile/bun.lock* ./mobile/
COPY mobile/patches ./mobile/patches/
COPY desktop/package.json desktop/bun.lock* ./desktop/
RUN set -eu; \
    if [ "$INSTALL_H5" = "1" ]; then \
      REG="$NPM_REGISTRY"; \
      if [ -z "$REG" ] && [ "$CN_MIRROR" = "1" ]; then REG="https://registry.npmmirror.com"; fi; \
      if [ -n "$REG" ]; then \
        (cd mobile && bun install --registry="$REG") && (cd desktop && bun install --registry="$REG"); \
      else \
        (cd mobile && bun install) && (cd desktop && bun install); \
      fi; \
    fi

COPY . .
RUN mkdir -p /app/desktop/dist \
  && if [ "$INSTALL_H5" = "1" ]; then \
       cd desktop && bun run build; \
     fi

FROM ${BUN_IMAGE} AS runtime
ARG APP_VERSION=0.9.3-docker
ARG INSTALL_CHROMIUM=0
ARG NODE_VERSION=22.14.0
ARG CN_MIRROR=1
ARG APT_MIRROR=http://repo.huaweicloud.com
ARG NODE_MIRROR=https://npmmirror.com/mirrors/node

RUN set -eu; \
    MIRROR="$APT_MIRROR"; \
    if [ -z "$MIRROR" ] && [ "$CN_MIRROR" = "1" ]; then \
      MIRROR="https://mirrors.aliyun.com"; \
    fi; \
    if [ -n "$MIRROR" ]; then \
      MIRROR="${MIRROR%/}"; \
      for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
        if [ -f "$f" ]; then \
          sed -i "s|http://deb.debian.org|${MIRROR}|g; s|https://deb.debian.org|${MIRROR}|g; s|http://security.debian.org|${MIRROR}|g; s|https://security.debian.org|${MIRROR}|g" "$f"; \
        fi; \
      done; \
    fi; \
    DEBIAN_FRONTEND=noninteractive apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      openssh-client \
      python3 \
      ripgrep \
      xz-utils && \
    ARCH="$(dpkg --print-architecture)"; \
    case "$ARCH" in \
      amd64) NODE_ARCH="x64" ;; \
      arm64) NODE_ARCH="arm64" ;; \
      *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;; \
    esac; \
    NODE_BASE="$NODE_MIRROR"; \
    if [ -z "$NODE_BASE" ]; then \
      if [ "$CN_MIRROR" = "1" ]; then \
        NODE_BASE="https://npmmirror.com/mirrors/node"; \
      else \
        NODE_BASE="https://nodejs.org/dist"; \
      fi; \
    fi; \
    curl -fsSL "${NODE_BASE%/}/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1 && \
    if [ "$INSTALL_CHROMIUM" = "1" ]; then \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        chromium \
        fonts-noto-cjk \
        fonts-liberation; \
    fi && \
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /app /workspace /home/root/.claude

WORKDIR /app

COPY --from=deps --chown=root:root /app/package.json /app/bun.lock /app/bunfig.toml /app/preload.ts /app/tsconfig.json ./
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --from=deps --chown=root:root /app/bin ./bin
COPY --from=deps --chown=root:root /app/src ./src
COPY --from=deps --chown=root:root /app/stubs ./stubs
COPY --from=deps --chown=root:root /app/adapters ./adapters
COPY --from=deps --chown=root:root /app/desktop/package.json ./desktop/package.json
COPY --from=deps --chown=root:root /app/desktop/dist ./desktop/dist
COPY deploy/server/entrypoint.sh /usr/local/bin/claude-entrypoint.sh
RUN chmod 0755 /usr/local/bin/claude-entrypoint.sh \
  && printf '%s\n' \
    '#!/usr/bin/env bash' \
    'set -euo pipefail' \
    'if [ ! -x "$PWD" ]; then' \
    '  cd /app' \
    'fi' \
    'exec bun --no-env-file run /app/bin/claude-haha "$@"' \
    > /usr/local/bin/claude-haha \
  && printf '%s\n' \
    '#!/usr/bin/env bash' \
    'set -euo pipefail' \
    'exec /usr/local/bin/claude-haha server "$@"' \
    > /usr/local/bin/claude-server \
  && chmod 0755 /usr/local/bin/claude-haha /usr/local/bin/claude-server

ENV NODE_ENV=production \
    APP_VERSION=${APP_VERSION} \
    HOME=/home/root \
    CLAUDE_CONFIG_DIR=/home/root/.claude \
    CLAUDE_H5_DIST_DIR=/app/desktop/dist \
    CC_HAHA_SERVER_MODE=remote \
    CC_HAHA_WORKSPACE_ROOTS=/workspace \
    CC_HAHA_CHROME_NO_SANDBOX=1 \
    IS_SANDBOX=1

USER root

VOLUME ["/home/root/.claude", "/workspace"]

EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl --noproxy '*' -fsS http://127.0.0.1:3456/health >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/claude-entrypoint.sh"]
CMD ["bun", "--no-env-file", "run", "./bin/claude-haha", "server", "start", "--host", "0.0.0.0", "--port", "3456", "--workspace-root", "/workspace"]
