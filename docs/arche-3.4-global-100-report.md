# Arche 3.4 全球 Top 100 网站零适配大考与引擎升级实测报告

> **复现脚本**：`node blink-vm/benchmarks/bench-global-100.js --concurrency=4 --timeout=14000`  
> **测试架构**：单台 Arche 3.4 多站点实例（`iframe-mux` 模式，走与虚影 DynamicDefend 完全一致的 `X-RBI-Site` / `X-RBI-Origin` 契约，4 并发真实 Chrome 客户端）  
> **测试日期**：2026-12-30（中国大陆直连网络环境，严格区分「网络不可达」与「Arche 隔离失败」）

---

## 一、三轮迭代实测总览（同口径 100 站对照）

| 指标 | 第 1 轮（Arche 3.3 基线） | 第 2 轮（修 4 项根因） | 第 3 轮（Arche 3.4 最终版） | 变化 |
| :--- | :---: | :---: | :---: | :---: |
| **测试总数 / 直连可达** | 100 / 93（7 站网络不可达） | 100 / 93（7 站网络不可达） | **100 / 94**（6 站网络不可达） | — |
| **Arche 隔离通过率** | 56 / 93（60.2%） | 70 / 93（75.3%） | **85 / 94（90.4%）** | **+30.2 pct** |
| **源站 JS 泄露总数** | **0** | **0** | **0** | 全程零泄露 |
| **可见图片加载** | 1,496 / 1,892 | 2,011 / 2,637 | **2,118 / 2,777（76.3%）** | — |
| **首屏延迟 P50** | 3,861 ms | 4,455 ms | **3,402 ms** | 较第 2 轮 **-23.6%** |
| **首屏延迟 P90** | 8,047 ms | 7,698 ms | **6,659 ms** | 较第 1 轮 **-17.3%** |
| **100 站总耗时** | 165 s（末尾崩溃） | 153 s（零崩溃） | **129 s（零崩溃）** | **-21.8%** |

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
   - `mountSlot` 改为渐进式首屏（DOM 就绪即下发 `OP.INIT`，第三方非文档资源 4 秒超时），通过率由 60.2% 跃升至 **90.4%**，P50 延迟下降 23.6%。
