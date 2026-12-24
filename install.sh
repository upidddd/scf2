#!/usr/bin/env bash
# Installs scf2 into a Vencord build for Vesktop: clones Vencord (once), copies the plugin, builds.
# VENCORD_DIR=/somewhere ./install.sh to use another folder (default: ~/Vencord).
[ -n "$BASH_VERSION" ] || exec bash "$0" "$@"   # started as: sh install.sh
set -euo pipefail

VENCORD_DIR="${VENCORD_DIR:-$HOME/Vencord}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

need() {
    command -v "$1" >/dev/null 2>&1 || { echo "Missing $1: $2" >&2; exit 1; }
}
need git "install git with your package manager"
need node "install Node.js 20 or newer (https://nodejs.org)"
need npm "it comes with Node.js"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || { echo "Node.js $(node -v) is too old, install 20 or newer (https://nodejs.org)" >&2; exit 1; }
# pnpm: the installed one, or run through npx (no global install, no sudo needed)
if command -v pnpm >/dev/null 2>&1; then
    pnpm() { command pnpm "$@"; }
else
    echo "pnpm is not installed, running it through npx"
    pnpm() { npx --yes pnpm "$@"; }
fi
command -v pactl >/dev/null 2>&1 || echo "Note: pactl is not installed (pulseaudio-utils). The plugin needs it on PulseAudio and for the device names."

if [ ! -d "$VENCORD_DIR/.git" ]; then
    echo "Cloning Vencord into $VENCORD_DIR…"
    git clone --depth 1 https://github.com/Vendicated/Vencord.git "$VENCORD_DIR"
fi

mkdir -p "$VENCORD_DIR/src/userplugins"
# the plugin was called screenshareAudio before; scf2 takes its settings over
rm -rf "$VENCORD_DIR/src/userplugins/screenshareAudio" "$VENCORD_DIR/src/userplugins/scf2"
cp -r "$HERE/scf2" "$VENCORD_DIR/src/userplugins/scf2"

cd "$VENCORD_DIR"
VENCORD_DIR="$PWD"          # the final message needs the full path, also for a relative VENCORD_DIR
echo "Building Vencord…"
pnpm install --frozen-lockfile
pnpm build

cat <<EOF

Done. Now point Vesktop at this build (once):
  1. Vesktop: Settings > Vesktop Settings > Developer Options > Open Developer Settings
  2. Vencord Location > Change > choose $VENCORD_DIR/dist
  3. Restart Vesktop, then Settings > Vencord > Plugins > scf2 > turn it on.

To update later: git pull here, then run ./install.sh again and restart Vesktop.
EOF
