#!/usr/bin/env bash
# Arche 3.3 Hardened Production Build & Deploy Script for 10.1.1.186
set -euo pipefail

APP_DIR="${APP_DIR:-/tmp/arche-blink-vm}"
IMAGE="${IMAGE:-arche:v3.3.1-prod}"
MODE="${SPLIT_ISOLATION_MODE:-iframe-mux}"
ADMIN_SECRET="${DD_RBI_ARCH_ADMIN_SECRET:-}"
COOKIE_SECRET="${SPLIT_COOKIE_SECRET:-${ADMIN_SECRET}}"
REDIS_URL="${SPLIT_REDIS_URL:-}"
SECCOMP_PROFILE="${SECCOMP_PROFILE:-}"

echo "[1/4] Building Docker image ${IMAGE} from ${APP_DIR}..."
docker build -t "${IMAGE}" "${APP_DIR}"

echo "[2/4] Deploying arche-v3-blink (:18210, mode=${MODE}, non-root)..."
docker rm -f arche-v3-blink 2>/dev/null || true
SEC_ARGS=(--security-opt no-new-privileges:true)
if [ -n "${SECCOMP_PROFILE}" ] && [ -f "${SECCOMP_PROFILE}" ]; then
  SEC_ARGS+=(--security-opt "seccomp=${SECCOMP_PROFILE}")
fi
docker run -d --name arche-v3-blink --restart unless-stopped \
  "${SEC_ARGS[@]}" \
  --shm-size 1g --memory=8g --cpus=8 -p 18210:18210 \
  -v /sys/kernel/mm/ksm:/sys/kernel/mm/ksm:ro \
  -e SPLIT_PORT=18210 \
  -e SPLIT_ORIGIN=http://10.1.1.192 \
  -e SPLIT_ISOLATION_MODE="${MODE}" \
  -e SPLIT_BROWSER_POOL=4 \
  -e SPLIT_SHARDS_PER_BROWSER=4 \
  -e SPLIT_MUX_MAX_SLOTS=100 \
  -e SPLIT_MUX_HOSTS_PER_BROWSER=4 \
  -e SPLIT_MAX_HOT_PER_USER="${SPLIT_MAX_HOT_PER_USER:-3}" \
  -e SPLIT_ADMIN_SECRET="${ADMIN_SECRET}" \
  -e SPLIT_COOKIE_SECRET="${COOKIE_SECRET}" \
  -e SPLIT_REDIS_URL="${REDIS_URL}" \
  -e SPLIT_KSM_PRELOAD=/app-blink/native/libarche_ksm.so \
  "${IMAGE}"

echo "[3/4] Waiting for /rbi/healthz..."
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18210/rbi/healthz; then
    echo ""
    echo "[OK] arche-v3-blink (:18210) is healthy!"
    break
  fi
  sleep 1
done

echo "[4/4] Current stats:"
curl -sf http://127.0.0.1:18210/rbi/stats | head -n 45
echo ""
