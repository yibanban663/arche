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
  settled?: 'quiet' | 'timeout';
  dropped?: true;
}

/** One page being captured. Nothing is kept once it is closed. */
export interface CaptureSession {
  /** Opens the page. Resolves with the path it landed on; rejects with code NAVIGATION_BLOCKED when the page (or a redirect) leaves the allowed origins. */
  goto(): Promise<string>;
  /** Waits for the page to settle. `quiet` is a minimum stillness in milliseconds. */
  settle(quiet?: number): Promise<'quiet' | 'timeout'>;
  /** Takes the document as it is now. */
  snapshot(): Promise<CapturedDocument>;
  /** One action: { type: 'dom', kind: 'click' | 'input' | 'change', path?, id?, value? } finds the element by structural path or id; { type: 'key', key, text?, action?: 'down' | 'up' } presses a key. Resolves with whether the element was found. */
  act(action: object): Promise<boolean>;
  /** goto, settle, first snapshot, precheck, actions, settle, snapshot. */
  run(): Promise<CapturedDocument>;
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
  browser: boolean;
}

export interface Engine {
  /** Opens one page. The caller must close the session. Rejects with code LIMIT while `maxConcurrent` pages are open. */
  open(job: CaptureJob): Promise<CaptureSession>;
  capture(job: CaptureJob): Promise<CapturedDocument>;
  /** Idempotent; closes the pages being captured and the browser. */
  close(): Promise<void>;
  stats(): EngineStats;
}

export declare function createEngine(options: EngineOptions): Engine;
/** Creates an engine, captures one page and closes the engine. */
export declare function capture(options: EngineOptions, job: CaptureJob): Promise<CapturedDocument>;
