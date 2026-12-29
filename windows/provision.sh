#!/bin/sh
# Prepares Bunker's own WSL system (Ubuntu 24.04). Run as root inside it; safe to run again.
# windows/install.ps1 calls this. Nothing outside this WSL system is touched.
set -eu
BUN_VERSION="1.5.0"
USER_NAME="bunker"
export DEBIAN_FRONTEND=noninteractive

id "$USER_NAME" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$USER_NAME"

# Interop is off on purpose: with it on, any command an agent runs could start a Windows program, which is
# outside every Linux sandbox. Windows folders stay readable under /mnt.
cat > /etc/wsl.conf <<CONF
[boot]
systemd=true
[user]
default=$USER_NAME
[interop]
enabled=false
appendWindowsPath=false
[automount]
enabled=true
options=metadata,umask=022
CONF

apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  bubblewrap ca-certificates curl ffmpeg git imagemagick lsof openssl procps python3 unzip xz-utils zstd >/dev/null

if [ "$(/usr/local/bin/bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
  work="$(mktemp -d)"
  curl -fsSL -o "$work/bun.zip" "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip"
  unzip -q "$work/bun.zip" -d "$work"
  install -m 755 "$work/bun-linux-x64/bun" /usr/local/bin/bun
  ln -sf bun /usr/local/bin/bunx
  rm -rf "$work"
fi

if [ ! -x /usr/local/bin/uv ]; then
  curl -fsSL https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-unknown-linux-gnu.tar.gz |
    tar -xz -C /usr/local/bin --strip-components=1
fi

echo "bun $(bun --version), $(uv --version), $(bwrap --version), $(ffmpeg -version | head -1 | cut -d' ' -f1-3)"
