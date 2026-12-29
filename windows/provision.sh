#!/bin/sh
# Prepares Bunker's own WSL system (Ubuntu 24.04). Run as root inside it; safe to run again.
# windows/install.ps1 calls this. Nothing outside this WSL system is touched.
set -eu
BUN_VERSION="1.5.0"
USER_NAME="bunker"
export DEBIAN_FRONTEND=noninteractive

id "$USER_NAME" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$USER_NAME"

# Interop is off on purpose: with it on, any command an agent runs could start a Windows program, which is
# outside every Linux sandbox. The Windows drives are not mounted either: Bunker sees only the folders the user
# shares with it (windows/share.sh), which are listed in /etc/fstab.
cat > /etc/wsl.conf <<CONF
[boot]
systemd=true
[user]
default=$USER_NAME
[interop]
enabled=false
appendWindowsPath=false
[automount]
enabled=false
mountFsTab=true
CONF

apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  bubblewrap ca-certificates curl ffmpeg git imagemagick lsof openssl procps python3 unzip xz-utils zstd >/dev/null
# What the agents' Chromium needs: the list Playwright gives for Ubuntu 24.04. It is installed here so that nothing
# from Bunker's own folder, which its agents could change, ever has to run as root.
apt-get install -y -qq --no-install-recommends \
  fonts-freefont-ttf fonts-ipafont-gothic fonts-liberation fonts-noto-color-emoji fonts-tlwg-loma-otf fonts-unifont \
  fonts-wqy-zenhei libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 \
  libdbus-1-3 libdrm2 libfontconfig1 libfreetype6 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 \
  libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 >/dev/null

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
