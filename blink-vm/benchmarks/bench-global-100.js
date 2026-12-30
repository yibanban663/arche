'use strict';
// Arche 3.4 — Automated Global Top-100 Website Zero-Adaptation Compatibility Benchmark
//   Tests 100 real global & Chinese websites across 8 categories through ONE live Arche 3.4
//   multi-site instance (exercising the exact Xuying X-RBI-Site / X-RBI-Origin contract),
//   separating direct network/GFW reachability from true Arche 3.4 isolation compatibility.
//
// Usage:
//   node blink-vm/benchmarks/bench-global-100.js [--concurrency=4] [--timeout=14000] [--out=global-100-results.json]

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

let puppeteer;
try { puppeteer = require('puppeteer'); } catch { puppeteer = require('puppeteer-core'); }

const SITES = [
  // 1. 搜索与综合门户 (14)
  { cat: '搜索与门户', name: '必应中国', url: 'https://cn.bing.com' },
  { cat: '搜索与门户', name: '百度', url: 'https://www.baidu.com' },
  { cat: '搜索与门户', name: '搜狗', url: 'https://www.sogou.com' },
  { cat: '搜索与门户', name: '360搜索', url: 'https://www.so.com' },
  { cat: '搜索与门户', name: '网易', url: 'https://www.163.com' },
  { cat: '搜索与门户', name: '搜狐', url: 'https://www.sohu.com' },
  { cat: '搜索与门户', name: '新浪', url: 'https://www.sina.com.cn' },
  { cat: '搜索与门户', name: '腾讯网', url: 'https://www.qq.com' },
  { cat: '搜索与门户', name: '凤凰网', url: 'https://www.ifeng.com' },
  { cat: '搜索与门户', name: 'MSN', url: 'https://www.msn.cn' },
  { cat: '搜索与门户', name: 'Yahoo', url: 'https://www.yahoo.com' },
  { cat: '搜索与门户', name: 'DuckDuckGo', url: 'https://duckduckgo.com' },
  { cat: '搜索与门户', name: '百度百科', url: 'https://baike.baidu.com' },
  { cat: '搜索与门户', name: '豆瓣', url: 'https://www.douban.com' },

  // 2. 开发者与技术社区 (18)
  { cat: '开发与技术社区', name: 'GitHub', url: 'https://github.com' },
  { cat: '开发与技术社区', name: 'Gitee', url: 'https://gitee.com' },
  { cat: '开发与技术社区', name: 'MDN', url: 'https://developer.mozilla.org' },
  { cat: '开发与技术社区', name: 'StackOverflow', url: 'https://stackoverflow.com' },
  { cat: '开发与技术社区', name: 'Hacker News', url: 'https://news.ycombinator.com' },
  { cat: '开发与技术社区', name: 'Lobsters', url: 'https://lobste.rs' },
  { cat: '开发与技术社区', name: 'npm', url: 'https://www.npmjs.com' },
  { cat: '开发与技术社区', name: 'PyPI', url: 'https://pypi.org' },
  { cat: '开发与技术社区', name: 'Go.dev', url: 'https://go.dev' },
  { cat: '开发与技术社区', name: 'Rust-lang', url: 'https://www.rust-lang.org' },
  { cat: '开发与技术社区', name: 'Docker', url: 'https://www.docker.com' },
  { cat: '开发与技术社区', name: 'Kubernetes', url: 'https://kubernetes.io' },
  { cat: '开发与技术社区', name: '博客园', url: 'https://www.cnblogs.com' },
  { cat: '开发与技术社区', name: '菜鸟教程', url: 'https://www.runoob.com' },
  { cat: '开发与技术社区', name: '开源中国', url: 'https://www.oschina.net' },
  { cat: '开发与技术社区', name: '稀土掘金', url: 'https://juejin.cn' },
  { cat: '开发与技术社区', name: 'SegmentFault', url: 'https://segmentfault.com' },
  { cat: '开发与技术社区', name: 'CSDN', url: 'https://www.csdn.net' },

  // 3. 开源框架与文档 (14)
  { cat: '框架与文档', name: 'Node.js', url: 'https://nodejs.org' },
  { cat: '框架与文档', name: 'Python', url: 'https://www.python.org' },
  { cat: '框架与文档', name: 'Vue.js', url: 'https://vuejs.org' },
  { cat: '框架与文档', name: 'React', url: 'https://react.dev' },
  { cat: '框架与文档', name: 'TypeScript', url: 'https://www.typescriptlang.org' },
  { cat: '框架与文档', name: 'Vite', url: 'https://vite.dev' },
  { cat: '框架与文档', name: 'Tailwind CSS', url: 'https://tailwindcss.com' },
  { cat: '框架与文档', name: 'Nginx', url: 'https://nginx.org' },
  { cat: '框架与文档', name: 'Redis', url: 'https://redis.io' },
  { cat: '框架与文档', name: 'PostgreSQL', url: 'https://www.postgresql.org' },
  { cat: '框架与文档', name: 'Linux Kernel', url: 'https://www.kernel.org' },
  { cat: '框架与文档', name: 'Apache', url: 'https://www.apache.org' },
  { cat: '框架与文档', name: 'Chromium', url: 'https://www.chromium.org' },
  { cat: '框架与文档', name: 'W3C', url: 'https://www.w3.org' },

  // 4. 政务、高校与公共机构 (14)
  { cat: '政务与高校', name: '中国政府网', url: 'https://www.gov.cn' },
  { cat: '政务与高校', name: '12306', url: 'https://www.12306.cn' },
  { cat: '政务与高校', name: '清华大学', url: 'https://www.tsinghua.edu.cn' },
  { cat: '政务与高校', name: '北京大学', url: 'https://www.pku.edu.cn' },
  { cat: '政务与高校', name: '上海交大', url: 'https://www.sjtu.edu.cn' },
  { cat: '政务与高校', name: '浙江大学', url: 'https://www.zju.edu.cn' },
  { cat: '政务与高校', name: '复旦大学', url: 'https://www.fudan.edu.cn' },
  { cat: '政务与高校', name: '中国科大', url: 'https://www.ustc.edu.cn' },
  { cat: '政务与高校', name: 'MIT', url: 'https://www.mit.edu' },
  { cat: '政务与高校', name: 'Stanford', url: 'https://www.stanford.edu' },
  { cat: '政务与高校', name: 'Harvard', url: 'https://www.harvard.edu' },
  { cat: '政务与高校', name: 'Oxford', url: 'https://www.ox.ac.uk' },
  { cat: '政务与高校', name: 'NASA', url: 'https://www.nasa.gov' },
  { cat: '政务与高校', name: 'WHO', url: 'https://www.who.int' },

  // 5. 百科、学术与标准 (8)
  { cat: '百科与学术', name: 'Wikipedia EN', url: 'https://en.wikipedia.org' },
  { cat: '百科与学术', name: 'arXiv', url: 'https://arxiv.org' },
  { cat: '百科与学术', name: 'IETF', url: 'https://www.ietf.org' },
  { cat: '百科与学术', name: 'RFC Editor', url: 'https://www.rfc-editor.org' },
  { cat: '百科与学术', name: 'IANA', url: 'https://www.iana.org' },
  { cat: '百科与学术', name: 'CVE.org', url: 'https://www.cve.org' },
  { cat: '百科与学术', name: 'OWASP', url: 'https://owasp.org' },
  { cat: '百科与学术', name: 'NIST', url: 'https://www.nist.gov' },

  // 6. 资讯与媒体 (10)
  { cat: '资讯与媒体', name: '新华网', url: 'http://www.news.cn' },
  { cat: '资讯与媒体', name: '人民网', url: 'http://www.people.com.cn' },
  { cat: '资讯与媒体', name: '澎湃新闻', url: 'https://www.thepaper.cn' },
  { cat: '资讯与媒体', name: '36氪', url: 'https://36kr.com' },
  { cat: '资讯与媒体', name: 'IT之家', url: 'https://www.ithome.com' },
  { cat: '资讯与媒体', name: '少数派', url: 'https://sspai.com' },
  { cat: '资讯与媒体', name: 'InfoQ中国', url: 'https://www.infoq.cn' },
  { cat: '资讯与媒体', name: 'The Guardian', url: 'https://www.theguardian.com' },
  { cat: '资讯与媒体', name: 'NPR', url: 'https://www.npr.org' },
  { cat: '资讯与媒体', name: 'Ars Technica', url: 'https://arstechnica.com' },

  // 7. 云服务、SaaS 与工具官网 (12)
  { cat: '云与SaaS官网', name: '阿里云', url: 'https://www.aliyun.com' },
  { cat: '云与SaaS官网', name: '腾讯云', url: 'https://cloud.tencent.com' },
  { cat: '云与SaaS官网', name: '华为云', url: 'https://www.huaweicloud.com' },
  { cat: '云与SaaS官网', name: '百度智能云', url: 'https://cloud.baidu.com' },
  { cat: '云与SaaS官网', name: 'Cloudflare', url: 'https://www.cloudflare.com' },
  { cat: '云与SaaS官网', name: 'Vercel', url: 'https://vercel.com' },
  { cat: '云与SaaS官网', name: 'Stripe', url: 'https://stripe.com' },
  { cat: '云与SaaS官网', name: 'Linear', url: 'https://linear.app' },
  { cat: '云与SaaS官网', name: 'GitLab', url: 'https://about.gitlab.com' },
  { cat: '云与SaaS官网', name: 'JetBrains', url: 'https://www.jetbrains.com' },
  { cat: '云与SaaS官网', name: 'Mozilla', url: 'https://www.mozilla.org' },
  { cat: '云与SaaS官网', name: 'Apple中国', url: 'https://www.apple.com.cn' },

  // 8. 电商、视频、图表与互动站点 (10)
  { cat: '电商与互动', name: 'Bilibili', url: 'https://www.bilibili.com' },
  { cat: '电商与互动', name: '京东', url: 'https://www.jd.com' },
  { cat: '电商与互动', name: '携程', url: 'https://www.ctrip.com' },
  { cat: '电商与互动', name: '小米官网', url: 'https://www.mi.com' },
  { cat: '电商与互动', name: '华为官网', url: 'https://www.huawei.com' },
  { cat: '电商与互动', name: 'Apache ECharts', url: 'https://echarts.apache.org' },
  { cat: '电商与互动', name: 'Chart.js', url: 'https://www.chartjs.org' },
  { cat: '电商与互动', name: 'Example.com', url: 'https://example.com' },
  { cat: '电商与互动', name: 'HTTPBin', url: 'https://httpbin.org' },
  { cat: '电商与互动', name: 'BooksToScrape', url: 'https://books.toscrape.com' },
];

function parseArg(name, def) {
  const pref = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : def;
}

const CONCURRENCY = Math.max(1, Math.min(8, Number(parseArg('concurrency', '4'))));
const SITE_TIMEOUT_MS = Math.max(6000, Number(parseArg('timeout', '14000')));
const OUT_JSON = parseArg('out', '');
const ARCHE_PORT = Number(parseArg('arche-port', '18340'));
const SECRET = 'bench-global-100-secret';

function findChrome() {
  if (process.env.SPLIT_CHROME_EXECUTABLE_PATH) return process.env.SPLIT_CHROME_EXECUTABLE_PATH;
  const cands = process.platform === 'win32'
    ? [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    ]
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const p of cands) if (fs.existsSync(p)) return p;
  return '';
}

function directProbe(rawUrl, timeoutMs = 6500) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let u;
    try { u = new URL(rawUrl); } catch { return resolve({ ok: false, status: 0, ms: 0, err: 'bad_url' }); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
      rejectUnauthorized: false,
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      const st = res.statusCode || 0;
      resolve({ ok: st >= 200 && st < 500, status: st, ms: Date.now() - t0, err: st >= 500 ? `http_${st}` : '' });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, ms: Date.now() - t0, err: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, status: 0, ms: Date.now() - t0, err: e.code || e.message }));
    req.end();
  });
}

// Per-worker header-injecting HTTP + WebSocket relay to Arche 3.4 (exact Xuying X-RBI-Site/Origin contract)
function createWorkerRelay(archePort) {
  let currentSiteId = 'default';
  let currentOrigin = 'https://example.com';

  const srv = http.createServer((req, res) => {
    const hdrs = Object.assign({}, req.headers, {
      'x-rbi-site': currentSiteId,
      'x-rbi-origin': currentOrigin,
    });
    const up = http.request({
      hostname: '127.0.0.1',
      port: archePort,
      method: req.method,
      path: req.url,
      headers: hdrs,
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end('relay error'); } });
    req.pipe(up);
  });

  srv.on('upgrade', (req, socket, head) => {
    const upSock = net.connect(archePort, '127.0.0.1', () => {
      let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === 'x-rbi-site' || k.toLowerCase() === 'x-rbi-origin') continue;
        if (Array.isArray(v)) v.forEach((vv) => { raw += `${k}: ${vv}\r\n`; });
        else if (v !== undefined) raw += `${k}: ${v}\r\n`;
      }
      raw += `X-RBI-Site: ${currentSiteId}\r\nX-RBI-Origin: ${currentOrigin}\r\n\r\n`;
      upSock.write(raw);
      if (head && head.length) upSock.write(head);
      upSock.pipe(socket);
      socket.pipe(upSock);
    });
    upSock.on('error', () => socket.destroy());
    socket.on('error', () => upSock.destroy());
  });

  return {
    setTarget(id, origin) { currentSiteId = id; currentOrigin = origin; },
    listen() {
      return new Promise((resolve) => {
        srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
      });
    },
    close() { try { srv.close(); } catch {} },
  };
}

function waitHealth(port) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 25000;
    const tick = () => {
      http.get(`http://127.0.0.1:${port}/rbi/healthz`, (r) => {
        if (r.statusCode === 200) { r.resume(); return resolve(); }
        r.resume();
        if (Date.now() > deadline) reject(new Error('healthz timeout'));
        else setTimeout(tick, 300);
      }).on('error', () => {
        if (Date.now() > deadline) reject(new Error('healthz timeout'));
        else setTimeout(tick, 300);
      });
    };
    tick();
  });
}

(async () => {
  const blinkDir = path.resolve(__dirname, '..');
  const chromeExe = findChrome();
  const tmpDir = path.join(blinkDir, '.tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  const srvEnv = Object.assign({}, process.env, {
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
    SPLIT_PORT: String(ARCHE_PORT),
    SPLIT_BIND: '127.0.0.1',
    SPLIT_ORIGIN: 'https://example.com',
    SPLIT_ISOLATION_MODE: 'iframe-mux',
    SPLIT_BROWSER_POOL: '2',
    SPLIT_MUX_HOSTS_PER_BROWSER: '4',
    SPLIT_MUX_MAX_SLOTS: '100',
    SPLIT_MAX_HOT_PER_USER: '8',
    SPLIT_TRUST_PROXY_HEADERS: '1',
    SPLIT_ADMIN_SECRET: SECRET,
    SPLIT_COOKIE_SECRET: SECRET,
    SPLIT_CHROME_EXECUTABLE_PATH: chromeExe,
    SPLIT_CHROME_HEADLESS: 'new',
    SPLIT_CHROME_NO_SANDBOX: '1',
  });

  console.log(`[bench-100] Starting Arche 3.4 multi-site engine on :${ARCHE_PORT} (concurrency=${CONCURRENCY}, total=${SITES.length})...`);
  const archeProc = spawn(process.execPath, ['server.js'], { cwd: blinkDir, env: srvEnv, stdio: 'ignore' });
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: chromeExe || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });

  const relays = [];
  const results = new Array(SITES.length);
  const tStart = Date.now();

  try {
    await waitHealth(ARCHE_PORT);
    for (let i = 0; i < CONCURRENCY; i++) {
      const relay = createWorkerRelay(ARCHE_PORT);
      const port = await relay.listen();
      relays.push({ relay, port });
    }

    let cursor = 0;
    let doneCnt = 0;

    async function worker(wIdx) {
      const { relay, port } = relays[wIdx];
      while (true) {
        const idx = cursor++;
        if (idx >= SITES.length) break;
        const s = SITES[idx];
        const siteId = `g${String(idx + 1).padStart(3, '0')}`;

        // 1. Direct network probe
        const probe = await directProbe(s.url, 6000);
        if (!probe.ok) {
          results[idx] = {
            idx: idx + 1, cat: s.cat, name: s.name, url: s.url,
            reachable: false, directStatus: probe.status, directErr: probe.err,
            verdict: 'UNREACHABLE',
          };
          doneCnt++;
          if (doneCnt % 10 === 0 || doneCnt === SITES.length) {
            console.log(`[bench-100] progress ${doneCnt}/${SITES.length} (${Math.round((Date.now() - tStart) / 1000)}s)`);
          }
          continue;
        }

        // 2. Real isolated render through Arche 3.4
        relay.setTarget(siteId, new URL(s.url).origin);
        const ctx = await browser.createBrowserContext();
        const page = await ctx.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const t0 = Date.now();
        let rec;
        try {
          const resp = await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: SITE_TIMEOUT_MS });
          const httpStatus = resp ? resp.status() : 0;
          const csp = resp ? (resp.headers()['content-security-policy'] || '') : '';
          // Poll until isolated DOM settles (up to 7.5s)
          const waitEnd = Date.now() + 7500;
          let snap = null;
          while (Date.now() < waitEnd) {
            snap = await page.evaluate(() => {
              const all = document.querySelectorAll('*');
              const bodyNodes = document.body ? document.body.querySelectorAll('*').length : 0;
              const txt = (document.body && document.body.innerText || '').trim();
              const imgs = Array.from(document.querySelectorAll('img'));
              let imgOk = 0, imgBroken = 0;
              for (const im of imgs) {
                const r = im.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) continue;
                if (im.complete && im.naturalWidth > 0) imgOk++;
                else imgBroken++;
              }
              const scripts = Array.from(document.querySelectorAll('script')).map((x) => x.src || '[inline]');
              const originScripts = scripts.filter((x) => !x.endsWith('/rbi-split.js') && !x.endsWith('/rbi-lazy.js'));
              return {
                title: document.title || '',
                totalNodes: all.length,
                bodyNodes,
                textLen: txt.length,
                imgOk,
                imgBroken,
                canvases: document.querySelectorAll('canvas').length,
                svgs: document.querySelectorAll('svg').length,
                originScriptsLeaked: originScripts.length,
              };
            });
            if (snap.bodyNodes >= 20 && snap.textLen >= 40) {
              await new Promise((r) => setTimeout(r, 1200));
              snap = await page.evaluate(() => {
                const all = document.querySelectorAll('*');
                const bodyNodes = document.body ? document.body.querySelectorAll('*').length : 0;
                const txt = (document.body && document.body.innerText || '').trim();
                const imgs = Array.from(document.querySelectorAll('img'));
                let imgOk = 0, imgBroken = 0;
                for (const im of imgs) {
                  const r = im.getBoundingClientRect();
                  if (r.width === 0 && r.height === 0) continue;
                  if (im.complete && im.naturalWidth > 0) imgOk++;
                  else imgBroken++;
                }
                const scripts = Array.from(document.querySelectorAll('script')).map((x) => x.src || '[inline]');
                const originScripts = scripts.filter((x) => !x.endsWith('/rbi-split.js') && !x.endsWith('/rbi-lazy.js'));
                return {
                  title: document.title || '',
                  totalNodes: all.length,
                  bodyNodes,
                  textLen: txt.length,
                  imgOk,
                  imgBroken,
                  canvases: document.querySelectorAll('canvas').length,
                  svgs: document.querySelectorAll('svg').length,
                  originScriptsLeaked: originScripts.length,
                };
              });
              break;
            }
            await new Promise((r) => setTimeout(r, 350));
          }
          const ms = Date.now() - t0;
          const hasCsp = csp.includes("script-src 'self'");
          const rendered = snap && (snap.bodyNodes >= 8 && (snap.textLen >= 20 || snap.imgOk > 0 || snap.svgs > 0 || snap.canvases > 0));
          const secOk = httpStatus === 200 && hasCsp && snap && snap.originScriptsLeaked === 0;
          const verdict = (rendered && secOk) ? 'PASS' : (!secOk ? 'SEC_FAIL' : 'BLANK_OR_TIMEOUT');
          rec = {
            idx: idx + 1, cat: s.cat, name: s.name, url: s.url,
            reachable: true, directStatus: probe.status,
            verdict, ms, httpStatus, hasCsp, ...snap,
          };
        } catch (e) {
          rec = {
            idx: idx + 1, cat: s.cat, name: s.name, url: s.url,
            reachable: true, directStatus: probe.status,
            verdict: 'ERROR', ms: Date.now() - t0, err: e.message.slice(0, 120),
          };
        } finally {
          await page.close().catch(() => {});
          await ctx.close().catch(() => {});
        }
        results[idx] = rec;
        doneCnt++;
        if (doneCnt % 10 === 0 || doneCnt === SITES.length) {
          const passSoFar = results.filter((x) => x && x.verdict === 'PASS').length;
          const reachSoFar = results.filter((x) => x && x.reachable).length;
          console.log(`[bench-100] progress ${doneCnt}/${SITES.length} | reachable=${reachSoFar} pass=${passSoFar} (${Math.round((Date.now() - tStart) / 1000)}s)`);
        }
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => worker(i)));

    // Aggregate summary
    const reachable = results.filter((r) => r.reachable);
    const passed = reachable.filter((r) => r.verdict === 'PASS');
    const failed = reachable.filter((r) => r.verdict !== 'PASS');
    const unreachable = results.filter((r) => !r.reachable);
    const totalLeaked = reachable.reduce((a, r) => a + (r.originScriptsLeaked || 0), 0);
    const imgOkSum = passed.reduce((a, r) => a + (r.imgOk || 0), 0);
    const imgBrkSum = passed.reduce((a, r) => a + (r.imgBroken || 0), 0);
    const latencies = passed.map((r) => r.ms).sort((a, b) => a - b);
    const p50 = latencies.length ? latencies[Math.floor(latencies.length * 0.5)] : 0;
    const p90 = latencies.length ? latencies[Math.floor(latencies.length * 0.9)] : 0;

    const byCat = {};
    for (const r of results) {
      if (!byCat[r.cat]) byCat[r.cat] = { total: 0, reachable: 0, pass: 0, fail: 0 };
      byCat[r.cat].total++;
      if (r.reachable) {
        byCat[r.cat].reachable++;
        if (r.verdict === 'PASS') byCat[r.cat].pass++;
        else byCat[r.cat].fail++;
      }
    }

    const summary = {
      engine: 'Arche 3.4 (True-Blink Iframe-Mux)',
      timestamp: new Date().toISOString(),
      elapsedSec: Math.round((Date.now() - tStart) / 1000),
      totalSites: SITES.length,
      reachableSites: reachable.length,
      unreachableSites: unreachable.length,
      passedSites: passed.length,
      failedReachableSites: failed.length,
      passRateOnReachable: reachable.length ? +((passed.length / reachable.length) * 100).toFixed(1) : 0,
      originScriptsLeakedTotal: totalLeaked,
      visibleImagesOk: imgOkSum,
      visibleImagesBroken: imgBrkSum,
      visibleImageRate: (imgOkSum + imgBrkSum) ? +((imgOkSum / (imgOkSum + imgBrkSum)) * 100).toFixed(1) : 100,
      latencyP50Ms: p50,
      latencyP90Ms: p90,
      byCategory: byCat,
      failures: failed.map((f) => ({ name: f.name, url: f.url, verdict: f.verdict, bodyNodes: f.bodyNodes || 0, textLen: f.textLen || 0, title: f.title || '', err: f.err || '' })),
      results,
    };

    console.log('\n================ ARCHE 3.4 GLOBAL TOP-100 SUMMARY ================');
    console.log(`Total: ${summary.totalSites} | Reachable: ${summary.reachableSites} | Unreachable(net/GFW): ${summary.unreachableSites}`);
    console.log(`Arche 3.4 PASS: ${summary.passedSites}/${summary.reachableSites} (${summary.passRateOnReachable}%) | Origin JS Leaked: ${summary.originScriptsLeakedTotal}`);
    console.log(`Visible Images: ${imgOkSum}/${imgOkSum + imgBrkSum} (${summary.visibleImageRate}%) | Latency P50=${p50}ms P90=${p90}ms | Elapsed=${summary.elapsedSec}s`);
    console.log('By Category:');
    for (const [k, v] of Object.entries(byCat)) {
      console.log(`  - ${k}: pass ${v.pass}/${v.reachable} (total ${v.total})`);
    }
    if (failed.length) {
      console.log('Reachable Failures to Investigate:');
      for (const f of summary.failures) {
        console.log(`  [FAIL] ${f.name} (${f.url}) -> ${f.verdict} nodes=${f.bodyNodes} text=${f.textLen} title="${f.title}" ${f.err}`);
      }
    }

    if (OUT_JSON) {
      fs.writeFileSync(OUT_JSON, JSON.stringify(summary, null, 2), 'utf8');
      console.log(`Saved full JSON report -> ${OUT_JSON}`);
    }
  } finally {
    for (const r of relays) r.relay.close();
    await browser.close().catch(() => {});
    try { archeProc.kill(); } catch {}
  }
})().catch((e) => {
  console.error('[bench-100] FATAL:', e);
  process.exit(1);
});
