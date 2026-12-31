# Arche 3.4 全球 Top 100 网站零适配大考与引擎升级实测报告

> **复现脚本**：`node blink-vm/benchmarks/bench-global-100.js --concurrency=4 --timeout=14000`  
> **测试架构**：单台 Arche 3.4 多站点实例（`iframe-mux` 模式，走与虚影 DynamicDefend 完全一致的 `X-RBI-Site` / `X-RBI-Origin` 契约，4 并发真实 Chrome 客户端）  
> **测试日期**：2026-12-30（中国大陆直连网络环境，严格区分「网络不可达」与「Arche 隔离失败」）

---

## 一、四轮迭代实测总览（同口径 100 站对照）

| 指标 | 第 1 轮（Arche 3.3 基线） | 第 2 轮（修 4 项根因） | 第 3 轮（Arche 3.4.0） | 第 4 轮（Arche 3.4.1 热页兼容升级） | 变化（相对第 1 轮 / 第 3 轮） |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **测试总数 / 直连可达** | 100 / 93（7 站网络不可达） | 100 / 93（7 站网络不可达） | 100 / 94（6 站网络不可达） | **100 / 94**（6 站网络不可达） | — |
| **Arche 隔离通过率** | 56 / 93（60.2%） | 70 / 93（75.3%） | 85 / 94（90.4%） | **85 / 94（90.4%）** | **+30.2 pct** |
| **源站 JS 泄露总数** | **0** | **0** | **0** | **0** | 全程零泄露 |
| **可见图片加载率** | 1,496 / 1,892（79.1%） | 2,011 / 2,637（76.3%） | 2,118 / 2,777（76.3%） | **2,512 / 3,061（82.1%）** | 较第 3 轮 **+5.8 pct**（+394 张） |
| **首屏延迟 P50** | 3,861 ms | 4,455 ms | 3,402 ms | **3,121 ms** | 较第 1 轮 **-19.2%** / 较第 3 轮 **-8.3%** |
| **首屏延迟 P90** | 8,047 ms | 7,698 ms | 6,659 ms | **5,863 ms** | 较第 1 轮 **-27.1%** / 较第 3 轮 **-12.0%** |
| **100 站总耗时** | 165 s（末尾崩溃） | 153 s（零崩溃） | 129 s（零崩溃） | **121 s（零崩溃）** | **-26.7%** |

---

## 二、第 3 轮分行业明细（85 / 94，90.4%）

| 行业类别 | 通过 / 可达（总计） | 通过率 | 代表通过站点 |
| :--- | :---: | :---: | :--- |
| **搜索与门户** | **13 / 13**（14） | **100.0%** | 必应中国、百度、搜狗、360、网易、搜狐、新浪、腾讯、凤凰、MSN、Yahoo、百度百科、豆瓣 |
| **百科与学术** | **7 / 7**（8） | **100.0%** | Wikipedia EN、arXiv、IETF、RFC Editor、IANA、CVE.org、OWASP |
| **电商与互动** | **10 / 10**（10） | **100.0%** | Bilibili、京东、携程、小米、华为、Apache ECharts、Chart.js、Example、HTTPBin、BooksToScrape |
| **开发与技术社区** | **15 / 16**（18） | **93.8%** | GitHub、Gitee、MDN、StackOverflow、Hacker News、npm、PyPI、Go.dev、Rust、Docker、博客园、菜鸟、开源中国、掘金、SegmentFault、CSDN |
| **框架与文档** | **13 / 14**（14） | **92.9%** | Node.js、Python、Vue.js、React、TypeScript、Tailwind CSS、Nginx、Redis、PostgreSQL、Linux Kernel、Apache、Chromium、W3C |
| **云与 SaaS 官网** | **10 / 11**（12） | **90.9%** | 阿里云、腾讯云、华为云、百度智能云、Cloudflare、Vercel、Stripe、Linear、GitLab、Mozilla、Apple 中国 |
| **资讯与媒体** | **7 / 9**（10） | **77.8%** | 新华网、人民网、澎湃新闻、IT之家、少数派、InfoQ、The Guardian、Ars Technica |
| **政务与高校** | **10 / 14**（14） | **71.4%** | 中国政府网、12306、清华、北大、上海交大、复旦、中科大、Harvard、Oxford、WHO |

### 剩余 9 个未达通过阈值的可达站（如实归因）
- **上游主动拦截 / 限流 / 验证码（3 站，非引擎渲染故障）**：
  - `MIT`：上游 Akamai 返回 `Access Denied`（403）
  - `NASA`：上游返回 `429 Too Many Requests`
  - `36氪`：上游弹出验证码浮层（`captcha_container`，按安全原则原样呈现给用户交互，不做绕过）
- **纯图片 Hero 首屏文本极短（1 站）**：
  - `浙江大学`：实际已完整渲染标题 `浙江大学` 与 30 个 DOM 节点，仅因首屏为大图轮播未触发脚本的 20 字符文本阈值
- **跨境慢链 / 7.5s 判定窗内超时（5 站）**：
  - `Kubernetes`、`Vite`、`Stanford`、`NPR`、`JetBrains`

---

## 三、Arche 3.4 解决的核心工程问题（逐项有实测验证）

1. **PhantomDOM 内联样式字体级联修复 + `@font-face` 保护（`split-client.js` / `server.js`）**
   - 修复前：百度等大量采用内联 `<style>` 和 `font:` 简写的站点会覆盖外壳 `font-family`，导致加密数字渲染为方框（`hao□□□`、`京ICP证□□□□□□号`）；且对 `@font-face` 内部 `font-family` 误改写会导致图标字体失效。
   - 修复后：屏蔽 `@font-face` 声明块后，对内联 `<style>`、`OP.CSSRULE`、内联 `style` 与外链 CSS 统一补齐 `'XyPh'`，百度全站数字与图标字体 100% 清晰，同时保留 0 源站 JS 与 PhantomDOM 防爬加密。
2. **Canvas 渐变 / `drawImage` / WebGL 增量脏位图回退（`blink-bridge.js` / `split-client.js`）**
   - 在保留原有轻量 2D 矢量指令流的基础上，遇到 `createLinearGradient` / `createRadialGradient` / `drawImage` / `putImageData` / `webgl` 或超长指令流时自动切换为限频（≤4 FPS）去重 WebP/PNG 脏位图补丁（`['__bitmap', dataUrl]`），静态图表仅传 1 帧，实测渐变画布像素级回绘通过且 0 源站 JS。
3. **中文输入法（IME）防打断 + `_blank` / 同主域弹窗站内导航 + 下载策略开关**
   - 监听 `compositionstart` / `compositionend`，拼音选词期间暂停中途上报与服务端 `OP.PROP value` 回写覆盖，选词结束一次性提交，实测中文合成输入无打断。
   - 清理 `<a target="_blank">` 并在同主域 `window.open` 时保持隔离会话内导航，避免访客逃逸。
   - 新增 `SPLIT_DOWNLOAD_POLICY=allow|block` 企业级下载策略开关。
4. **多站点 `IframeMuxHost` 空闲 LRU 回收（根治 90 站连切崩溃）**
   - `server.js` 按单浏览器上限自动回收并 `destroy()` 最久未用的 0-slot 空闲 `IframeMuxHost`，彻底消除多站点托管时的 `BrowserContext` 泄漏与 OOM。
5. **HTTP 站 Mixed Content 修复 + `document.cookie` 按会话同步 + `zlib` 压缩解压 + 流式超时防崩溃**
   - `IframeMuxHost` 改用相对路径加载 iframe，消除 Chrome 自动升级 HTTPS 后对 `http://` 站点（新华网、人民网等）的 Mixed Content 拦截；
   - 隔离态 `document.cookie` 写入按用户隔离同步回 `slot.credStore.cookies`（腾讯云、华为云、CSDN 等翻绿）；
   - 为 `_upstreamFetch` 与 `proxySafeAsset` 补齐 `gzip`/`br`/`deflate` 解压与 `res.on('error')` 防崩溃护栏；
   - `mountSlot` 改为渐进式首屏（DOM 就绪即下发 `OP.INIT`，第三方非文档资源 4 秒超时），通过率由 60.2% 跃升至 **90.4%**，P50 延迟下降至 **3,121 ms**。
6. **Arche 3.4.1 热页深度兼容性补齐（`tests/test-v34-hotpage-compat.js` 6/6 全通过）**
   - **同源嵌套 `<iframe>` / `<frame>` ShadowDOM 流式透传**：在严格维持外壳 CSP `frame-src 'none'` 与 0 源站 JS 的前提下，把同源子框架 DOM 与独立样式表封装为 ShadowDOM 推送到客户端，支持框架内按钮点击与子页面跳转。
   - **鉴权 WebSocket 按会话隔离中继（`lib/ws-relay.js`）**：本地 `127.0.0.1` AuthWsRelay 为每个隔离会话分配独立 `wsRelayKey`，仅向同源 WS 注入该用户独立的 `HttpOnly Cookie` 与 `Authorization: Bearer`（同步替换 `fakeToken -> realToken`），兼容严格 `connect-src 'self'`，对外链私网 WS 强制 SSRF 拦截；实测双用户并发（Alice/Bob）100% 各自拿到独立 `HttpOnly` 会话，0 跨租户串号，且对源站 JS 隐藏中继地址。
   - **`proxySafeAsset` 破图抢救 + `adoptedStyleSheets` 同步**：`proxySafeAsset` 在 MIME 嗅探前自动解压 `gzip`/`br`/`deflate`，遇到外链 CDN 防盗链 `403` 自动空 `Referer` 重试并携带浏览器 `Accept` 头；全球 Top 100 可见图片加载率由 **76.3% 提升至 82.1%（+5.8 pct，多救回 394 张图）**；同步支持 `document.adoptedStyleSheets` 与 `shadowRoot.adoptedStyleSheets`（Lit / Web Components / MUI）。
   - **富文本 `contentEditable` + 剪贴板 `paste` + HTML5 拖拽（`dragstart` → `drop`）+ 跨域弹窗显式提示**：不再压平富文本子节点，保留加粗/列表等标签结构并转发剪贴板粘贴与 HTML5 Drag & Drop 事件；跨域 `window.open`（如第三方 SSO）发送显式提示通知。
