<p align="center">
  <img src="docs/assets/logo.png" width="136" alt="原刻 Arche">
</p>
<h1 align="center">原刻 Arche 3.3</h1>
<p align="center">无光栅真 Blink 浏览器隔离引擎 — 源站脚本只在服务端沙箱执行，访客端 0 源站 JS 泄露，全球网站零适配即开即用。</p>
<p align="center">
  <a href="README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer">下载客户端与安装包 (v3.3.1)</a> ·
  <a href="docs/arche-3.0-true-blink.md">架构与实测报告</a>
</p>

---

## 核心特性

- **0 源站脚本泄露**：所有源站 JavaScript、XHR/Fetch、Cookie 与业务凭证只在服务端隔离引擎内执行；访客浏览器只收到极简受控外壳、严格 CSP（`script-src 'self'`）与二进制增量 DOM 流。
- **全球网站零适配**：基于上游无修改 Chromium（`chrome-headless-shell` / 本机 Chrome），无需为每个业务站点写页面规则或人工提取模板，切换目标 URL 即可开跑。
- **无光栅高并发（Iframe-Mux + 三态休眠）**：关闭服务端视频编码与像素光栅化，直接下发结构化 DOM 补丁；支持 `iframe-mux`（高密多路复用 + 跨租户帧锁隔离）、`shared-shard` 与 `strict-process` 三档隔离；单用户超出热页配额后后台页自动 0 MB 脱水（保留表单草稿与滚动位置），支持 AES-256-GCM 加密的 Redis 跨节点无状态恢复。
- **生产级安全加固**：默认非 root（`uid=10042`）+ `seccomp-chromium.json` + `no-new-privileges`；`/rbi/m/*.js` 强制 `403`；运维与监控接口（`/rbi/stats`、`/rbi/alerts`、`/rbi/policy`、`/metrics`）公网未鉴权强制 `401`；跨站资源代理内置 SSRF 内网封堵与 25 MiB 上限；内置匿名/登录双池配额与唤醒风暴限流。
- **开箱即用的商业级客户端与安装包**：提供 Windows 原生无边框纯白桌面端、官方安装/卸载向导（注册 Windows「已安装的应用」与 `Uninstall.exe` 零残留卸载）及 Linux / macOS 图形化 `.sh`。

---

## 实测基线（全部附复现脚本）

测试环境：8C / 14.7 GiB 宿主机，`8 GiB` 内存限制容器（`arche:v3.3.1-prod`），实测脚本与原始数据见 [blink-vm/benchmarks/](blink-vm/benchmarks/) 与 [docs/arche-3.0-true-blink.md](docs/arche-3.0-true-blink.md)。

| 指标 | 实测结果 | 说明 |
| :--- | :--- | :--- |
| **8 GiB 单机热并发上限** | **1,500 热会话** | `iframe-mux` 模式实测均值 **4.58 MB / 热页**（`strict` 严格进程模式 ~32 MB / 页） |
| **全球 Top 100 网站自动化实测** | **85 / 94（90.4%）** | 8 大行业 100 站（6 站跨境网络不可达）单实例连切零崩溃，**0** 源站 JS 泄露，P50 3.4s（[实测报告](docs/arche-3.4-global-100-report.md)） |
| **公网站首屏可用率（186 基准）** | **60 / 60（100%）** | 60 个公网站点实测首屏渲染，403 错误率较 v1.0 下降 **83%** |
| **控件交互响应延迟** | **26 ms** | 二进制帧直通同步，非视频截图流，文字可选、输入框原生响应 |
| **L0 公共只读页懒升级** | **728 RPS / 0 活跃会话** | 公共只读页走静态快照直出，发生真实交互时瞬时无缝升档进热态 |
| **安全隔离基线** | **0 源站 JS 泄露** | CSP `script-src 'self'`、`/rbi/m/*.js` 403、`/rbi/stats` 外网 401、SSRF 403 |
| **跨租户与故障恢复** | **4 / 4 毕业门通过** | 8 路并发挂载 `crossLeaks=0`；真实 Redis 跨节点加密脱水恢复与断链降级通过 |

---

## 架构概览

```mermaid
flowchart LR
  Visitor["访客浏览器<br/>极简外壳 + 0 源站 JS"]
  Edge["Arche 3.3 边缘入口<br/>签名 Cookie · CSP · SSRF/DoS 防护"]
  L0["L0 公共页静态快照<br/>0 浏览器会话读屏"]
  Engine["无光栅真 Blink 引擎<br/>Iframe-Mux / Strict · 仅执行 JS 与 DOM"]
  Redis["Redis 加密脱水总线<br/>AES-256-GCM 表单/滚动恢复"]
  Origin["全球任意业务源站<br/>或虚影多站点动态路由"]

  Visitor <-->|"HTTP 外壳 + 二进制 DOM WS"| Edge
  Edge -->|"只读公共页命中"| L0
  Edge <-->|"交互 / 登录 / 写操作"| Engine
  Engine <-->|"后台页 0-MB 冷脱水"| Redis
  Engine <-->|"服务端代访与凭证隔离"| Origin
```

---

## 快速开始

### 1. Windows：官方安装包与原生桌面端（推荐）

前往 [GitHub Releases（`v3.3.1-installer`）](https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer) 下载：

- **官方标准安装/卸载包（推荐）**：**`Arche-3.3-Setup-win64.exe`**（~10 MB）
  - 纯白无边框安装与卸载向导，免管理员权限安装到 `%LOCALAPPDATA%\Programs\Arche 3.3`，自动创建桌面与开始菜单快捷方式，并注册到 **Windows「设置 → 应用 → 已安装的应用」/「控制面板 → 卸载程序」**。
  - 自带 `Uninstall.exe`，卸载时自动停止客户端与隔离引擎、清除快捷方式与注册表并删除安装目录，系统零残留。
- **绿色免安装单文件版**：**`Arche-3.3-Installer-win64.exe`**（~7.5 MB，下载即双击运行）。

客户端采用 **Win32 + WebView2 原生无边框封装**（无浏览器地址栏/右键审查，内置独立原生隔离视窗），自动适配两种运行模式：
- **本机免 Docker 极速模式**：复用本机 Node.js 与 Chrome / Edge，无需启动 Docker Desktop，秒级拉起并隔离访问全球任意网站。
- **Docker 生产沙箱模式**：启动 Docker Desktop 后一键构建并运行非 root（`uid=10042`）+ `seccomp-chromium.json` 隔离容器。

### 2. Linux / macOS：图形化脚本与命令行

```bash
# 启动交互式图形菜单（自动启用 whiptail 弹窗或全彩终端菜单）
bash installer/install-arche.sh

# 启动纯白 Web 控制台（默认 :18299）
bash installer/install-arche.sh --ui

# 非交互一键部署 / 切换全球测试站 / 安全体检 / 彻底卸载
bash installer/install-arche.sh --install --url https://cn.bing.com --port 18210
bash installer/install-arche.sh --switch-url https://github.com
bash installer/install-arche.sh --status
bash installer/install-arche.sh --uninstall --purge
```

也可直接从 [GitHub Releases（`v3.3.1-installer`）](https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer) 下载独立 Linux 二进制 **`arche-installer-linux-amd64`**。详细说明与源码编译方式见 [installer/README.md](installer/README.md)。

### 3. Docker 生产部署与虚影（DynamicDefend）联动

```bash
# 构建生产镜像（默认非 root uid=10042）
docker build -f blink-vm/Dockerfile -t arche:v3.3.1-prod .

# 启动生产加固容器（开启 seccomp-chromium + no-new-privileges）
docker run -d --name arche-v3-blink --restart unless-stopped \
  --memory=8g --cpus=4 \
  --security-opt no-new-privileges:true \
  --security-opt seccomp=docker/seccomp-chromium.json \
  -p 127.0.0.1:18210:18210 \
  -e SPLIT_ORIGIN=https://your-origin.example \
  -e SPLIT_ISOLATION_MODE=iframe-mux \
  -e SPLIT_ADMIN_SECRET=<强随机密钥> \
  -e SPLIT_TRUST_PROXY_HEADERS=1 \
  arche:v3.3.1-prod
```

多站点动态托管（虚影控制台 `POST /rbi/admin/sites` 契约）、Redis 跨节点配置与完整环境变量列表见 [blink-vm/README.md](blink-vm/README.md) 与 [blink-vm/deploy/](blink-vm/deploy/)。

---

## 仓库目录结构

```text
blink-vm/       Arche 3.3 核心引擎（无光栅真 Blink · Iframe-Mux · 加密 Redis · L0 · 测试与基准）  blink-vm/README.md
  ├── lib/      核心模块（iframe-mux / blink-session / dos-guard / net-guard / state-store / site-registry）
  ├── public/   极简访客外壳客户端（split-client.js）
  ├── native/   Linux KSM 同页合并预加载扩展（arche_ksm.c）
  ├── tests/    通用性、完整功能与 4 道毕业门验收套件
  ├── benchmarks/ 并发、L0 与公网站压测脚本
  └── deploy/   186 生产部署脚本与 WAF/虚影集成配置
installer/      Windows 原生桌面客户端（gui/）、官方安装卸载包（setup/）与 Linux/macOS 脚本     installer/README.md
docker/         Chromium seccomp 安全配置（seccomp-chromium.json）与基础镜像定义
docs/           Arche 3.3 架构设计、毕业门验收标准与历史路线文档                                  docs/arche-3.0-true-blink.md
lib/            原版模板收页引擎库（v0.x 兼容层，见下方说明）                                     docs/API.md
service/        原版收 DOM 内部服务                                                               docs/PROTOCOL.md
edge/           原版边缘层与站点配置                                                              docs/EDGE.md
test/           原版核心单测与合成源站真浏览器用例                                                test/README.md
```

---

## 验证与毕业门测试

```bash
# 运行 Arche 3.3 通用性、全功能与 4 道毕业门验收（需运行中的 Arche 3.3 实例）
node blink-vm/tests/test-generality-suite.js
node blink-vm/tests/test-v33-full.js
node blink-vm/tests/test-v33-graduation.js

# 运行仓库基础单元测试
npm test
```

完整毕业门标准见 [docs/ARCHITECTURE_GRADUATION_GATE.md](docs/ARCHITECTURE_GRADUATION_GATE.md)。

---

## 关于原版模板收页引擎（`lib/` / `service/` / `edge/`）

仓库根目录仍完整保留了原刻早期的无会话模板收页引擎（按角色学习页面形态并在边缘填数，不留存访客浏览器会话），需要对接该套库接口或查阅历史演进的开发者可直接参考：
- 库接口与边界：[docs/API.md](docs/API.md)
- 内部收页协议：[docs/PROTOCOL.md](docs/PROTOCOL.md)
- 边缘层配置：[docs/EDGE.md](docs/EDGE.md)
- 变更记录：[CHANGELOG.md](CHANGELOG.md)

## 许可证

代码采用 [Apache-2.0](LICENSE) 开源许可。Logo 来源见 [视觉资源说明](docs/assets/README.md)。
