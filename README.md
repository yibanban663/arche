<p align="center">
  <img src="docs/assets/logo.png" width="144" alt="Arche">
</p>
<h1 align="center">原刻 Arche</h1>
<p align="center">源站脚本只在引擎里跑。访客拿到的是没有脚本的 DOM。连接和使用跟源站一样。</p>
<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

原刻是虚影里的页面引擎，代号 Arche。源站脚本只在引擎里执行。边缘对人，连接和使用跟源站一样：认人、转发数据，不按人留浏览器。引擎把结果收成没有脚本的 DOM 再发出去。DOM 是防护，不是四通道演示。

The next piece of work is [one page shape per role after login](docs/role-shape.md). The per-session browser later in this file is how the library used to be embedded, not this task.
What to do in this pass is in [the next twelve hours](docs/twelve-hours.md).


## 现在的做法

访客只连接边缘。源站脚本只在引擎里跑。边缘发给访客的是没有源站脚本的文档。真凭证只留在边缘。引擎收完一页就放开浏览器。同时正在收的页有上限，收完名额就空出来，这个上限不是在线人数。

### 架构

```mermaid
flowchart TB
  访客[访客浏览器]
  边缘[边缘<br>认人、留真凭证、发出没有脚本的文档]
  引擎[引擎<br>浏览器里跑源站脚本，拍下 DOM]
  源站[源站]

  访客 -->|只有这一条连接| 边缘
  边缘 -->|要新的一页时，只带替身令牌| 引擎
  引擎 -->|页面要数据，不自己去源站| 边缘
  边缘 -->|用这个人自己的真凭证| 源站
  源站 -->|只返回数据| 边缘
  边缘 -->|把数据喂回这一次收页| 引擎
  引擎 -->|没有脚本的 DOM，然后放开浏览器| 边缘
  边缘 -->|文档加边缘自己的脚本| 访客
```

边缘对人，里面没有浏览器。引擎不对人，访客连不到它。源站看到的是边缘拿这个人的凭证来取数据，不是访客的连接。

替身令牌只让引擎里的页面能启动，内容是随机的。真凭证在边缘补上，不进引擎，也不进访客。

### 一次使用怎么走

```mermaid
flowchart TD
  人[访客] --> 边{边缘}

  边 -->|没登录| 登录页{登录页还留着吗}
  登录页 -->|留着| 发登录[发出那一份登录页]
  登录页 -->|过期| 收登录[收一次登录页<br>大家等这一次]

  边 -->|提交账号密码| 换证[边缘向源站换凭证<br>真凭证留在边缘<br>不占浏览器]
  换证 --> 打开

  边 -->|已登录，只是打开| 打开{这个角色的这一页}
  打开 -->|样子能填| 填[用这个人的凭证取数据<br>填进样子<br>不占浏览器]
  打开 -->|还没有样子| 第一次[这个角色收一次<br>再收一遍做对照<br>同角色的人等抠完的样子<br>再用自己的凭证填]
  打开 -->|样子抠不干净| 按人[按这个人收一页<br>只发给他自己]
  打开 -->|同一个人、同一页、同样操作，短时间内| 旧页[直接发刚收的那一页]

  边 -->|点击、输入、按键| 重放[不看样子<br>在引擎里重放这次操作<br>再拍一页]

  收登录 --> 引擎
  第一次 --> 引擎
  按人 --> 引擎
  重放 --> 引擎

  引擎[引擎里跑源站脚本] --> 要数[数据请求回到边缘]
  要数 --> 源站[边缘用这个人的真凭证向源站取]
  源站 --> 拍[拍下没有脚本的 DOM<br>放开浏览器]
  拍 --> 人

  引擎 -->|同时在收的页已经到上限| 队[排队，最多等一段固定时间]
  队 -->|还没有名额| 忙[这一下失败]
```

登录页谁都一样，收一次给后来的人。登录这一下只换凭证，不占浏览器。

登录之后按角色留样子，不按人留。样子里不放业务原文。人来了，用他自己的凭证取数据，填进他这个角色的样子。填的时候文字和属性按 HTML 转义，链接只填回站内路径。同角色的人若正赶上第一次在抠样子，等的是抠完的那一份，不是第一个人已经填好的那一页。抠不干净，就退回按这个人收，只发给他自己。

现在已经能填的是一部分页面。项目列表、助手、用户、报表、信标对不上时，打开仍是每人收一次。点击、输入、按键一律在引擎里重放再拍，不走样子。

同时在收的页有上限。已经打开的人、以及样子能填上的打开，不占这个名额。一起冲上来、又都要新收的人，先到的先收，后面的排队，等太久这一下失败。人可以比这个上限多，因为一页收完名额就空出来。

## 目前的情况

四块东西各自拿着什么：

- **访客浏览器**只连接边缘。拿到的是文档，加上边缘自己的一小段脚本。这段脚本不含站点业务，只负责把点击和输入交回去、向边缘要下一页、把新文档换上。源站脚本不在里面。
- **边缘**接受连接，里面没有浏览器。登录时向源站换真凭证，记在自己的内存里，不发给访客。会话有时长和个数上限。页面要数据时，用这个人自己的凭证去源站取。样子已经能填的页，也在这里填好再发。
- **引擎**不对人，访客连不到。只有要新收一页时才开浏览器，在里面跑源站脚本。页面发出的数据请求不直接到源站，回到边缘，由边缘用这个人的真凭证去取，再喂回来。拍下一张没有脚本标签的 DOM 之后，浏览器放开。引擎里的令牌是随机替身，不是真凭证。
- **源站**看到的是边缘来的数据请求，不是访客的连接。登录有源站自己的频率限制，边缘不会把被拒绝的登录变成成功。

收页用的浏览器是一个小池子：两个浏览器，每个最多同时开八页。边缘派出去的任务比这个少两个，所以同时正在收的是 14 页。这 14 不是在线人数。一页收完，名额就空出来。多出来的人排队，最多等一段固定时间，等不到这一下就失败。

打开一页时走哪条路：

1. **登录页**谁都一样。收一次，留下给后来的人。过一段时间再收一次。大家等的是这一次，不按人开浏览器。
2. **登录之后只是打开。** 先看这个角色有没有抠成的样子。有，并且这个地址对得上，就用这个人的凭证取数据，填进样子，不占浏览器。还没有，这个角色收一次，再收一遍做对照；同角色的人等的是抠完的样子，再用自己的凭证填，不是等第一个人已经填好的那一页。抠不干净，接下来一段时间按这个人收，只发给他自己。同一个人、同一页、同样的操作，短时间内再来，直接发刚收的那一份。
3. **点击、输入、按键**不看样子。在引擎里把这次操作重放一遍，再拍一页。每个人的操作各占一次收页。

样子按「角色 + 页面形态」留，不按账号留。低权限不会去用高权限的那一份。样子里不放业务原文。填进去的文字和属性按 HTML 转义，链接只填回站内路径。

已经抠成的，是技能和战役：各有槽，也有列表，打开不再为每个人收浏览器。仪表盘有一份空壳样子，它自己的数据接口不转发，所以那一页看不到这个人的仪表盘数据。项目列表、助手、用户、报表、信标还对不上。项目列表是某一层一边画出了内容、另一边是空的，空的那一边不像是少了一行。助手页是一个对不上接口、也不是时钟的字，整页被拒绝。这些页现在打开，仍是每人收一次。

实验室里让很多人同时打开项目列表（样子还没成，所以每人收一次；边缘把他们当成不同的人，源站看到的是同一次登录的凭证）：

| 同时打开的人 | 拿到页面 | 等满后失败 | 整批用时 |
| --- | --- | --- | --- |
| 8 | 8 | 0 | 6.3 秒 |
| 14 | 14 | 0 | 4.2 秒 |
| 24 | 24 | 0 | 6.8 秒 |
| 40 | 40 | 0 | 10.9 秒 |
| 80 | 80 | 0 | 22.1 秒 |
| 100 | 84 | 16 | 22.4 秒 |
| 120 | 84 | 36 | 22.9 秒 |

80 个人同时来，全部打开了。100 个人同时来，84 个打开，16 个排满后失败。再多，成功的仍在八十多个。这是一起新开一页的人数，不是把人挂在线上不动。页面已经在手上的人，不再占那 14 个名额。

登录页是另一档。同一天 4000 个同时来要登录页，全部成功，整批大约 3.9 秒。那一页不按人开浏览器。空闲长连接堆到十万，不是这次在这条边缘上量出来的。

还没做完、但没有改方向的有三件。收共享骨架仍可能用到路过的那个访客的这一次记录，他的整页只发给他自己，骨架还不是这个角色单独的模板身份。按人发出去的正文只拒绝脚本标签，事件属性和外站地址还没在这条路上清掉。项目列表还没抠成，所以一起打开它，仍然受「同时只能收 14 页、收完再补」的限制。这一轮要做的顺序写在 [接下来十二小时](docs/twelve-hours.md)。

本文件后半段是这个库原来的接入方式，每会话一个浏览器。那不是现在边缘的做法。

## 和 DOM 矢量的差别

这里说的 DOM 矢量，是把引擎里已经画出来的结果录成绘制指令或 SVG，访客只把这张画面重放出来。不是把 HTML 发给访客、让访客自己的浏览器再排版。

现在这条路发的是文档：标签、样式、文字还是文字，输入框还是输入框。访客的浏览器自己排版、自己画。源站脚本不在这份文档里。

```mermaid
flowchart LR
  subgraph 现在
    A1[引擎只在要新样子或要重放操作时开浏览器] --> A2[边缘发出 DOM 和样式]
    A2 --> A3[访客浏览器自己排版、自己画]
    A3 --> A4[点到的是页面上的元素]
  end
  subgraph 矢量
    B1[引擎把绘制打开，录下已经画好的指令或 SVG] --> B2[边缘把这张画面发给访客]
    B2 --> B3[访客只重放这张画面]
    B3 --> B4[点到的是画面上的一块区域<br>命中要另外做]
  end
```

| | 现在的 DOM | DOM 矢量 |
| --- | --- | --- |
| 访客拿到的 | 没有源站脚本的文档 | 已经排好、已经画好的指令或 SVG |
| 谁排版、谁画 | 访客自己的浏览器 | 引擎里先画好，访客只重放 |
| 文字 | 仍是文字，放大还是清楚 | 多半是路径或已经定位好的一块字 |
| 输入框、焦点、输入法 | 就是表单控件 | 画面里没有表单，要另做一套命中和输入 |
| 同一页给很多人 | 样子按角色留一份，每人用自己的数据去填 | 画面按「当时长什么样」留一份。有人一打字，这张画面就是错的，得再录 |
| 什么时候还要浏览器 | 新样子、抠不干净的页、点击和输入 | 每一种不同的画面都要重新录，绘制不能关 |
| 图片、画布、视频 | 仍是原来的资源，由边缘代取允许的那些 | 在矢量里仍然是位图 |
| 源站脚本 | 不到访客浏览器 | 不到访客浏览器 |

矢量可以在页面还长得一样时，把一张画面播给很多人。它省不下的是后一步：每个人的数据不一样，或者有人一开始输入，画面就分叉，引擎还是得再画一次。绘制还得重新打开，点哪里也得另外算。

现在这条路把「长得一样」留在样子里，把「各人的数据」留在填充里。样子没变，就不再为每个人画一次。代价是访客手里有文档结构，不只是一张画面。防护看的是源站脚本和接口过程不到访客手里，不是把页面收成看不懂的路径。

**Source version: 0.29.0 · Node.js ≥ 22.12 · Apache-2.0**

The source version does not imply an npm release. This is an experimental library, with the compatibility and security boundaries described below.

![Illustration of DOM structure and incremental updates becoming a mirrored browser view](docs/assets/mirroring-illustration.png)

## How it works

```mermaid
flowchart LR
    Client[Client browser] <-->|Snapshots, patches, input| Host[Your Node.js host + dom-mirror]
    Host <-->|CDP| Chromium[Chromium per session]
    Chromium <-->|HTTP / HTTPS| App[Source application]
    Client -->|Images and fonts via /m/*| Host
```

| Mode | What happens |
| --- | --- |
| **`dom`** — default | Cleaned DOM/CSS is rendered in a client-side Shadow DOM. Mutations become patches; 2D/WebGL canvases replay draw instructions client-side (opt-in, open shadow-root canvases included) or compress to image tiles with animation-aware quality tiers. |
| **`frame`** — fallback | Chromium-generated PNG tiles provide the page appearance. Mirrored DOM and the interaction pipeline are still present. |

- **Local rendering:** DOM-mode scrolling, CSS hover and animations can run locally; business interactions are sent back to Chromium.
- **Incremental updates:** structure changes are coalesced into patches. Statistics and heartbeats still generate traffic on an otherwise static page.
- **Short reconnects:** the same page can resume its in-memory browser session after a brief WebSocket interruption. Commands are never automatically replayed.
- **Explicit ownership:** importing the package starts no listeners or browsers. The host creates instances and closes them explicitly.
- **Optional font obfuscation:** available with a separately built font pool; it is not encryption.

## Embed the library

Build an installable tarball from this checkout:

```bash
git clone https://github.com/yibanban663/arche.git
cd arche
PUPPETEER_SKIP_DOWNLOAD=true npm ci
npm pack
```

Install the generated file in your host project:

```bash
npm install /path/to/lizhen-xxaq-dom-mirror-0.29.0.tgz
```

Chromium and its system libraries must be available in the host environment. If your environment manages Chromium separately, use `PUPPETEER_SKIP_DOWNLOAD=true` during installation and pass its path through `launchOptions.executablePath`.

```js
const http = require('node:http');
const { createMirror } = require('@lizhen-xxaq/dom-mirror');

const mirror = createMirror({
  originUrl: 'https://your-site.example/',
  maxSessions: 3,
  sessionGraceMs: 60_000,
  redactAttributes: ['data-private'], // Optional host-owned metadata.
});

const server = http.createServer(mirror.handleRequest);
server.on('upgrade', mirror.handleUpgrade);
server.listen(8088, '127.0.0.1');

// During host shutdown, stop accepting requests, await mirror.close(),
// then finish closing the host's HTTP connections.
```

`createMirror()` is lazy: Chromium starts only for a valid session. Instances have independent session stores and limits. `close()` is idempotent, waits for session cleanup and late browser startup, and leaves the host HTTP server under the host's control. TypeScript declarations are included.

The built-in client currently requires **the root path of a dedicated origin**, with `/ws`, `/m/*` and `/f/*`. Arbitrary subpath mounting is not supported. Authentication, TLS and WebSocket Origin checks belong in the host, before these handlers are called.

See the [complete host example](examples/host.cjs), [API reference and migration notes — Chinese](docs/API.md), and [WebSocket protocol — Chinese](docs/PROTOCOL.md).

New in 0.29: open shadow-root canvases join the 2D/WebGL instruction stream (closed shadow roots stay on bitmap — the client cannot see them), draw-history re-sending after mirror rebuilds now covers static canvases, and the opt-in stylesheet passthrough engine option (`XY_CSS_PASSTHROUGH=1`, off by default) is production-ready — gateway-side URL and `html`/`:root`/`body` selector rewriting plus font-stack alignment, verified end-to-end against a real business suite. 0.28 added layout-fingerprint fidelity reconciliation (observe or downgrade), instruction streaming, animation-aware quality tiers, typed-input draft persistence and drift self-healing; 0.27 added stable node IDs, IME, uploads/downloads, Shadow DOM/iframe handling and canvas fidelity regressions; uploads use 32 KiB raw chunks with per-session byte, concurrency and expiry budgets. Node-side cross-origin iframe fetching is disabled unless the host explicitly sets `crossOriginFrameOrigins`; it shares the field-redaction policy. Hosts still control outbound network access. See the [API limits](docs/API.md).

## Run the Demo

The original standalone startup is now the **Demo**, not the package API. `npm start`, `npm run demo` and the Docker default all run `demo/server.js`.

### Docker

```bash
docker build -t dom-mirror:local .
docker run --rm --name dom-mirror-demo \
  --security-opt seccomp=docker/seccomp-chromium.json \
  --memory 2g --cpus 2 \
  -p 127.0.0.1:18088:8088 dom-mirror:local
```

Open **http://127.0.0.1:18088/**. The built-in source is a synthetic customer dashboard: orders, a canvas chart, customer search and a renewal quote calculator. It requires no login and contains no real business records. The current Demo interface is Chinese; both README files describe the same implementation.

### From source

```bash
npm ci
npx puppeteer browsers install chrome
npm run demo
```

Open **http://127.0.0.1:8088/**. Chromium's system libraries are also required; the Docker image already includes them. To mirror a different source, set `ORIGIN_URL` when starting the Demo. The source must be reachable from the server/container.

### A concrete walkthrough

| Step | Action | Expected result |
| --- | --- | --- |
| 1 | Open the Demo in DOM mode | The customer table contains **12** synthetic rows. |
| 2 | Type `138` in the customer search field | The table filters to **1** row. |
| 3 | Set monthly rent to `299`, leaving 24 months and grade A | The server-side calculator returns **￥6,458.40**. |
| 4 | Click the PNG fallback / `frame` button | The existing session switches to PNG appearance updates. It still carries mirrored DOM. |

**DOM mode — actual local capture:**

![Built-in Demo running in DOM mode with the synthetic customer dashboard and mode controls](docs/assets/demo-dom.png)

**After real keyboard input — one matching customer and the updated quote:**

![Actual Demo after searching for 138 and changing monthly rent to 299](docs/assets/demo-interaction.png)

See the [Demo guide](README.demo.md) for the frame screenshot, configuration, capture provenance and the exact reproduction command. These are real browser captures, not generated UI mockups. They demonstrate this synthetic page, not general application compatibility or performance guarantees.

## Session and host boundaries

- A disconnected session is retained for **60 seconds by default**, starting when the server detects disconnection. Retained sessions count against `maxSessions`.
- Resume tokens stay in the current page's memory. Reloading the page, reopening it, a process restart or Chromium exit does not restore the session.
- Unacknowledged business operations must be checked against the source application; inputs, clicks and submissions are not replayed.
- Hosts can bind resume to a verified user/tenant key with `getSessionIdentity(req)`. Without this opt-in hook, the instance remains anonymous. Client-supplied identity fields are not trusted.
- The host owns authentication, TLS, rate limits, user quotas and deployment. The package supplies the mirror engine and its lifecycle; it is not a complete gateway product.

The identity hook rejects missing identities before WS upgrade and prevents another host identity from using a known resume token. It does not authenticate HTTP resource requests or automatically revoke open connections. On logout or permission changes, first deny admission with the old host credentials, then call `await mirror.revokeIdentity(identity)` to end that identity's current sessions, or `await mirror.revokeSession(token)` for one session. These methods invalidate resume tokens and await page/browser cleanup. See the [API contract](docs/API.md#宿主主动撤销).

## Security and compatibility

**Treat the current Demo as a controlled validation environment.**

This layer does not repair authorization, injection or business-logic flaws in the source application. If the source remains directly reachable by untrusted clients, they may bypass the mirror. Reduced client-side visibility is not evidence of resistance to a penetration test; no general scanner effectiveness result is claimed.

- Displayed text, DOM/CSS, attributes, ordinary input values and hidden DOM text may reach the client. There is no promise that all business data stays on the server.
- `frame` is **not a DOM-free pixel-only channel**. Font obfuscation is reversible and is not encryption.
- HTML cleanup is not an audited general-purpose sanitizer. Static asset filtering is not a complete navigation, subresource or network access policy.
- There is no built-in authentication provider, rate limiting or WS Origin validation. Hosts must implement these controls; the optional identity hook consumes the host's verified identity.
- Default Chromium arguments include `--no-sandbox`; the Demo Docker image runs as root. Browser and network isolation need additional hardening for untrusted content.
- Uploads/downloads, clipboard, popups, IME, iframes, Shadow DOM, rich text and virtual scrolling do not have complete compatibility guarantees.
- Each session owns a Chromium instance. The default limit of three is configuration; synthetic concurrency tests do not establish general application capacity.

Hidden input `value` attributes are excluded from mirrored snapshots and patches by default. Hosts can additionally remove named attributes with `redactAttributes`; the source page is unchanged. This does not filter hidden text, CSS, resource bodies or pixels. See the [measured data boundary](docs/acceptance/data-boundary-2026-10-26.md) for the observations and limits.

## Development and evidence

```bash
npm run check
npm test
node tools/verify-package.cjs

# After building the current Docker image:
IMAGE=dom-mirror:local bash tools/verify-docker-package-business.sh
IMAGE=dom-mirror:local bash tools/verify-docker-scroll.sh
IMAGE=dom-mirror:local bash tools/verify-docker-data-boundary.sh
IMAGE=dom-mirror:local bash tools/verify-docker-session-identity.sh
IMAGE=dom-mirror:local bash tools/verify-docker-session-revocation.sh
IMAGE=dom-mirror:local bash tools/verify-docker-vikunja.sh
IMAGE=dom-mirror:local SESSION_GRACE_MS=2000 \
  BUSINESS_TEST_SCRIPT=verify-recovery.cjs EVIDENCE_DIR=artifacts/recovery \
  bash tools/verify-docker-vikunja.sh
```

The fast tarball check installs the package without launching Chromium. `verify-docker-package-business.sh` additionally installs a fresh tarball in an independent consumer, removes the source runtime, disables `NODE_PATH` fallback and verifies installed file hashes. It runs real Vikunja login, task creation, priority changes and completion with independent persistence assertions, then tests recovery, expiry and browser cleanup. Closing the mirror must preserve the host HTTP service. Browser tests use isolated Docker networks; CI retains the archive identity, consumer dependency lock, results and screenshots. See the [packaged business acceptance record](docs/acceptance/package-business-2026-10-26.md); use the CI result for the relevant commit.

The frame codec reuses decoded pixels for ordinary RGB/RGBA PNG crops and falls back for other encodings. Measurements show a **local encoding benefit**, not a demonstrated stable end-to-end speedup. [Synthetic concurrency tests](docs/performance/2026-10-26-capacity.md) cover 1/3/6 sessions in DOM and frame: DOM meets this experiment's budgets; frame does not consistently meet the post-cleanup anonymous-memory budget (one single-session run and both 3/6-session runs exceed it). A [ten-cycle memory investigation](docs/performance/2026-10-26-frame-memory.md) finds that forced GC and disabling sharp cache do not resolve the retained anonymous memory; allocator controls are a host-level diagnostic, not a package default. Real-application capacity and sustained operation remain to be validated.

A [30-cycle native-memory follow-up](docs/performance/2026-10-26-frame-memory-long.md) passed 900 operations but failed the normal cleanup-memory budget in all 30 cycles. A terminal GC/trim diagnostic confirmed about 41MiB of reclaimable residency; it is not enabled by the library. A [matched host-profile comparison](docs/performance/2026-10-26-allocator-mappings.md) passed the cleanup-memory budget in 1/10 glibc cycles and 10/10 jemalloc-with-decay cycles; a [30-cycle follow-up](docs/performance/2026-10-26-jemalloc-candidate.md) passed 900 operations but only 17/30 normal cleanup-memory budgets. Vikunja core flows and DOM/frame recovery passed with that host profile; the candidate is not qualified for production.

A [V8 host-profile follow-up](docs/performance/2026-10-26-v8-memory.md) found that moving diagnostic history to disk did not fix the budget misses. An explicit host semi-space limit of 4MiB passed all 30 cleanup-memory budgets (maximum growth 26.8MiB), with Vikunja core/recovery flows passing too. This is a tested host option for the recorded three-session workload; library defaults and production-qualification limits are unchanged.

Further reading: [roadmap](docs/ROADMAP.md) · [Vikunja acceptance](docs/acceptance/vikunja-2026-10-26.md) · [recovery acceptance](docs/acceptance/recovery-2026-10-26.md) · [codec acceptance](docs/acceptance/frame-codec-0.10.1.md) · [performance investigation](docs/performance/2026-10-26.md) · [font setup](docs/FONTS.md) · [changelog](CHANGELOG.md). These historical reports identify the versions they tested.

## License

Code: [Apache-2.0](LICENSE). Bundled Noto Sans SC fonts: [SIL OFL 1.1](assets/FONT-OFL-LICENSE.txt). Supplied fonts must have suitable redistribution rights. Logo and illustration sources are documented in [visual asset notes](docs/assets/README.md).
