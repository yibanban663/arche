# Arche 3.0 — True-Blink Rasterless Split-Browser RBI Engine (`blink-vm/`)

> **同时守住三大核心原则**：
> 1. **100% 真 RBI**：0 源站/CDN JS 落地、0 源站接口暴露、0 真实凭证离开边缘、PhantomDOM 每会话动态字体加密；
> 2. **99%+ 真 Chrome 通用性**：底层是真正的 Google Chrome Blink 内核（零 `happy-dom`、零逐站硬编码），原生支持 CSS-in-JS (`CSSStyleSheet.insertRule`)、Shadow DOM、Canvas2D、文件上传/下载、源站 WebSocket、中文富文本、外部 CDN 安全代理；
> 3. **OS 进程级强隔离 + 0 GPU 高并发**：每用户独立 `BrowserContext` + 真实 Chromium `userns` 沙箱 + `--enable-begin-frame-control` 无光栅化 + Header-Only 图片头解析 + Linux KSM 页去重（`libarche_ksm.so`）+ 三级热/温/冷生命周期。

---

## 一、真机实测数据汇总（`10.1.1.186`，8 核 Linux 4.19 Kylin V10）

### 1. 并发与内存压测（目标源站：`http://10.1.1.192` React SPA）

| 实测场景 | 压测规模与通过率 | 峰值独立 OS 进程 | 峰值总 PSS | KSM 物理省下 | 单页实测成本 | 延迟 / 唤醒 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **300 并发纯热独立真 Chrome** | **300 / 300（0 报错）** | **306** | 6,026.2 MB | **1,026.0 MB** | **18.95 MB / 进程** | 300 路冷启 30.5s（102ms/人），`/m/assets/*.js` → `403` |
| **100 并发真实登录 68 行大表** | **100 进程同时在线**（39 路完成 68 行全表加载，第 40 路起触源站登录接口频控） | **106** | 2,835.5 MB | **567.3 MB** | **登录态重页 ~32.2 MB**（原版 70.2 MB，降 54%） | 登录至 68 行渲染 P50 `2.36s` / P95 `3.25s` |
| **500 标签同时在线 + 三级热/温/冷休眠** | **500 / 500（100% 同时在线）**（`100 热 + 100 温冻 + 300 冷脱水`） | **206** | 4,215.6 MB | **698.2 MB** | **折合 `8.43 MB / 在线标签`** | 冷脱水点击重水合 `737 ms`；`SIGSTOP→SIGCONT` 温冻唤醒 `3.0~3.5 ms` |

### 2. 跨框架通用性压测（[test-generality-suite.js](../blink-vm/test-generality-suite.js) + Ant Design 6.7.0 官网实测）

* **7 大 Web 技术自动化套件 8/8 全通过**：
  1. CSS-in-JS 动态样式（`CSSStyleSheet.insertRule`，AntD v5/v6 / MUI / Emotion）✅
  2. Shadow DOM 组件穿透点击（`attachShadow` + `composedPath`）✅
  3. Canvas2D 录制与访客端原生 GPU 重放 ✅
  4. Header-Only 图片桩（0 位图解码，保留真实 `naturalWidth`/`naturalHeight` 与 `img.onload`）✅
  5. 通用二进制文件上传（`<input type="file">` → `/split/upload` → CDP `DOM.setFileInputFiles`）✅
  6. 源站原生 WebSocket 实时推送（修通 Chromium 内网 `LocalNetworkAccessChecks`）✅
  7. `contenteditable` 中文富文本 ✅
  8. 访客 DOM 源站 `<script>` 数量 = `0` ✅
* **公网重型站点零适配实测（`https://ant-design.antgroup.com`）**：431 个 CSS-in-JS `<style>` 标签、41 张阿里云 CDN 图片走 `/x/` 严格 MIME 白名单代理、0 源站 JS、0 字体 CSP 报错、中英文切换/暗黑模式/滚轮 1:1 滚动/组件 SPA 跳转全部原生还原。

---

## 二、快速部署

```bash
cd blink-vm
# 1. 编译 Linux KSM 自动合并钩子（宿主机需开启 /sys/kernel/mm/ksm/run=1）
gcc -O2 -shared -fPIC -Wall -o native/libarche_ksm.so native/arche_ksm.c -ldl

# 2. 构建镜像（基于 arche:v1.0.0 已有 Chromium 层）
docker build -t arche:v3.0.0-blink .

# 3. 非 root + userns 沙箱运行
docker run -d --name arche-v3-blink --restart unless-stopped \
  -p 18210:18210 --shm-size=1g --memory=8g --cpus=8 \
  --cap-drop=ALL --security-opt no-new-privileges:true --security-opt seccomp=unconfined \
  -v /sys/kernel/mm/ksm:/sys/kernel/mm/ksm:ro \
  -e SPLIT_ORIGIN=http://10.1.1.192 \
  -e SPLIT_PORT=18210 \
  -e SPLIT_BROWSER_POOL=6 \
  -e SPLIT_MAX_ACTIVE=500 \
  -e SPLIT_MEM_BUDGET_MB=6800 \
  -e SPLIT_PHANTOM_DOM=1 \
  -e SPLIT_KSM_PRELOAD=/app-blink/native/libarche_ksm.so \
  -e SPLIT_WARM_FREEZE_MS=45000 \
  -e SPLIT_COLD_HIBERNATE_MS=300000 \
  arche:v3.0.0-blink
```

---

## 三、二期 / 三期 C++ 源码级演进套件

完整工程蓝图、精简 GN 编译参数、Chromium C++ `Blink-NoPaint` 补丁规范与构建脚本见 `blink-vm/ARCHE-3.0-BLUEPRINT.md` 与 `blink-vm/phase2-cpp-kit/`。
