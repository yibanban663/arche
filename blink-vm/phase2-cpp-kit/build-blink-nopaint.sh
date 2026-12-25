#!/usr/bin/env bash
# Arche 3.0 Phase 2 — Automated Chromium `Blink-NoPaint` headless_shell Builder
# Run on a dedicated Linux x86_64 build host (>=32 vCPU, >=64 GB RAM, >=250 GB NVMe SSD).
set -euo pipefail

WORK_DIR="${ARCHE_CHROMIUM_DIR:-/opt/chromium-nopaint}"
KIT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "[arche-3.0-build] Checking host resources..."
AVAIL_GB=$(df -BG "${WORK_DIR%/*}" 2>/dev/null | awk 'NR==2 {gsub("G","",$4); print $4}' || echo 0)
RAM_GB=$(free -g | awk '/Mem:/ {print $2}')
echo "  Free disk: ${AVAIL_GB} GB | Total RAM: ${RAM_GB} GB | CPUs: $(nproc)"
if [ "${AVAIL_GB:-0}" -lt 200 ] || [ "${RAM_GB:-0}" -lt 32 ]; then
  echo "ERROR: Building Chromium requires >=200 GB free disk and >=32 GB RAM."
  exit 1
fi

mkdir -p "$WORK_DIR"
cd "$WORK_DIR"

if [ ! -d depot_tools ]; then
  git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git
fi
export PATH="$WORK_DIR/depot_tools:$PATH"

if [ ! -d src ]; then
  echo "[arche-3.0-build] Fetching Chromium source (--nohooks --no-history for minimal footprint)..."
  fetch --nohooks --no-history chromium
fi

cd src
./build/install-build-deps.sh --no-prompt --no-chromeos-fonts || true
gclient runhooks

echo "[arche-3.0-build] Applying Arche 3.0 Blink-NoPaint C++ patches (if present in $KIT_DIR/patches)..."
if [ -d "$KIT_DIR/patches" ]; then
  for p in "$KIT_DIR/patches"/*.patch; do
    [ -e "$p" ] || continue
    git apply --check "$p" && git apply "$p"
  done
fi

mkdir -p out/NoPaint
cp "$KIT_DIR/args.gn" out/NoPaint/args.gn
gn gen out/NoPaint

echo "[arche-3.0-build] Building headless_shell (Blink-NoPaint)..."
autoninja -C out/NoPaint headless_shell

echo "[arche-3.0-build] DONE! Binary at: $WORK_DIR/src/out/NoPaint/headless_shell"
ls -lh out/NoPaint/headless_shell
