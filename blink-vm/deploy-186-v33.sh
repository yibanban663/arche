#!/usr/bin/env bash
# Arche 3.3 One-Command Build, Deploy & P0 60-Site Benchmark Script for 10.1.1.186
# Usage (after VPN/intranet connects to 10.1.1.186):
#   bash deploy-186-v33.sh
set -euo pipefail

APP_DIR="${APP_DIR:-/tmp/arche-blink-vm}"
IMAGE="${IMAGE:-arche:v3.3.0-mux}"
MODE="${SPLIT_ISOLATION_MODE:-iframe-mux}"
ADMIN_SECRET="${DD_RBI_ARCH_ADMIN_SECRET:-}"
REDIS_URL="${SPLIT_REDIS_URL:-}"

echo "[1/4] Building Docker image ${IMAGE} from ${APP_DIR}..."
docker build -t "${IMAGE}" "${APP_DIR}"

echo "[2/4] Deploying arche-v3-blink (:18210, mode=${MODE})..."
docker rm -f arche-v3-blink 2>/dev/null || true
docker run -d --name arche-v3-blink --restart unless-stopped \
  --cap-drop=ALL --security-opt no-new-privileges:true --security-opt seccomp=unconfined \
  --shm-size 512m --memory=8g --cpus=8 -p 18210:18210 \
  -v /sys/kernel/mm/ksm:/sys/kernel/mm/ksm:ro \
  -e SPLIT_PORT=18210 \
  -e SPLIT_ORIGIN=http://10.1.1.192 \
  -e SPLIT_ISOLATION_MODE="${MODE}" \
  -e SPLIT_BROWSER_POOL=4 \
  -e SPLIT_SHARDS_PER_BROWSER=4 \
  -e SPLIT_MUX_MAX_SLOTS=100 \
  -e SPLIT_MUX_HOSTS_PER_BROWSER=4 \
  -e SPLIT_ADMIN_SECRET="${ADMIN_SECRET}" \
  -e SPLIT_REDIS_URL="${REDIS_URL}" \
  -e SPLIT_KSM_PRELOAD=/app-blink/native/libarche_ksm.so \
  "${IMAGE}"

echo "[3/4] Waiting for /rbi/healthz..."
for i in $(seq 1 20); do
  if curl -sf http://127.0.0.1:18210/rbi/healthz; then
    echo ""
    echo "[OK] arche-v3-blink (:18210) is healthy!"
    break
  fi
  sleep 1
done

echo "[4/4] Current stats:"
curl -sf http://127.0.0.1:18210/rbi/stats | head -n 40
echo ""
echo "Ready! To run the P0 60-site benchmark against ${IMAGE}:"
echo "  docker run --rm --network host -e ARCHE_IMAGE=${IMAGE} ... (your existing 60-site harness)"
