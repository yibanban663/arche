<p align="center">
  <img src="docs/assets/logo.png" width="132" alt="Arche">
</p>

<h1 align="center">Arche (原刻)</h1>

<p align="center">
  <strong>Scriptless DOM Remote Browser Isolation Engine</strong><br>
  Origin JavaScript executes inside an ephemeral headless engine. Visitors receive sanitized, data-filled DOM from the edge — no per-user browsers, no origin scripts on the client.
</p>

<p align="center">
  <a href="https://github.com/yibanban663/arche/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/yibanban663/arche/ci.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="https://github.com/yibanban663/arche/tags"><img src="https://img.shields.io/github/v/tag/yibanban663/arche?style=flat-square&label=tag&color=0d746c" alt="Latest Tag"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.12">
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

---

## Why Arche?

Conventional Remote Browser Isolation (RBI) forces a painful trade-off between user experience and infrastructure cost: streaming pixels burns bandwidth and breaks native text selection, vector replay rebuilds input/hit-testing beside recorded draw calls, and per-session DOM mirrors hold a live browser instance (~30 MB+ each) for every connected user.

**Arche** takes a different approach: **separate page execution from visitor connections**.

- **Zero per-visitor browsers on the edge** — Visitors terminate at a lightweight Node.js edge that manages sessions, real credentials, and data forwarding.
- **Role-scoped DOM Shapes** — For authenticated pages, Arche automatically diffs two captures (across two accounts or via synthetic data perturbation) to extract a reusable, data-free DOM template (*shape*) bound to origin API JSON pointers. Subsequent visitors of the same role are served by filling their own live API data directly on the edge — **zero headless browser involvement**.
- **Ephemeral capture with short-lived freeze** — Interactions, typing, dynamic detail views, and unshaped pages run in an isolated headless Chromium context that carries only a random stand-in token, then closes (or briefly freezes via CDP with strict TTL & capacity caps for fast follow-up interactions).
- **Strict credential & script boundary** — Real tokens and origin `Set-Cookie` headers never enter the headless browser or the visitor's browser. Every outgoing document is parsed, stripped of scripts/handlers/foreign origins, and served under strict CSP.

### How Arche Compares

| Dimension | Pixel Streaming | Vector / Canvas Replay | Per-Session DOM Mirror | **Arche (Shape-Based DOM)** |
|---|---|---|---|---|
| **Client payload** | Video / image tiles | Draw commands / SVG frame | Sanitized DOM | **Sanitized DOM (native layout & text)** |
| **Origin JS on client** | None | None | None | **None** |
| **Browser per visitor** | Yes (long-lived) | Yes (long-lived) | Yes (long-lived) | **No (ephemeral pool + edge shape fill)** |
| **Text / input UX** | Simulated | Re-implemented externally | Native DOM | **Native DOM** |
| **Credential boundary** | In remote browser | In remote browser | In remote browser | **Edge only (stand-in token in engine)** |

---

## Architecture

```mermaid
flowchart TB
  visitor["Visitor Browser<br/>(Sanitized DOM + Fixed rbi.js)"]
  edge["Arche Edge<br/>(Sessions · Real Credentials · Shapes · Sanitizer)"]
  collector["Collector / Engine<br/>(Ephemeral Chromium · Stand-in Token Only)"]
  origin["Origin Server"]

  visitor -->|"1. Single HTTP connection"| edge
  edge -.->|"2a. Shape hit: fetch with real credential & fill slots (0 browsers)"| origin
  edge -->|"2b. Shape miss / interaction: capture job (stand-in token)"| collector
  collector -->|"3. XHR / Fetch bridged back"| edge
  edge -->|"4. Forward allowed API with real credential"| origin
  origin -->|"5. Data response"| edge
  edge -->|"6. Feed capture"| collector
  collector -->|"7. Scriptless DOM snapshot (then release)"| edge
  edge -->|"8. Sanitized HTML + strict CSP"| visitor
```

### Request Lifecycle

1. **Public & Login Pages** — Shared pages (such as `/login`) are captured once and reused without allocating a browser per visitor. Authentication happens on the edge; real credentials stay in edge memory.
2. **Shape Fast Path (0 Browsers)** — Once a `role + path-shape` template is extracted and passes business-data residual scanning, the edge fetches allowed read-only APIs using each visitor's own credentials, binds slot values and repeating list rows, HTML-escapes text/attributes, sanitizes the document, and serves it directly.
3. **Ephemeral Capture Path** — When no shape exists yet, or when a visitor submits typing/clicks/stateful actions or lands on an unshaped region, the edge dispatches a capture job to the engine. The engine spins up a clean browser context with a random stand-in token, replays actions, captures a scriptless snapshot, and releases the page (optionally freezing it briefly via `keepAliveMs` strictly for the same session).

---

## Security Model

- **No origin JavaScript on the client**: `<script>`, inline `on*` handlers, `javascript:` URLs, `<iframe>`, `<object>`, and foreign resource URLs are stripped by parse-and-reserialize sanitization (`edge/lib/clean.js`) backed by a strict `Content-Security-Policy`.
- **Credential isolation**: Real upstream tokens and `Set-Cookie` headers never leave the edge. Engine contexts only see random stand-in tokens matching the expected token format.
- **Role isolation & residual scanning**: Shapes are keyed by `role + path-shape` (never shared across roles). Before a shape is published, Arche scans for any residual strings from the captured API responses; any leak rejects the shape and falls back to per-user capture.
- **Read-only manifest allowlist**: Learning mode only records read-only `GET` APIs and referenced same-origin static assets (`/m/*`). Write requests never enter the automatic allowlist, and origin `.js` assets are never served.

---

## Quick Start

**Requirements**: Node.js `>= 22.12` (or Docker).

### 1. Split Deployment (Collector + Edge, Recommended)

Run the collector service on an internal network (do not expose port `18136` publicly):

```bash
RBI_ORIGIN=https://your-site.example \
RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
RBI_EDGE_URL=http://127.0.0.1:18135 \
node service/collector.js
```

Run the visitor-facing edge with a site configuration module (see [`edge/site/example.js`](edge/site/example.js)):

```bash
RBI_SITE=./edge/site/example.js \
RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
RBI_COLLECT_URL=ws://127.0.0.1:18136/ws \
node edge/edge.js
```

### 2. Single-Process Local Mode

Run the engine inside the edge process without a separate collector service:

```bash
RBI_ENGINE=local \
RBI_SITE=./edge/site/example.js \
RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
node edge/edge.js
```

### 3. Zero-Config Preview (Origin URL Only)

Quickly test against a public origin without writing a site module (authentication is disabled in zero-config mode; see [`docs/EDGE.md`](docs/EDGE.md)):

```bash
RBI_ENGINE=local \
RBI_ZEROCONF=1 \
RBI_ORIGIN=https://your-site.example \
RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
node edge/edge.js
```

### 4. Docker

The image runs non-root with Chromium sandboxing enabled via [`docker/seccomp-chromium.json`](docker/seccomp-chromium.json):

```bash
docker build -t arche:latest .
docker run --rm --security-opt "seccomp=$(pwd)/docker/seccomp-chromium.json" \
  -p 127.0.0.1:18136:18136 \
  -e RBI_ORIGIN=https://your-site.example \
  -e RBI_COLLECT_SECRET=replace-with-at-least-16-chars \
  arche:latest
```

### 5. Programmatic Engine Library

Importing the package has zero side effects (no sockets, no browser launch, no signal handlers). See [`docs/API.md`](docs/API.md) and [`examples/host.cjs`](examples/host.cjs).

```js
const { createEngine } = require('@lizhen-xxaq/dom-mirror');

const engine = createEngine({ originUrl: 'https://your-site.example/' });

const doc = await engine.capture({
  path: '/dashboard',
  storage: { session: randomStandInToken },
  data: async (call) => fetchWithRealCredential(call), // return { status, headers, body } or null (403)
});

// doc.html contains the captured body with origin scripts removed
await engine.close();
```

---

## Status & Known Boundaries

Arche is under active development and currently experimental. Refer to the latest heading in [`CHANGELOG.md`](CHANGELOG.md) for the current version and recent milestones.

- **Site integration**: Authenticated sites require a small site adapter (`RBI_SITE`) defining login exchange, role extraction, and stand-in storage keys. Zero-config mode (`RBI_ZEROCONF=1`) supports unauthenticated browsing only.
- **Fallback behavior**: Pages with heavy client-side computation that cannot map back to API fields, interactive typing/form actions, and unshaped regions automatically fall back to per-user ephemeral capture rather than leaking or corrupting data.
- **WebSockets**: Request interception cannot intercept browser WebSocket handshakes directly. Arche counts and logs WebSocket connections (`live`) per capture; the collector service should be network-isolated from unintended destinations.
- **Scaling roadmap**: Multi-replica edge state sharing and client-side slot filling (Route B) are tracked in [`docs/roadmap.md`](docs/roadmap.md).

---

## Repository Layout

| Path | Description | Docs |
|---|---|---|
| `lib/` | Core engine library (`createEngine`, `capture`, CDP freeze/thaw, blank-page warm pool) | [API.md](docs/API.md) |
| `service/` | Internal WebSocket collector daemon hosting the engine pool | [PROTOCOL.md](docs/PROTOCOL.md) |
| `edge/` | Visitor-facing edge server: auth, sessions, role shapes, DOM sanitizer, fixed `rbi.js` | [EDGE.md](docs/EDGE.md) |
| `docs/` | Architecture specs, role-shape design, upgrade roadmap, and verification checklists | [role-shape.md](docs/role-shape.md) · [roadmap.md](docs/roadmap.md) |
| `docker/` | Chromium seccomp profile for non-root sandboxed containers | [Dockerfile](Dockerfile) |
| `examples/` | Minimal programmatic host example | [host.cjs](examples/host.cjs) |
| `test/` | Unit tests (no browser) and real-Chromium end-to-end tests against synthetic origins | [test/README.md](test/README.md) |
| `tools/` | Structure/syntax checker, sandbox verifier, and UX metrics calculator | `tools/check.js` |

---

## Development & Testing

```bash
npm ci
npm run check       # Syntax, protocol parity, site-isolation & README checks
npm run test:unit   # Fast unit tests (no browser required)
npm run test:e2e    # Real Chromium end-to-end tests
```

---

## License

Code is licensed under the [Apache-2.0 License](LICENSE). Visual asset notes are documented in [`docs/assets/README.md`](docs/assets/README.md).
