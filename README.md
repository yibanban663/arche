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
- A click that only opens another page which already has a shape is filled with that person's data and is not captured again. Typing, staying on the page, and landing on an address that contains an id are still replayed, and only for that person.

Shapes are kept per role and page shape, not per account. A lower role does not read a higher role's shape. Business text from the capture is not left in the shape. Filled text and attributes are HTML-escaped, and links are filled only as same-site paths.

## Where it stands

The method is general. The origin used now is only the check. Page names and field names do not belong in the rules. Another origin changes only the site configuration of the edge: address, login, the role field, and which paths are shells.

List pages whose cells point back at API fields open without a browser per person. Some pages are shells. Some shapes have no slots. A region that does not match an API, and that differs wildly between two captures, is still captured per person.

A click that only opens another page which already has a shape can be remembered as from-here to there. The next person of the same role fills that page with their own credential and does not open a browser. Typing, staying on the same page, and landing on an address that contains an id are still captured per person.

Before shapes existed, about 80 people opening one page at once, each taking a capture, could all receive it inside the queue limit. That is not a connection-count cap, and it is not the number for pages that now have a shape. After a shape exists, dozens of people can open the same page with zero new captures.

Two different accounts of the same role have opened the main list and a second list page at the same time, forty sessions each: zero new captures; every document carried its own account's row values and none of the other account's; the saved shapes carried neither account's values. Cells the page computes from values that point at no API field are left empty. Two other list pages did not pass the same check and stay captured per person.

The route to done, and the checks, are in [keep going](docs/standing.md). The order is: two different accounts must match the main list, or stop; only then keep learning clicks that merely open another shaped page, by the same general rule; fix missing graphics and clicks on graphics without putting scripts or foreign addresses back, or write down which cell points at no API field and stays empty; regions that cannot be matched stay per person; an origin version change recaptures once per role.

Done means all of these at once: each account's slots equal only that account's fields, and the rules name no origin; a second list page passes the same checks; a learned jump needs zero new captures for the second person, and the data is theirs; typing and id-bearing landings stay per person. Then stop. Do not add vector replay. Do not add a browser per person.

## DOM is not vector replay

DOM, which is this path, sends a document. The visitor's browser lays it out and paints it. Text stays text, and a field stays a field.

Vector replay is a different path. The engine records the already painted result as draw commands or SVG, and the visitor only replays that picture. The document is not sent. Hit testing and text input have to be built beside the picture. A picture is true only until the page changes; the next different picture has to be recorded again, with painting turned back on. Images, canvases, and video remain bitmaps inside a vector picture.

Both paths keep origin scripts off the visitor. They differ in what the visitor holds: a document, or a picture of one moment.

## This repository

The engine is a library. The edge calls it only when a new page must be captured. Importing the package does not listen or start a browser. A host creates an engine instance and closes it. That instance is the engine behind the edge, not a browser kept for each visitor. A host may let a page it has just captured stay for a few seconds, frozen, for that same person's next capture (`keepAliveMs`, see [API.md](docs/API.md)); that has a time limit and a count limit, and never holds up a new capture.

```
lib/       the engine: createEngine(options) opens one page and returns a document without origin scripts   docs/API.md
service/   the collector service: hosts the engine for the edge, on an internal network only                  docs/PROTOCOL.md
edge/      what people connect to: sign-in, sessions, the real credential, shapes per role, cleaning,
           the fixed visitor script, and the site configuration                                           docs/EDGE.md
blink-vm/  Arche 3.3 rasterless True-Blink split-browser RBI engine (iframe-mux / strict / Redis / L0)    blink-vm/README.md
installer/ native desktop client, Windows Setup/Uninstall installer (.exe), and Linux/macOS (.sh)       installer/README.md
docs/      standing.md, roadmap.md, arche-3.0-true-blink.md, ARCHITECTURE_GRADUATION_GATE.md
test/      unit tests, and end-to-end tests with a real browser against a synthetic origin                  test/README.md
tools/     the check script, and the six experience numbers from a walk's step log (numbers only out)      tools/ux-metrics.js
```

## Arche 3.3 (`blink-vm/`) — Native Desktop App, Official Installer & Global Website Testing

`blink-vm/` adds the rasterless True-Blink split-browser RBI engine built on upstream unmodified `chrome-headless-shell` (measured on 8C/14.7G host: **1,500 hot sessions** in 8 GiB at `4.58 MB/hot` in `iframe-mux` mode, **60/60** public site first-paint, **26 ms** control latency, **-83%** 403 rate, **0** origin JS leaked; details in [docs/arche-3.0-true-blink.md](docs/arche-3.0-true-blink.md)).

### Windows: Official Setup/Uninstaller & Native Frameless Desktop App

Download from [GitHub Releases (`v3.3.1-installer`)](https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer):

- **Official Windows Installer (Recommended)**: **`Arche-3.3-Setup-win64.exe`** (~10 MB)
  - Minimalist pure-white native Setup & Uninstall wizard with per-user installation (`%LOCALAPPDATA%\Programs\Arche 3.3`, no admin UAC prompt required).
  - Creates Desktop & Start Menu shortcuts and registers in **Windows Settings -> Installed Apps / Control Panel -> Uninstall a program** with a dedicated `Uninstall.exe` for zero-residue cleanup.
- **Portable Single-File App**: **`Arche-3.3-Installer-win64.exe`** (~7.5 MB, run directly without installing).

The Windows client is packaged as a **native frameless Win32 + WebView2 desktop application** (embedded multi-DPI Arche Shield `.ico`, `VS_VERSION_INFO` metadata, `asInvoker` + `PerMonitorV2` manifest, zero external browser chrome):

- **Dual Runtime Modes**:
  - **Native Docker-Free Mode**: reuses local Node.js + Chrome / Edge to launch and isolate any website worldwide in seconds without starting Docker Desktop.
  - **Docker Production Sandbox Mode**: builds and runs hardened non-root (`uid=10042`, `seccomp-chromium.json`, `no-new-privileges`) `arche:v3.3.1-prod`.
- **Native Isolated Viewport**: opens isolated target sites inside a dedicated branded Arche native window (keeping `X-Frame-Options: SAMEORIGIN` and strict CSP intact without opening an external browser).
- **Four Workspaces**:
  - **One-Click Deploy**: configure runtime mode, port, isolation tier (`iframe-mux` / `strict`), and target origin with clean toast notifications.
  - **Global Website Test Workbench**: enter any HTTP/HTTPS URL worldwide (or pick from 12 built-in presets) for hot-switching and live 5-item security & 0-JS audit (shell HTTP 200, CSP, `/rbi/m/*.js` 403, `/rbi/stats` 401, `/rbi/x/` SSRF 403).
  - **Live Telemetry**: real-time hot/warm/cold sessions, engine memory, origin JS blocks, and unauthorized WS blocks.
  - **One-Click Clean Uninstall**: stops local engine and Docker containers with optional image and config cleanup.

### Linux / macOS: Graphical `.sh` & Standalone Binary

```bash
# Download or run directly from repo (whiptail dialog / full-color TUI / Web UI)
bash installer/install-arche.sh

# Launch the pure-white Web Console (:18299)
bash installer/install-arche.sh --ui

# Non-interactive one-liner CLI
bash installer/install-arche.sh --install --url https://cn.bing.com --port 18210
bash installer/install-arche.sh --switch-url https://github.com
bash installer/install-arche.sh --status
bash installer/install-arche.sh --uninstall --purge
```

A standalone Linux binary (**`arche-installer-linux-amd64`**) is also published on [GitHub Releases (`v3.3.1-installer`)](https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer). See [installer/README.md](installer/README.md) for local build instructions and Web UI (`--ui`) usage.

**Node.js ≥ 22.12 · Apache-2.0**

```
RBI_ORIGIN=https://your-site.example RBI_COLLECT_SECRET=<shared secret> node service/collector.js
RBI_SITE=/path/to/site.js RBI_COLLECT_SECRET=<shared secret> node edge/edge.js
```

It also starts without a site configuration, with the origin alone: `RBI_ZEROCONF=1` and `RBI_ORIGIN`, everything else by default (no login then). See the section on starting with the origin alone in [EDGE.md](docs/EDGE.md).

The current version is the first heading of the [CHANGELOG](CHANGELOG.md); the README does not repeat it. The source version does not imply an npm release. This is an experimental library, with the compatibility and security boundaries described in [API.md](docs/API.md).

0.30.0 removed the per-visitor browser mirror with its canvas and frame channels, uploads, warm pages, shared page and exit handoff, the demo, and the obfuscated fonts, together with their tests and tools. The click fix for inline graphics is included. Details are in the [CHANGELOG](CHANGELOG.md).

## What this package does now

The edge calls this package only when a new page must be captured. The package runs the origin scripts in a browser, returns a document without those scripts, and closes that page. People connect only to the edge. This package does not keep a session per visitor, does not ship the page as image strips, and does not replay canvases inside a shadow tree in the visitor.

## License

Code: [Apache-2.0](LICENSE). Logo source is documented in [visual asset notes](docs/assets/README.md).
