#!/bin/sh
set -eu

STORE_ROOT="${CLOUD_COMPUTER_STORE_ROOT:-/computer-store}"
WORKSPACE_ROOT="${CLOUD_COMPUTER_WORKSPACE:-/workspace}"
BOX_HOME="${CLOUD_COMPUTER_BOX_HOME:-/home/box}"
BOX_UID="${CLOUD_COMPUTER_BOX_UID:-1000}"
BOX_GID="${CLOUD_COMPUTER_BOX_GID:-1000}"

umask 0022

# Lock /computer-store strictly to root:root 0700 so unprivileged box processes cannot touch snapshots or auth.
mkdir -p \
  "$STORE_ROOT" \
  "$STORE_ROOT/blobs" \
  "$STORE_ROOT/snapshots" \
  "$STORE_ROOT/apt/archives/partial" \
  "$STORE_ROOT/apt/lists/partial"
chown -R 0:0 "$STORE_ROOT"
chmod 0700 "$STORE_ROOT"

# Ensure operational directories exist and are owned by box:box (uid 1000).
mkdir -p \
  "$WORKSPACE_ROOT" \
  "$BOX_HOME" \
  "$BOX_HOME/Downloads" \
  "$BOX_HOME/Documents" \
  "$BOX_HOME/Desktop" \
  /usr/local \
  /usr/local/bin \
  /usr/local/lib

chown "$BOX_UID:$BOX_GID" \
  "$WORKSPACE_ROOT" \
  "$BOX_HOME" \
  "$BOX_HOME/Downloads" \
  "$BOX_HOME/Documents" \
  "$BOX_HOME/Desktop" \
  /usr/local \
  /usr/local/bin \
  /usr/local/lib

# Seed default XFCE4 config on first boot without overwriting user/snapshot changes.
if [ -d /usr/share/cloud-computer-desktop/config ] && [ ! -d "$BOX_HOME/.config/xfce4" ]; then
  mkdir -p "$BOX_HOME/.config"
  cp -rn /usr/share/cloud-computer-desktop/config/* "$BOX_HOME/.config/" || true
  chown -R "$BOX_UID:$BOX_GID" "$BOX_HOME/.config"
fi

# Clean stale X11/Chromium locks left by an unclean container stop.
rm -f /tmp/.X*-lock /tmp/.X11-unix/X* 2>/dev/null || true
find "$BOX_HOME" -maxdepth 3 \( -name 'SingletonLock' -o -name 'SingletonSocket' -o -name 'SingletonCookie' \) -delete 2>/dev/null || true

cd "$WORKSPACE_ROOT"
exec "$@"
