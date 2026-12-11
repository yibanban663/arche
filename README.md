<p align="center">
  <img src="docs/assets/logo.png" width="144" alt="Arche">
</p>
<h1 align="center">原刻 Arche</h1>
<p align="center">Origin scripts run only in the engine. Visitors receive a document with no origin script. Connections stay on the edge.</p>
<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

Arche is the page engine inside 虚影. The edge is what people connect to. It recognizes the person, keeps the real credential, and forwards that person's data. It does not keep a browser for each person. The engine runs the origin scripts only while a new page must be captured, then releases the browser. The visitor receives the captured document, not the origin program.

## Architecture

```mermaid
flowchart TB
  visitor[Visitor browser]
  edge[Edge]
  engine[Engine]
  origin[Origin]

  visitor -->|the only connection| edge
  edge -->|a new page, stand-in token only| engine
  engine -->|data calls come back| edge
  edge -->|that person's real credential| origin
  origin -->|data only| edge
  edge -->|feed this capture| engine
  engine -->|document without origin script, then release| edge
  edge -->|document plus the edge's own script| visitor
```

The edge holds no browser. The engine is not reachable by the visitor. The token inside the engine is a random stand-in. The real credential is added only at the edge.

## A visit

- The login page is one document for everyone. Asking for it does not open a browser per person.
- Signing in is an exchange at the edge. The real credential stays there.
- Opening a later page uses that role's shape when one exists. The edge fetches data with that person's credential and fills the shape. No browser is taken.
- If that role has no shape yet, one capture is made for the role and compared with a second capture. Other people of the same role wait for the stripped shape, then fill it with their own data. They are not given the first person's filled page. If the shape cannot be stripped cleanly, each person gets their own capture, and only that person receives it.
- A click, input, or key is still replayed in the engine and captured again for that person.

Shapes are kept per role and page shape, not per account. A lower role does not read a higher role's shape. Business text from the capture is not left in the shape. Filled text and attributes are HTML-escaped, and links are filled only as same-site paths.

## Where it stands

The method is general. The origin used now is only the check. Page names and field names do not belong in the rules. Another origin changes only the edge configuration: address, login, the role field, and which paths are shells.

List pages whose cells point back at API fields open without a browser per person. Some pages are shells. Some shapes have no slots. A region that does not match an API, and that differs wildly between two captures, is still captured per person.

A click that only opens another page which already has a shape can be remembered as from-here to there. The next person of the same role fills that page with their own credential and does not open a browser. Typing, staying on the same page, and landing on an address that contains an id are still captured per person.

Before shapes existed, about 80 people opening one page at once, each taking a capture, could all receive it inside the queue limit. That is not a connection-count cap, and it is not the number for pages that now have a shape. After a shape exists, dozens of people can open the same page with zero new captures. That measurement used one login, not two different accounts.

The route to done, and the checks, are in [keep going](docs/standing.md). The order is: two different accounts must match the main list, or stop; only then keep learning clicks that merely open another shaped page, by the same general rule; fix missing graphics and clicks on graphics without putting scripts or foreign addresses back, or write down which cell points at no API field and stays empty; regions that cannot be matched stay per person; an origin version change recaptures once per role.

Done means all of these at once: each account's slots equal only that account's fields, and the rules name no origin; a second list page passes the same checks; a learned jump needs zero new captures for the second person, and the data is theirs; typing and id-bearing landings stay per person. Then stop. Do not add vector replay. Do not add a browser per person.

## DOM is not vector replay

DOM, which is this path, sends a document. The visitor's browser lays it out and paints it. Text stays text, and a field stays a field.

Vector replay is a different path. The engine records the already painted result as draw commands or SVG, and the visitor only replays that picture. The document is not sent. Hit testing and text input have to be built beside the picture. A picture is true only until the page changes; the next different picture has to be recorded again, with painting turned back on. Images, canvases, and video remain bitmaps inside a vector picture.

Both paths keep origin scripts off the visitor. They differ in what the visitor holds: a document, or a picture of one moment.

## Library

The sections below are the embed API of this repository. Importing the package does not listen or start a browser. A host creates an engine instance and closes it. That instance is the engine behind the edge, not a browser kept for each visitor.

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
