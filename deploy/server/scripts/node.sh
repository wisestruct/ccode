#!/bin/sh
set -eu

node_version="22.14.0"
bun_version="1.4.3"
script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
mkdir -p "${script_dir}/../tools"
tools_dir="$(CDPATH= cd -- "${script_dir}/../tools" && pwd)"

case "$(uname -m)" in
  x86_64 | amd64)
    node_arch="x64"
    bun_package="bun-linux-x64-baseline"
    ;;
  aarch64 | arm64)
    node_arch="arm64"
    bun_package="bun-linux-aarch64"
    ;;
  *)
    echo "Unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

download() {
  output="${tools_dir}/$1"
  if [ -f "$output" ]; then
    echo "Already downloaded: $output"
    return
  fi

  temporary="${tools_dir}/.$1.tmp"
  curl --fail --location --retry 3 --connect-timeout 15 \
    --output "$temporary" "$2"
  mv "$temporary" "$output"
  echo "Downloaded: $output"
}

node_archive="node-v${node_version}-linux-${node_arch}.tar.xz"
bun_archive="${bun_package}-${bun_version}.tgz"
download "$node_archive" \
  "https://npmmirror.com/mirrors/node/v${node_version}/${node_archive}"
download "$bun_archive" \
  "https://cdn.npmmirror.com/packages/%40oven/${bun_package}/${bun_version}/${bun_archive}"


curl --proto '=https' --proto-redir '=https' -fL --retry 3 -C - \
  -o tools/NVIDIA-Linux-x86_64-580.95.05.run \
  https://download.nvidia.com/XFree86/Linux-x86_64/580.95.05/NVIDIA-Linux-x86_64-580.95.05.run