#!/usr/bin/env bash
# CUDA 容器：构建期 install，运行期 start，探针 health。无需 systemd。
set -euo pipefail

nx=/usr/NX/bin/nxserver
user=desktop
export DISPLAY=${DISPLAY:-:1}
export XAUTHORITY=/run/gdesk/Xauthority
resolution=${GDESK_RESOLUTION:-1920x1080}
nvidia_xorg_dir=${NVIDIA_XORG_DIR:-/usr/lib/x86_64-linux-gnu/nvidia/xorg}
fail() { echo "gdesk: $*" >&2; exit 1; }

nvidia_modules_ready() {
  [[ -r $nvidia_xorg_dir/drivers/nvidia_drv.so && -r $nvidia_xorg_dir/extensions/libglxserver_nvidia.so ]]
}

install_nvidia_driver() {
  local arch driver version
  [[ $(id -u) -eq 0 ]] || fail 'NVIDIA userspace installation must run as root'
  arch=$(dpkg --print-architecture)
  [[ $arch == amd64 ]] || fail "NVIDIA offline userspace installation supports Debian amd64 only, found $arch"
  version=${NVIDIA_DRIVER_VERSION:?set NVIDIA_DRIVER_VERSION to the host driver version}
  command -v modprobe >/dev/null 2>&1 || fail 'NVIDIA userspace installation requires modprobe (kmod)'
  driver=${TOOLS_DIR:-/root/app/tools}/NVIDIA-Linux-x86_64-${version}.run
  [[ -f $driver ]] || fail "missing $driver; download https://download.nvidia.com/XFree86/Linux-x86_64/${version}/NVIDIA-Linux-x86_64-${version}.run to deploy/server/tools/"
  sh "$driver" --check || fail "NVIDIA archive integrity check failed: $driver; download it again from the official site"
  sh "$driver" --silent \
    --no-kernel-modules \
    --no-systemd \
    --no-install-compat32-libs \
    --glvnd-egl-config-path=/usr/share/glvnd/egl_vendor.d \
    --no-x-check \
    --no-nouveau-check \
    --no-nvidia-modprobe \
    --no-rpms \
    --no-backup \
    --no-check-for-alternate-installs \
    --no-libglx-indirect \
    --x-module-path="$nvidia_xorg_dir" \
    --x-library-path=/usr/lib/x86_64-linux-gnu \
    --x-sysconfig-path=/etc/X11 || fail "NVIDIA userspace installation failed for $version"
  nvidia_modules_ready ||
    fail "NVIDIA userspace installation did not install nvidia_drv.so and libglxserver_nvidia.so in $nvidia_xorg_dir"
  ldconfig
}

install_desktop() {
  local arch deb package
  [[ $(id -u) -eq 0 ]] || fail 'run as root'
  arch=$(dpkg --print-architecture)
  dir=$(mktemp -d)
  trap 'rm -rf -- "$dir"' EXIT
  if [[ -n ${NOMACHINE_URL:-} ]]; then
    : "${NOMACHINE_SHA256:?remote package requires NOMACHINE_SHA256}"
    deb=$dir/nomachine.deb
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 -o "$deb" "$NOMACHINE_URL"
  else
    deb=$(find "${TOOLS_DIR:-/root/app/tools}" -maxdepth 1 -type f -name "nomachine_*_${arch}.deb" | sort -V | tail -n 1)
    [[ -n $deb ]] || fail "missing nomachine_*_${arch}.deb"
    deb=$(realpath "$deb")
  fi
  if [[ -n ${NOMACHINE_SHA256:-} ]]; then
    printf '%s  %s\n' "$NOMACHINE_SHA256" "$deb" | sha256sum -c -
  fi
  package=$(dpkg-deb -f "$deb" Package)
  [[ $package == nomachine && $(dpkg-deb -f "$deb" Architecture) == "$arch" ]] || fail 'unexpected package or architecture'
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends dbus dbus-x11 xvfb xauth x11-utils x11-xserver-utils \
    xserver-xorg-core mesa-utils libglvnd0 libglx0 libegl1 libegl-mesa0 libgl1 libopengl0 libvulkan1 vulkan-tools \
    xfce4 xfce4-terminal procps util-linux kmod fonts-noto-cjk "$deb"
  [[ $(dpkg-query -W -f='${Status}' "$package") == 'install ok installed' && -x $nx ]] || fail 'NoMachine installation failed'
  install_nvidia_driver
  if ! id "$user" >/dev/null 2>&1; then useradd --create-home --shell /bin/bash "$user"; fi
  for group in video render; do
    if getent group "$group" >/dev/null; then usermod -aG "$group" "$user"; fi
  done
  apt-get clean
  rm -rf -- "$dir" /var/lib/apt/lists/*
  trap - EXIT
}

healthy() {
  [[ $EUID -eq 0 ]] || fail 'health must run as root'
  timeout 2 xdpyinfo -display "$DISPLAY" >/dev/null 2>&1 && pgrep -u "$user" -x xfce4-session >/dev/null &&
    timeout 2 bash -c 'exec 3<>/dev/tcp/127.0.0.1/4000' 2>/dev/null
}

configure_display() {
  local config=/usr/NX/etc/node.cfg
  [[ -f $config ]] || fail 'NoMachine node configuration is missing'
  if grep -Eq '^#?PhysicalDisplays[[:space:]]' "$config"; then
    sed -i -E "s|^#?PhysicalDisplays[[:space:]].*|PhysicalDisplays $DISPLAY|" "$config"
  else
    printf '\nPhysicalDisplays %s\n' "$DISPLAY" >> "$config"
  fi
}

backend=${GDESK_DISPLAY_BACKEND:-auto}
gpu=${GDESK_GPU_INDEX:-0}
children=()
xpid=''

# nvidia-smi gives hexadecimal domain:bus:device.function; Xorg wants decimal bus@domain.
nvidia_config() {
  local pci domain bus device function
  pci=$(timeout 5 nvidia-smi -i "$gpu" --query-gpu=pci.bus_id --format=csv,noheader) || return 1
  [[ $pci =~ ^([[:xdigit:]]{4,8}):([[:xdigit:]]{2}):([[:xdigit:]]{2})\.([0-7])$ ]] || return 1
  domain=$((16#${BASH_REMATCH[1]}))
  bus=$((16#${BASH_REMATCH[2]}))
  device=$((16#${BASH_REMATCH[3]}))
  function=${BASH_REMATCH[4]}
  cat <<EOF
Section "ServerFlags"
  Option "AutoAddDevices" "False"
  Option "AutoAddGPU" "False"
  Option "AllowMouseOpenFail" "True"
EndSection
Section "Device"
  Identifier "HeadlessGPU"
  Driver "nvidia"
  BusID "PCI:$bus@$domain:$device:$function"
  Option "AllowEmptyInitialConfiguration" "True"
EndSection
Section "Screen"
  Identifier "Desktop"
  Device "HeadlessGPU"
  DefaultDepth 24
  SubSection "Display"
    Depth 24
    Virtual ${resolution%x*} ${resolution#*x}
  EndSubSection
EndSection
EOF
}

wait_display() {
  local i
  for ((i=0; i<75; i++)); do
    kill -0 "$xpid" 2>/dev/null || return 1
    if timeout 2 xdpyinfo 2>/dev/null | awk -v size="$resolution" '$1 == "dimensions:" && $2 == size {ok=1} END {exit !ok}'; then
      return 0
    fi
    sleep 0.2
  done
  return 1
}

require_nvidia_driver_version() {
  local expected=${GDESK_NVIDIA_DRIVER_VERSION:-} actual
  [[ $expected =~ ^[0-9]+(\.[0-9]+)+$ ]] || {
    echo 'gdesk: GDESK_NVIDIA_DRIVER_VERSION must match the installed userspace package' >&2
    return 1
  }
  actual=$(timeout 5 nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -n 1) || return 1
  [[ $actual =~ ^[0-9]+(\.[0-9]+)+$ ]] || {
    echo "gdesk: could not read the host NVIDIA driver version from nvidia-smi: ${actual:-empty response}" >&2
    return 1
  }
  [[ $actual == "$expected" ]] || {
    echo "gdesk: NVIDIA driver version mismatch: host $actual, image $expected; rebuild with matching NVIDIA_DRIVER_VERSION" >&2
    return 1
  }
}

start_nvidia() {
  local config=/run/gdesk-nvidia.conf info
  command -v nvidia-smi >/dev/null && [[ -x /usr/lib/xorg/Xorg ]] || return 1
  require_nvidia_driver_version || return 1
  nvidia_modules_ready || {
    echo "gdesk: NVIDIA Xorg userspace modules are missing from $nvidia_xorg_dir" >&2
    return 1
  }
  nvidia_config > "$config" || return 1
  /usr/lib/xorg/Xorg "$DISPLAY" -config "$config" -logfile /var/log/Xorg-gdesk.log \
    -modulepath "$nvidia_xorg_dir,/usr/lib/xorg/modules" \
    -auth "$XAUTHORITY" -nolisten tcp -noreset -s 0 &
  xpid=$!
  wait_display || return 1
  info=$(timeout 10 runuser -u "$user" -- env DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" LC_ALL=C glxinfo -B) || return 1
  printf '%s\n' "$info" | grep '^OpenGL renderer string:' >&2
  is_nvidia_renderer "$info"
}

is_nvidia_renderer() {
  [[ $1 == *'direct rendering: Yes'* && $1 == *'OpenGL vendor string: NVIDIA Corporation'* &&
     $1 == *'OpenGL renderer string: NVIDIA '* ]]
}

stop_display() {
  [[ -n $xpid ]] || return 0
  local i
  kill -TERM "$xpid" 2>/dev/null || true
  for ((i=0; i<30; i++)); do
    kill -0 "$xpid" 2>/dev/null || break
    sleep 0.1
  done
  kill -KILL "$xpid" 2>/dev/null || true
  wait "$xpid" 2>/dev/null || true
  xpid=''
}

start_display() {
  echo "gdesk: Create virtual display $resolution on $DISPLAY ($backend)"
  if [[ $backend != xvfb ]]; then
    if start_nvidia; then
      echo "gdesk: NVIDIA Xorg ready, GPU index $gpu"
      return 0
    fi
    stop_display
    echo 'gdesk: NVIDIA Xorg/GLX unavailable; check nvidia-smi, nvidia_drv.so, libglxserver_nvidia.so and /var/log/Xorg-gdesk.log' >&2
    if [[ -r /var/log/Xorg-gdesk.log ]]; then tail -n 80 /var/log/Xorg-gdesk.log >&2; fi
    [[ $backend == auto ]] || return 1
    echo 'gdesk: falling back to Xvfb (software rendering)' >&2
  fi
  runuser -u "$user" -- env DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
    LIBGL_ALWAYS_SOFTWARE=1 __EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/50_mesa.json \
    Xvfb "$DISPLAY" -screen 0 "${resolution}x24" -extension GLX -nolisten tcp -auth "$XAUTHORITY" -noreset -s 0 &
  xpid=$!
  wait_display || fail 'Xvfb not ready'
}

stop() {
  trap - EXIT TERM INT
  if [[ ${nx_started:-0} == 1 ]]; then timeout 5 "$nx" --shutdown || true; fi
  stop_display
  if ((${#children[@]})); then
    kill "${children[@]}" 2>/dev/null || true
    wait || true
  fi
}

start_desktop() {
  [[ $EUID -eq 0 ]] || fail 'run as root'
  [[ $resolution =~ ^[1-9][0-9]{2,4}x[1-9][0-9]{2,4}$ ]] || fail 'invalid GDESK_RESOLUTION'
  [[ $DISPLAY =~ ^:[0-9]+$ ]] || fail 'expected a local DISPLAY such as :1'
  [[ $backend =~ ^(auto|nvidia|xvfb)$ ]] || fail 'invalid GDESK_DISPLAY_BACKEND'
  [[ $gpu =~ ^[0-9]+$ ]] || fail 'invalid GDESK_GPU_INDEX'
  configure_display
  trap stop EXIT
  trap 'exit 0' TERM INT
  install -d -m 0700 -o "$user" /run/gdesk
  install -d -m 0755 /run/dbus /run/sshd
  /usr/bin/dbus-uuidgen --ensure
  if ! pgrep -x sshd >/dev/null; then /usr/sbin/sshd; fi
  if [[ ! -S /run/dbus/system_bus_socket ]]; then
    /usr/bin/dbus-daemon --system --nofork --nopidfile &
    children+=("$!")
  fi
  cd "/home/$user"
  runuser -u "$user" -- env DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
    xauth -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"
  start_display
  runuser -u "$user" -- env DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
    xhost +SI:localuser:nx
  [[ -S /run/dbus/system_bus_socket ]] || fail 'D-Bus not ready'
  xset -display "$DISPLAY" s off
  xset -display "$DISPLAY" s noblank
  if xdpyinfo -queryExtensions | grep -w DPMS >/dev/null; then xset -display "$DISPLAY" -dpms; fi
  runuser -u "$user" -- env -i HOME="$PWD" USER="$user" LOGNAME="$user" PATH="$PATH" LANG=C.UTF-8 \
    XDG_RUNTIME_DIR=/run/gdesk DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
    CUDA_HOME="${CUDA_HOME:-/usr/local/cuda}" LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" \
    /usr/bin/dbus-run-session -- startxfce4 &
  children+=("$!")
  nx_started=1
  timeout 30 "$nx" --startup
  for ((i=0; i<30; i++)); do
    if healthy; then break; fi
    sleep 1
  done
  healthy || fail 'XFCE or NoMachine not ready'
  echo "gdesk: XFCE $resolution ready on $DISPLAY, NX port 4000, user $user"
  (
    while sleep 10; do
      healthy || { sleep 3; healthy || exit 1; }
    done
  ) &
  children+=("$!")
  wait -n "$xpid" "${children[@]}" || fail 'desktop service failed'
  fail 'desktop service stopped'
}

case ${1:-install} in
  install) install_desktop ;;
  start|--wait|-w) start_desktop ;;
  health) healthy ;;
  --help|-h) echo 'gdesk0.sh install|start|health; GDESK_RESOLUTION=1920x1080' ;;
  *) fail "unknown command: $1" ;;
esac
