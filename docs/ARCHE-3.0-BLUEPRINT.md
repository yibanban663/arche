# Arche 3.x（原刻 3.x）架构说明与演进记录

> **口径声明**：本文仅记录已落地并经脚本实测的 Arche 3.0–3.3 架构事实。早期的自编 Chromium C++ 裁剪（Phase 2B）、App-Zygote CoW Fork（Phase 3）与 Firecracker KVM 路线（v4.0）均已正式放弃并清理，不作为生产规格或对外承诺。毕业线规范见 [ARCHITECTURE_GRADUATION_GATE.md](./ARCHITECTURE_GRADUATION_GATE.md)。

---

## 一、已实测代际对比（`10.1.1.186`，Linux `smaps_rollup` 真实 PSS）

| 引擎代际 | 服务端底座 | 跨用户隔离 | 已实测容量 / 内存指标 | 复现脚本 / 说明 |
|---|---|---|---|---|
| **v1.0.0** | 完整 Chromium（截图/冻页） | OS 进程级 | 重页约 62–200 MB/页 | `main` 稳定生产基线（218 项 CI E2E） |
| **Arche 3.0（`strict`）** | 无光栅 `chrome-headless-shell` | 每用户独立 `BrowserContext` OS 进程 + userns 沙箱 | 300/300 纯热（18.95 MB/进程，KSM 省 1,026 MB）；500/500 混合在线（8.43 MB/标签）；登录大表 ~32.2 MB/页 | [bench-v3-ksm.js](../blink-vm/benchmarks/bench-v3-ksm.js)、[bench-v3-online-500.js](../blink-vm/benchmarks/bench-v3-online-500.js) |
| **Arche 3.3（`iframe-mux` / `shared-shard`）** | 无光栅 `chrome-headless-shell` + 同源复用 + 6 隔离面虚拟化 | 按 `frameId` 隔离 `credStore` + 虚拟化 Storage/Cookie/BC/IDB（不兼容站自动回退 `strict`） | 单机实测 **1,500 热会话**；60/60 公网站首屏、403 较 v1.0 降 **83%**、控件响应 **26 ms**；3 层防 DoS + 加密 Redis 冷唤醒 + 0-MB 草稿复用 | [test-v33-full.js](../blink-vm/tests/test-v33-full.js)（6/6 PASS）、[test-generality-suite.js](../blink-vm/tests/test-generality-suite.js)（8/8 PASS）、[test-v33-graduation.js](../blink-vm/tests/test-v33-graduation.js)（4/4 PASS） |

---

## 二、Arche 3.3 已落地核心模块（`blink-vm/`）

1. **无光栅真 Blink 进程池（`server.js` / `lib/blink-session.js` / `lib/iframe-mux.js`）**
   - 启动参数：`--enable-begin-frame-control --disable-gpu --disable-software-rasterizer --blink-settings=imagesEnabled=false --disable-remote-fonts --disable-features=BackForwardCache`。
   - 默认非 root（`Uid=10042`）运行，保留 Chromium `userns` 沙箱。
   - 支持 `strict` / `shared-shard` / `iframe-mux` 三种模式切换；`iframe-mux` 遇到 `X-Frame-Options` 或反嵌套逻辑时自动回退至独立上下文。
2. **Header-Only 图片尺寸桩（`lib/img-header.js`）**
   - CDP `Fetch` 拦截图片仅解析头部字节获取 `naturalWidth`/`naturalHeight`，向服务端 Blink 返回占位 `<svg>`，跳过服务端位图解码；访客浏览器通过 `/rbi/m/` 或 `/rbi/x/`（严格扩展名黑名单 + MIME 白名单 + 魔数嗅探）直接加载真实图片。
3. **Blink 裂脑指令总线（`lib/blink-bridge.js` + `public/split-client.js`）**
   - 支持 DOM、Shadow DOM（`OP.SHADOW`）、CSS-in-JS（`OP.CSSRULE`）、Canvas2D 录制重放（`OP.CANVAS`）、文件上传下载（`OP.UPLOAD`/`OP.DOWNLOAD`）、对话框通知（`OP.DIALOG`）。
4. **多站点动态托管与凭据隔离（`lib/site-registry.js` + `lib/state-store.js`）**
   - 支持 `POST/GET/DELETE /rbi/admin/sites`、`421 Misdirected Request` 缓存失效契约、`X-RBI-Upstream` 直连后端 IP。
   - CDP `Fetch` 层剥离 `Set-Cookie` 并替身化登录 JSON Token，支持可选 Redis 跨节点脱水/水合。
5. **三层防 DoS 与热/温/冷生命周期（`lib/dos-guard.js`）**
   - 签名 `split_sid` / `ws_ticket` 准入、冷唤醒令牌桶（阻断高频多标签唤醒风暴）、认证/匿名双池隔离；支持单用户热页配额与后台非密码草稿无损保留。

---

## 三、已放弃的历史调研说明（非交付规格）

- 早期调研的 Chromium C++ 源码级裁剪（Phase 2B）、App-Zygote `fork()`（Phase 3）与 Firecracker KVM 快照卸载（v4.0）均因长期维护成本或瞬时并发/密文体积物理瓶颈已正式停止并从交付分支清理。
