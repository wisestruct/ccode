#!/usr/bin/env bash
set -euo pipefail

install -d -m 0700 "$HOME/.vnc"
cat > "$HOME/.vnc/xstartup" <<'EOF'
#!/bin/sh
unset SESSION_MANAGER
unset DBUS_SESSION_BUS_ADDRESS
xset s off
xset s noblank
xset -dpms
exec startxfce4
EOF
chmod 0700 "$HOME/.vnc/xstartup"
