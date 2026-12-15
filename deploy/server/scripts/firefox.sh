#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo '请以 root 身份运行此脚本' >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates wget gpg

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
key=/etc/apt/keyrings/packages.mozilla.org.asc
wget -qO "$tmp/mozilla.asc" https://packages.mozilla.org/apt/repo-signing-key.gpg
gpg --homedir "$tmp" --batch --with-colons --show-keys "$tmp/mozilla.asc" > "$tmp/keys"
fingerprint=$(awk -F: '$1 == "pub" {primary=1} $1 == "fpr" && primary {print $10; primary=0}' "$tmp/keys")
if [ "$fingerprint" != '35BAA0B33E9EB396F59CA838C0BA5CE6DC6315A3' ]; then
  echo 'Mozilla 签名密钥指纹不匹配，已停止安装' >&2
  exit 1
fi

install -d -m 0755 /etc/apt/keyrings /etc/apt/sources.list.d /etc/apt/preferences.d
install -m 0644 "$tmp/mozilla.asc" "$key"
printf 'deb [signed-by=%s] https://packages.mozilla.org/apt mozilla main\n' "$key" > /etc/apt/sources.list.d/mozilla.list
cat > /etc/apt/preferences.d/mozilla <<'EOF'
Package: *
Pin: origin packages.mozilla.org
Pin-Priority: 1000

Package: firefox
Pin: release o=Ubuntu
Pin-Priority: -1
EOF

apt-get update
apt-get install -y --allow-downgrades firefox firefox-l10n-zh-cn fonts-noto-cjk
if command -v snap >/dev/null 2>&1 && snap list firefox >/dev/null 2>&1; then
  snap remove firefox
fi
