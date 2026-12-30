#!/usr/bin/env bash
# ==============================================================================
#  Arche 3.3 (原刻) · Linux / macOS 图形化一键安装部署、全球网站测试与卸载脚本
#  支持：
#    1. 图形化菜单模式（默认自动启用 whiptail/dialog 弹窗，无则渲染全彩终端图形菜单）
#    2. 浏览器暗夜 Web 图形控制台模式：bash install-arche.sh --ui
#    3. 静默一键命令：
#         bash install-arche.sh --install --url https://cn.bing.com
#         bash install-arche.sh --switch-url https://github.com
#         bash install-arche.sh --status
#         bash install-arche.sh --uninstall [--purge]
# ==============================================================================
set -euo pipefail

CONTAINER_NAME="arche-v3-blink"
BASE_IMAGE="arche:v1.0.0"
PROD_IMAGE="arche:v3.3.1-prod"
REPO_URL="${ARCHE_REPO_URL:-https://github.com/yibanban663/arche.git}"
REPO_BRANCH="${ARCHE_REPO_BRANCH:-feat/arche-3.0-true-blink}"
DATA_DIR="${HOME}/.arche-v3"
CONF_FILE="${DATA_DIR}/env.conf"

# Default settings (overridden by CONF_FILE and CLI flags)
TARGET_URL="${SPLIT_ORIGIN:-https://cn.bing.com}"
PORT="${SPLIT_PORT:-18210}"
ISOLATION_MODE="${SPLIT_ISOLATION_MODE:-iframe-mux}"
MEM_LIMIT="${ARCHE_MEM_LIMIT:-4g}"
CPU_LIMIT="${ARCHE_CPU_LIMIT:-4}"
MAX_HOT="${SPLIT_MAX_HOT_PER_USER:-3}"
L0_LAZY="${SPLIT_L0_LAZY_PUBLIC:-0}"
USE_CN_MIRROR="${ARCHE_CN_MIRROR:-1}"
ADMIN_SECRET=""
REPO_DIR=""

# Colors
C_RESET='\033[0m'
C_BOLD='\033[1m'
C_GREEN='\033[1;32m'
C_CYAN='\033[1;36m'
C_YELLOW='\033[1;33m'
C_RED='\033[1;31m'
C_DIM='\033[2m'

mkdir -p "${DATA_DIR}"
if [ -f "${CONF_FILE}" ]; then
  # shellcheck disable=SC1090
  source "${CONF_FILE}" || true
fi

gen_secret() {
  if command -v openssl >/dev/null 2>&1; then
    echo "arche-$(openssl rand -hex 16)"
  else
    echo "arche-$(date +%s)-$$-$RANDOM"
  fi
}

[ -n "${ADMIN_SECRET}" ] || ADMIN_SECRET="$(gen_secret)"

save_conf() {
  mkdir -p "${DATA_DIR}"
  cat > "${CONF_FILE}" <<EOF
TARGET_URL='${TARGET_URL}'
PORT='${PORT}'
ISOLATION_MODE='${ISOLATION_MODE}'
MEM_LIMIT='${MEM_LIMIT}'
CPU_LIMIT='${CPU_LIMIT}'
MAX_HOT='${MAX_HOT}'
L0_LAZY='${L0_LAZY}'
USE_CN_MIRROR='${USE_CN_MIRROR}'
ADMIN_SECRET='${ADMIN_SECRET}'
REPO_DIR='${REPO_DIR}'
EOF
  chmod 600 "${CONF_FILE}"
}

detect_repo_dir() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  for cand in "${REPO_DIR}" "$(cd "${script_dir}/.." 2>/dev/null && pwd || true)" "$(pwd)" "${DATA_DIR}/repo"; do
    if [ -n "${cand}" ] && [ -f "${cand}/blink-vm/server.js" ] && [ -f "${cand}/Dockerfile" ]; then
      REPO_DIR="${cand}"
      return 0
    fi
  done
  return 1
}

ensure_repo() {
  if detect_repo_dir; then
    echo -e "${C_GREEN}[OK]${C_RESET} 检测到本地 Arche 仓库：${REPO_DIR}"
    return 0
  fi
  echo -e "${C_CYAN}[INFO]${C_RESET} 未检测到本地仓库，正在从 GitHub 拉取 Arche 3.3 源码..."
  rm -rf "${DATA_DIR}/repo"
  git clone --depth 1 -b "${REPO_BRANCH}" "${REPO_URL}" "${DATA_DIR}/repo"
  REPO_DIR="${DATA_DIR}/repo"
  save_conf
}

require_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    echo -e "${C_RED}[ERR]${C_RESET} 未安装 Docker，请先安装 Docker（https://docs.docker.com/engine/install/）"
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    echo -e "${C_RED}[ERR]${C_RESET} Docker 服务未启动或当前用户无权访问 Docker，请先启动 dockerd。"
    exit 1
  fi
}

normalize_url() {
  local raw="$1"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  if [[ ! "${raw}" =~ ^https?:// ]]; then
    raw="https://${raw}"
  fi
  echo "${raw%/}"
}

start_container() {
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true

  local sec_args=(--security-opt no-new-privileges:true)
  local seccomp_file="${REPO_DIR}/docker/seccomp-chromium.json"
  if [ -f "${seccomp_file}" ]; then
    sec_args+=(--security-opt "seccomp=${seccomp_file}")
  fi
  local ksm_args=()
  if [ -d /sys/kernel/mm/ksm ]; then
    ksm_args+=(-v /sys/kernel/mm/ksm:/sys/kernel/mm/ksm:ro)
    if [ -w /sys/kernel/mm/ksm/run ]; then echo 1 > /sys/kernel/mm/ksm/run 2>/dev/null || true; fi
  fi

  docker run -d --name "${CONTAINER_NAME}" --restart unless-stopped \
    "${sec_args[@]}" \
    "${ksm_args[@]}" \
    --shm-size 1g --memory="${MEM_LIMIT}" --memory-swap="${MEM_LIMIT}" --cpus="${CPU_LIMIT}" \
    -p "${PORT}:18210" \
    -e SPLIT_PORT=18210 \
    -e SPLIT_ORIGIN="${TARGET_URL}" \
    -e SPLIT_ISOLATION_MODE="${ISOLATION_MODE}" \
    -e SPLIT_BROWSER_POOL=2 \
    -e SPLIT_SHARDS_PER_BROWSER=2 \
    -e SPLIT_MUX_MAX_SLOTS=100 \
    -e SPLIT_MUX_HOSTS_PER_BROWSER=4 \
    -e SPLIT_MAX_HOT_PER_USER="${MAX_HOT}" \
    -e SPLIT_L0_LAZY_PUBLIC="${L0_LAZY}" \
    -e SPLIT_ADMIN_SECRET="${ADMIN_SECRET}" \
    -e SPLIT_COOKIE_SECRET="${ADMIN_SECRET}" \
    "${PROD_IMAGE}" >/dev/null

  echo -ne "${C_CYAN}[INFO]${C_RESET} 正在等待 Arche 3.3 健康探活 "
  for _ in $(seq 1 35); do
    if curl -sf "http://127.0.0.1:${PORT}/rbi/healthz" 2>/dev/null | grep -q '"ok":true'; then
      echo -e " ${C_GREEN}就绪！${C_RESET}"
      return 0
    fi
    echo -n "."
    sleep 1
  done
  echo ""
  echo -e "${C_RED}[ERR]${C_RESET} 容器启动超时，最近日志："
  docker logs --tail 25 "${CONTAINER_NAME}" || true
  return 1
}

do_install() {
  require_docker
  TARGET_URL="$(normalize_url "${TARGET_URL}")"
  ensure_repo
  save_conf

  echo -e "${C_CYAN}────────────────────────────────────────────────────────────────${C_RESET}"
  echo -e "${C_BOLD}  开始一键安装部署 Arche 3.3（${ISOLATION_MODE} · ${MEM_LIMIT} · :${PORT}）${C_RESET}"
  echo -e "  目标测试网站：${C_GREEN}${TARGET_URL}${C_RESET}"
  echo -e "${C_CYAN}────────────────────────────────────────────────────────────────${C_RESET}"

  if ! docker image inspect "${BASE_IMAGE}" >/dev/null 2>&1; then
    echo -e "${C_CYAN}[1/3]${C_RESET} 首次构建浏览器底座镜像 ${BASE_IMAGE}..."
    docker build -t "${BASE_IMAGE}" "${REPO_DIR}"
  else
    echo -e "${C_GREEN}[1/3]${C_RESET} 复用已有本地底座镜像 ${BASE_IMAGE}"
  fi

  if [ -f "${REPO_DIR}/blink-vm/native/arche_ksm.c" ] && command -v gcc >/dev/null 2>&1 && [ "$(uname -s)" = "Linux" ]; then
    gcc -O2 -shared -fPIC -Wall -Wextra -o "${REPO_DIR}/blink-vm/native/libarche_ksm.so" "${REPO_DIR}/blink-vm/native/arche_ksm.c" -ldl 2>/dev/null || true
  fi

  echo -e "${C_CYAN}[2/3]${C_RESET} 构建 Arche 3.3 镜像 ${PROD_IMAGE}..."
  local npm_arg=()
  if [ "${USE_CN_MIRROR}" = "1" ]; then
    npm_arg=(--build-arg NPM_REGISTRY=https://registry.npmmirror.com)
  fi
  docker build --build-arg "BASE_IMAGE=${BASE_IMAGE}" "${npm_arg[@]}" -t "${PROD_IMAGE}" "${REPO_DIR}/blink-vm"

  echo -e "${C_CYAN}[3/3]${C_RESET} 启动非 root 沙箱隔离容器 ${CONTAINER_NAME}..."
  start_container

  echo ""
  echo -e "${C_GREEN}╔══════════════════════════════════════════════════════════════╗${C_RESET}"
  echo -e "${C_GREEN}║  ✅ Arche 3.3 安装部署成功！可直接开始全球网站测试            ║${C_RESET}"
  echo -e "${C_GREEN}╠══════════════════════════════════════════════════════════════╣${C_RESET}"
  echo -e "${C_GREEN}║${C_RESET}  隔离预览地址：${C_BOLD}http://127.0.0.1:${PORT}/${C_RESET}"
  echo -e "${C_GREEN}║${C_RESET}  当前测试目标：${TARGET_URL}"
  echo -e "${C_GREEN}║${C_RESET}  管理密钥(统计)：${ADMIN_SECRET}"
  echo -e "${C_GREEN}╚══════════════════════════════════════════════════════════════╝${C_RESET}"
}

do_switch_url() {
  require_docker
  TARGET_URL="$(normalize_url "$1")"
  detect_repo_dir || true
  save_conf
  if ! docker image inspect "${PROD_IMAGE}" >/dev/null 2>&1; then
    echo -e "${C_YELLOW}[WARN]${C_RESET} 未检测到 ${PROD_IMAGE}，将自动执行完整安装..."
    do_install
    return
  fi
  echo -e "${C_CYAN}[INFO]${C_RESET} 正在切换隔离目标网站 -> ${C_BOLD}${TARGET_URL}${C_RESET}"
  start_container
  echo -e "${C_GREEN}[OK]${C_RESET} 切换成功！请打开：${C_BOLD}http://127.0.0.1:${PORT}/${C_RESET}"
}

do_status() {
  require_docker
  echo -e "${C_CYAN}═══ Arche 3.3 运行状态与安全体检 ═══${C_RESET}"
  docker ps -a --filter "name=^/${CONTAINER_NAME}$" --format "容器：{{.Names}} | 状态：{{.Status}} | 镜像：{{.Image}}"
  echo "当前目标：${TARGET_URL} | 预览地址：http://127.0.0.1:${PORT}/"
  if curl -sf "http://127.0.0.1:${PORT}/rbi/healthz" >/dev/null 2>&1; then
    local js_code pub_code ssrf_code
    js_code="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/rbi/m/test.js" || echo 000)"
    pub_code="$(curl -sS -o /dev/null -w '%{http_code}' -H 'X-Forwarded-For: 203.0.113.10' -H 'X-RBI-Client-IP: 203.0.113.10' "http://127.0.0.1:${PORT}/rbi/stats" || echo 000)"
    ssrf_code="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/rbi/x/aHR0cDovLzE2OS4yNTQuMTY5LjI1NC9sYXRlc3QvbWV0YS1kYXRhLw" || echo 000)"
    echo -e "  • 源站 JS 拦截 (/rbi/m/*.js)：HTTP ${js_code} (预期 403)"
    echo -e "  • 公网运维鉴权 (/rbi/stats) ：HTTP ${pub_code} (预期 401)"
    echo -e "  • 跨站 SSRF 拦截 (/rbi/x/)  ：HTTP ${ssrf_code} (预期 403)"
    curl -sf -H "X-Admin-Secret: ${ADMIN_SECRET}" "http://127.0.0.1:${PORT}/rbi/stats" | grep -E 'isolationMode|browserPool|blinkPssMB|memBudgetMB|activeSessions|jsBlocked' || true
  else
    echo -e "${C_YELLOW}[WARN]${C_RESET} 服务当前未运行。"
  fi
}

do_uninstall() {
  local purge="${1:-0}"
  require_docker
  echo -e "${C_YELLOW}═══ 开始一键彻底卸载 Arche 3.3 ═══${C_RESET}"
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 && echo -e "${C_GREEN}[OK]${C_RESET} 已停止并删除容器 ${CONTAINER_NAME}" || echo -e "${C_DIM}[INFO] 容器不存在${C_RESET}"
  if [ "${purge}" = "1" ]; then
    docker rmi -f "${PROD_IMAGE}" "${BASE_IMAGE}" >/dev/null 2>&1 && echo -e "${C_GREEN}[OK]${C_RESET} 已删除镜像 ${PROD_IMAGE} / ${BASE_IMAGE}" || true
    rm -rf "${DATA_DIR}" && echo -e "${C_GREEN}[OK]${C_RESET} 已清理配置与缓存目录 ${DATA_DIR}"
  fi
  echo -e "${C_GREEN}✅ 卸载完成，系统已恢复干净状态！${C_RESET}"
}

launch_web_ui() {
  ensure_repo
  local ui_port="${ARCHE_UI_PORT:-18299}"
  if command -v go >/dev/null 2>&1; then
    echo -e "${C_GREEN}[OK]${C_RESET} 正在启动 Arche 3.3 暗夜图形化 Web 控制台：${C_BOLD}http://127.0.0.1:${ui_port}/${C_RESET}"
    (cd "${REPO_DIR}/installer/gui" && go run . --bind 0.0.0.0 --port "${ui_port}" --no-open)
  else
    echo -e "${C_RED}[ERR]${C_RESET} 启动源码版 Web 控制台需要 Go 1.22+，或直接下载 GitHub Release 中的预编译二进制运行。"
    exit 1
  fi
}

# Interactive Graphical Menu (whiptail dialog if available, otherwise rich ANSI box UI)
interactive_menu() {
  if command -v whiptail >/dev/null 2>&1 && [ -t 1 ]; then
    while true; do
      local status_hint="未运行"
      if docker ps --filter "name=^/${CONTAINER_NAME}$" --filter "status=running" -q 2>/dev/null | grep -q .; then
        status_hint="运行中 :${PORT} -> ${TARGET_URL}"
      fi
      local choice
      choice=$(whiptail --title "Arche 3.3 原刻 · 一键部署与全球网站测试台" \
        --menu "当前状态：${status_hint}\n请选择操作：" 19 70 6 \
        "1" "🚀 一键安装并启动 Arche 3.3" \
        "2" "🌐 切换全球测试网站 URL（支持任意站点）" \
        "3" "🔍 查看运行状态与 0-JS 安全体检" \
        "4" "🖥️  启动浏览器图形化 Web 控制台 (:18299)" \
        "5" "🗑️  一键彻底卸载（含镜像与配置清理）" \
        "0" "退出" 3>&1 1>&2 2>&3) || break
      case "${choice}" in
        1)
          TARGET_URL=$(whiptail --title "配置测试目标" --inputbox "请输入默认测试网站 URL（全球任意网址）：" 10 66 "${TARGET_URL}" 3>&1 1>&2 2>&3) || continue
          PORT=$(whiptail --title "配置监听端口" --inputbox "请输入本地监听端口：" 10 66 "${PORT}" 3>&1 1>&2 2>&3) || continue
          ISOLATION_MODE=$(whiptail --title "选择隔离模式" --radiolist "请选择隔离引擎档位：" 13 68 3 \
            "iframe-mux" "标准高并发（实测 4.58 MB/热页）" ON \
            "strict" "高密强隔离（每用户独立 OS 进程）" OFF \
            "shared-shard" "共享分片（实测 4.62 MB/热页）" OFF 3>&1 1>&2 2>&3) || continue
          do_install
          read -r -p "按回车键返回主菜单..."
          ;;
        2)
          local new_url
          new_url=$(whiptail --title "全球网站测试台" --inputbox "请输入任意网站 URL（如 https://github.com / https://www.baidu.com）：" 10 68 "${TARGET_URL}" 3>&1 1>&2 2>&3) || continue
          do_switch_url "${new_url}"
          read -r -p "按回车键返回主菜单..."
          ;;
        3)
          do_status
          read -r -p "按回车键返回主菜单..."
          ;;
        4)
          launch_web_ui
          ;;
        5)
          if whiptail --title "确认彻底卸载" --yesno "确定要停止并移除 Arche 3.3 容器、镜像与本地配置吗？" 10 62; then
            do_uninstall 1
            read -r -p "按回车键返回主菜单..."
          fi
          ;;
        0) break ;;
      esac
    done
    return
  fi

  # Rich Full-Color ANSI TUI Fallback
  while true; do
    clear 2>/dev/null || true
    echo -e "${C_CYAN}╔══════════════════════════════════════════════════════════════╗${C_RESET}"
    echo -e "${C_CYAN}║${C_BOLD}    Arche 3.3 原刻 · 一键安装部署与全球网站测试台 (Linux)     ${C_RESET}${C_CYAN}║${C_RESET}"
    echo -e "${C_CYAN}╠══════════════════════════════════════════════════════════════╣${C_RESET}"
    echo -e "${C_CYAN}║${C_RESET}  目标站点：${C_GREEN}${TARGET_URL}${C_RESET}   端口：${C_BOLD}:${PORT}${C_RESET}   模式：${ISOLATION_MODE}"
    echo -e "${C_CYAN}╚══════════════════════════════════════════════════════════════╝${C_RESET}"
    echo ""
    echo -e "  ${C_GREEN}[1]${C_RESET} 🚀 一键安装并启动 Arche 3.3"
    echo -e "  ${C_CYAN}[2]${C_RESET} 🌐 切换全球测试网站 URL"
    echo -e "  ${C_CYAN}[3]${C_RESET} 🔍 查看运行状态与 0-JS 安全体检"
    echo -e "  ${C_CYAN}[4]${C_RESET} 🖥️  启动浏览器图形化 Web 控制台 (:18299)"
    echo -e "  ${C_RED}[5]${C_RESET} 🗑️  一键彻底卸载（零残留）"
    echo -e "  ${C_DIM}[0] 退出${C_RESET}"
    echo ""
    read -r -p "请输入选项 [0-5]: " ans
    case "${ans}" in
      1)
        read -r -p "目标测试网站 URL [${TARGET_URL}]: " in_url
        [ -n "${in_url}" ] && TARGET_URL="${in_url}"
        read -r -p "监听端口 [${PORT}]: " in_port
        [ -n "${in_port}" ] && PORT="${in_port}"
        do_install
        read -r -p "按回车继续..."
        ;;
      2)
        read -r -p "输入新的全球测试网站 URL: " in_url
        [ -n "${in_url}" ] && do_switch_url "${in_url}"
        read -r -p "按回车继续..."
        ;;
      3)
        do_status
        read -r -p "按回车继续..."
        ;;
      4)
        launch_web_ui
        ;;
      5)
        read -r -p "是否同时删除镜像与配置目录？[Y/n]: " yn
        if [[ "${yn}" =~ ^[Nn]$ ]]; then do_uninstall 0; else do_uninstall 1; fi
        read -r -p "按回车继续..."
        ;;
      0) break ;;
    esac
  done
}

# CLI Argument Parser
ACTION=""
PURGE=0
SWITCH_TARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --install) ACTION="install"; shift ;;
    --uninstall) ACTION="uninstall"; shift ;;
    --purge) PURGE=1; shift ;;
    --status) ACTION="status"; shift ;;
    --ui) ACTION="ui"; shift ;;
    --url) TARGET_URL="$2"; shift 2 ;;
    --switch-url) ACTION="switch"; SWITCH_TARGET="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --mode) ISOLATION_MODE="$2"; shift 2 ;;
    --mem) MEM_LIMIT="$2"; shift 2 ;;
    --cpus) CPU_LIMIT="$2"; shift 2 ;;
    --max-hot) MAX_HOT="$2"; shift 2 ;;
    --l0) L0_LAZY="1"; shift ;;
    -h|--help)
      sed -n '2,15p' "$0"
      exit 0
      ;;
    *) echo "Unknown arg: $1"; exit 1 ;;
  esac
done

case "${ACTION}" in
  install) do_install ;;
  uninstall) do_uninstall "${PURGE}" ;;
  status) do_status ;;
  switch) do_switch_url "${SWITCH_TARGET}" ;;
  ui) launch_web_ui ;;
  *) interactive_menu ;;
esac
