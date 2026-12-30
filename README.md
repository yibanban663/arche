<p align="center">
  <img src="docs/assets/logo.png" width="136" alt="Arche">
</p>
<h1 align="center">Arche 3.3 (原刻)</h1>
<p align="center">Rasterless True-Blink Remote Browser Isolation — origin scripts execute only inside the server sandbox, with 0 origin JS leaked to visitors and zero per-site adaptation.</p>
<p align="center">
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer">Download Desktop App & Installer (v3.3.1)</a> ·
  <a href="docs/arche-3.0-true-blink.md">Architecture & Benchmarks</a>
</p>

---

## Key Capabilities

- **Zero Origin Script Leakage**: All origin JavaScript, XHR/Fetch calls, cookies, and business credentials execute strictly inside the server-side isolation engine. Visitor browsers receive only a minimal signed shell, strict CSP (`script-src 'self'`), and a binary incremental DOM stream.
- **Zero Per-Site Adaptation**: Built on upstream unmodified Chromium (`chrome-headless-shell` or local Chrome/Edge). Point it at any HTTP/HTTPS origin worldwide with no custom page rules or manual template extraction.
- **Rasterless High Concurrency (Iframe-Mux + 3-Tier Hibernation)**: Disables server-side video encoding and pixel rasterization, streaming structured DOM patches instead. Supports `iframe-mux` (high-density multiplexed slots with serialized cross-tenant frame isolation), `shared-shard`, and `strict-process` modes. Background tabs above the per-user hot quota dehydrate to 0 MB server RAM (preserving non-password form drafts and scroll offsets), with optional AES-256-GCM encrypted Redis state recovery across nodes.
- **Production Hardening**: Runs non-root (`uid=10042`) with `seccomp-chromium.json` and `no-new-privileges`. Blocks `/rbi/m/*.js` with `403`, enforces `401` on external unauthenticated telemetry endpoints (`/rbi/stats`, `/rbi/alerts`, `/rbi/policy`, `/metrics`), enforces SSRF private-network blocking and a 25 MiB body cap on cross-origin proxying, and includes auth/anon dual-pool DoS guards.
- **Commercial-Grade Desktop App & Installer**: Ships with a native frameless pure-white Windows desktop client, an official Windows Setup/Uninstaller (`Arche-3.3-Setup-win64.exe` registered in Windows Installed Apps with zero-residue `Uninstall.exe`), and a graphical Linux/macOS `.sh` installer.

---

## Measured Baseline (Reproducible Scripts Included)

Measured on an 8C / 14.7 GiB host inside an `8 GiB` memory-limited container (`arche:v3.3.1-prod`). Scripts and raw methodology are in [blink-vm/benchmarks/](blink-vm/benchmarks/) and [docs/arche-3.0-true-blink.md](docs/arche-3.0-true-blink.md).

| Metric | Measured Result | Notes |
| :--- | :--- | :--- |
| **8 GiB Hot Concurrency** | **1,500 hot sessions** | `iframe-mux` measured average **4.58 MB / hot tab** (`strict` process mode ~32 MB / tab) |
| **Global Top-100 Automated Bench** | **85 / 94 (90.4%)** | 100 real sites across 8 categories (6 network-unreachable), 0 crashes, **0** origin JS leaked, P50 3.4s ([Report](docs/arche-3.4-global-100-report.md)) |
| **Public Website First-Paint (186)** | **60 / 60 (100%)** | Tested across 60 public sites; HTTP 403 rate reduced by **83%** vs v1.0 |
| **Interactive Control Latency** | **26 ms** | Binary DOM delta sync (not video streaming); native selectable text and inputs |
| **L0 Public Read-Only Snapshot** | **728 RPS / 0 active sessions** | Public read-only pages served from static snapshots; seamlessly upgrades on interaction |
| **Security Isolation Baseline** | **0 origin JS leaked** | CSP `script-src 'self'`, `/rbi/m/*.js` 403, external `/rbi/stats` 401, SSRF 403 |
| **Isolation & Failover Gates** | **4 / 4 graduation gates PASS** | 8-way concurrent mount `crossLeaks=0`; real encrypted Redis failover & degrade verified |

---

## Architecture

```mermaid
flowchart LR
  Visitor["Visitor Browser<br/>Minimal Shell · 0 Origin JS"]
  Edge["Arche 3.3 Edge Gateway<br/>Signed Cookie · CSP · SSRF/DoS Guard"]
  L0["L0 Public Snapshot<br/>0 Browser RAM Read-Only"]
  Engine["Rasterless True-Blink Engine<br/>Iframe-Mux / Strict · JS & DOM Only"]
  Redis["Encrypted Redis State Bus<br/>AES-256-GCM Draft & Scroll Restore"]
  Origin["Any Global Website<br/>or DynamicDefend Multi-Site Routes"]

  Visitor <-->|"HTTP Shell + Binary DOM WS"| Edge
  Edge -->|"Read-only public hit"| L0
  Edge <-->|"Interactive / Authenticated"| Engine
  Engine <-->|"0-MB Cold Dehydration"| Redis
  Engine <-->|"Server-Side Fetch & Credential Isolation"| Origin
```

---

## Quick Start

### 1. Windows: Official Installer & Native Desktop App (Recommended)

Download from [GitHub Releases (`v3.3.1-installer`)](https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer):

- **Official Windows Setup/Uninstaller (Recommended)**: **`Arche-3.3-Setup-win64.exe`** (~10 MB)
  - Pure-white frameless native Setup & Uninstall wizard installing per-user to `%LOCALAPPDATA%\Programs\Arche 3.3` (no admin UAC prompt).
  - Creates Desktop and Start Menu shortcuts and registers in **Windows Settings -> Installed Apps / Control Panel -> Uninstall a program** with a dedicated `Uninstall.exe` for zero-residue cleanup.
- **Portable Single-File Desktop App**: **`Arche-3.3-Installer-win64.exe`** (~7.5 MB, double-click to run directly).

Packaged as a **native frameless Win32 + WebView2 desktop application** (no external browser chrome, built-in native isolated viewport window) with automatic dual-mode runtime:
- **Native Docker-Free Mode**: Reuses local Node.js and Chrome/Edge to start and isolate any HTTP/HTTPS website worldwide in seconds without Docker Desktop.
- **Docker Production Sandbox Mode**: Builds and runs hardened non-root (`uid=10042`, `seccomp-chromium.json`) containers when Docker Desktop is active.

### 2. Linux / macOS: Graphical `.sh` & Standalone Binary

```bash
# Interactive graphical menu (whiptail dialog or full-color TUI)
bash installer/install-arche.sh

# Launch the pure-white Web Console (:18299)
bash installer/install-arche.sh --ui

# Non-interactive CLI commands
bash installer/install-arche.sh --install --url https://cn.bing.com --port 18210
bash installer/install-arche.sh --switch-url https://github.com
bash installer/install-arche.sh --status
bash installer/install-arche.sh --uninstall --purge
```

A standalone Linux binary (**`arche-installer-linux-amd64`**) is also available on [GitHub Releases (`v3.3.1-installer`)](https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer). See [installer/README.md](installer/README.md) for local build commands.

### 3. Docker Production Deployment & DynamicDefend Integration

```bash
# Build production image (non-root uid=10042 by default)
docker build -f blink-vm/Dockerfile -t arche:v3.3.1-prod .

# Run hardened production container (seccomp-chromium + no-new-privileges)
docker run -d --name arche-v3-blink --restart unless-stopped \
  --memory=8g --cpus=4 \
  --security-opt no-new-privileges:true \
  --security-opt seccomp=docker/seccomp-chromium.json \
  -p 127.0.0.1:18210:18210 \
  -e SPLIT_ORIGIN=https://your-origin.example \
  -e SPLIT_ISOLATION_MODE=iframe-mux \
  -e SPLIT_ADMIN_SECRET=<strong-random-secret> \
  -e SPLIT_TRUST_PROXY_HEADERS=1 \
  arche:v3.3.1-prod
```

For multi-site dynamic routing (`POST /rbi/admin/sites` contract for DynamicDefend), encrypted Redis configuration, and full environment variables, see [blink-vm/README.md](blink-vm/README.md) and [blink-vm/deploy/](blink-vm/deploy/).

---

## Repository Layout

```text
blink-vm/       Arche 3.3 core engine (rasterless True-Blink · Iframe-Mux · encrypted Redis · L0)   blink-vm/README.md
  ├── lib/      Core modules (iframe-mux / blink-session / dos-guard / net-guard / state-store / site-registry)
  ├── public/   Minimal visitor shell client (split-client.js)
  ├── native/   Linux KSM page-merging LD_PRELOAD helper (arche_ksm.c)
  ├── tests/    Generality, full feature, and 4-gate graduation test suites
  ├── benchmarks/ Concurrency, L0, and public-website benchmark scripts
  └── deploy/   Production deployment scripts & WAF/DynamicDefend integration configs
installer/      Windows native desktop app (gui/), official Setup/Uninstaller (setup/), Linux .sh   installer/README.md
docker/         Chromium seccomp profile (seccomp-chromium.json) and base image definitions
docs/           Arche 3.3 architecture, graduation gates, and historical design docs                docs/arche-3.0-true-blink.md
lib/            Legacy template-shape capture engine library (v0.x compatibility)                   docs/API.md
service/        Legacy internal DOM collector service                                               docs/PROTOCOL.md
edge/           Legacy edge proxy & site configuration                                              docs/EDGE.md
test/           Legacy core unit tests and synthetic-origin browser tests                           test/README.md
```

---

## Verification & Graduation Gates

```bash
# Run Arche 3.3 generality, full feature, and 4-gate graduation suites (against a running instance)
node blink-vm/tests/test-generality-suite.js
node blink-vm/tests/test-v33-full.js
node blink-vm/tests/test-v33-graduation.js

# Run repository unit tests
npm test
```

See [docs/ARCHITECTURE_GRADUATION_GATE.md](docs/ARCHITECTURE_GRADUATION_GATE.md) for the full release graduation checklist.

---

## Legacy Template-Shape Engine (`lib/` / `service/` / `edge/`)

The repository preserves the earlier stateless role-shape capture engine (learning per-role page templates and filling data at the edge without per-visitor browser sessions) for compatibility and reference:
- Library API & boundaries: [docs/API.md](docs/API.md)
- Internal collector protocol: [docs/PROTOCOL.md](docs/PROTOCOL.md)
- Edge configuration: [docs/EDGE.md](docs/EDGE.md)
- Version history: [CHANGELOG.md](CHANGELOG.md)

## License

Code: [Apache-2.0](LICENSE). Logo attribution: [docs/assets/README.md](docs/assets/README.md).
