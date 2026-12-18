<p align="center">
  <img src="docs/assets/logo.png" width="132" alt="原刻 Arche">
</p>

<h1 align="center">原刻 · Arche</h1>

<p align="center">
  <strong>无脚本 DOM 远程浏览器隔离引擎</strong><br>
  源站 JavaScript 仅在短生命周期无头引擎内执行，访客从边缘获取净化并按本人数据填好的纯 DOM——不按人常驻浏览器，客户端零源站脚本。
</p>

<p align="center">
  <a href="https://github.com/yibanban663/arche/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/yibanban663/arche/ci.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="https://github.com/yibanban663/arche/tags"><img src="https://img.shields.io/github/v/tag/yibanban663/arche?style=flat-square&label=tag&color=0d746c" alt="Latest Tag"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.12">
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

---

## 为什么是原刻（Arche）？

传统远程浏览器隔离（RBI）长期受困于体验与资源成本的两难：像素流带宽高、画面失真且无法选中原生文字；矢量/画布重放需在画面之外重建点击与输入、页面一变就要重录；按会话常驻 DOM 镜像则必须为每个在线用户长期持有浏览器实例（单实例约 30 MB 以上），并发受限于内存线性膨胀。

**原刻（Arche）** 的核心思路是：**将「访客连接」与「源站脚本执行」彻底解耦**。

- **边缘零浏览器常驻** — 访客连接止于轻量级 Node.js 边缘层；边缘负责身份认证、真凭证托管与数据转发，不按人数维持浏览器实例。
- **角色级 DOM 模板（Shape）自动提取** — 针对登录后的页面，原刻通过双账号对比或单账号接口数据扰动（`perturb`）自动差分两棵 DOM 树，剥离全部业务原文并将动态节点反向绑定到源站接口的 JSON 指针，经残留扫描后生成角色共享模板。同角色后续访问直接由边缘持本人真凭证拉数填槽、净化下发，**全程零浏览器占用**。
- **短生命周期渲染与按需短留冻页** — 首次建模板、页内输入/交互重放、带编号明细页及无法安全剥离的动态区域，交由后端无头引擎在隔离上下文中持随机替身令牌执行并拍下无脚本 DOM 后释放；支持开启带时长与数量上限的 CDP 冻页复用（`keepAliveMs`），降低连续交互延迟。
- **严格的凭证与脚本隔离边界** — 真实上游令牌与源站 `Set-Cookie` 永不进入无头引擎或访客浏览器；每份下发文档都经过解析、过滤与重序列化净化，并叠加严格 CSP。

### 方案对比

| 维度 | 像素流（Pixel） | 矢量/画布重放（Vector） | 按人常驻 DOM 镜像 | **原刻 Arche（模板化 DOM）** |
|---|---|---|---|---|
| **下发载荷** | 视频流 / 图片瓦片 | 绘制指令 / SVG 帧 | 净化后 DOM | **净化后 DOM（原生排版与文本）** |
| **客户端源站脚本** | 无 | 无 | 无 | **无** |
| **按人常驻浏览器** | 是 | 是 | 是 | **否（共享引擎池 + 边缘模板填槽）** |
| **文本与输入体验** | 模拟 | 画面旁另建 | 原生 DOM | **原生 DOM** |
| **真凭证边界** | 远端浏览器内 | 远端浏览器内 | 远端浏览器内 | **仅止于边缘（引擎内仅替身令牌）** |

---

## 核心架构

```mermaid
flowchart TB
  visitor["访客浏览器<br/>（净化 DOM + 固定 rbi.js）"]
  edge["原刻边缘 Edge<br/>（会话 · 真凭证 · 角色模板 · 净化）"]
  collector["采集服务 / 引擎<br/>（短生命周期 Chromium · 仅替身令牌）"]
  origin["源站 Origin"]

  visitor -->|"1. 唯一 HTTP 连接"| edge
  edge -.->|"2a. 命中模板：持真凭证拉数填槽（0 浏览器）"| origin
  edge -->|"2b. 未命中 / 交互重放：仅带替身令牌派发收页"| collector
  collector -->|"3. XHR / Fetch 桥接回边缘"| edge
  edge -->|"4. 补上个人真凭证放行白名单接口"| origin
  origin -->|"5. 返回业务数据"| edge
  edge -->|"6. 喂回本次收页"| collector
  collector -->|"7. 返回无源站脚本 DOM 后释放页面"| edge
  edge -->|"8. 净化后文档 + 严格 CSP"| visitor
```

### 一次访问的两条路径

1. **公开页与登录页** — 登录页等公共文档只收一次、全员复用，不按人开浏览器。登录在边缘完成，真凭证仅留在边缘内存中。
2. **模板快路径（零浏览器）** — 当 `角色 + 路径形态` 已有通过残留扫描的模板时，边缘直接用该访客自己的真凭证请求清单允许的只读接口，在边缘完成槽位绑定、列表展开、HTML 转义与文档净化后下发，不占用引擎并发名额。
3. **短生命周期渲染路径** — 当模板尚未建立，或访客执行输入、页内交互、访问带编号明细页或无法剥离的动态区块时，边缘向引擎发起收页任务：引擎创建全新浏览器上下文（仅写入随机替身令牌）、重放操作、拍下无脚本快照并释放（开启 `keepAliveMs` 时可为同一会话短暂冻结复用）。

---

## 安全模型

- **客户端零源站脚本**：发出前经解析-过滤-重序列化净化（`edge/lib/clean.js`），移除 `<script>`、`on*` 事件属性、`javascript:` 协议、`<iframe>`、`<object>` 及外站资源地址，并配合严格 `Content-Security-Policy` 响应头。
- **凭证隔离**：真凭证与源站 `Set-Cookie` 不进引擎、不进访客；引擎内仅放置同形态的随机替身令牌。
- **角色隔离与残留扫描**：模板严格按 `角色 + 路径形态` 隔离，低权限不可读高权限模板。模板发布前必须通过业务原文残留扫描，任何残留都将整页拒绝共用并退回按人收页。
- **只读白名单清单**：学习/侦察模式仅记录只读 `GET` 接口及页面引用到的同源静态资源（`/m/*`）；写操作默认不进自动放行表，源站 `.js` 文件永不下发。

---

## 快速开始

**运行环境**：Node.js `>= 22.12`（或 Docker）。

### 1. 分离部署（采集服务 + 边缘，推荐）

在内网启动采集服务（切勿将 `18136` 端口暴露到公网）：

```bash
RBI_ORIGIN=https://your-site.example \
RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
RBI_EDGE_URL=http://127.0.0.1:18135 \
node service/collector.js
```

使用站点配置模块启动边缘（参考 [`edge/site/example.js`](edge/site/example.js)）：

```bash
RBI_SITE=./edge/site/example.js \
RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
RBI_COLLECT_URL=ws://127.0.0.1:18136/ws \
node edge/edge.js
```

### 2. 单进程本地模式

将引擎运行在边缘同进程内，适合本地验证或小规模部署：

```bash
RBI_ENGINE=local \
RBI_SITE=./edge/site/example.js \
RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
node edge/edge.js
```

### 3. 零配置快速试跑（仅指定回源地址）

无需编写站点配置即可启动试跑（该模式下不含登录换票逻辑，详见 [`docs/EDGE.md`](docs/EDGE.md)）：

```bash
RBI_ENGINE=local \
RBI_ZEROCONF=1 \
RBI_ORIGIN=https://your-site.example \
RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
node edge/edge.js
```

### 4. Docker 运行

镜像默认以非 root 用户运行并开启 Chromium 沙箱，启动时请挂载 [`docker/seccomp-chromium.json`](docker/seccomp-chromium.json)：

```bash
docker build -t arche:latest .
docker run --rm --security-opt "seccomp=$(pwd)/docker/seccomp-chromium.json" \
  -p 127.0.0.1:18136:18136 \
  -e RBI_ORIGIN=https://your-site.example \
  -e RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
  arche:latest
```

### 5. 作为 Node.js 引擎库编程接入

引入包无任何副作用（不监听端口、不自动启动浏览器、不接管进程信号），详见 [`docs/API.md`](docs/API.md) 与 [`examples/host.cjs`](examples/host.cjs)。

```js
const { createEngine } = require('@lizhen-xxaq/dom-mirror');

const engine = createEngine({ originUrl: 'https://your-site.example/' });

const doc = await engine.capture({
  path: '/dashboard',
  storage: { session: randomStandInToken },
  data: async (call) => fetchWithRealCredential(call), // 返回 { status, headers, body } 或 null (403)
});

// doc.html 为移除源站脚本后的页面正文
await engine.close();
```

---

## 当前阶段与已知边界

原刻目前处于实验与持续迭代阶段，最新版本号与变更细目请见 [`CHANGELOG.md`](CHANGELOG.md) 顶部标题。

- **站点接入**：需要登录的站点需提供轻量站点配置模块（`RBI_SITE`），声明登录请求、角色提取与替身存储键名；零配置模式（`RBI_ZEROCONF=1`）仅适用于未登录浏览。
- **自动回退**：依赖复杂前端计算且无法映射回接口字段的区块、页内输入与状态变更操作，以及未成模板的页面会自动回退到按人短生命周期渲染，优先保证数据准确与零串号。
- **WebSocket 实时连接**：浏览器的 WebSocket 握手无法被请求拦截捕获。引擎会记录并统计实时连接数（`live`），采集服务需通过网络策略与外部/非目标地址隔离。
- **扩展路线**：边缘多副本状态共享与客户端填槽（路 B）等能力规划见 [`docs/roadmap.md`](docs/roadmap.md)。

---

## 仓库结构

| 目录 | 说明 | 文档 |
|---|---|---|
| `lib/` | 核心引擎库（`createEngine`、`capture`、CDP 冻页复用、空白页预热池） | [API.md](docs/API.md) |
| `service/` | 内网 WebSocket 采集服务，托管引擎并发池 | [PROTOCOL.md](docs/PROTOCOL.md) |
| `edge/` | 面向访客的边缘层：认证、会话、角色模板、DOM 净化、固定脚本 `rbi.js` | [EDGE.md](docs/EDGE.md) |
| `docs/` | 架构说明、角色模板设计、演进路线与验证清单 | [role-shape.md](docs/role-shape.md) · [roadmap.md](docs/roadmap.md) |
| `docker/` | 非 root 容器下 Chromium 沙箱所需的 seccomp 配置 | [Dockerfile](Dockerfile) |
| `examples/` | 最小引擎库调用示例 | [host.cjs](examples/host.cjs) |
| `test/` | 无浏览器单元测试与基于合成源站的真 Chromium 端到端测试 | [test/README.md](test/README.md) |
| `tools/` | 语法与结构检查脚本、沙箱验证器、体验指标计算工具 | `tools/check.js` |

---

## 开发与测试

```bash
npm ci
npm run check       # 语法、协议对齐、站点隔离与 README 校验
npm run test:unit   # 单元测试（无需浏览器）
npm run test:e2e    # 真 Chromium 端到端测试
```

---

## 许可证

代码采用 [Apache-2.0 许可证](LICENSE)。Logo 与视觉素材说明见 [`docs/assets/README.md`](docs/assets/README.md)。
