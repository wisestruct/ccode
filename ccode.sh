#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
NODE_VERSION=24.16.0
BUN_VERSION=1.4.3
NODE_HOME="/opt/node-v${NODE_VERSION}-linux-x64"
BUN_HOME="/opt/bun-v${BUN_VERSION}-linux-x64"
SERVER_CLI="${PROJECT_DIR}/bin/claude-haha"
WEB_INDEX="${PROJECT_DIR}/desktop/dist/index.html"
PORT=9612
LOG_FILE=/root/ccode-webui.log
PID_FILE=/root/ccode-webui.pid

prepare_node() {
    export PATH="${NODE_HOME}/bin:${PATH}"
    if [[ -x "${NODE_HOME}/bin/node" ]]; then
        return
    fi
    local archive="/tmp/node-v${NODE_VERSION}-linux-x64.tar.xz"
    curl -fL "https://npmmirror.com/mirrors/node/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o "$archive"
    tar -xJf "$archive" -C /opt
}

prepare_bun() {
    prepare_node
    export PATH="${BUN_HOME}/bin:${PATH}"
    if [[ -x "${BUN_HOME}/bin/bun" ]]; then
        return
    fi
    local archive="/tmp/bun-v${BUN_VERSION}-linux-x64.zip"
    local archive_url="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip"
    local extract_dir
    curl -fL "$archive_url" -o "$archive"
    extract_dir="$(mktemp -d)"
    unzip -q "$archive" -d "$extract_dir"
    install -D -m 0755 "${extract_dir}/bun-linux-x64/bun" "${BUN_HOME}/bin/bun"
    rm -rf -- "$extract_dir"
}

build_webui() {
    prepare_bun
    (cd "$PROJECT_DIR" && bun install --frozen-lockfile --registry=https://registry.npmmirror.com)
    (cd "$PROJECT_DIR/mobile" && bun install --frozen-lockfile --registry=https://registry.npmmirror.com)
    (cd "$PROJECT_DIR/desktop" && bun install --frozen-lockfile --registry=https://registry.npmmirror.com && bun run build)
}

running_pid() {
    [[ -r "$PID_FILE" ]] || return 1
    local pid cmdline
    read -r pid < "$PID_FILE"
    [[ "$pid" =~ ^[0-9]+$ ]] || return 1
    [[ -r "/proc/${pid}/cmdline" ]] || return 1
    cmdline="$(tr '\0' ' ' < "/proc/${pid}/cmdline")"
    [[ "$cmdline" == *"${SERVER_CLI} server start --host 0.0.0.0 --port ${PORT}"* ]] || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    printf '%s\n' "$pid"
}

start_service() {
    local pid
    if pid="$(running_pid)"; then
        printf 'CC-Haha WebUI is already running (PID %s).\n' "$pid"
        return
    fi
    prepare_bun
    if [[ ! -f "$WEB_INDEX" ]]; then
        printf 'Build output is missing. Run %s build first.\n' "$0" >&2
        return 1
    fi
    cd "$PROJECT_DIR"
    : > "$LOG_FILE"
    chmod 600 "$LOG_FILE"
    nohup "$SERVER_CLI" server start --host 0.0.0.0 --port "$PORT" --workspace-root "$PROJECT_DIR" --no-adapters --print-startup-token >> "$LOG_FILE" 2>&1 &
    pid=$!
    printf '%s\n' "$pid" > "$PID_FILE"
    printf 'Started CC-Haha WebUI on port %s (PID %s).\nView the access URL and authentication details with: %s logs\n' "$PORT" "$pid" "$0"
}

stop_service() {
    local pid
    if ! pid="$(running_pid)"; then
        rm -f -- "$PID_FILE"
        printf 'CC-Haha WebUI is not running.\n'
        return
    fi
    kill -TERM "$pid"
    if ! timeout 15 tail --pid="$pid" -f /dev/null; then
        printf 'PID %s did not exit within 15 seconds; inspect it before taking further action.\n' "$pid" >&2
        return 1
    fi
    rm -f -- "$PID_FILE"
    printf 'Stopped CC-Haha WebUI (PID %s).\n' "$pid"
}

status_service() {
    local pid
    if pid="$(running_pid)"; then
        printf 'CC-Haha WebUI is running on port %s (PID %s).\n' "$PORT" "$pid"
    else
        printf 'CC-Haha WebUI is not running.\n'
        return 1
    fi
}

case "${1:-deploy}" in
    deploy)
        build_webui
        start_service
        ;;
    setup)
        prepare_bun
        ;;
    build)
        build_webui
        ;;
    start)
        start_service
        ;;
    stop)
        stop_service
        ;;
    restart)
        stop_service
        start_service
        ;;
    status)
        status_service
        ;;
    logs)
        tail -f "$LOG_FILE"
        ;;
    *)
        printf 'Usage: %s [deploy|setup|build|start|stop|restart|status|logs]\n' "$0" >&2
        exit 2
        ;;
esac
