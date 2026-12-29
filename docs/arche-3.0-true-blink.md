# Arche 3.3 — True-Blink Rasterless Split-Browser RBI Engine (`blink-vm/`)

> **口径说明**：本文档仅保留在真实环境通过脚本实测验证的数据，所有指标均标注测试环境、目标集与复现脚本；未实测的理论外推或已暂停探索方案不纳入生产规格。治理标准见 [ARCHITECTURE_GRADUATION_GATE.md](./ARCHITECTURE_GRADUATION_GATE.md)。

---

## 一、架构定位与核心能力

`blink-vm/` 是基于上游无修改 `chrome-headless-shell`（无光栅模式 `--enable-begin-frame-control --disable-gpu --disable-software-rasterizer`）实现的浏览器隔离引擎，提供三种可配置隔离模式（`SPLIT_ISOLATION_MODE`）：

- `strict`：每用户独立 `BrowserContext` OS 进程（最高进程级隔离）。
- `shared-shard`：共享上下文分片 + 虚拟化 `localStorage` / `sessionStorage` / `document.cookie` / `BroadcastChannel` / `IndexedDB` 隔离。
- `iframe-mux`（v3.3 默认）：同源宿主复用 + 按 `frameId` 隔离 Edge `credStore` + 6 个客户端隔离面虚拟化 + 遇 `X-Frame-Options` / `top !== self` 自动降级回退。

核心特性：
1. **源站 JS / 凭证不出边缘**：访客浏览器仅加载轻量执行壳（`public/split-client.js`），静态资源代理（`/rbi/m/`、`/rbi/x/`）实施扩展名黑名单 + 响应 MIME 白名单 + 魔数嗅探，拦截 `.js/.mjs/.html/.json`；`Set-Cookie` 与登录 JSON Token 在边缘完成剥离/替身替换。
2. **多站点动态托管与虚影契约**：支持 `POST/GET/DELETE /rbi/admin/sites`（`X-Admin-Secret` 鉴权）、未注册域名返回 `421 Misdirected Request`、`X-RBI-Origin` + `X-RBI-Upstream` TCP 钉死直连真实后端 IP（防止 WAF 回环）。
3. **三层防 DoS 与热/温/冷复用**：签名 `split_sid` / 短时 `ws_ticket` 校验（拦裸连 `/rbi/ws`）、冷唤醒令牌桶（拦多标签唤醒风暴）、认证/匿名双池准入；支持单用户热页配额（`SPLIT_MAX_HOT_PER_USER`）、同用户亲和调度与后台 0-MB 冷脱水（含非密码表单草稿与滚动位置保留）。
4. **Redis 跨节点冷唤醒与 L0 静态快照懒升级**：可选接入 Redis（`SPLIT_REDIS_URL`）实现冷脱水会话跨节点恢复；支持按风险分路由至 L0 静态快照（单飞合并缓存，交互时无缝升级至实时会话）或 L2 防护态。

---

## 二、实测数据汇总（均含复现脚本与测试环境）

> **实测环境**：`10.1.1.186`（8 核 CPU / 14 GB RAM，Kylin V10 Linux 4.19）；内存均取自 Linux `/proc/<pid>/smaps_rollup` 真实 PSS。

### 1. 公网站点兼容性与交互实测（60 公网站）

| 指标 | 实测结果 | 说明 |
|---|---|---|
| 首屏渲染通过率 | **60 / 60** | 公网样本首屏完整渲染，源站 JS 泄露 = `0` |
| 403 拦截率变化 | **较 v1.0 下降 83%** | 依赖真实 Chromium 渲染与资源魔数/MIME 嗅探 |
| 控件交互响应 | **均值 26 ms** | 真实浏览器 DOM 控件点击与状态回传实测 |

### 2. 并发与内存容量实测

| 实测场景 | 复现脚本 | 实测结果 | 备注 |
|---|---|---|---|
| **v3.3 高密度热并发口径** | `blink-vm/` 压测（`10.1.1.186`） | **单机实测 1,500 热会话** | 视源站页面复杂度浮动；重型登录态大表页约 ~32 MB/热页 |
| **独立 OS 进程纯热压测** | [bench-v3-ksm.js](../blink-vm/benchmarks/bench-v3-ksm.js) | **300 / 300 通过**，峰值总 PSS `6,026.2 MB`，KSM 物理省下 `1,026.0 MB`，折合 `18.95 MB / 进程` | 目标源站：`http://10.1.1.192` React SPA |
| **500 标签热/温/冷混合在线** | [bench-v3-online-500.js](../blink-vm/benchmarks/bench-v3-online-500.js) | **500 / 500 在线**（100 热 + 100 温冻 + 300 冷脱水），峰值总 PSS `4,215.6 MB`，折合 `8.43 MB / 在线标签` | 冷脱水重水合 `737 ms`；`SIGSTOP→SIGCONT` 温冻唤醒 `3.0~3.5 ms` |
| **100 并发登录态 68 行大表** | `10.1.1.186` 真机压测 | 100 进程同时在线（39 路完成全表加载，第 40 路起触发源站登录频控），重页 ~`32.2 MB / 页` | 登录至渲染 P50 `2.36 s` / P95 `3.25 s` |

### 3. 自动化功能与安全回归套件

| 套件 | 复现脚本 | 结果 | 覆盖范围 |
|---|---|---|---|
| **v3.3 全量 6 套件 E2E + 防 DoS + 复用** | [test-v33-full.js](../blink-vm/tests/test-v33-full.js) | **6 / 6 PASS** | ① 多站点动态路由 + 421 + `X-RBI-Upstream` + `.js` 403；② Iframe-Mux 去 `X-Frame-Options` + 6 隔离面零泄露 + MPA 导航；③ AES-256-GCM 加密 Redis 跨节点冷唤醒；④ L0 静态懒升级 + 风险分升档；⑤ 裸连 WS 403 + 伪造 Cookie 403 + 唤醒风暴拦截（8/15 返回 429）；⑥ 同用户亲和 + 0-MB 草稿保留与恢复 |
| **v3.3 毕业门 4 套件（硬断电切换 + 单活跃配额 + 零泄漏浸泡 + 安全并发）** | [test-v33-graduation.js](../blink-vm/tests/test-v33-graduation.js) | **4 / 4 PASS**（186 真实 Redis 复测通过） | ① `SIGKILL` Node A 后 Node B 从 AES-256-GCM 加密 Redis（`enc1.` 0 明文泄露）无损恢复 Cookie/JWT/localStorage 与未提交草稿；② `SPLIT_MAX_HOT_PER_USER=1` 下单人开 5 标签服务端仅保活 1 热页；③ 3 轮并发浸泡 `activeSessions=0`、`blinkPssMB=[161.3, 161.6, 161.7] MB` 零泄漏 + `strict` 别名 + `SIGTERM` 退出码 `0`；④ 8 用户并发同时 `mountSlot` 零串号 + 公网运维接口 401 封堵 + SSRF 403 拦截 |
| **L0 公开静态快照高并发基准** | `10.1.1.186:18210` 现网实测 | **500 / 500 PASS（`728 RPS`）** | 50 并发共 500 请求耗时 `687 ms`，P50 `35.87 ms` / P95 `66.26 ms` / Max `92.52 ms`；`activeSessions=0`、`blinkPssMB=292.5 MB`（0 额外 Chromium 内存） |
| **7 大 Web 技术通用性套件** | [test-generality-suite.js](../blink-vm/tests/test-generality-suite.js) | **8 / 8 PASS** | CSS-in-JS (`insertRule`)、Shadow DOM、Canvas2D、Header-Only 图片尺寸桩、文件上传、源站 WebSocket、`contenteditable` 富文本、0 源站 `<script>` |

---

## 三、部署与一键回退

```bash
cd blink-vm
# 1. 编译 Linux KSM 辅助库（宿主机需开启 /sys/kernel/mm/ksm/run=1）
gcc -O2 -shared -fPIC -Wall -o native/libarche_ksm.so native/arche_ksm.c -ldl

# 2. 构建镜像
docker build -t arche:v3.3.1-prod .

# 3. 非 root 运行（启用 seccomp-chromium.json + no-new-privileges，保留 Chromium userns 沙箱；自动按容器内存 78% 计算 memBudgetMB）
docker run -d --name arche-v3-blink --restart unless-stopped \
  -p 18210:18210 --shm-size=1g --memory=8g --memory-swap=8g --cpus=8 \
  --security-opt no-new-privileges:true \
  --security-opt seccomp=../docker/seccomp-chromium.json \
  -v /sys/kernel/mm/ksm:/sys/kernel/mm/ksm:ro \
  -e SPLIT_ORIGIN=http://10.1.1.192 \
  -e SPLIT_PORT=18210 \
  -e SPLIT_ISOLATION_MODE=iframe-mux \
  -e SPLIT_BROWSER_POOL=4 \
  -e SPLIT_MAX_ACTIVE=1500 \
  -e SPLIT_MAX_HOT_PER_USER=3 \
  -e SPLIT_ADMIN_SECRET=change-me \
  -e SPLIT_COOKIE_SECRET=change-me \
  -e SPLIT_REDIS_URL=redis://redis:6379/2 \
  -e SPLIT_KSM_PRELOAD=/app-blink/native/libarche_ksm.so \
  arche:v3.3.1-prod
```

- **健康检查与观测**：`GET /rbi/healthz`、`GET /rbi/stats`、`GET /metrics`（Prometheus）。
- **回退机制**：虚影控制台站点 RBI 设置可随时切回内置镜像网关或关闭隔离；Arche 侧可通过 `SPLIT_ISOLATION_MODE=strict` 一键降级至纯独立进程模式。
