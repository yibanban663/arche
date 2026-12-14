import type { LaunchOptions } from 'puppeteer';

export interface EngineOptions {
  /** Required; the one origin this engine captures pages from. */
  originUrl: string;
  /** Extra origins the engine's browser may request. Everything outside the origin and this list is blocked, including navigations and popups. Default none. Hosts must also isolate outbound network access. */
  requestOrigins?: string[];
  /** Pages captured at the same time. Further calls reject with code LIMIT. Default 8. */
  maxConcurrent?: number;
  /** How long the page must stay still, in milliseconds. Default 300. */
  quietMs?: number;
  /** The longer stillness used while a job's `expectCalls` usual data calls have not all come back (0–60000). Left out, or not above `quietMs`: never longer — the window is always the capture's own. */
  quietLongMs?: number;
  /** Longest wait for the page to settle, in milliseconds. Default 8000. */
  maxWaitMs?: number;
  /** Longest wait for the host to answer one data call, in milliseconds. Default 15000. */
  bridgeTimeoutMs?: number;
  /** Longest wait to open the page, in milliseconds. Default 20000. */
  stepTimeoutMs?: number;
  /** Longest wait for one snapshot, in milliseconds. Default 10000. */
  snapshotTimeoutMs?: number;
  /** Largest request body handed to the host, in characters. Larger ones are not forwarded. Default 1 MiB. */
  bodyMaxChars?: number;
  /** How long a page may be kept after its capture, frozen, for the next capture with the same `key` (see `again`). 0 keeps nothing (default). A kept page never blocks a new capture: at the limit it is closed first. */
  keepAliveMs?: number;
  /** Pages kept at the same time, at most. The one kept longest is closed first. Default 8. */
  keepAliveMax?: number;
  /** Blank pages got ready while the engine has nothing to do (a new browser context with a new page on about:blank, used by nobody): the next capture takes one instead of creating a context and a page. Everything a capture needs is still set up per capture. They are nobody's page, are never kept pages, and do not count towards `maxConcurrent`. 0 readies nothing (default). */
  warmPages?: number;
  /** How long a ready blank page may sit unused, in milliseconds. Past it the page is closed and another one is got ready. Default 60000. */
  warmPageMaxAgeMs?: number;
  /** While a blank page is got ready, install on it the part of the set-up that does not depend on the capture (the scripts that run before the page's own, the CDP session, network events, request interception, the upstream binding). The capture that takes it then only sets up what is its own (the stand-in credentials, the viewport, the locale and time zone). The same steps, none left out, only moved to a moment when nobody is waiting. Default false. Does nothing while `warmPages` is 0. */
  warmPrepare?: boolean;
  /** Keep Chromium's sandbox (default true). Disable only where user namespaces are unavailable; a compromised renderer then runs with the host's privileges. */
  chromiumSandbox?: boolean;
  /** Default 1400 x 900. */
  viewport?: { width?: number; height?: number };
  /** Overrides the built-in Puppeteer launch options, including args. */
  launchOptions?: LaunchOptions;
  logger?: Pick<Console, 'log'>;
}

/** One data call the page made. The engine never sends it to the origin itself. */
export interface DataCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  type: string;
  body: string | null;
}

/** The host's answer. `null` makes the page receive 403. */
export interface DataAnswer {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer | object;
}

export type CaptureAction =
  | { kind: 'click' | 'input' | 'change'; path?: string; id?: number; value?: string }
  | { kind: 'key'; key: string; text?: string };

export interface CaptureJob {
  /** Where to open, on the origin. One leading slash. */
  path: string;
  /** Written into localStorage before any page script runs. Holds stand-in credentials only. */
  storage?: Record<string, string>;
  /** Replayed on the page before the document is taken. */
  actions?: CaptureAction[];
  /** Ask for the page to stay still this much longer first, in milliseconds. */
  settle?: number;
  /** Stillness that counts as settled for this capture, in milliseconds (0–60000). Left out: the engine's quietMs. */
  quiet?: number;
  /** How many data calls this page usually makes (a count only, from the host's own records). While fewer than this have come back, the stillness counted is the engine's `quietLongMs` — only when that is set above the window. Once that many are in, it is the capture's own window (`quiet`, else `quietMs`). Left out: always the capture's own window. Some applications load in two rounds with a pause of their own in between, longer than any window: a short window alone would take the page half done. */
  expectCalls?: number;
  /** Answers every data call the page makes. The real credential is added here, never inside the engine. */
  data: (call: DataCall) => DataAnswer | Promise<DataAnswer | null>;
  /** Called with the first document. Return false to skip the actions and receive that first document with `dropped`. */
  precheck?: (first: CapturedDocument) => boolean | Promise<boolean>;
  dpr?: number;
  width?: number;
  height?: number;
  /** Locale, for example zh-CN. */
  lang?: string;
  /** Accept-Language list. */
  langs?: string;
  /** Time zone id, for example Asia/Shanghai. */
  tz?: string;
  /** With `keepAliveMs` on: whose page this is. `session.keep()` keeps the page for the next capture that gives the same key and `again`. Never give two people the same key. */
  key?: string;
  /** Use the page kept for `key`. `true`: wherever it is; when it is not on the wanted path yet, the host opens that path on it first (`at()`). */
  again?: true;
}

/** How long each part of one capture took, in whole milliseconds (numbers only). The parts do not add up to the whole capture: time the host spends between them (checking the skeleton) is not counted. A kept page used again starts from zero. */
export interface CaptureTiming {
  /** New browser context and page. */
  ctx: number;
  /** The rest of the set-up before the page's scripts run. */
  setup: number;
  /** Opening the page, up to DOMContentLoaded. */
  goto: number;
  /** Waiting for the page to settle, before the first picture. */
  settle: number;
  /** Taking the pictures (all of them added up). */
  shot: number;
  /** Actions replayed on the page, and waiting for the data each one asked for. */
  act: number;
  /** Waiting for the page to settle after the actions. */
  wait: number;
  /** Data calls the page made. */
  calls: number;
  /** How long those calls took, each one counted on its own (ones that overlapped are both counted). */
  callMs: number;
  /** Not milliseconds. How many times in this capture the page was taken without the longer stillness, the usual data calls of a job's `expectCalls` being all in (0: never). */
  short: number;
}

/** A document without origin scripts. Same-origin stylesheets appear as one @import each; the host fetches their text itself. */
export interface CapturedDocument {
  path: string;
  title: string;
  html: string;
  css: string;
  w: number;
  h: number;
  docClass: string;
  docAttrs: string;
  docStyle?: string;
  bodyClass: string;
  bodyAttrs: string;
  bodyStyleAttr: string | null;
  docType?: string;
  /** How many WebSocket connections this page opened (a count only). The engine cannot stop them: they do not go through request interception. */
  live?: number;
  /** How long each part of this capture took up to this picture (numbers only). Not there when the host embeds an older collector service. */
  timing?: CaptureTiming;
  settled?: 'quiet' | 'timeout';
  dropped?: true;
}

/** One page being captured. Nothing is kept once it is closed; `keep()` holds on to it for a moment, frozen. */
export interface CaptureSession {
  /** Opens the page. Resolves with the path it landed on; rejects with code NAVIGATION_BLOCKED when the page (or a redirect) leaves the allowed origins. */
  goto(): Promise<string>;
  /** Waits for the page to settle. `quiet` is a minimum stillness in milliseconds (never below this capture's window: the job's `quiet`, else the engine's `quietMs`). */
  settle(quiet?: number): Promise<'quiet' | 'timeout'>;
  /** Takes the document as it is now. */
  snapshot(): Promise<CapturedDocument>;
  /** The last document `snapshot()` returned on this page, or null when there was none. A kept page is frozen right after its last snapshot, so this is what it looks like. */
  lastSnapshot(): CapturedDocument | null;
  /** One action: { type: 'dom', kind: 'click' | 'input' | 'change', path?, id?, value? } finds the element by structural path or id; { type: 'key', key, text?, action?: 'down' | 'up' } presses a key. Resolves with whether the element was found. */
  act(action: object): Promise<boolean>;
  /** goto, settle, first snapshot, precheck, actions, settle, snapshot. */
  run(): Promise<CapturedDocument>;
  /** Keeps this page, frozen, for the next capture with the same `key` (needs `keepAliveMs`). It is closed when that time is up. Resolves false when the page was closed instead of kept. */
  keep(): Promise<boolean>;
  /** True when the page did not move since the last snapshot: same element order, no action since, no data call in flight or just finished. */
  unchangedSinceShot(): Promise<boolean>;
  /** True when this page is on `path` (same path and query; the hash does not count). */
  at(path: string): boolean;
  /** True when this session is a kept page taken over by this capture. */
  readonly reused: boolean;
  /** Idempotent. Closes the page with its browser context. */
  close(): Promise<void>;
}

export interface EngineStats {
  opened: number;
  done: number;
  failed: number;
  refused: number;
  active: number;
  peak: number;
  ms: number;
  launches: number;
  /** Captures that took over a kept page. */
  reused: number;
  /** Kept pages closed without being used again: their time was up, they made room, or they were gone. */
  keptClosed: number;
  /** Captures that took a ready blank page instead of creating one (`warmPages`). */
  warmTaken: number;
  /** Ready blank pages closed without being used: they sat too long, their page was gone, or the browser changed. */
  warmStale: number;
  browser: boolean;
  /** Pages kept right now. They count as active. */
  kept: number;
  /** Ready blank pages right now. They are nobody's capture. */
  warm: number;
}

export interface Engine {
  /** Opens one page. The caller must close the session. Rejects with code LIMIT while `maxConcurrent` pages are open; pages kept for later make room first. */
  open(job: CaptureJob): Promise<CaptureSession>;
  capture(job: CaptureJob): Promise<CapturedDocument>;
  /** Idempotent; closes the pages being captured and the browser. */
  close(): Promise<void>;
  stats(): EngineStats;
}

export declare function createEngine(options: EngineOptions): Engine;
/** Creates an engine, captures one page and closes the engine. */
export declare function capture(options: EngineOptions, job: CaptureJob): Promise<CapturedDocument>;
