ARG BASE_IMAGE=ubuntu:26.04
ARG NODE_ARCHIVE=node-v22.14.0-linux-x64.tar.xz
ARG BUN_ARCHIVE=bun-linux-x64-baseline-1.4.3.tgz
ARG APP_VERSION=0.9.3-docker
ARG INSTALL_CHROMIUM=0
ARG INSTALL_H5=1
ARG CN_MIRROR=1
ARG APT_MIRROR=http://repo.huaweicloud.com
ARG NPM_REGISTRY=https://registry.npmmirror.com

FROM ${BASE_IMAGE} AS base
ARG NODE_ARCHIVE
ARG BUN_ARCHIVE
ARG CN_MIRROR
ARG APT_MIRROR

COPY deploy/server/tools/${NODE_ARCHIVE} /tmp/node.tar.xz
COPY deploy/server/tools/${BUN_ARCHIVE} /tmp/bun.tgz
RUN set -eu; \
    MIRROR="$APT_MIRROR"; \
    if [ -z "$MIRROR" ] && [ "$CN_MIRROR" = "1" ]; then \
      MIRROR="https://mirrors.aliyun.com"; \
    fi; \
    if [ -n "$MIRROR" ]; then \
      MIRROR="${MIRROR%/}"; \
      for f in /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources; do \
        if [ -f "$f" ]; then \
          sed -i "s|http://archive.ubuntu.com|${MIRROR}|g; s|http://security.ubuntu.com|${MIRROR}|g; s|https://archive.ubuntu.com|${MIRROR}|g; s|https://security.ubuntu.com|${MIRROR}|g" "$f"; \
        fi; \
      done; \
    fi; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates xz-utils; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; \
    tar -xzf /tmp/bun.tgz -C /tmp; \
    mv /tmp/package/bin/bun /usr/local/bin/bun; \
    chmod 0755 /usr/local/bin/bun; \
    ln -s /usr/local/bin/bun /usr/local/bin/bunx; \
    rm -rf /tmp/node.tar.xz /tmp/bun.tgz /tmp/package /var/lib/apt/lists/*

FROM base AS deps
ARG INSTALL_H5
ARG CN_MIRROR
ARG NPM_REGISTRY

# Node and the build toolchain are needed only for the optional static H5 bundle.
RUN if [ "$INSTALL_H5" = "1" ]; then \
      set -eu; \
      DEBIAN_FRONTEND=noninteractive apt-get update && \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        git \
        python3 \
        build-essential && \
      rm -rf /var/lib/apt/lists/*; \
    fi

WORKDIR /app

COPY package.json bun.lock ./
RUN set -eu; \
    REG="$NPM_REGISTRY"; \
    if [ -z "$REG" ] && [ "$CN_MIRROR" = "1" ]; then REG="https://registry.npmmirror.com"; fi; \
    if [ -n "$REG" ]; then \
      bun install --frozen-lockfile --network-concurrency=32 --verbose --registry="$REG"; \
    else \
      bun install --frozen-lockfile --network-concurrency=32 --verbose; \
    fi

COPY adapters/package.json adapters/bun.lock* ./adapters/
RUN set -eu; \
    REG="$NPM_REGISTRY"; \
    if [ -z "$REG" ] && [ "$CN_MIRROR" = "1" ]; then REG="https://registry.npmmirror.com"; fi; \
    cd adapters; \
    if [ -n "$REG" ]; then \
      bun install --frozen-lockfile --network-concurrency=32 --verbose --registry="$REG"; \
    else \
      bun install --frozen-lockfile --network-concurrency=32 --verbose; \
    fi

COPY mobile/package.json mobile/bun.lock* ./mobile/
COPY mobile/patches ./mobile/patches/
COPY desktop/package.json desktop/bun.lock* ./desktop/
RUN set -eu; \
    if [ "$INSTALL_H5" = "1" ]; then \
      REG="$NPM_REGISTRY"; \
      if [ -z "$REG" ] && [ "$CN_MIRROR" = "1" ]; then REG="https://registry.npmmirror.com"; fi; \
      if [ -n "$REG" ]; then \
        (cd mobile && bun install --frozen-lockfile --network-concurrency=32 --verbose --registry="$REG") && (cd desktop && bun install --frozen-lockfile --network-concurrency=32 --verbose --registry="$REG"); \
      else \
        (cd mobile && bun install --frozen-lockfile --network-concurrency=32 --verbose) && (cd desktop && bun install --frozen-lockfile --network-concurrency=32 --verbose); \
      fi; \
    fi

COPY . .
RUN mkdir -p /app/desktop/dist \
  && if [ "$INSTALL_H5" = "1" ]; then \
       cd desktop && bun run build; \
     fi

FROM base AS runtime
ARG APP_VERSION
ARG INSTALL_CHROMIUM

RUN set -eu; \
    DEBIAN_FRONTEND=noninteractive apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      curl \
      git \
      openssh-client \
      python3 \
      ripgrep \
      xz-utils && \
    if [ "$INSTALL_CHROMIUM" = "1" ]; then \
      if [ "$(dpkg --print-architecture)" != "amd64" ]; then \
        echo "INSTALL_CHROMIUM=1 is supported on amd64 only; use the Chromium sidecar on $(dpkg --print-architecture)" >&2; \
        exit 1; \
      fi; \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        chromium \
        fonts-noto-cjk \
        fonts-liberation; \
    fi && \
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /app /works /root/.claude

WORKDIR /app

COPY --from=deps /app/package.json /app/bun.lock /app/bunfig.toml /app/preload.ts /app/tsconfig.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/bin ./bin
COPY --from=deps /app/src ./src
COPY --from=deps /app/stubs ./stubs
COPY --from=deps /app/adapters ./adapters
COPY --from=deps /app/desktop/package.json ./desktop/package.json
COPY --from=deps /app/desktop/dist ./desktop/dist

USER root

ENV NODE_ENV=production \
    APP_VERSION=${APP_VERSION} \
    CLAUDE_CONFIG_DIR=/root/.claude \
    CLAUDE_H5_DIST_DIR=/app/desktop/dist \
    CC_HAHA_SERVER_MODE=remote \
    CC_HAHA_WORKSPACE_ROOTS=/works:/home \
    CC_HAHA_CHROME_NO_SANDBOX=1

VOLUME ["/root/.claude", "/works"]

EXPOSE 6060

COPY deploy/server/entrypoint.sh /usr/local/bin/claude-entrypoint.sh
RUN printf '%s\n' \
      '#!/bin/sh' \
      'exec bun --no-env-file run /app/bin/claude-haha "$@"' \
      > /usr/local/bin/claude-haha && \
    printf '%s\n' \
      '#!/bin/sh' \
      'exec claude-haha server "$@"' \
      > /usr/local/bin/claude-server && \
    chmod 0755 /usr/local/bin/claude-entrypoint.sh \
      /usr/local/bin/claude-haha /usr/local/bin/claude-server

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl --noproxy '*' -fsS http://127.0.0.1:6060/health >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/claude-entrypoint.sh"]
CMD ["bun", "--no-env-file", "run", "./bin/claude-haha", "server", "start", "--host", "0.0.0.0", "--port", "6060"]
