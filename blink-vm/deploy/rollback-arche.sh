#!/usr/bin/env bash
# Arche 3.4.1 Safe Rollback / Switch Script (Standard Compose Orchestration)
# Usage:
#   ./rollback-arche.sh arche:v3.4.0-prod
set -euo pipefail

TARGET_IMAGE="${1:-${ARCHE_IMAGE:-arche:v3.4.0-prod}}"
COMPOSE_DIR="${COMPOSE_DIR:-/opt/builds/col178/rewrite/dd/deployment/docker}"
COMPOSE_BASE="${COMPOSE_DIR}/docker-compose.yaml"
COMPOSE_OVERLAY="${COMPOSE_DIR}/docker-compose.arche-sync.yaml"

if ! docker image inspect "${TARGET_IMAGE}" >/dev/null 2>&1; then
  echo "[ERROR] Image ${TARGET_IMAGE} not found locally!"
  docker images arche --format 'table {{.Repository}}:{{.Tag}}\t{{.ID}}\t{{.CreatedAt}}'
  exit 1
fi

echo "[1/3] Switching arche-v3-blink -> ${TARGET_IMAGE} via standard compose..."
cd "${COMPOSE_DIR}"
ARCHE_IMAGE="${TARGET_IMAGE}" docker compose -f "${COMPOSE_BASE}" -f "${COMPOSE_OVERLAY}" up -d --no-deps arche-v3-blink

echo "[2/3] Waiting for arche-v3-blink healthy status..."
for i in $(seq 1 30); do
  st=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' arche-v3-blink 2>/dev/null || echo "missing")
  if [ "${st}" = "healthy" ]; then
    echo "[OK] arche-v3-blink is healthy (${TARGET_IMAGE})"
    break
  fi
  if [ "${i}" -eq 30 ]; then
    echo "[ERROR] Timeout waiting for healthy status (last=${st})"
    docker logs --tail 30 arche-v3-blink || true
    exit 1
  fi
  sleep 2
done

echo "[3/3] Internal healthz check:"
docker exec arche-v3-blink node -e "fetch('http://127.0.0.1:18210/rbi/healthz').then(r=>r.text()).then(console.log)"
