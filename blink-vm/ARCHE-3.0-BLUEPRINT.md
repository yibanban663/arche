# Arche 3.0（原刻 3.0）底层架构与三期工程演进蓝图
> **目标：同时满足“真 RBI（0 源站 JS/接口/凭证）× 99% 真 Chrome 通用性 × OS 进程级强隔离 × 无 GPU 高并发”**

---

## 一、三代架构实测对比（全部基于 `10.1.1.186` 真实 Linux `smaps_rollup` PSS）

| 引擎代际 | 服务端底座 | 通用性 | 跨用户隔离 | 单页内存（实测） | 0 源站 JS & 0 GPU |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **v1.0.0** | 完整 Chromium（截图/冻页） | ~99% | OS 进程级 | 62–200 MB/页 | 需软光栅（无 GPU 掉帧） |
| **Arche 2.0** | Node V8 + `happy-dom` 懒分配 | ~60–85% | Node `vm` Context | 3.28 MB 堆 / 4.07 MB RSS（600/600 实测） | ✅ 0 JS / 0 GPU |
| **Arche 3.0 一期（已上线 `:18210`）** | **真 `chrome-headless-shell` 无光栅裂脑** | **~99%（真 Blink）** | **每用户独立 `BrowserContext` OS 进程 + userns 沙箱** | **登录页 23.5 MB / 68行大表 39.8 MB / React Flow 图谱 71.3 MB**（比原版降 43–47%） | **✅ 0 JS / 0 GPU / 3ms 温冻结** |
| **Arche 3.0 二期（C++ `Blink-NoPaint`）** | 裁剪版 Chromium C++（切除 Skia/Viz/cc） | **~99%** | OS 进程级 + seccomp | **预计 8–12 MB/热页** | ✅ 0 JS / 0 GPU |
| **Arche 3.0 三期（App-Zygote CoW Fork）** | `Blink-NoPaint` + 源站母体写时复制 + `zram` 温冻 | **~99%** | OS 进程级 + seccomp | **预计 4–6 MB 热页 / 1–1.5 MB 温冻页**（冷启 <10ms） | ✅ 0 JS / 0 GPU |

---

## 二、一期已落地架构（`arche-blink-vm`，运行于 `10.1.1.186:18210`）

核心代码目录：`C:\Users\Administrator\Desktop\ce\arche-blink-vm\`

1. **无光栅真 Blink 进程池（`server.js`）**
   - 启动参数：`--enable-begin-frame-control --disable-gpu --disable-software-rasterizer --blink-settings=imagesEnabled=false --disable-remote-fonts --disable-features=BackForwardCache`。
   - 保持真实 Chromium `userns` 沙箱（无 `--no-sandbox`），容器 `Uid=10042`、`CapEff=0`、`NoNewPrivs=1`。
   - 每位访客独占一个 `browser.createBrowserContext()`（独立 OS Renderer 进程、独立 Cookie/Storage/IndexedDB/Cache，彻底杜绝跨用户串号与单线程邻居卡顿）。
2. **Header-Only 图片头解析桩（`lib/img-header.js`）**
   - CDP `Fetch` 拦截 `Image` 请求，仅解析 PNG/JPEG/GIF/WebP/SVG 头部字节获取真实 `naturalWidth`/`naturalHeight`，向服务端 Blink 返回 60 字节透明 `<svg width="W" height="H"/>`（0 位图解码、0 像素内存，同时保持 `img.onload` 与瀑布流排版 100% 正常）；访客 Chrome 通过 `/m/...` 原生加载真图。
3. **Blink 原生裂脑指令总线（`lib/blink-bridge.js` + `public/split-client.js`）**
   - **DOM + Shadow DOM**：Hook `Element.prototype.attachShadow`，自动序列化与监听所有 ShadowRoot（`OP.SHADOW`）。
   - **CSS-in-JS 动态样式**：Hook `CSSStyleSheet.prototype.insertRule/deleteRule`（`OP.CSSRULE`），开箱支持 Ant Design v5 / MUI / Emotion / Styled-Components。
   - **Canvas2D 录制与访客 GPU 重放**：Hook `HTMLCanvasElement.prototype.getContext('2d')`（`OP.CANVAS`）。
   - **通用文件上传 & 下载**：Hook `<input type="file">` → 访客选文件 → `/split/upload` → CDP `DOM.setFileInputFiles`；同时捕获 HTTP `attachment` 与 SPA `Blob/<a download>`（3 秒去重）。
   - **无阻塞事件派发**：直接利用 Blink 内核事件系统与元素相对坐标 `(rx, ry)` 锚定，绕开 `--enable-begin-frame-control` 下 `InputRouter` 5 秒合成帧等待，将交互 RTT 压至 `12–29 ms`。
4. **通用凭据拆分 & PhantomDOM**
   - CDP `Fetch` 层剥离全部 `Set-Cookie` 与自动识别任意登录接口 JSON Token（`token / access_token / accessToken / jwt`），真实凭证永不出边缘；下发文本流实时套用每会话唯一 PUA 字体加密。
5. **热 / 温 / 冷三级生命周期**
   - **Hot**：正常交互；
   - **Warm（空闲 45s）**：`HeapProfiler.collectGarbage` + `Page.setWebLifecycleState('frozen')` + Linux `SIGSTOP` 冻结该用户独立 Renderer PID（0% CPU、**100% 保留未提交表单草稿**、实测 `SIGCONT` 唤醒仅 **`3.0–3.5 ms`**）；
   - **Cold（空闲 300s）**：关闭 `BrowserContext` 释放全部内存，仅留 Edge 2 KB `credStore` + 访客原生 DOM。

---

## 三、二期工程蓝图：Chromium C++ 源码级 `Blink-NoPaint`（目标：8–12 MB/热页）

### 3.1 编译环境需求
- 构建机：Linux x86_64，**32 核+ / 64 GB+ RAM / 250 GB NVMe SSD**（Chromium 源码 + `out/NoPaint` 构建目录约需 150 GB；首次全量编译 2~3 小时，后续增量编译 <2 分钟）。
- 构建目标：`autoninja -C out/NoPaint headless_shell`（GN 参数关闭 `enable_pdf`, `enable_printing`, `enable_extensions`, `use_vaapi`, `proprietary_codecs`, `enable_nacl`, `enable_webrtc`）。

### 3.2 核心 C++ 精准切除点（约 2,000–3,500 行补丁）
1. **切除光栅与合成管线（`third_party/blink/renderer/core/frame/local_frame_view.cc` & `cc/trees/layer_tree_host.cc`）**
   - 在 `LocalFrameView::UpdateLifecyclePhasesInternal()` 中保留到 `DocumentLifecycle::kLayoutClean`（完整执行 Style、LayoutNG、`ResizeObserver`、`IntersectionObserver`、`CSS Animations/Transitions` 状态机），**跳过 `kPrePaintClean` / `kPaintClean` 与 `PaintTree()`**。
   - 用轻量 `NullLayerTreeFrameSink` 替换 Viz/Skia 合成提交，彻底取消 `cc::TileManager`、图块内存池、`SkSurface` 与 GPU 进程拉起（每页预计再省 `25–45 MB`）。
2. **原生 C++ 裂脑指令直出（替代注入 JS `MutationObserver`）**
   - 挂钩 `ContainerNode::ChildrenChanged()`、`Element::AttributeChanged()`、`CharacterData::SetData()`、`Element::AttachShadowRootInternal()`、`CSSStyleSheet::insertRule()` / `deleteRule()`、`BaseRenderingContext2D` 绘制入口。
   - 直接在 C++ 层编码为紧凑 FlatBuffers / Binary Opcode 流，通过共享内存环形队列（`memfd` + Unix Domain Socket）直推 Node/Go Edge 网关（零 JSON 序列化、零 JS 包装器开销、单次 DOM 变更延迟 <100 µs）。
3. **C++ Header-Only ImageDecoder（`third_party/blink/renderer/platform/image-decoders/`）**
   - 仅运行 `DecodeSize()` 获取尺寸，跳过 `Decode()` 像素解码，不分配 `SkBitmap`。

---

## 四、三期工程蓝图：源站级 App-Zygote CoW Fork + `zram` 温冻（目标：4–6 MB/热页，<10ms 冷启）

### 4.1 源站母体写时复制（App-Level CoW Fork）
1. **单线程安全点母体预热**：
   - 针对高频受保护源站，启动一个无凭证的 `Blink-NoPaint` 母体 Renderer，加载源站首页静态 JS/CSS 壳子、完成 React/Vue 运行时初始化与 V8 字节码编译；
   - 通过 V8 `Isolate::LowMemoryNotification()` 压缩堆，并暂停后台 Worker 线程（或启用 `--single-threaded-v8` / 安全点屏障）确保无持锁线程。
2. **新用户 `fork()` 毫秒分裂**：
   - 新访客接入时对母体执行 `fork()` + 重建 IPC Socket + 进入 `seccomp-bpf` 沙箱，耗时 **3–8 ms**；
   - Linux 内核 CoW 使 V8 字节码、React/Vue 公共对象、UA & 站点 CSSOM、ICU 表在物理内存中**全机仅存 1 份**，单用户私有增量脏页（USS）压至 **4–6 MB**。
3. **备选稳健路径（无多线程 `fork()` 风险）**：
   - 结合 **V8 Custom Startup Snapshot**（把源站公共 Bundle 烘焙成 V8 堆快照秒加载）+ **Linux KSM（`madvise(MADV_MERGEABLE)`）**跨进程自动合并只读匿名页。

### 4.2 内核级温冻压缩（`SIGSTOP` + `MADV_PAGEOUT` + `zram`）
- 宿主机启用内核自带 `zram`（已在 `10.1.1.186` 验证内核自带 `zram.ko`），对空闲 30s 的独立 Renderer 子进程执行 `SIGSTOP` + `process_madvise(MADV_PAGEOUT)`，将私有脏页按 ~3.5:1 压缩进 `zram`，单温冻会话仅占 **1–1.5 MB RAM**、唤醒耗时 **1–3 ms**、**100% 保留未提交表单草稿**。

### 4.3 终极形态 8 核 16 GB 单机容量预期
- **纯热并发（OS 进程强隔离 + 99% 真 Chrome）**：**~1,500 ~ 2,200 并发**
- **热 + 温冻混合态（85% 读屏办公态）**：**~8,000 ~ 12,000+ 在线标签页**（零丢草稿、3ms 唤醒、0 GPU、0 源站 JS）
