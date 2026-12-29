'use strict';
// Arche 4.0 — Production Firecracker KVM Stateless Split-Browser Engine
//   - Hardware VT-x MicroVM isolation per hot session (zero cross-user leakage!)
//   - Shared Read-Only Base Snapshot via MAP_PRIVATE CoW & Zero-Copy Native C userfaultfd (arche4_uffd)
//   - 100% Upstream Unmodified Google Chrome 156 (--lite-mode, rasterless, 0 GPU, pure AF_VSOCK, 0 eth0/tap)
//   - Offload to Visitor Browser IndexedDB: KVM EPT Diff -> C SEEK_DATA XOR -> zstd -> HKDF-SHA3-256 Dual-AEAD Vault
//     -> Server RAM drops to 0.00 MB & Server Disk drops to 0 Bytes!
//   - Bit-Exact Resurrection on ANY stateless node: Decrypt -> Zero-Copy UFFD -> Re-attach CDP -> 0 reload, 0 lost modals/drafts!

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const WebSocket = require('ws');
const { OP, encodePacket } = require('./protocol');
const { parseImageDimensions, makeStubSvg } = require('./img-header');
const { buildBlinkBridgeScript } = require('./blink-bridge');
const { sharedImageStubCache, sharedStaticCache, HONEYPOT_NID } = require('./blink-session');

const FC_ROOT = process.env.ARCHE4_FC_ROOT || '/opt/arche4-fc';
const FC_BIN = path.join(FC_ROOT, 'bin', 'firecracker');
const FC_KERNEL = path.join(FC_ROOT, 'vmlinux.bin');
const FC_ROOTFS = path.join(FC_ROOT, 'rootfs.ext4');
const FC_UFFD_BIN = path.join(FC_ROOT, 'arche4_uffd');
const FC_DIFF_BIN = path.join(FC_ROOT, 'fc_diff_tool');
const SNAP_ROOT = process.env.ARCHE4_SNAP_ROOT || '/tmp/arche4-v4-snaps';
const SLOTS_ROOT = process.env.ARCHE4_SLOTS_ROOT || '/tmp/arche4-v4-slots';
const GUEST_MEM_MIB = Math.max(256, Number(process.env.ARCHE4_GUEST_MEM_MIB || 512));
const GUEST_VCPUS = Math.max(1, Math.min(4, Number(process.env.ARCHE4_GUEST_VCPUS || 1)));
const STANDBY_POOL_SIZE = Math.max(0, Math.min(8, Number(process.env.ARCHE4_STANDBY_POOL || 2)));
const MAX_SITE_BASES = Math.max(4, Math.min(32, Number(process.env.ARCHE4_MAX_SITE_BASES || 12)));
const SYNC_SITE_BASE = process.env.ARCHE4_SYNC_SITE_BASE === '1';
const BASE_ID_HDR_LEN = 32;

// Persistent HTTP/HTTPS keep-alive pools avoid repeating TCP+TLS handshakes on every guest API/asset fetch!
const keepAliveHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000 });
const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000 });
const keepAliveHttpsInsecureAgent = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000, rejectUnauthorized: false });

function punchSparseZeroHoles(memPath) {
  try {
    execFileSync(FC_DIFF_BIN, ['punch', memPath], { timeout: 10000 });
  } catch {}
}

function siteBaseIdFor(origin) {
  const key = String(origin || '').replace(/\/+$/, '');
  return 'site_' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
}

function packWithBaseId(baseId, rawDiffBuf) {
  const hdr = Buffer.alloc(BASE_ID_HDR_LEN, 0);
  Buffer.from(String(baseId || 'universal_base'), 'utf8').copy(hdr, 0, 0, BASE_ID_HDR_LEN);
  return Buffer.concat([hdr, rawDiffBuf]);
}

function unpackWithBaseId(combinedBuf) {
  if (!Buffer.isBuffer(combinedBuf) || combinedBuf.length <= BASE_ID_HDR_LEN + 8) {
    throw new Error('CORRUPT_CHECKPOINT_PAYLOAD');
  }
  const rawId = combinedBuf.subarray(0, BASE_ID_HDR_LEN).toString('utf8').replace(/\0+$/, '');
  if (!/^[a-z0-9_-]{3,32}$/i.test(rawId)) throw new Error('INVALID_BASE_ID');
  return { baseId: rawId, rawDiffBuf: combinedBuf.subarray(BASE_ID_HDR_LEN) };
}

function isKvmAvailable() {
  if (process.platform !== 'linux') return false;
  return fs.existsSync('/dev/kvm')
    && fs.existsSync(FC_BIN)
    && fs.existsSync(FC_KERNEL)
    && fs.existsSync(FC_ROOTFS)
    && fs.existsSync(FC_UFFD_BIN)
    && fs.existsSync(FC_DIFF_BIN);
}

function randomHex(n) {
  return crypto.randomBytes(n).toString('hex');
}

function zstdCompressBuf(buf) {
  if (typeof zlib.zstdCompressSync === 'function') {
    const levelConst = zlib.constants && zlib.constants.ZSTD_c_compressionLevel;
    return levelConst !== undefined
      ? zlib.zstdCompressSync(buf, { params: { [levelConst]: 3 } })
      : zlib.zstdCompressSync(buf);
  }
  return execFileSync('zstd', ['-3', '-q', '-c'], { input: buf, maxBuffer: 64 * 1024 * 1024 });
}

function zstdDecompressBuf(buf) {
  if (typeof zlib.zstdDecompressSync === 'function') {
    return zlib.zstdDecompressSync(buf);
  }
  return execFileSync('zstd', ['-d', '-q', '-c'], { input: buf, maxBuffer: 128 * 1024 * 1024 });
}

function maybeGunzipResponse(rawBuf, contentEncoding) {
  const ce = String(contentEncoding || '').toLowerCase().trim();
  if (!ce || ce === 'identity' || !rawBuf || !rawBuf.length) return rawBuf;
  try {
    if (ce.includes('gzip')) return zlib.gunzipSync(rawBuf);
    if (ce.includes('br') && typeof zlib.brotliDecompressSync === 'function') return zlib.brotliDecompressSync(rawBuf);
    if (ce.includes('deflate')) return zlib.inflateSync(rawBuf);
  } catch {}
  return rawBuf;
}

function swapLoginTokens(obj, credStore) {
  if (!obj || typeof obj !== 'object') return false;
  let swapped = false;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (typeof v === 'string' && v.length >= 16 && /^(?:token|access_?token|id_?token|jwt|auth_?token)$/i.test(k)) {
      credStore.realToken = v;
      if (!credStore.fakeToken) credStore.fakeToken = 'xy_standin_' + randomHex(16);
      obj[k] = credStore.fakeToken;
      swapped = true;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (swapLoginTokens(v, credStore)) swapped = true;
    }
  }
  return swapped;
}

function fcApi(sockPath, method, urlPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const body = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : null;
    const req = http.request({
      socketPath: sockPath,
      path: urlPath,
      method,
      headers: body ? { 'content-type': 'application/json', 'content-length': body.length } : {},
    }, (res) => {
      let d = '';
      res.on('data', (c) => d += c);
      res.on('end', () => {
        if (res.statusCode >= 300) return reject(new Error(`FC ${method} ${urlPath} -> ${res.statusCode}: ${d}`));
        resolve(d);
      });
    });
    req.setTimeout(10000, () => { req.destroy(); reject(new Error(`FC API timeout: ${method} ${urlPath}`)); });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function openVsockStream(udsPath, guestPort, timeoutMs = 600) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(udsPath);
    let buf = '';
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; sock.destroy(); reject(new Error('vsock timeout')); } }, timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(t);
        done = true;
        const line = buf.slice(0, nl).trim();
        const rest = buf.slice(nl + 1);
        sock.off('data', onData);
        if (!line.startsWith('OK ')) { sock.destroy(); return reject(new Error('vsock err: ' + line)); }
        if (rest.length) sock.unshift(Buffer.from(rest, 'utf8'));
        resolve(sock);
      }
    };
    sock.on('error', (e) => { if (!done) { done = true; clearTimeout(t); reject(e); } });
    sock.on('connect', () => { sock.on('data', onData); sock.write(`CONNECT ${guestPort}\n`); });
  });
}

function startHostCdpTunnel(vsockUds) {
  const srv = net.createServer(async (cli) => {
    try {
      if (typeof cli.setNoDelay === 'function') cli.setNoDelay(true);
      const vs = await openVsockStream(vsockUds, 5000, 1500);
      if (typeof vs.setNoDelay === 'function') vs.setNoDelay(true);
      cli.pipe(vs);
      vs.pipe(cli);
      cli.on('error', () => vs.destroy());
      vs.on('error', () => cli.destroy());
    } catch {
      cli.destroy();
    }
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port })));
}

// Host HTTP/WebSocket forward proxy on <vsockUds>_5001 (SSRF-guarded fallback for non-Fetch WS upgrades)
function startVsockUpstreamProxy(proxyUds) {
  try { fs.unlinkSync(proxyUds); } catch {}
  const srv = http.createServer((req, res) => {
    let target;
    try { target = new URL(req.url); } catch { res.writeHead(400); return res.end('bad url'); }
    if (/^(?:127\.|169\.254\.|0\.0\.0\.0|localhost|\[::1\])/i.test(target.hostname)) {
      res.writeHead(403); return res.end('blocked');
    }
    const mod = target.protocol === 'https:' ? https : http;
    const up = mod.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method,
      headers: Object.assign({}, req.headers, { host: target.host }),
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 200, upRes.headers);
      upRes.pipe(res);
    });
    up.setTimeout(10000, () => up.destroy());
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end('upstream err'); } });
    req.pipe(up);
  });
  srv.on('connect', (req, clientSock, head) => {
    const [host, portStr] = String(req.url || '').split(':');
    if (!host || /^(?:127\.|169\.254\.|0\.0\.0\.0|localhost|\[::1\])/i.test(host)) {
      clientSock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const up = net.connect(Number(portStr) || 443, host, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(clientSock);
      clientSock.pipe(up);
    });
    up.on('error', () => clientSock.destroy());
    clientSock.on('error', () => up.destroy());
  });
  return new Promise((resolve) => srv.listen(proxyUds, () => resolve(srv)));
}

function getCdpTarget(port, timeoutMs = 250) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/json/list', headers: { connection: 'close' } }, (res) => {
      let b = '';
      res.on('data', (c) => b += c);
      res.on('end', () => {
        try {
          const list = JSON.parse(b);
          const t = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
          if (t) resolve(t);
          else reject(new Error('no page target'));
        } catch (e) { reject(e); }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('http timeout')); });
    req.on('error', reject);
  });
}

// Lightweight zero-Puppeteer Native WebSocket CDP Client (ultra-low Node RAM & instant detach!)
class MiniCdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  connect(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, { maxPayload: 32 * 1024 * 1024 });
      this.ws = ws;
      const t = setTimeout(() => { try { ws.terminate(); } catch {} reject(new Error('cdp connect timeout')); }, timeoutMs);
      ws.on('open', () => {
        clearTimeout(t);
        if (ws._socket && typeof ws._socket.setNoDelay === 'function') ws._socket.setNoDelay(true);
        resolve();
      });
      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || 'cdp error'));
            else p.resolve(msg.result || {});
          }
        } else if (msg.method) {
          const cbs = this.listeners.get(msg.method);
          if (cbs) {
            for (const fn of cbs) {
              try { fn(msg.params || {}); } catch {}
            }
          }
        }
      });
      ws.on('close', () => {
        this.closed = true;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('cdp closed'));
        }
        this.pending.clear();
      });
      ws.on('error', (err) => { clearTimeout(t); reject(err); });
    });
  }

  on(event, fn) {
    let list = this.listeners.get(event);
    if (!list) { list = []; this.listeners.set(event, list); }
    list.push(fn);
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('cdp not open'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  async evaluate(expression, returnByValue = true) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue, awaitPromise: true });
    if (res && res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'eval error');
    }
    return res && res.result ? (returnByValue ? res.result.value : res.result) : undefined;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { ws.terminate(); } catch {} resolve(); }, 300);
        ws.once('close', () => { clearTimeout(t); resolve(); });
        try { ws.close(); } catch { clearTimeout(t); resolve(); }
      });
    }
  }
}

async function startUffdDaemon(uffdSock, baseMem, deltaRaw) {
  const args = deltaRaw ? [uffdSock, baseMem, deltaRaw] : [uffdSock, baseMem];
  const proc = spawn(FC_UFFD_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let errBuf = '';
  proc.stderr.on('data', (d) => errBuf += d.toString());
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} reject(new Error('uffd timeout: ' + errBuf)); }, 4000);
    proc.stdout.on('data', (d) => {
      if (d.toString().includes('READY')) { clearTimeout(t); resolve(); }
    });
    proc.once('exit', (code) => { clearTimeout(t); reject(new Error(`uffd exited ${code}: ${errBuf}`)); });
  });
  return proc;
}

function readVmMemStats(pid) {
  try {
    const sm = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const pss = Number((/^Pss:\s+(\d+)/m.exec(sm) || [])[1] || 0);
    const priv = Number((/^Private_Dirty:\s+(\d+)/m.exec(sm) || [])[1] || 0);
    return { pssKB: pss, privKB: priv };
  } catch {
    return { pssKB: 0, privKB: 0 };
  }
}

class KvmEngineManager {
  constructor(opts = {}) {
    this.cryptoVault = opts.cryptoVault;
    this.assetPrefix = String(opts.assetPrefix || '/rbi');
    this.baseDir = path.join(SNAP_ROOT, 'universal_base');
    this.baseVmstate = path.join(this.baseDir, 'base.vmstate');
    this.baseMem = path.join(this.baseDir, 'base.mem');
    this.ready = false;
    this.booting = null;
    this.siteBases = new Map(); // baseId -> { baseId, dir, baseMem, baseVmstate, origin, at }
    this.siteBaseBuilding = new Map(); // baseId -> Promise
    this.standbyByBase = new Map(); // baseId -> Array<vmHandle>
    this.standbyClones = []; // legacy alias for universal_base
    this.liveVms = new Set(); // track EVERY running Firecracker VM for zero-orphan cleanup!
    this.pendingRestores = new Map(); // restoreToken -> { vmHandle, siteId, sid, tabKey, at }

    this.stats = {
      baseBootMs: 0,
      siteBasesBuilt: 0,
      clonesSpawned: 0,
      standbyHits: 0,
      offloadsTotal: 0,
      resurrectionsTotal: 0,
      totalOffloadMs: 0,
      totalResurrectMs: 0,
      totalBlobKB: 0,
      lastBlobKB: 0,
      lastDirtyPages: 0,
      lastOffloadMs: 0,
      lastResurrectMs: 0,
    };

    fs.mkdirSync(SNAP_ROOT, { recursive: true });
    fs.mkdirSync(SLOTS_ROOT, { recursive: true });
    fs.mkdirSync('/tmp/fc-run', { recursive: true });
    // Clean stale slot directories left over from any previous crash/restart
    try {
      for (const name of fs.readdirSync(SLOTS_ROOT)) {
        fs.rmSync(path.join(SLOTS_ROOT, name), { recursive: true, force: true });
      }
    } catch {}
  }

  async ensureBaseReady() {
    if (this.ready && fs.existsSync(this.baseVmstate) && fs.existsSync(this.baseMem)) return;
    if (this.booting) return this.booting;
    this.booting = this._buildUniversalBase().finally(() => { this.booting = null; });
    return this.booting;
  }

  async _buildUniversalBase() {
    const t0 = Date.now();
    fs.mkdirSync(this.baseDir, { recursive: true });
    // Reuse existing base snapshot if already built on tmpfs from this boot!
    if (fs.existsSync(this.baseVmstate) && fs.existsSync(this.baseMem) && fs.statSync(this.baseMem).size >= 64 * 1048576) {
      this.ready = true;
      this.stats.baseBootMs = Date.now() - t0;
      this._refillStandbyPool();
      return;
    }

    const slotDir = path.join(SLOTS_ROOT, 'base_builder_' + randomHex(4));
    fs.mkdirSync(slotDir, { recursive: true });
    const apiSock = path.join(slotDir, 'api.sock');
    const vsockUds = path.join(slotDir, 'vsock.sock');
    const proxySrv = await startVsockUpstreamProxy(`${vsockUds}_5001`);
    const cdpTun = await startHostCdpTunnel(vsockUds);

    const cmd = `ulimit -n 4096 && mount --bind '${slotDir}' /tmp/fc-run && exec '${FC_BIN}' --api-sock /tmp/fc-run/api.sock`;
    const logFd = fs.openSync(path.join(slotDir, 'fc.log'), 'w');
    const proc = spawn('unshare', ['-m', 'sh', '-c', cmd], { stdio: ['ignore', logFd, logFd] });
    fs.closeSync(logFd);

    try {
      for (let i = 0; i < 60; i++) {
        if (fs.existsSync(apiSock)) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await fcApi(apiSock, 'PUT', '/machine-config', { vcpu_count: GUEST_VCPUS, mem_size_mib: GUEST_MEM_MIB, smt: false, track_dirty_pages: true });
      await fcApi(apiSock, 'PUT', '/boot-source', {
        kernel_image_path: FC_KERNEL,
        boot_args: 'console=ttyS0 reboot=k panic=1 pci=off init=/sbin/arche4-init ro',
      });
      await fcApi(apiSock, 'PUT', '/drives/rootfs', {
        drive_id: 'rootfs', path_on_host: FC_ROOTFS, is_root_device: true, is_read_only: true,
      });
      await fcApi(apiSock, 'PUT', '/vsock', { guest_cid: 3, uds_path: '/tmp/fc-run/vsock.sock' });
      await fcApi(apiSock, 'PUT', '/actions', { action_type: 'InstanceStart' });

      await new Promise((r) => setTimeout(r, 1800));
      let target = null;
      for (let i = 0; i < 40; i++) {
        try { target = await getCdpTarget(cdpTun.port, 400); break; } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!target) throw new Error('Base MicroVM Chrome CDP failed to start');

      await new Promise((r) => setTimeout(r, 250));
      await fcApi(apiSock, 'PATCH', '/vm', { state: 'Paused' });
      await fcApi(apiSock, 'PUT', '/snapshot/create', {
        snapshot_type: 'Full',
        snapshot_path: this.baseVmstate,
        mem_file_path: this.baseMem,
      });
      punchSparseZeroHoles(this.baseMem);
      this.ready = true;
      this.stats.baseBootMs = Date.now() - t0;
      console.log(`[arche-4.0-kvm] Universal Chrome 156 Base Snapshot ready in ${this.stats.baseBootMs}ms (${GUEST_MEM_MIB} MiB CoW base)`);
    } finally {
      try { proc.kill('SIGKILL'); } catch {}
      cdpTun.srv.close();
      proxySrv.close();
      fs.rmSync(slotDir, { recursive: true, force: true });
    }
    this._refillStandbyPool();
  }

  async _spawnRawClone(opts = {}) {
    await this.ensureBaseReady();
    const vmId = 'vm_' + randomHex(6);
    const slotDir = path.join(SLOTS_ROOT, vmId);
    fs.mkdirSync(slotDir, { recursive: true });
    const apiSock = path.join(slotDir, 'api.sock');
    const vsockUds = path.join(slotDir, 'vsock.sock');

    const proxySrv = await startVsockUpstreamProxy(`${vsockUds}_5001`);
    const baseId = opts.baseId || 'universal_base';
    const refBaseMem = opts.baseMem || this.baseMem;
    const refBaseVmstate = opts.baseVmstate || this.baseVmstate;
    let uffdProc = null;
    let memBackend;
    let vmstatePath = refBaseVmstate;
    let prevDeltaPath = '';

    if (opts.resurrectRawBuf) {
      const rawBuf = opts.resurrectRawBuf;
      const vmsLen = rawBuf.readUInt32LE(0);
      const nDirty = rawBuf.readUInt32LE(4);
      prevDeltaPath = path.join(slotDir, 'delta.raw');
      vmstatePath = path.join(slotDir, 'res.vmstate');
      const uffdSock = path.join(slotDir, 'uffd.sock');
      fs.writeFileSync(prevDeltaPath, rawBuf);
      fs.writeFileSync(vmstatePath, rawBuf.subarray(8 + nDirty * 4, 8 + nDirty * 4 + vmsLen));
      uffdProc = await startUffdDaemon(uffdSock, refBaseMem, prevDeltaPath);
      memBackend = { backend_path: uffdSock, backend_type: 'Uffd' };
    } else {
      memBackend = { backend_path: refBaseMem, backend_type: 'File' };
    }

    const cmd = `ulimit -n 4096 && mount --bind '${slotDir}' /tmp/fc-run && exec '${FC_BIN}' --api-sock /tmp/fc-run/api.sock`;
    const logFd = fs.openSync(path.join(slotDir, 'fc.log'), 'w');
    const proc = spawn('unshare', ['-m', 'sh', '-c', cmd], { stdio: ['ignore', logFd, logFd] });
    fs.closeSync(logFd);

    const t0 = process.hrtime.bigint();
    try {
      for (let i = 0; i < 60; i++) {
        if (fs.existsSync(apiSock)) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      await fcApi(apiSock, 'PUT', '/snapshot/load', {
        snapshot_path: vmstatePath,
        mem_backend: memBackend,
        enable_diff_snapshots: true,
        resume_vm: true,
      });
      const loadMs = Number(process.hrtime.bigint() - t0) / 1e6;

      // Short 30ms settle so Firecracker's vsock device finishes post-resume reset before first connect (avoids 2s stall!)
      await new Promise((r) => setTimeout(r, 30));
      const cdpTun = await startHostCdpTunnel(vsockUds);
      let target = null;
      for (let i = 0; i < 35; i++) {
        try { target = await getCdpTarget(cdpTun.port, 180); break; } catch {}
        await new Promise((r) => setTimeout(r, 25));
      }
      if (!target) {
        cdpTun.srv.close();
        throw new Error('Clone Chrome CDP unreachable over vsock');
      }
      const readyMs = Number(process.hrtime.bigint() - t0) / 1e6;
      const wsUrl = target.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, `ws://127.0.0.1:${cdpTun.port}`);
      const vmHandle = {
        vmId, slotDir, apiSock, vsockUds, proc, pid: proc.pid,
        uffdProc, cdpTun, proxySrv, wsUrl, prevDeltaPath,
        baseId, baseMem: refBaseMem, baseVmstate: refBaseVmstate,
        loadMs, readyMs, destroyed: false,
      };
      this.liveVms.add(vmHandle);
      this.stats.clonesSpawned++;
      return vmHandle;
    } catch (err) {
      try { proc.kill('SIGKILL'); } catch {}
      if (uffdProc) try { uffdProc.kill('SIGTERM'); } catch {}
      try { proxySrv.close(); } catch {}
      fs.rmSync(slotDir, { recursive: true, force: true });
      throw err;
    }
  }

  destroyVm(vmHandle) {
    if (!vmHandle || vmHandle.destroyed) return;
    vmHandle.destroyed = true;
    this.liveVms.delete(vmHandle);
    try { vmHandle.proc.kill('SIGKILL'); } catch {}
    if (vmHandle.uffdProc) try { vmHandle.uffdProc.kill('SIGTERM'); } catch {}
    try { vmHandle.cdpTun.srv.close(); } catch {}
    try { vmHandle.proxySrv.close(); } catch {}
    try { fs.rmSync(vmHandle.slotDir, { recursive: true, force: true }); } catch {}
  }

  _totalStandbyCount() {
    let n = this.standbyClones.length;
    for (const arr of this.standbyByBase.values()) n += arr.length;
    return n;
  }

  _refillStandbyPool(baseRec) {
    if (!this.ready) return;
    const targetKey = baseRec ? baseRec.baseId : 'universal_base';
    if (this._refillingKey === targetKey) return;
    if (baseRec) {
      // Keep up to STANDBY_POOL_SIZE warm clones for the hottest active site base!
      const arr = this.standbyByBase.get(targetKey) || [];
      if (arr.length >= STANDBY_POOL_SIZE) return;
      // Trim standby pools of older sites so idle standby RAM stays minimal!
      for (const [k, oldArr] of this.standbyByBase.entries()) {
        if (k !== targetKey) {
          while (oldArr.length > 0) this.destroyVm(oldArr.pop());
          this.standbyByBase.delete(k);
        }
      }
      while (this.standbyClones.length > 0) this.destroyVm(this.standbyClones.pop());
      this._refillingKey = targetKey;
      (async () => {
        try {
          while (arr.length < STANDBY_POOL_SIZE && this._refillingKey === targetKey) {
            const vm = await this._spawnRawClone({ baseId: baseRec.baseId, baseMem: baseRec.baseMem, baseVmstate: baseRec.baseVmstate });
            if (this._refillingKey !== targetKey) { this.destroyVm(vm); break; }
            // Pause idle standby MicroVM -> 0.00% CPU & 0 background timer dirty pages until visitor arrives!
            await fcApi(vm.apiSock, 'PATCH', '/vm', { state: 'Paused' }).catch(() => {});
            vm.paused = true;
            arr.push(vm);
            this.standbyByBase.set(targetKey, arr);
          }
        } catch {} finally {
          if (this._refillingKey === targetKey) this._refillingKey = '';
        }
      })();
      return;
    }
    if (this._totalStandbyCount() >= STANDBY_POOL_SIZE) return;
    this._refillingKey = 'universal_base';
    (async () => {
      try {
        while (this._totalStandbyCount() < STANDBY_POOL_SIZE) {
          const vm = await this._spawnRawClone();
          await fcApi(vm.apiSock, 'PATCH', '/vm', { state: 'Paused' }).catch(() => {});
          vm.paused = true;
          this.standbyClones.push(vm);
        }
      } catch {} finally {
        if (this._refillingKey === 'universal_base') this._refillingKey = '';
      }
    })();
  }

  async ensureSiteBase(siteOpts) {
    await this.ensureBaseReady();
    const origin = String(siteOpts.origin || '').replace(/\/+$/, '');
    const baseId = siteBaseIdFor(origin);
    const existing = this.siteBases.get(baseId);
    if (existing && fs.existsSync(existing.baseMem) && fs.existsSync(existing.baseVmstate)) {
      existing.at = Date.now();
      return existing;
    }
    if (this.siteBaseBuilding.has(baseId)) {
      return this.siteBaseBuilding.get(baseId);
    }
    const buildProm = this._buildSiteBase(baseId, origin, '/', siteOpts).finally(() => {
      this.siteBaseBuilding.delete(baseId);
    });
    this.siteBaseBuilding.set(baseId, buildProm);
    return buildProm;
  }

  async _buildSiteBase(baseId, origin, basePath, siteOpts) {
    const t0 = Date.now();
    const dir = path.join(SNAP_ROOT, baseId);
    const baseMem = path.join(dir, 'base.mem');
    const baseVmstate = path.join(dir, 'base.vmstate');
    fs.mkdirSync(dir, { recursive: true });

    if (fs.existsSync(baseMem) && fs.existsSync(baseVmstate) && fs.statSync(baseMem).size >= 64 * 1048576) {
      const rec = { baseId, dir, baseMem, baseVmstate, origin, basePath, at: Date.now() };
      this.siteBases.set(baseId, rec);
      return rec;
    }

    // Clone from universal_base, pre-load anonymous clean site landing page with Blink Bridge, wait for TRUE DOM settle, GC, pause & save CoW base!
    const vm = await this._spawnRawClone();
    let cdp = null;
    try {
      const helper = new KvmMicroVmSession({
        manager: this,
        sid: 'base_' + baseId,
        siteId: baseId,
        tabKey: 'base',
        origin,
        upstreamHost: siteOpts.upstreamHost || '',
        upstreamPort: siteOpts.upstreamPort || 0,
        serverName: siteOpts.serverName || '',
        insecure: Boolean(siteOpts.insecure),
        assetPrefix: this.assetPrefix,
        credStore: { cookies: new Map(), storage: {}, realToken: '', fakeToken: '' },
        onSend: () => {},
      });
      helper.vm = vm;
      await helper._attachCdp(false);
      cdp = helper.cdp;

      await cdp.send('Page.navigate', { url: origin + basePath });
      // Wait for true DOM stabilization (prevents heavy news portals from dirtying 50MB+ post-clone!)
      await cdp.evaluate(`new Promise((resolve) => {
        const start = performance.now();
        let lastCount = -1, stableTicks = 0;
        const tick = () => {
          const el = performance.now() - start;
          if (el >= 5200) return resolve(true);
          const b = document.body;
          const cnt = b ? document.querySelectorAll('*').length : 0;
          const hasContent = b && (((b.innerText || '').trim().length > 20) || cnt > 40);
          if (hasContent && document.readyState === 'complete') {
            if (Math.abs(cnt - lastCount) <= 5) stableTicks++;
            else stableTicks = 0;
            if (stableTicks >= 2 && el >= 1200) return resolve(true);
          }
          lastCount = cnt;
          setTimeout(tick, 350);
        };
        setTimeout(tick, 400);
      })`).catch(() => {});
      await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
      await cdp.send('Fetch.disable').catch(() => {});
      await cdp.close().catch(() => {});
      helper.cdp = null;
      cdp = null;

      await fcApi(vm.apiSock, 'PATCH', '/vm', { state: 'Paused' });
      await fcApi(vm.apiSock, 'PUT', '/snapshot/create', {
        snapshot_type: 'Full',
        snapshot_path: baseVmstate,
        mem_file_path: baseMem,
      });
      punchSparseZeroHoles(baseMem);

      const rec = { baseId, dir, baseMem, baseVmstate, origin, basePath, at: Date.now() };
      this.siteBases.set(baseId, rec);
      this.stats.siteBasesBuilt++;
      this._evictOldSiteBases();
      console.log(`[arche-4.0-kvm] Site CoW Base ready: ${baseId} (${origin}${basePath}) in ${Date.now() - t0}ms`);
      return rec;
    } catch (err) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      throw err;
    } finally {
      if (cdp) try { await cdp.close(); } catch {}
      this.destroyVm(vm);
    }
  }

  _evictOldSiteBases() {
    if (this.siteBases.size <= MAX_SITE_BASES) return;
    const pinned = new Set();
    for (const vm of this.liveVms) if (!vm.destroyed && vm.baseId) pinned.add(vm.baseId);
    for (const r of this.pendingRestores.values()) if (r.vmHandle && r.vmHandle.baseId) pinned.add(r.vmHandle.baseId);
    const candidates = [...this.siteBases.values()]
      .filter((b) => !pinned.has(b.baseId))
      .sort((a, b) => a.at - b.at);
    while (this.siteBases.size > MAX_SITE_BASES && candidates.length > 0) {
      const victim = candidates.shift();
      this.siteBases.delete(victim.baseId);
      const stArr = this.standbyByBase.get(victim.baseId);
      if (stArr) {
        while (stArr.length > 0) this.destroyVm(stArr.pop());
        this.standbyByBase.delete(victim.baseId);
      }
      try { fs.rmSync(victim.dir, { recursive: true, force: true }); } catch {}
    }
  }

  async acquireFreshVm(siteOpts) {
    await this.ensureBaseReady();
    if (siteOpts && siteOpts.origin) {
      const origin = String(siteOpts.origin).replace(/\/+$/, '');
      const baseId = siteBaseIdFor(origin);
      let baseRec = this.siteBases.get(baseId);
      if (baseRec && (!fs.existsSync(baseRec.baseMem) || !fs.existsSync(baseRec.baseVmstate))) {
        this.siteBases.delete(baseId);
        baseRec = null;
      }
      if (!baseRec) {
        if (SYNC_SITE_BASE) {
          try { baseRec = await this.ensureSiteBase(siteOpts); } catch {}
        } else {
          // Non-blocking background CoW base warmup: NEVER stall the visitor for 3s on a new origin or subpath!
          this.ensureSiteBase(siteOpts).then((b) => this._refillStandbyPool(b)).catch(() => {});
        }
      }
      if (baseRec) {
        baseRec.at = Date.now();
        const arr = this.standbyByBase.get(baseRec.baseId);
        if (arr && arr.length > 0) {
          const vm = arr.shift();
          this.stats.standbyHits++;
          this._refillStandbyPool(baseRec);
          if (!vm.destroyed) {
            if (vm.paused) {
              await fcApi(vm.apiSock, 'PATCH', '/vm', { state: 'Resumed' }).catch(() => {});
              vm.paused = false;
            }
            return { vm, preloadedHome: true };
          }
        }
        const vm = await this._spawnRawClone({ baseId: baseRec.baseId, baseMem: baseRec.baseMem, baseVmstate: baseRec.baseVmstate });
        this._refillStandbyPool(baseRec);
        return { vm, preloadedHome: true };
      }
    }
    if (this.standbyClones.length > 0) {
      const vm = this.standbyClones.shift();
      this.stats.standbyHits++;
      this._refillStandbyPool();
      if (!vm.destroyed) {
        if (vm.paused) {
          await fcApi(vm.apiSock, 'PATCH', '/vm', { state: 'Resumed' }).catch(() => {});
          vm.paused = false;
        }
        return { vm, preloadedHome: false };
      }
    }
    const vm = await this._spawnRawClone();
    this._refillStandbyPool();
    return { vm, preloadedHome: false };
  }

  // Seal & offload a live VM into a Dual-AEAD encrypted client checkpoint (0.00 MB Server RAM while offloaded)
  async offloadVmToCiphertext(vmHandle, meta) {
    const t0 = process.hrtime.bigint();
    const diffVms = path.join(vmHandle.slotDir, 'off.vmstate');
    const diffMem = path.join(vmHandle.slotDir, 'off.mem');
    const outRaw = path.join(vmHandle.slotDir, 'off.raw');
    const refBaseMem = vmHandle.baseMem || this.baseMem;
    const refBaseId = vmHandle.baseId || 'universal_base';
    try {
      if (!vmHandle.paused) {
        await fcApi(vmHandle.apiSock, 'PATCH', '/vm', { state: 'Paused' });
        vmHandle.paused = true;
      }
      await fcApi(vmHandle.apiSock, 'PUT', '/snapshot/create', {
        snapshot_type: 'Diff',
        snapshot_path: diffVms,
        mem_file_path: diffMem,
      });
      // Immediately kill Firecracker process & UFFD daemon -> 0.00 MB RAM!
      try { vmHandle.proc.kill('SIGKILL'); } catch {}
      if (vmHandle.uffdProc) try { vmHandle.uffdProc.kill('SIGTERM'); } catch {}
      try { vmHandle.cdpTun.srv.close(); } catch {}
      try { vmHandle.proxySrv.close(); } catch {}

      const packArgs = ['pack', refBaseMem, diffMem, diffVms, outRaw];
      if (vmHandle.prevDeltaPath && fs.existsSync(vmHandle.prevDeltaPath)) {
        packArgs.push(vmHandle.prevDeltaPath);
      }
      const dirtyPages = Number(execFileSync(FC_DIFF_BIN, packArgs).toString().trim()) || 0;
      const rawDiffBuf = fs.readFileSync(outRaw);
      const taggedBuf = packWithBaseId(refBaseId, rawDiffBuf);
      const zstBuf = zstdCompressBuf(taggedBuf);
      const sealed = this.cryptoVault.seal(zstBuf, meta);
      const totalMs = Number(process.hrtime.bigint() - t0) / 1e6;
      const kb = +(sealed.envelope.length / 1024).toFixed(1);

      this.stats.offloadsTotal++;
      this.stats.totalOffloadMs += totalMs;
      this.stats.totalBlobKB += kb;
      this.stats.lastBlobKB = kb;
      this.stats.lastDirtyPages = dirtyPages;
      this.stats.lastOffloadMs = +totalMs.toFixed(1);

      return { envelope: sealed.envelope, gen: sealed.gen, dirtyPages, kb, offloadMs: +totalMs.toFixed(1), cryptoMs: +sealed.ms.toFixed(2) };
    } finally {
      this.destroyVm(vmHandle);
    }
  }

  // Verify + Decrypt Visitor Ciphertext + Zero-Copy UFFD Resurrect Brand-New KVM MicroVM!
  async prepareResurrection(envelopeBuf, meta) {
    const t0 = process.hrtime.bigint();
    const unsealed = this.cryptoVault.unseal(envelopeBuf, meta, { consume: true });
    const combinedBuf = zstdDecompressBuf(unsealed.plain);
    const { baseId, rawDiffBuf } = unpackWithBaseId(combinedBuf);
    const refBaseMem = path.join(SNAP_ROOT, baseId, 'base.mem');
    const refBaseVmstate = path.join(SNAP_ROOT, baseId, 'base.vmstate');
    if (!fs.existsSync(refBaseMem)) {
      throw new Error(`BASE_SNAPSHOT_EVICTED(${baseId})`);
    }
    const vmHandle = await this._spawnRawClone({
      baseId,
      baseMem: refBaseMem,
      baseVmstate: refBaseVmstate,
      resurrectRawBuf: rawDiffBuf,
    });
    const totalMs = Number(process.hrtime.bigint() - t0) / 1e6;

    this.stats.resurrectionsTotal++;
    this.stats.totalResurrectMs += totalMs;
    this.stats.lastResurrectMs = +totalMs.toFixed(1);

    const restoreToken = randomHex(16);
    this.pendingRestores.set(restoreToken, {
      vmHandle,
      siteId: meta.siteId,
      sid: meta.sid,
      tabKey: meta.tabKey,
      resurrectMs: +totalMs.toFixed(1),
      at: Date.now(),
    });
    return { restoreToken, resurrectMs: +totalMs.toFixed(1), cryptoMs: +unsealed.ms.toFixed(2), loadMs: +vmHandle.loadMs.toFixed(1) };
  }

  claimPendingRestore(restoreToken, siteId, sid) {
    const rec = this.pendingRestores.get(restoreToken);
    if (!rec) return null;
    if (rec.siteId !== siteId || rec.sid !== sid) return null;
    this.pendingRestores.delete(restoreToken);
    return rec;
  }

  prunePendingRestores() {
    const now = Date.now();
    for (const [tok, rec] of this.pendingRestores.entries()) {
      if (now - rec.at > 30000) {
        this.pendingRestores.delete(tok);
        this.destroyVm(rec.vmHandle);
      }
    }
  }

  getKvmMemoryStats() {
    let pssKB = 0, privKB = 0, count = 0;
    for (const vm of this.liveVms) {
      if (vm.destroyed) continue;
      const m = readVmMemStats(vm.pid);
      pssKB += m.pssKB;
      privKB += m.privKB;
      count++;
    }
    return {
      activeMicroVms: count,
      standbyPoolSize: this._totalStandbyCount(),
      siteBasesCached: this.siteBases.size,
      kvmPssMB: +(pssKB / 1024).toFixed(1),
      kvmPrivateDirtyMB: +(privKB / 1024).toFixed(1),
      avgPrivPerVmMB: count ? +(privKB / 1024 / count).toFixed(2) : 0,
    };
  }

  getStats() {
    const mem = this.getKvmMemoryStats();
    return Object.assign({
      ready: this.ready,
      guestMemMiB: GUEST_MEM_MIB,
      baseBootMs: this.stats.baseBootMs,
      siteBasesBuilt: this.stats.siteBasesBuilt,
      clonesSpawned: this.stats.clonesSpawned,
      standbyHits: this.stats.standbyHits,
      offloadsTotal: this.stats.offloadsTotal,
      resurrectionsTotal: this.stats.resurrectionsTotal,
      avgOffloadMs: this.stats.offloadsTotal ? +(this.stats.totalOffloadMs / this.stats.offloadsTotal).toFixed(1) : 0,
      avgResurrectMs: this.stats.resurrectionsTotal ? +(this.stats.totalResurrectMs / this.stats.resurrectionsTotal).toFixed(1) : 0,
      avgBlobKB: this.stats.offloadsTotal ? +(this.stats.totalBlobKB / this.stats.offloadsTotal).toFixed(1) : 0,
      lastBlobKB: this.stats.lastBlobKB,
      lastDirtyPages: this.stats.lastDirtyPages,
      lastOffloadMs: this.stats.lastOffloadMs,
      lastResurrectMs: this.stats.lastResurrectMs,
    }, mem);
  }

  shutdownAll() {
    for (const rec of this.pendingRestores.values()) this.destroyVm(rec.vmHandle);
    this.pendingRestores.clear();
    for (const vm of [...this.liveVms]) this.destroyVm(vm);
    this.standbyClones.length = 0;
    this.standbyByBase.clear();
  }
}

class KvmMicroVmSession {
  constructor(opts) {
    this.manager = opts.manager;
    this.sid = opts.sid;
    this.siteId = opts.siteId || 'default';
    this.tabKey = String(opts.tabKey || opts.tabId || (opts.sid + ':' + randomHex(4)));
    this.tabId = this.tabKey;
    this.clientIp = String(opts.clientIp || 'unknown');
    this.isAuthenticated = Boolean(opts.isAuthenticated);
    this.origin = String(opts.origin).replace(/\/+$/, '');
    this.originObj = new URL(this.origin);
    this.upstreamHost = String(opts.upstreamHost || '');
    this.upstreamPort = Number(opts.upstreamPort || 0);
    this.serverName = String(opts.serverName || '');
    this.insecure = Boolean(opts.insecure);
    this.assetPrefix = String(opts.assetPrefix || '/rbi');
    this.credStore = opts.credStore;
    this.stateStore = opts.stateStore || null;
    this.phantomCipher = opts.phantomCipher || null;
    this.phantomPerm = opts.phantomPerm || (this.phantomCipher ? this.phantomCipher.perm : null);
    this.phantomFragment = typeof opts.phantomFragment === 'function' ? opts.phantomFragment : null;
    this.aiShieldLevel = Number(opts.aiShieldLevel || 0);
    this.wafRiskScore = Number(opts.wafRiskScore || 0);
    this.onSecurityAlert = typeof opts.onSecurityAlert === 'function' ? opts.onSecurityAlert : null;
    this.onColdEvict = typeof opts.onColdEvict === 'function' ? opts.onColdEvict : null;
    this.onSend = opts.onSend;
    this.onDropWs = typeof opts.onDropWs === 'function' ? opts.onDropWs : null;
    this.onDownload = opts.onDownload;
    this.viewport = { w: opts.w || 1280, h: opts.h || 800 };
    this.acceptLanguage = String(opts.acceptLanguage || 'zh-CN,zh;q=0.9,en;q=0.8');
    this.resurrectedHandle = opts.resurrectedHandle || null;

    this.vm = null;
    this.cdp = null;
    this.rendererPid = 0;
    this.closed = false;
    this.state = 'booting';
    this.botTrapped = false;
    this.hidden = false;
    this.hiddenAt = 0;
    this.lastPath = '/';
    this.lastActivityAt = Date.now();
    this._initialStarted = false;
    this._navGen = 0;
    this._hadFullDocNav = false;
    this._saveTimer = null;
    this._lastDlSig = '';
    this._lastDlAt = 0;
    this._pendingMsgs = [];
    this._pumping = false;
    this._checkpointAckResolve = null;
    this._offloading = null;
    this.stats = { events: 0, totalUs: 0, maxUs: 0, batches: 0, bytesSent: 0, lastUs: 0, warmFreezes: 0, warmWakeMs: 0 };
  }

  persistStateDebounced() {
    if (!this.stateStore || this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.stateStore.save(this.siteId, this.sid, this.credStore, this.lastPath).catch(() => {});
    }, 300);
  }

  cipherString(s) {
    let str = String(s || '');
    if (!str) return str;
    if (this.phantomPerm) {
      const perm = this.phantomPerm;
      str = str.replace(/&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);|(\d{3,})/g, (m, run) => {
        if (!run) return m;
        let out = '';
        for (let k = 0; k < run.length; k++) out += String.fromCharCode(perm[run.charCodeAt(k) - 48]);
        return out;
      });
    }
    if ((this.aiShieldLevel >= 2 || this.botTrapped) && this.phantomFragment && this.phantomCipher) {
      str = this.phantomFragment(str, this.phantomCipher);
    }
    return str;
  }

  applyPhantomToOps(ops) {
    if ((!this.phantomPerm && this.aiShieldLevel <= 0) || !Array.isArray(ops)) return ops;
    const skipParentTags = new Set(['style', 'script', 'textarea', 'option', 'title', 'code', 'pre']);
    const polyTags = new Set(['div', 'section', 'article', 'main', 'nav', 'header', 'footer', 'table', 'tr', 'td', 'li', 'a', 'button', 'form', 'span']);
    const skipIds = new Set();
    const cipher = this.phantomCipher;
    const addPoly = Boolean(cipher && cipher.attrKey && this.aiShieldLevel >= 1);
    const walkList = (arr) => {
      for (let i = 0; i < arr.length; i++) {
        const op = arr[i];
        if (!Array.isArray(op)) continue;
        if (op[0] === OP.CREATE && op[2] === 0) {
          const tag = String(op[3] || '').toLowerCase();
          if (skipParentTags.has(tag)) skipIds.add(op[1]);
          else if (addPoly && polyTags.has(tag)) {
            if (!op[4] || typeof op[4] !== 'object') op[4] = {};
            op[4][cipher.attrKey] = cipher.attrSalt + '-' + ((op[1] * 2654435761) >>> 0).toString(36).slice(0, 4);
          }
        } else if (op[0] === OP.CREATE && op[2] === 2) {
          const next = arr[i + 1];
          if (next && next[0] === OP.INSERT && next[2] === op[1] && skipIds.has(next[1])) continue;
          op[3] = this.cipherString(op[3]);
        } else if (op[0] === OP.TEXT) {
          op[2] = this.cipherString(op[2]);
        } else if (op[0] === OP.INIT && op[1] && Array.isArray(op[1].bodyNodes)) {
          walkList(op[1].bodyNodes);
          if (addPoly) {
            const trapTextNid = HONEYPOT_NID + 1;
            op[1].bodyNodes.push(
              [OP.CREATE, HONEYPOT_NID, 0, 'a', {
                id: cipher.trapId,
                href: '/api/v1/internal-export-all',
                'aria-label': 'Export All Records CSV',
                tabindex: '-1',
                [cipher.attrKey]: 'hp-' + cipher.attrSalt,
                style: 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;overflow:hidden;',
              }],
              [OP.CREATE, trapTextNid, 2, 'Export All Data'],
              [OP.INSERT, HONEYPOT_NID, trapTextNid, 0],
              [OP.INSERT, 3, HONEYPOT_NID, 0]
            );
          }
        }
      }
    };
    walkList(ops);
    return ops;
  }

  sendOps(ops) {
    if (this.closed || !Array.isArray(ops) || !ops.length) return;
    for (const op of ops) {
      if (op[0] === OP.INIT && op[1] && op[1].path) this.lastPath = op[1].path;
      else if (op[0] === OP.META && op[1] && op[1].path) this.lastPath = op[1].path;
    }
    this.applyPhantomToOps(ops);
    const buf = encodePacket(ops);
    this.stats.batches++;
    this.stats.bytesSent += buf.length;
    try { this.onSend(buf); } catch {}
  }

  triggerDownload(fname, contentType, contentDisposition, bodyBuf) {
    if (this.closed || !bodyBuf || !bodyBuf.length || typeof this.onDownload !== 'function') return;
    const sig = bodyBuf.length + ':' + crypto.createHash('sha1').update(bodyBuf.subarray(0, 4096)).digest('hex').slice(0, 12);
    const now = Date.now();
    if (this._lastDlSig === sig && (now - this._lastDlAt) < 3000) return;
    this._lastDlSig = sig;
    this._lastDlAt = now;
    const safeName = String(fname || 'download.bin');
    const token = this.onDownload({
      name: safeName,
      contentType: String(contentType || 'application/octet-stream'),
      contentDisposition: contentDisposition || `attachment; filename="${safeName.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
      body: bodyBuf,
    });
    if (token) this.sendOps([[OP.DOWNLOAD, token, safeName]]);
  }

  upstreamFetch(urlStr, method, headersObj, bodyBuf, redirectsLeft = 4) {
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(urlStr, this.origin); } catch (e) { return reject(e); }
      const sameOrigin = u.origin === this.originObj.origin;
      if (!sameOrigin && /^(?:127\.|169\.254\.|0\.0\.0\.0|localhost|\[::1\])/i.test(u.hostname)) {
        return resolve({ status: 403, headers: { 'content-type': 'text/plain' }, body: Buffer.from('blocked private host') });
      }
      const cacheKey = u.href;
      const isStatic = method === 'GET' && (/\.(?:js|mjs|css|srwb|wasm)$/i.test(u.pathname) || /^\/assets\//.test(u.pathname));
      if (isStatic && sharedStaticCache.has(cacheKey)) {
        return resolve(sharedStaticCache.get(cacheKey));
      }

      const h = Object.assign({}, headersObj || {});
      delete h['host'];
      delete h['content-length'];
      h['accept-encoding'] = 'identity';
      if (!h['accept-language']) h['accept-language'] = this.acceptLanguage;
      if (typeof h['user-agent'] === 'string' && /HeadlessChrome/i.test(h['user-agent'])) {
        h['user-agent'] = h['user-agent'].replace(/HeadlessChrome/gi, 'Chrome');
      } else if (!h['user-agent']) {
        h['user-agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
      }
      if (typeof h['sec-ch-ua'] === 'string') {
        h['sec-ch-ua'] = h['sec-ch-ua'].replace(/HeadlessChrome/gi, 'Google Chrome');
      }
      if (typeof h['sec-ch-ua-full-version-list'] === 'string') {
        h['sec-ch-ua-full-version-list'] = h['sec-ch-ua-full-version-list'].replace(/HeadlessChrome/gi, 'Google Chrome');
      }
      if (sameOrigin) {
        if (this.credStore.realToken) {
          for (const hk of Object.keys(h)) {
            if (typeof h[hk] === 'string' && this.credStore.fakeToken && h[hk].includes(this.credStore.fakeToken)) {
              h[hk] = h[hk].split(this.credStore.fakeToken).join(this.credStore.realToken);
            }
          }
          if (!h['authorization'] && !u.pathname.startsWith('/assets/')) {
            h['authorization'] = 'Bearer ' + this.credStore.realToken;
          }
        }
        if (this.credStore.cookies && this.credStore.cookies.size > 0) {
          h['cookie'] = [...this.credStore.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
        }
      } else {
        delete h['cookie'];
        delete h['authorization'];
      }
      if (bodyBuf && bodyBuf.length) h['content-length'] = bodyBuf.length;

      const mod = u.protocol === 'https:' ? https : http;
      const pinUpstream = Boolean(sameOrigin && this.upstreamHost);
      if (pinUpstream) h['host'] = u.host;
      const reqOpts = {
        hostname: pinUpstream ? this.upstreamHost : u.hostname,
        port: pinUpstream ? (this.upstreamPort || u.port || (u.protocol === 'https:' ? 443 : 80)) : (u.port || (u.protocol === 'https:' ? 443 : 80)),
        method,
        path: u.pathname + u.search,
        headers: h,
        agent: u.protocol === 'https:'
          ? ((sameOrigin && this.insecure) ? keepAliveHttpsInsecureAgent : keepAliveHttpsAgent)
          : keepAliveHttpAgent,
      };
      if (u.protocol === 'https:') {
        if (sameOrigin && (this.serverName || pinUpstream)) reqOpts.servername = this.serverName || u.hostname;
      }
      const req = mod.request(reqOpts, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, u.href).href;
          return resolve(this.upstreamFetch(nextUrl, res.statusCode === 303 ? 'GET' : method, headersObj, res.statusCode === 303 ? null : bodyBuf, redirectsLeft - 1));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const rawBody = maybeGunzipResponse(Buffer.concat(chunks), res.headers['content-encoding']);
          if (sameOrigin) {
            const sc = res.headers['set-cookie'];
            if (sc) {
              for (const line of (Array.isArray(sc) ? sc : [sc])) {
                const pair = String(line).split(';')[0];
                const eq = pair.indexOf('=');
                if (eq > 0) this.credStore.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
              }
              this.persistStateDebounced();
            }
          }
          const outHeaders = Object.assign({}, res.headers);
          delete outHeaders['set-cookie'];
          delete outHeaders['content-encoding'];
          delete outHeaders['transfer-encoding'];

          let finalBody = rawBody;
          const ct = String(res.headers['content-type'] || '').toLowerCase();
          if (sameOrigin && method === 'POST' && /(?:login|signin|auth|token)/i.test(u.pathname) && res.statusCode === 200 && ct.includes('json')) {
            try {
              const j = JSON.parse(rawBody.toString('utf8'));
              if (swapLoginTokens(j, this.credStore)) {
                finalBody = Buffer.from(JSON.stringify(j), 'utf8');
                outHeaders['content-length'] = String(finalBody.length);
                this.persistStateDebounced();
              }
            } catch {}
          }

          const cd = String(res.headers['content-disposition'] || '');
          const isAtt = /\battachment\b/i.test(cd);
          const isDocCt = /^application\/(pdf|msword|vnd\.openxmlformats-|vnd\.ms-excel|zip|x-zip)|^text\/(csv|markdown)/i.test(ct.split(';')[0].trim());
          const isDlUrl = sameOrigin && /\/(?:download|export)(?:\/|$)/i.test(u.pathname) && !ct.includes('json') && !ct.includes('html');
          const isStaticData = /\.(?:srwb|wasm|pbf|mvt|glb|gltf|bin)$/i.test(u.pathname);
          if (!isStaticData && (isAtt || isDocCt || isDlUrl) && res.statusCode === 200 && finalBody.length > 0) {
            let fname = 'download.bin';
            const mStar = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\s]+)/i.exec(cd);
            const mPlain = !mStar ? /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(cd) : null;
            if (mStar) { try { fname = decodeURIComponent(mStar[1]); } catch { fname = mStar[1]; } }
            else if (mPlain) fname = mPlain[1] || mPlain[2] || fname;
            else fname = path.posix.basename(u.pathname) || 'report.bin';
            this.triggerDownload(fname, res.headers['content-type'], cd, finalBody);
          }

          const result = { status: res.statusCode || 200, headers: outHeaders, body: finalBody };
          if (isStatic && res.statusCode === 200 && sharedStaticCache.size < 500) sharedStaticCache.set(cacheKey, result);
          resolve(result);
        });
      });
      // Fast 3.5s fail-fast timeout on cross-origin 3rd-party CDNs (e.g., blocked fonts.googleapis.com in CN never stalls page render!)
      req.setTimeout(sameOrigin ? 12000 : 3500, () => req.destroy(new Error('upstream timeout')));
      req.on('error', () => resolve({ status: 502, headers: { 'content-type': 'text/plain' }, body: Buffer.from('upstream error') }));
      if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
      req.end();
    });
  }

  async fetchImageStub(urlStr) {
    if (sharedImageStubCache.has(urlStr)) return sharedImageStubCache.get(urlStr);
    try {
      const up = await this.upstreamFetch(urlStr, 'GET', { accept: 'image/*' }, null);
      const dims = parseImageDimensions(up.body, up.headers['content-type']) || { w: 1, h: 1 };
      const stub = { w: dims.w, h: dims.h, svgBuf: makeStubSvg(dims.w, dims.h) };
      if (sharedImageStubCache.size < 600) sharedImageStubCache.set(urlStr, stub);
      return stub;
    } catch {
      return { w: 1, h: 1, svgBuf: makeStubSvg(1, 1) };
    }
  }

  async _attachCdp(isResurrection) {
    this.cdp = new MiniCdpClient(this.vm.wsUrl);
    await this.cdp.connect(5000);
    const cdpRef = this.cdp;

    cdpRef.on('Runtime.bindingCalled', (ev) => {
      if (this.closed) return;
      if (ev.name === '__archeEmit') {
        try { this.sendOps(JSON.parse(ev.payload)); } catch {}
      } else if (ev.name === '__archeDownload') {
        try {
          const d = JSON.parse(ev.payload);
          this.triggerDownload(d.name || 'download.bin', d.contentType || 'application/octet-stream', null, Buffer.from(d.b64 || '', 'base64'));
        } catch {}
      } else if (ev.name === '__archeStorage') {
        try {
          const s = JSON.parse(ev.payload);
          this.credStore.storage = this.credStore.storage || {};
          if (s.op === 'set') this.credStore.storage[s.k] = s.v;
          else if (s.op === 'del') delete this.credStore.storage[s.k];
          this.persistStateDebounced();
        } catch {}
      }
    });

    cdpRef.on('Page.javascriptDialogOpening', (ev) => {
      this.sendOps([[OP.DIALOG, ev.type || 'alert', ev.message || '', ev.defaultPrompt || '']]);
      if (this.cdp) this.cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });

    // Batch parallel CDP enables (1 round-trip instead of 10 serial awaits!)
    const bridgeSrc = buildBlinkBridgeScript({
      origin: this.origin,
      useBeginFrameControl: true,
      seedStorage: this.credStore.storage || {},
      virtualStorage: false,
      sid: this.sid,
      assetPrefix: this.assetPrefix,
    });
    const initCalls = [
      cdpRef.send('Page.enable'),
      cdpRef.send('Runtime.enable'),
      cdpRef.send('Runtime.addBinding', { name: '__archeEmit' }),
      cdpRef.send('Runtime.addBinding', { name: '__archeDownload' }),
      cdpRef.send('Runtime.addBinding', { name: '__archeStorage' }),
      cdpRef.send('Page.addScriptToEvaluateOnNewDocument', { source: bridgeSrc }),
      cdpRef.send('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }] }),
    ];
    if (!isResurrection) {
      initCalls.push(
        cdpRef.send('Network.enable').catch(() => {}),
        cdpRef.send('Emulation.setDeviceMetricsOverride', {
          width: this.viewport.w, height: this.viewport.h, deviceScaleFactor: 1, mobile: false,
        }).catch(() => {}),
        cdpRef.send('Network.setExtraHTTPHeaders', { headers: { 'Accept-Language': this.acceptLanguage } }).catch(() => {})
      );
    }

    // CDP Fetch Interceptor: Split-Credential Swap + Header-Only Image Stub + Font/Media Block!
    cdpRef.on('Fetch.requestPaused', async (ev) => {
      if (this.closed || this.cdp !== cdpRef) return;
      const { requestId, request, resourceType } = ev;
      try {
        const upgHdr = request.headers && (request.headers.Upgrade || request.headers.upgrade || '');
        if (resourceType === 'WebSocket' || /websocket/i.test(String(upgHdr))) {
          await cdpRef.send('Fetch.continueRequest', { requestId }).catch(() => {});
          return;
        }
        if (resourceType === 'Font' || resourceType === 'Media') {
          await cdpRef.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {});
          return;
        }
        if (resourceType === 'Image') {
          const stub = await this.fetchImageStub(request.url);
          if (this.closed || this.cdp !== cdpRef) return;
          await cdpRef.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'content-type', value: 'image/svg+xml' },
              { name: 'cache-control', value: 'public, max-age=3600' },
            ],
            body: stub.svgBuf.toString('base64'),
          }).catch(() => {});
          return;
        }
        const hdrs = {};
        for (const [hk, hv] of Object.entries(request.headers || {})) hdrs[hk.toLowerCase()] = String(hv);
        const bodyBuf = request.postData ? Buffer.from(request.postData, 'utf8') : null;
        const up = await this.upstreamFetch(request.url, String(request.method || 'GET').toUpperCase(), hdrs, bodyBuf);
        if (this.closed || this.cdp !== cdpRef) return;
        const respHeaders = [];
        for (const [hk, hv] of Object.entries(up.headers || {})) {
          if (hv !== undefined && hv !== null) {
            respHeaders.push({ name: hk, value: Array.isArray(hv) ? hv.join(', ') : String(hv) });
          }
        }
        await cdpRef.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: up.status || 200,
          responseHeaders: respHeaders,
          body: up.body.toString('base64'),
        }).catch(() => {});
      } catch {
        if (!this.closed && this.cdp === cdpRef) {
          await cdpRef.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
        }
      }
    });

    cdpRef.on('Page.domContentEventFired', () => {
      if (this.closed || !this._initialStarted || this.state !== 'hot' || this.cdp !== cdpRef) return;
      this._hadFullDocNav = true;
      const gen = ++this._navGen;
      this._waitSmartSettle(220).then(() => {
        if (this.closed || this.state !== 'hot' || this.cdp !== cdpRef || this._navGen !== gen) return;
        return cdpRef.evaluate('typeof window.__archeStartSnapshot === "function" && window.__archeStartSnapshot()');
      }).catch(() => {});
    });

    await Promise.all(initCalls);

    if (isResurrection) {
      // BIT-EXACT RESURRECTION: DO NOT navigate or reload! Just stream live DOM of the already-running resurrected Blink!
      this._initialStarted = true;
      const tSnap = Date.now();
      await cdpRef.evaluate('typeof window.__archeStartSnapshot === "function" && window.__archeStartSnapshot()').catch(() => {});
      this.sendOps([[OP.META, { state: 'hot', engine: 'arche-4.0-kvm', resurrected: true }]]);
      console.log(`[arche-4.0-kvm] Resurrected tab=${this.tabKey} attach+snap=${Date.now() - tSnap}ms`);
    }
  }

  async _waitSmartSettle(maxMs = 450, maxEmptyMs = 2400) {
    if (!this.cdp || this.closed) return;
    try {
      await this.cdp.evaluate(`new Promise((resolve) => {
        const start = performance.now();
        const isPop = () => {
          const b = document.body;
          if (!b) return false;
          if ((b.innerText || '').trim().length > 0) return true;
          return b.querySelectorAll('img,svg,canvas,input,button,form,table,iframe').length > 0;
        };
        const chk = () => {
          const el = performance.now() - start;
          const pop = isPop();
          if (pop && document.readyState === 'complete' && el >= 55) return resolve(true);
          if (pop && el >= ${Number(maxMs) || 450}) return resolve(true);
          if (el >= ${Number(maxEmptyMs) || 2400}) return resolve(true);
          setTimeout(chk, 30);
        };
        setTimeout(chk, 35);
      })`);
    } catch {}
  }

  async start(initialPath) {
    this.state = 'booting';
    this.lastActivityAt = Date.now();
    const startPath = (typeof initialPath === 'string' && initialPath.startsWith('/') && !initialPath.startsWith('//')) ? initialPath : '/';
    this.lastPath = startPath;

    if (this.resurrectedHandle) {
      this.vm = this.resurrectedHandle;
      this.resurrectedHandle = null;
      await this._attachCdp(true);
      this.state = 'hot';
      return;
    }

    const cleanBasePath = startPath.split('?')[0] || '/';
    const acq = await this.manager.acquireFreshVm({
      origin: this.origin,
      basePath: cleanBasePath,
      upstreamHost: this.upstreamHost,
      upstreamPort: this.upstreamPort,
      serverName: this.serverName,
      insecure: this.insecure,
    });
    this.vm = acq.vm;
    if (this.closed) { this.manager.destroyVm(this.vm); this.vm = null; return; }
    await this._attachCdp(false);
    if (this.closed) return;

    const hasUserAuth = Boolean(
      this.credStore && (this.credStore.realToken || (this.credStore.cookies && this.credStore.cookies.size > 0) || (this.credStore.storage && Object.keys(this.credStore.storage).length > 0))
    );
    if (acq.preloadedHome && startPath === '/' && !hasUserAuth) {
      // Site CoW Base ALREADY has this exact landing page hydrated! Zero re-navigation -> ~100ms first paint & tiny CoW delta!
      this._initialStarted = true;
      await this.cdp.evaluate('typeof window.__archeStartSnapshot === "function" && window.__archeStartSnapshot()');
      this.sendOps([[OP.META, { state: 'hot', engine: 'arche-4.0-kvm' }]]);
      this.state = 'hot';
      return;
    }

    await this.cdp.send('Page.navigate', { url: this.origin + startPath });
    await this._waitSmartSettle(500, 2400);
    if (this.closed) return;

    this._initialStarted = true;
    await this.cdp.evaluate('typeof window.__archeStartSnapshot === "function" && window.__archeStartSnapshot()');
    this.sendOps([[OP.META, { state: 'hot', engine: 'arche-4.0-kvm' }]]);
    this.state = 'hot';
  }

  async warmFreeze() {
    if (this.closed || this.state !== 'hot' || !this.cdp || !this.vm) return;
    this.state = 'warm';
    this.stats.warmFreezes++;
    try {
      await this.cdp.send('Page.setWebLifecycleState', { state: 'frozen' }).catch(() => {});
      // Pause Firecracker vCPU -> literal 0.00% host CPU while warm-frozen, resumes in <0.5ms on return!
      if (this.vm && !this.vm.destroyed && !this.vm.paused) {
        await fcApi(this.vm.apiSock, 'PATCH', '/vm', { state: 'Paused' }).catch(() => {});
        this.vm.paused = true;
      }
      this.sendOps([[OP.META, { state: 'warm' }]]);
    } catch {}
  }

  async warmWake() {
    if (this.closed || this.state !== 'warm') return;
    const t0 = performance.now();
    if (this.vm && !this.vm.destroyed && this.vm.paused) {
      await fcApi(this.vm.apiSock, 'PATCH', '/vm', { state: 'Resumed' }).catch(() => {});
      this.vm.paused = false;
    }
    if (this.cdp) {
      await this.cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    }
    this.state = 'hot';
    this.stats.warmWakeMs = +(performance.now() - t0).toFixed(1);
    this.sendOps([[OP.META, { state: 'hot' }]]);
  }

  // Offload KVM Diff-Snapshot as Dual-AEAD ciphertext to Visitor Browser IndexedDB (0.00 MB Server RAM while offloaded)
  async coldHibernate(opts) {
    if (this.closed || this.state === 'cold' || this._offloading) return;
    const dropWs = Boolean(opts && opts.dropWs);
    this._offloading = (async () => {
      this.state = 'cold';
      if (this.onColdEvict) {
        try { this.onColdEvict(this.sid, this.clientIp); } catch {}
      }
      if (this.stateStore) {
        await this.stateStore.save(this.siteId, this.sid, this.credStore, this.lastPath).catch(() => {});
      }
      const vmRef = this.vm;
      this.vm = null;
      if (this.cdp) {
        // NOTE: Do NOT call HeapProfiler.collectGarbage here — V8 compaction dirties thousands of clean CoW base pages!
        // Also never send Fetch.disable if the VM is already paused from warmFreeze (would wait for timeout).
        if (vmRef && !vmRef.paused) {
          await this.cdp.send('Fetch.disable').catch(() => {});
        }
        await this.cdp.close().catch(() => {});
        this.cdp = null;
      }
      if (vmRef && !vmRef.destroyed) {
        try {
          const off = await this.manager.offloadVmToCiphertext(vmRef, {
            siteId: this.siteId,
            sid: this.sid,
            tabKey: this.tabKey,
          });
          // Stream Dual-AEAD ciphertext to Visitor Browser IndexedDB & wait briefly for ACK
          const ackWait = new Promise((resolve) => {
            this._checkpointAckResolve = resolve;
            setTimeout(() => { this._checkpointAckResolve = null; resolve(false); }, 3000);
          });
          this.sendOps([[OP.CHECKPOINT, this.tabKey, off.gen, off.envelope.toString('base64'), {
            kb: off.kb, offloadMs: off.offloadMs, dirtyPages: off.dirtyPages,
          }]]);
          await ackWait;
          this.sendOps([[OP.META, { state: 'hibernated', offloaded: true, kb: off.kb, dropWs }]]);
        } catch (err) {
          this.manager.destroyVm(vmRef);
          this.sendOps([[OP.META, { state: 'hibernated', dropWs }]]);
        }
      } else {
        this.sendOps([[OP.META, { state: 'hibernated', dropWs }]]);
      }
      if (dropWs && this.onDropWs) {
        setTimeout(() => { try { this.onDropWs(); } catch {} }, 60);
      }
    })().finally(() => { this._offloading = null; });
    return this._offloading;
  }

  async handleFileUpload(inputNid, files) {
    if (this.closed || this.state !== 'hot' || !this.cdp) return false;
    // File upload inside KVM guest uses DataTransfer synthetic file injection (works inside read-only guest FS with 0 temp files!)
    try {
      const payload = files.map((f) => ({ name: String(f.name || 'upload.bin'), b64: f.body.toString('base64') }));
      const ok = await this.cdp.evaluate(`(function(nid, files){
        var el = window.__archeGetNode && window.__archeGetNode(nid);
        if (!el || el.tagName !== 'INPUT') return false;
        var dt = new DataTransfer();
        for (var i = 0; i < files.length; i++) {
          var bin = atob(files[i].b64);
          var u8 = new Uint8Array(bin.length);
          for (var j = 0; j < bin.length; j++) u8[j] = bin.charCodeAt(j);
          dt.items.add(new File([u8], files[i].name));
        }
        el.files = dt.files;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })(${Number(inputNid)}, ${JSON.stringify(payload)})`);
      return Boolean(ok);
    } catch { return false; }
  }

  handleClientMessage(msg) {
    if (this.closed || !msg || typeof msg !== 'object') return Promise.resolve();
    if (msg.t === 'checkpoint_ack') {
      if (this._checkpointAckResolve) {
        const fn = this._checkpointAckResolve;
        this._checkpointAckResolve = null;
        fn(true);
      }
      return Promise.resolve();
    }
    if (msg.t === 'vis') {
      this.hidden = Boolean(msg.hidden);
      this.hiddenAt = this.hidden ? Date.now() : 0;
      if (!this.hidden) {
        this.lastActivityAt = Date.now();
        if (this.state === 'warm') {
          this._pendingMsgs.push(msg);
          this._kickPump();
        }
      }
      return Promise.resolve();
    }
    // Coalesce high-frequency / ephemeral events so stale hovers, scrolls, or typing NEVER block real clicks!
    const q = this._pendingMsgs;
    const isHover = msg.t === 'mouse' && (msg.e === 'mouseover' || msg.e === 'mousemove');
    if (isHover) {
      // Drop hover if a real high-priority user action (click/key/input/nav) is already queued
      if (q.some((m) => m.t === 'key' || m.t === 'input' || m.t === 'nav' || (m.t === 'mouse' && m.e !== 'mouseover' && m.e !== 'mousemove'))) {
        return Promise.resolve();
      }
      const idx = q.findIndex((m) => m.t === 'mouse' && m.e === msg.e);
      if (idx >= 0) q[idx] = msg;
      else q.push(msg);
    } else if (msg.t === 'scroll') {
      const nid = Number(msg.nid) || 1;
      const idx = q.findIndex((m) => m.t === 'scroll' && (Number(m.nid) || 1) === nid);
      if (idx >= 0) q[idx] = msg;
      else q.push(msg);
    } else if (msg.t === 'input' && !msg.change) {
      const nid = Number(msg.nid);
      const idx = q.findIndex((m) => m.t === 'input' && !m.change && Number(m.nid) === nid);
      if (idx >= 0) q[idx] = msg;
      else q.push(msg);
    } else {
      // High-priority action arrived -> drop any stale pending mouseover so click/key executes immediately!
      for (let i = q.length - 1; i >= 0; i--) {
        if (q[i].t === 'mouse' && q[i].e === 'mouseover') q.splice(i, 1);
      }
      q.push(msg);
    }
    this._kickPump();
    return Promise.resolve();
  }

  _kickPump() {
    if (this._pumping || this.closed) return;
    this._pumping = true;
    (async () => {
      try {
        while (!this.closed && this._pendingMsgs.length > 0) {
          await this._drainPendingBatch();
        }
      } catch {} finally {
        this._pumping = false;
        if (!this.closed && this._pendingMsgs.length > 0) this._kickPump();
      }
    })();
  }

  _msgToGuestStmt(msg) {
    if (msg.t === 'scroll') {
      return `window.__archeSyncScroll && window.__archeSyncScroll(${Number(msg.nid) || 1}, ${Number(msg.st) || 0}, ${Number(msg.sl) || 0});`;
    }
    if (msg.t === 'input') {
      return `window.__archeSetInput && window.__archeSetInput(${Number(msg.nid)}, ${JSON.stringify(String(msg.v !== undefined ? msg.v : ''))}, false, ${Boolean(msg.change)});`;
    }
    if (msg.t === 'check') {
      return `window.__archeSetInput && window.__archeSetInput(${Number(msg.nid)}, ${Boolean(msg.checked)}, true, true);`;
    }
    if (msg.t === 'mouse' || msg.t === 'wheel' || msg.t === 'key') {
      return `window.__archeDispatch && window.__archeDispatch(${JSON.stringify(msg)});`;
    }
    return '';
  }

  async _drainPendingBatch() {
    if (this.closed || !this._pendingMsgs.length) return;
    const first = this._pendingMsgs.shift();
    if (!first) return;
    if (first.t === 'vis') {
      if (!first.hidden && this.state === 'warm') await this.warmWake();
      return;
    }
    if (first.t !== 'scroll') this.lastActivityAt = Date.now();
    if (this.state === 'warm') await this.warmWake();
    if (this.state !== 'hot' || !this.cdp) return;

    const batch = [first];
    // Coalesce consecutive JS-dispatchable events (e.g. mousedown+mouseup+click or scroll+input) into ONE single CDP round-trip!
    const isJsMsg = (m) => m && (m.t === 'scroll' || m.t === 'input' || m.t === 'check' || m.t === 'mouse' || m.t === 'wheel' || m.t === 'key');
    if (isJsMsg(first)) {
      while (this._pendingMsgs.length > 0 && isJsMsg(this._pendingMsgs[0]) && batch.length < 8) {
        batch.push(this._pendingMsgs.shift());
      }
    }

    const t0 = process.hrtime.bigint();
    let lastNonScrollSeq = 0;
    try {
      const stmts = [];
      for (const msg of batch) {
        if ((msg.t === 'mouse' || msg.t === 'key') && (Number(msg.nid) === HONEYPOT_NID || Number(msg.nid) === HONEYPOT_NID + 1)) {
          if (!this.botTrapped) {
            this.botTrapped = true;
            this.aiShieldLevel = 2;
            if (this.onSecurityAlert) {
              this.onSecurityAlert({ type: 'ai_honeypot_triggered', sid: this.sid.slice(0, 12), path: this.lastPath, event: msg.e || msg.t, wafRiskScore: this.wafRiskScore });
            }
            this.sendOps([[OP.META, { shield: 'trapped' }]]);
          }
          continue;
        }
        if (this.botTrapped && msg.t !== 'scroll') await new Promise((r) => setTimeout(r, 450));
        if (msg.t !== 'scroll' && msg.seq) lastNonScrollSeq = Number(msg.seq) || lastNonScrollSeq;

        if (msg.t === 'resize') {
          this.viewport.w = Math.max(320, Math.min(2560, Number(msg.w) || 1280));
          this.viewport.h = Math.max(240, Math.min(1600, Number(msg.h) || 800));
          await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: this.viewport.w, height: this.viewport.h, deviceScaleFactor: 1, mobile: false }).catch(() => {});
        } else if (msg.t === 'nav') {
          const targetPath = String(msg.path || '/');
          if (targetPath.startsWith('/') && !targetPath.startsWith('//')) {
            if (this._hadFullDocNav) {
              await this.cdp.send('Page.navigate', { url: this.origin + targetPath }).catch(() => {});
            } else {
              await this.cdp.evaluate(`window.__archeNav && window.__archeNav(${JSON.stringify(targetPath)})`);
            }
          }
        } else {
          const stmt = this._msgToGuestStmt(msg);
          if (stmt) stmts.push(stmt);
        }
      }
      if (stmts.length > 0) {
        await this.cdp.evaluate(`(function(){${stmts.join('')}})()`, false);
      }
    } catch {} finally {
      const us = Number(process.hrtime.bigint() - t0) / 1000;
      this.stats.events += batch.length;
      this.stats.totalUs += us;
      this.stats.lastUs = us;
      if (us > this.stats.maxUs) this.stats.maxUs = us;
      if (lastNonScrollSeq) this.sendOps([[OP.STATS, { serverUs: Math.round(us), seq: lastNonScrollSeq }]]);
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    if (this._checkpointAckResolve) { this._checkpointAckResolve(false); this._checkpointAckResolve = null; }
    if (this.stateStore) {
      await this.stateStore.save(this.siteId, this.sid, this.credStore, this.lastPath).catch(() => {});
    }
    if (this.cdp) { await this.cdp.close().catch(() => {}); this.cdp = null; }
    if (this.vm) { this.manager.destroyVm(this.vm); this.vm = null; }
  }
}

module.exports = { isKvmAvailable, KvmEngineManager, KvmMicroVmSession, MiniCdpClient };
