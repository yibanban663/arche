import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { LaunchOptions } from 'puppeteer';

export interface TransferOptions {
  /** Hard per-file cap in bytes. Upload default 8 MiB, download default 32 MiB. */
  maxBytes?: number;
  /** Upload only: lowercase extensions accepted for mirrored uploads (default text/image/office/zip). */
  extensions?: string[];
}

export interface UploadOptions extends TransferOptions {
  /** Session lifetime budget, including completed files; default twice maxBytes. */
  maxTotalBytes?: number;
  /** Pending transfers per session; default 2. */
  maxConcurrent?: number;
  /** Abandon idle partial transfers after this interval; default 30000 ms. */
  idleTimeoutMs?: number;
}

/** What the engine asks the host about one address when `sharedPage` is a function. */
export interface SharedPageQuery {
  origin: string;
  url: string;
  path: string;
}

/** v0.178 collect mode: what `sessionData` returns for one session. */
export interface CollectorSession {
  /** Written into localStorage before the page's scripts run, on the session's origin only. Values are strings (numbers and booleans are stringified). */
  storage?: Record<string, string>;
  /**
   * Answers one data request of the page. `call` is `{ method, url, headers, type, body }` with `type` one of
   * 'xhr' | 'fetch' | 'eventsource' | 'websocket' and `body` a string or null. Resolve with `{ status, headers?, body? }`
   * (set-cookie and encoding / length headers are dropped before the page sees them), with null to deny (403), or reject (502).
   */
  data: (call: { method: string; url: string; headers: Record<string, string>; type: string; body: string | null }) =>
    Promise<{ status: number; headers?: Record<string, string>; body?: string | Buffer } | null>;
}

/** v0.178 collect mode. Off unless `collector` is given; cannot be combined with warm pages or shared viewing. */
export interface CollectorOptions {
  /**
   * Asked once per session with the visitor's `hello` (5 s to answer): returns the localStorage entries to seed and the `data` hook.
   * Null, undefined, a throw or a result without `data` refuses the session before anything is loaded (`COLLECTOR_DENIED`).
   */
  sessionData: (hello: Record<string, unknown>) => CollectorSession | null | undefined;
  /** The page's data traffic and its DOM must each have been quiet for this long before a snapshot is taken; both windows count from their own last activity. Default 300 ms. */
  quietMs?: number;
  /** Longest a `collect` waits for a quiet page; past it the snapshot is taken as the page is (`settled: 'timeout'`). Default 8000 ms. */
  maxWaitMs?: number;
  /** How long the engine waits for `data` to answer one request; past it the page gets 504. Default 15000 ms. */
  bridgeTimeoutMs?: number;
}

export interface MirrorOptions {
  /** Required; one fixed HTTP(S) source per instance. */
  originUrl: string;
  width?: number;
  height?: number;
  maxSessions?: number;
  /**
   * How long a disconnected session may be resumed, in ms (0–300000; default 60000). Unless `graceMs` / `XY_GRACE_MS` is given
   * explicitly, this is also how long the session is retained before it expires.
   */
  sessionGraceMs?: number;
  allowedOrigins?: string[];
  /** Explicit origins eligible for Node-side cross-origin iframe fetching; default none. Hosts must also isolate outbound network access. */
  crossOriginFrameOrigins?: string[];
  /** Extra origins the server-side browser may request (CDNs, APIs). Everything outside the session origin, crossOriginFrameOrigins and this list is blocked, including navigations and popups. */
  requestOrigins?: string[];
  /** `dom` (default), `frame`, or `dl` (command-stream screen). */
  defaultMode?: 'dom' | 'frame' | 'dl';
  /** Defaults to embedded; demo keeps the mode controls and statistics. */
  presentation?: 'embedded' | 'demo';
  obfuscate?: boolean;
  /** Mirror canvases with 2D contexts created after injection as draw-command streams (default true); others fall back to bitmap capture. */
  canvasStream?: boolean;
  /** Rolling 10 s byte budget of 2D draw commands per canvas; above it the canvas falls back to bitmap capture. Default 100000; 0 = unlimited. */
  canvasOpsBudget?: number;
  /** The same budget for WebGL command streams. Default 2000000. */
  glOpsBudget?: number;
  /** Mirror WebGL canvases as command streams (default false: bitmap capture). */
  glStream?: boolean;
  /**
   * Bitmap fallback for empty transparent boxes — the only way the content of a declarative closed shadow host
   * (`<template shadowrootmode="closed">`) can reach the visitor. Off by default: text, table columns and empty boxes
   * are drawn by the mirror document itself, and switching it on also screenshots the page's other empty boxes.
   */
  elbit?: boolean;
  /** Normalise local font family names towards the fonts delivered with the mirror (default false). */
  fontAlign?: boolean;
  /** Images the isolated browser loads that decode to more than this many bytes (width × height × 4) are swapped for a blank SVG of the same size; the visitor still gets the real image. Default 16 MiB; 0 = off. */
  imagePlaceholderBytes?: number;
  /** Keep Chromium's sandbox (default true). Disable only where user namespaces are unavailable; a compromised renderer then runs with the host's privileges. */
  chromiumSandbox?: boolean;
  /** Resident browsers that sessions share. Default 2; 0 = one browser per session. */
  browserPoolSize?: number;
  /** Concurrent sessions (browser contexts) per resident browser. Default 4. */
  browserPoolTenants?: number;
  /** Close a resident browser once it has had no session for this long; 0 (default) keeps the baseline browsers. */
  browserPoolHibernateMs?: number;
  /** Close the page of a session that had no input for this long. The connection and the context's storage stay; the page is rebuilt on the visitor's next action. 0 (default) keeps pages. */
  sessionIdleEvictMs?: number;
  /** When every resident browser is fully rented, wait for a place instead of starting another browser. Default false. */
  browserPoolStrict?: boolean;
  /** With `sessionLaunchArgs`: sessions that received the same extra arguments share a resident browser. Number of distinct argument groups kept at once. Default 8. */
  browserPoolGroups?: number;
  /** Pre-warmed pages per resident browser, 0 (default) to 4. Off when `sessionLaunchArgs` is set. */
  sessionWarmup?: number;
  /** Lifetime of a pre-warmed page. Default 90000 ms. */
  sessionWarmupTtl?: number;
  /** Cacheable origin assets kept in memory for reuse across sessions, in MB. Default 0 = off. Requests that carry cookies never use the cache. */
  originAssetCacheMb?: number;
  /** Lifetime of a cached origin asset. Default 120000 ms. */
  originAssetCacheTtl?: number;
  /** New WebSocket sessions per minute per client address; 0 = unlimited. Default 600. */
  sessionRatePerMin?: number;
  /** New WebSocket sessions per minute across all clients; 0 = off. Default 3000. */
  sessionGlobalRatePerMin?: number;
  /** Browser origins accepted on the WebSocket upgrade when the request comes through a trusted proxy (one that sets x-rbi-origin). Default none. */
  mirrorPublicOrigins?: string[];
  /** Shared secret required on the WebSocket upgrade (the x-rbi-gateway-token header or `Authorization: Bearer`); empty (default) = not checked. At least 16 characters. */
  sessionAuthToken?: string;
  /**
   * Also let the session browser follow server-side redirects that stay inside the registrable domain of the session origin (bare domain to www, http to https)
   * and request same-site subdomains. Off by default: the request allowlist is a security boundary and the host opts in explicitly.
   */
  sameSiteAllowed?: boolean;
  /**
   * Trusted hosts only — the layer that has already checked the gateway token and chosen the source for this request. Off by default.
   */
  resolveOrigin?: (req: IncomingMessage) => string;
  /** Called before the engine fetches an origin resource itself (proxied assets, background colour, fonts); the returned object is merged into the `http.get` options (lookup, TLS checks). Null, undefined or a throw skips the fetch. Synchronous. */
  requestOptions?: (url: string) => Record<string, unknown> | null | undefined;
  /** Extra Chromium arguments pinned per request (for example a resolved origin address); sessions with equal arguments share a resident browser. Synchronous. */
  sessionLaunchArgs?: (req: IncomingMessage) => string[];
  /** Told when setting up a session fails: stage is `browser` (no browser), `navigation` (first document unreachable) or `page` (assembly after the document arrived). Notification only, never awaited. */
  onSessionFailure?: (origin: string, stage: 'browser' | 'navigation' | 'page', error: Error) => void;
  /** Extra origins the host allows for this one session (site settings, CDNs); merged into the session's request allowlist and the asset proxy. Exact origins only. Trusted hosts only. */
  sessionRequestOrigins?: (req: IncomingMessage) => string[];
  /** Hostname (with optional port) the visitor came in on, when a fronting proxy replaced `Host` with its own internal address. Handoff cookies are re-scoped to it. Defaults to the request's own `Host`. */
  visitorHost?: (req: IncomingMessage) => string;
  /** Gateway-style access rules, both off by default. `strictPages`: serve the entry page to browser navigations only; other requests get 401. `assetSessions`: proxied assets only for visitors with a live session. */
  strictPages?: boolean;
  assetSessions?: boolean;
  /** Proxied asset responses must match the asset's extension by media type (.svg as image/svg+xml, .css as text/css; fonts may be octet-stream); paths containing `;` are not proxied. Default false. */
  assetStrictTypes?: boolean;
  /** Current memory use of the container in bytes, or null when unknown; lets tests drive the admission gate and replaces the cgroup reading elsewhere. Synchronous. */
  readMemory?: () => number | null;
  /** Reap the renderer process of a closed page right away instead of waiting for Chromium (which takes 20–30 s). Default off; the gateway adapter turns it on. */
  rendererReap?: boolean;
  /** Test seam for `rendererReap`; must provide openTracked(), identifyLater() and reap(). */
  rendererTracker?: { openTracked: (...args: any[]) => any; identifyLater: (...args: any[]) => any; reap: (...args: any[]) => any };
  /**
   * `dom` pages are not painted on the server (the root is made transparent: layout, hit testing, focus and canvas pixel reads are unaffected),
   * which removes most of the server-side raster work. Default `'opacity'`; `'off'` paints as before. `frame` and `dl` always paint.
   */
  noPaint?: 'off' | 'opacity';
  /** Input types whose mirrored values are replaced with up to 32 asterisks in snapshots/patches (default off). Interactivity is unaffected. */
  maskInputTypes?: string[];
  /** Remove these named attributes from mirrored elements, including html/body metadata. */
  redactAttributes?: string[];
  /** Synchronous, trusted host identity. Empty/null/undefined or errors reject the WS upgrade. */
  getSessionIdentity?: (req: IncomingMessage) => string | null | undefined;
  /** Overrides the built-in Puppeteer launch options, including args. */
  launchOptions?: LaunchOptions;
  /** Mirrored file uploads: size cap plus extension allowlist; temp files live for the session only. */
  upload?: UploadOptions;
  /** Mirrored downloads: size cap; files are streamed to the visitor and removed server-side after delivery. */
  download?: TransferOptions;
  logger?: Pick<Console, 'log'>;
  /**
   * Shared viewing: visitors who only look at the same address (same viewport and locale) subscribe to one server-side page; whoever acts gets a page of their own.
   * Default off. A function is asked per address and must not return `false` to allow sharing.
   */
  sharedPage?: boolean | ((query: SharedPageQuery) => boolean | void);
  /** Most viewers one shared page takes; 0 (default) = unlimited. */
  sharedPageMaxViewers?: number;
  /** How long a shared page stays after the last viewer leaves, so that a newcomer can reuse it. Default 30000 ms. */
  sharedPageIdleMs?: number;
  /** Let a shared page walk itself once so that content that loads on scroll is there for the first viewer. Default true. */
  sharedPrescroll?: boolean;
  /**
   * Paths that must not be opened inside the mirror (the pages behind a login): when the server-side page heads there,
   * the visitor's own browser is sent to the site's address for that path instead. Each entry is a single path starting with `/`. Default none.
   */
  exitPaths?: string[] | string;
  /**
   * With `exitPaths`: the login is done in the isolated browser, and on leaving, the cookies that would be sent to the target
   * and the origin's local storage are handed to the visitor's browser through a one-time ticket (60 s). Default off —
   * off, the visitor is only redirected and the login state does not travel.
   */
  exitHandoff?: boolean;
  /**
   * How long a disconnected session may be resumed. Follows `sessionGraceMs` unless this option or `XY_GRACE_MS` is given
   * explicitly (a valid value in either counts, including the capacity file); `0` said explicitly = until capacity evicts it.
   */
  graceMs?: number;
  /** Pages open at once, including ones that only wait for their visitor. Default 40. */
  maxLivePages?: number;
  /** After a disconnect, the page is released after this long and only the login state is kept. Default 15000 ms. */
  retainPageMs?: number;
  /** Memory budget in MB a page admission checks against; 0 (default) = 80 % of the container's memory limit. */
  memoryBudgetMb?: number;
  /** Longest a new session waits for a page slot or memory before it is refused as full. Default 120000 ms. */
  pageQueueMaxMs?: number;
  /** Memory reserved for a page while it is being assembled, in MB; 0 (default) = by mode (160 for `dom` pages that are not painted, 250 otherwise). */
  pageMemReserveMb?: number;
  /** When memory runs out and a session is waiting, the online page that has gone this long without input gives way and is rebuilt on its visitor's next action. 0 (default) = never. */
  pageIdleYieldMs?: number;
  /**
   * Collect mode: this engine instance faces no visitors. A host service connects only to take script-less full-page DOM snapshots.
   * The page's data requests (fetch / xhr / SSE / WebSocket) never reach the origin: each one is handed to `sessionData(...).data(call)`,
   * which answers with status, headers and body; the browser only holds what the host seeded into localStorage. The `collect` message
   * waits for the page to settle and answers with one full snapshot (`collect-done`). Off by default.
   */
  collector?: CollectorOptions;
  /**
   * KEY=VALUE file whose entries override the capacity settings above (and MAX_SESSIONS, CHROME_TENANTS, BROWSER_POOL, …) at start,
   * so that limits can be changed by editing a file and restarting instead of recreating the container. Invalid lines are ignored and reported in the log.
   * Defaults to `xy-capacity.env` in the working directory.
   */
  capacityFile?: string;
}

export interface Mirror {
  handleRequest(req: IncomingMessage, res: ServerResponse): void;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Revoke one active or retained session by its sensitive resume token; await resource cleanup. */
  revokeSession(token: string): Promise<boolean>;
  /** Revoke all current sessions and pending WS handshakes for this exact host identity. Returns session count. */
  revokeIdentity(identity: string): Promise<number>;
  /** Idempotent; closes package resources, never the host HTTP server. */
  close(): Promise<void>;
}

export function createMirror(options: MirrorOptions): Mirror;
