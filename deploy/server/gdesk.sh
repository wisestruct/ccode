#!/usr/bin/env bash
# =====================================================================
# Ubuntu 24.04 无显示器服务器: 虚拟显示器 + lightdm + XFCE + NoMachine
#
# 工作原理:
#   Xorg dummy 驱动(虚拟显示器 1920x1080)
#     -> lightdm 在上面启动并自动登录 root
#       -> XFCE 桌面
#         -> NoMachine 客户端连接这个桌面
#
# 用法 (root, 请上传文件后运行, 不要把内容粘贴到终端):
#   bash xfce-lightdm-nomachine.sh                    # 自动查找或下载安装包
#   bash xfce-lightdm-nomachine.sh ./nomachine.deb    # 指定本地安装包
#   AUTOLOGIN=0 bash xfce-lightdm-nomachine.sh        # 不自动登录
#
# 注意: NoMachine 10 需要有效订阅, 本脚本不处理授权。
# =====================================================================

# 任一命令失败、使用未定义变量、管道出错时立即停止
set -euo pipefail

# ---------- 可调整的参数 ----------
AUTOLOGIN="${AUTOLOGIN:-1}"          # 1 = 开机自动登录 root 桌面
NX_DEB="${1:-}"                      # 第一个参数: 本地 NoMachine 安装包
LOG="/var/log/xfce-lightdm-nomachine.log"
NX_FILE="nomachine-personal-edition_10.2.3_1_amd64.deb"
NX_URL="https://web9001.nomachine.com/download/10.2/Linux/$NX_FILE"
NX_MD5="7c73b4ddbf0a06d68d98e295ee321cb8"   # 官网公布的校验值

# ---------- 辅助函数 ----------
die()  { echo "ERROR: $*" >&2; exit 1; }              # 报错并退出
step() { echo; echo "==== $* ===="; }                 # 打印步骤标题
installed() {                                         # 判断软件包是否已安装
    dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed'
}

# =====================================================================
step "0/9 Check environment and get NoMachine package"
# =====================================================================
[ "$(id -u)" -eq 0 ] || die "please run as root"
[ "$(dpkg --print-architecture)" = "amd64" ] || die "amd64 only"

# 在图形桌面的终端里运行时, 卸载桌面会把自己中断, 所以拒绝执行
if [ -n "${DISPLAY:-}" ] && [ -z "${SSH_CONNECTION:-}" ]; then
    die "run this script over SSH"
fi

# 没有指定安装包时: 先找脚本同目录的文件
if [ -z "$NX_DEB" ]; then
    LOCAL="$(dirname "$(realpath "$0")")/$NX_FILE"
    if [ -f "$LOCAL" ]; then NX_DEB="$LOCAL"; fi
fi
# 仍然没有, 且系统未装 NoMachine: 从官网下载并校验
if [ -z "$NX_DEB" ] && ! installed nomachine-personal-edition && [ ! -x /usr/NX/bin/nxserver ]; then
    NX_DEB="/var/tmp/$NX_FILE"
    wget -4 -c --timeout=30 --tries=3 -O "$NX_DEB" "$NX_URL" \
        || die "download failed; download on your PC, upload, then pass the file path"
    echo "$NX_MD5  $NX_DEB" | md5sum -c - || die "MD5 mismatch, delete $NX_DEB and retry"
fi
if [ -n "$NX_DEB" ]; then
    [ -f "$NX_DEB" ] || die "file not found: $NX_DEB"
    NX_DEB="$(realpath "$NX_DEB")"
    dpkg-deb --info "$NX_DEB" >/dev/null || die "broken package: $NX_DEB"
fi

# 之后的所有输出同时写入日志
exec > >(tee -a "$LOG") 2>&1
# 让 apt 安装时不弹出交互对话框
export DEBIAN_FRONTEND=noninteractive

# =====================================================================
step "1/9 Protect network packages"
# =====================================================================
# 标记为"手动安装", 防止卸载旧桌面时被 autoremove 一起删掉
for p in openssh-server network-manager netplan.io systemd-resolved wpasupplicant sudo \
    network-manager-gnome network-manager-openvpn network-manager-openvpn-gnome \
    network-manager-pptp network-manager-pptp-gnome \
    network-manager-config-connectivity-ubuntu libproxy1-plugin-networkmanager; do
    if installed "$p"; then apt-mark manual "$p" >/dev/null; echo "kept: $p"; fi
done

# =====================================================================
step "2/9 Install XFCE, lightdm and virtual display driver"
# =====================================================================
apt-get update
# 预先指定默认显示管理器为 lightdm
echo "lightdm shared/default-x-display-manager select lightdm" | debconf-set-selections
# xorg                       : X 图形服务
# xserver-xorg-video-dummy   : 虚拟显卡驱动 (虚拟显示器)
# xfce4, xfce4-goodies       : XFCE 桌面及常用工具
# lightdm, lightdm-gtk-greeter : 登录管理器及登录界面
# dbus-x11, x11-xserver-utils  : 会话总线、xrandr/xset 工具
apt-get install -y xorg xserver-xorg-video-dummy \
    xfce4 xfce4-goodies lightdm lightdm-gtk-greeter \
    dbus-x11 x11-xserver-utils

# =====================================================================
step "3/9 Remove old desktop"
# =====================================================================
# 可能存在的旧桌面和锁屏程序
CANDIDATES=(
  ubuntu-desktop ubuntu-desktop-minimal ubuntu-session gnome-shell gnome-session-bin
  gdm3 gnome-control-center gnome-initial-setup
  kubuntu-desktop kde-plasma-desktop kde-standard kde-full plasma-desktop plasma-workspace sddm
  ubuntu-mate-desktop mate-desktop-environment mate-desktop-environment-core mate-session-manager
  lubuntu-desktop lxde lxde-core lxqt lxqt-core
  ubuntu-budgie-desktop budgie-desktop
  ubuntu-unity-desktop unity-session
  light-locker xscreensaver gnome-screensaver
)

# 只挑出实际装了的
REMOVE=()
for p in "${CANDIDATES[@]}"; do
    if installed "$p"; then REMOVE+=("$p"); fi
done

if [ "${#REMOVE[@]}" -gt 0 ]; then
    # -s 表示模拟运行, 先列出会删什么
    PLAN="$(apt-get -s autoremove --purge "${REMOVE[@]}")"
    echo "Packages to be REMOVED:"
    echo "$PLAN" | awk '/^(Remv|Purg) /{print "  " $2}' | sort -u
    # 清单里出现关键软件包就中止
    if grep -Eq '^(Remv|Purg) (openssh-server|network-manager|netplan\.io|systemd-resolved|xfce4|xfce4-session|xorg|lightdm|xserver-xorg-video-dummy|sudo) ' <<<"$PLAN"; then
        die "critical package in removal list, aborted"
    fi
    # 人工确认后才真正删除
    read -r -p "Type YES to remove: " ans </dev/tty
    [ "$ans" = "YES" ] || die "cancelled, nothing removed"
    apt-get autoremove --purge -y "${REMOVE[@]}"
else
    echo "no old desktop found"
fi

# =====================================================================
step "4/9 Create virtual display 1920x1080"
# =====================================================================
mkdir -p /etc/X11/xorg.conf.d
# 旧的 xorg.conf 可能和虚拟显示器冲突, 改名备份
if [ -f /etc/X11/xorg.conf ]; then
    mv /etc/X11/xorg.conf "/etc/X11/xorg.conf.bak.$(date +%s)"
fi
# 删除以前脚本留下的分辨率设置 (现在由下面的配置决定)
rm -f /etc/xdg/autostart/set-1080p.desktop /usr/local/bin/set-1080p

cat > /etc/X11/xorg.conf.d/20-virtual-display.conf <<'EOF'
# 虚拟显卡
Section "Device"
    Identifier "VirtualCard"
    Driver     "dummy"
    VideoRam   256000
EndSection

# 虚拟显示器: 刷新率范围和 1920x1080 时序
Section "Monitor"
    Identifier  "VirtualMonitor"
    HorizSync   5.0 - 1000.0
    VertRefresh 5.0 - 200.0
    Modeline "1920x1080" 173.00 1920 2048 2248 2576 1080 1083 1088 1120 -hsync +vsync
EndSection

# 屏幕: 默认使用 1920x1080, 24 位色
Section "Screen"
    Identifier   "VirtualScreen"
    Device       "VirtualCard"
    Monitor      "VirtualMonitor"
    DefaultDepth 24
    SubSection "Display"
        Depth   24
        Modes   "1920x1080"
        Virtual 1920 1080
    EndSubSection
EndSection

# 指定 X 服务使用上面的虚拟屏幕
Section "ServerLayout"
    Identifier "VirtualLayout"
    Screen     "VirtualScreen"
EndSection
EOF

# =====================================================================
step "5/9 Configure lightdm"
# =====================================================================
mkdir -p /etc/lightdm/lightdm.conf.d
# 删除以前脚本的同类配置, 避免重复
rm -f /etc/lightdm/lightdm.conf.d/50-xfce.conf /etc/lightdm/lightdm.conf.d/60-root-login.conf

# logind-check-graphical=false : 没有真实显卡输出时也启动
# user-session=xfce            : 默认进入 XFCE
# greeter-show-manual-login    : 登录界面可手动输入 root
cat > /etc/lightdm/lightdm.conf.d/50-virtual.conf <<'EOF'
[LightDM]
logind-check-graphical=false

[Seat:*]
user-session=xfce
greeter-session=lightdm-gtk-greeter
greeter-show-manual-login=true
EOF

# 开机自动登录 root, NoMachine 连上就是桌面
if [ "$AUTOLOGIN" = "1" ]; then
    cat >> /etc/lightdm/lightdm.conf.d/50-virtual.conf <<'EOF'
autologin-user=root
autologin-user-timeout=0
autologin-session=xfce
EOF
fi

# 把 lightdm 设为默认显示管理器, 开机进入图形模式
echo /usr/sbin/lightdm > /etc/X11/default-display-manager
systemctl enable --force lightdm
systemctl set-default graphical.target

# =====================================================================
step "6/9 Enable root desktop login"
# =====================================================================
# root 没有可用密码时, 由你手动设置; 已有密码则保留
if passwd -S root | awk '{exit $2=="P"?0:1}'; then
    echo "root already has a password, keeping it"
else
    echo "Set root password (type twice, nothing is shown):"
    until passwd root </dev/tty >/dev/tty 2>&1; do echo "try again"; done
fi

# PAM 默认可能禁止 root 图形登录, 注释掉该限制 (原文件备份到 /root)
for f in /etc/pam.d/lightdm /etc/pam.d/lightdm-autologin; do
    if [ -f "$f" ]; then
        cp -n "$f" "/root/pam-$(basename "$f").bak" || true
        sed -i -E '/^auth.*pam_succeed_if\.so.*user *!= *root/ s/^/#/' "$f"
    fi
done

# 消除 root 登录时的 "mesg: ttyname failed" 提示
if [ -f /root/.profile ]; then
    sed -i 's/^mesg n.*/tty -s \&\& mesg n || true/' /root/.profile
fi
# 之前为 xrdp 写的会话文件, 改名保留
if [ -f /root/.xsession ]; then mv /root/.xsession /root/.xsession.xrdp.bak; fi

# =====================================================================
step "7/9 Disable blanking, lock and sleep"
# =====================================================================
# 禁止系统睡眠、挂起、休眠
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target

# 系统空闲和合盖时不做任何动作
mkdir -p /etc/systemd/logind.conf.d
cat > /etc/systemd/logind.conf.d/99-nosleep.conf <<'EOF'
[Login]
IdleAction=ignore
HandleLidSwitch=ignore
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
EOF

# X 服务层面关闭黑屏和节能
cat > /etc/X11/xorg.conf.d/10-noblank.conf <<'EOF'
Section "ServerFlags"
    Option "BlankTime"   "0"
    Option "StandbyTime" "0"
    Option "SuspendTime" "0"
    Option "OffTime"     "0"
EndSection
EOF

# XFCE 登录后再关闭一次桌面自身的熄屏和锁屏
mkdir -p /usr/local/bin /etc/xdg/autostart
cat > /usr/local/bin/xfce-noblank <<'EOF'
#!/bin/sh
sleep 5
xset s off 2>/dev/null          # 关闭屏幕保护
xset s noblank 2>/dev/null      # 不黑屏
xset -dpms 2>/dev/null          # 关闭显示器节能
set_prop() {
    xfconf-query -c xfce4-power-manager -p "/xfce4-power-manager/$1" -n -t "$2" -s "$3"
}
set_prop dpms-enabled bool false
set_prop blank-on-ac int 0
set_prop blank-on-battery int 0
set_prop inactivity-on-ac uint 14
set_prop lock-screen-suspend-hibernate bool false
EOF
chmod 755 /usr/local/bin/xfce-noblank
cat > /etc/xdg/autostart/xfce-noblank.desktop <<'EOF'
[Desktop Entry]
Type=Application
Name=Disable screen blanking
Exec=/usr/local/bin/xfce-noblank
OnlyShowIn=XFCE;
EOF

# =====================================================================
step "8/9 Install and configure NoMachine"
# =====================================================================
# 停用 xrdp, 避免两个远程桌面同时开 root 会话导致冲突
for s in xrdp xrdp-sesman; do
    if systemctl cat "$s.service" >/dev/null 2>&1; then
        systemctl disable --now "$s" || true
    fi
done

if [ -n "$NX_DEB" ]; then
    apt-get install -y "$NX_DEB"
fi
[ -x /usr/NX/bin/nxserver ] || die "NoMachine is not installed"

# 指定 NoMachine 使用 XFCE
CFG=/usr/NX/etc/node.cfg
if [ -f "$CFG" ]; then
    [ -f "$CFG.bak" ] || cp "$CFG" "$CFG.bak"
    LINE='DefaultDesktopCommand "/usr/bin/startxfce4"'
    if grep -Eq '^#?DefaultDesktopCommand ' "$CFG"; then
        sed -i -E "s|^#?DefaultDesktopCommand .*|$LINE|" "$CFG"
    else
        echo "$LINE" >> "$CFG"
    fi
fi
# 恢复开机自启 (之前可能被设为手动), 然后重启服务
/usr/NX/bin/nxserver --startmode automatic || echo "WARNING: startmode failed"
/usr/NX/bin/nxserver --restart || echo "WARNING: restart failed, check subscription"

# =====================================================================
step "9/9 Firewall"
# =====================================================================
# 仅当 ufw 已启用时放行 NoMachine 端口 (建议自行限制来源 IP)
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
    ufw allow 4000/tcp
else
    echo "ufw inactive, skipped"
fi

echo
echo "Done. Log: $LOG"
echo "Now run: reboot"
echo "After reboot check:  systemctl is-active lightdm"
echo "                     DISPLAY=:0 XAUTHORITY=/root/.Xauthority xrandr"
echo "Then connect NoMachine client to SERVER_IP:4000 (user root)"
