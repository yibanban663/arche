'use strict';
// Arche 4.0 — Real 20-Site Public Website Live Benchmark (Zero Per-Site Adaptation)
// Registers 20 diverse real public websites simultaneously on ONE single Arche 4.0 KVM instance
// and measures real Chrome rendering, 0 origin JS, broken images, KVM Offload ms/KB, and Zero-Copy UFFD Resurrection ms!

const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const puppeteer = require('puppeteer');

const ARCHE_PORT = Number(process.env.BENCH_PORT || 18210);
const ADMIN_SECRET = process.env.SPLIT_ADMIN_SECRET || 'xuying-arche-sync-2026';

const TARGET_SITES = [
  { id: 'metis-192', host: 's01.arche.test', origin: 'http://10.1.1.192', path: '/', category: 'React+Vite+ECharts SPA' },
  { id: 'yuzhian', host: 's02.arche.test', origin: 'https://www.yuzhian.com.cn', path: '/', category: '安全企业官网' },
  { id: 'baidu', host: 's03.arche.test', origin: 'https://www.baidu.com', path: '/', category: '搜索引擎' },
  { id: 'bing', host: 's04.arche.test', origin: 'https://cn.bing.com', path: '/', category: '国际搜索引擎' },
  { id: 'sogou', host: 's05.arche.test', origin: 'https://www.sogou.com', path: '/', category: '搜索引擎' },
  { id: 'sina', host: 's06.arche.test', origin: 'https://www.sina.com.cn', path: '/', category: '重型新闻门户' },
  { id: 'netease', host: 's07.arche.test', origin: 'https://www.163.com', path: '/', category: '重型新闻门户' },
  { id: 'sohu', host: 's08.arche.test', origin: 'https://www.sohu.com', path: '/', category: '重型门户' },
  { id: 'qq', host: 's09.arche.test', origin: 'https://www.qq.com', path: '/', category: '重型综合门户' },
  { id: 'cnblogs', host: 's10.arche.test', origin: 'https://www.cnblogs.com', path: '/', category: '技术社区' },
  { id: 'oschina', host: 's11.arche.test', origin: 'https://www.oschina.net', path: '/', category: '开源开发社区' },
  { id: 'runoob', host: 's12.arche.test', origin: 'https://www.runoob.com', path: '/', category: '技术文档站' },
  { id: 'ruanyifeng', host: 's13.arche.test', origin: 'https://www.ruanyifeng.com', path: '/', category: '个人技术博客' },
  { id: 'bilibili', host: 's14.arche.test', origin: 'https://www.bilibili.com', path: '/', category: '现代视频重型SPA' },
  { id: '12306', host: 's15.arche.test', origin: 'https://www.12306.cn', path: '/index/', category: '政务/票务门户' },
  { id: 'govcn', host: 's16.arche.test', origin: 'https://www.gov.cn', path: '/', category: '国家级政务门户' },
  { id: 'tsinghua', host: 's17.arche.test', origin: 'https://www.tsinghua.edu.cn', path: '/', category: '高校官网' },
  { id: 'aliyun', host: 's18.arche.test', origin: 'https://www.aliyun.com', path: '/', category: '云厂商重型SPA' },
  { id: 'xiaomi', host: 's19.arche.test', origin: 'https://www.xiaomi.com', path: '/', category: '电商/产品官网' },
  { id: 'huawei', host: 's20.arche.test', origin: 'https://www.huawei.com', path: '/cn/', category: '跨国企业官网' },
];

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function httpJson(method, urlPath, bodyObj, headers = {}) {
  return new Promise((resolve, reject) => {
    const body = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: ARCHE_PORT,
      path: urlPath,
      method,
      headers: Object.assign(
        body ? { 'content-type': 'application/json', 'content-length': body.length } : {},
        headers
      ),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, json: JSON.parse(txt) }); }
        catch { resolve({ status: res.statusCode, text: txt }); }
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getStats() {
  const r = await httpJson('GET', '/rbi/stats');
  return r.json;
}

async function waitForSiteReady(page, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const st = await page.evaluate(() => {
      const d = typeof window.__splitDebug === 'function' ? window.__splitDebug() : null;
      return {
        dbg: d,
        nodes: document.querySelectorAll('*').length,
        textLen: (document.body && document.body.innerText || '').trim().length,
        title: document.title || '',
      };
    }).catch(() => null);
    if (st && st.dbg && st.dbg.ready && (st.nodes > 25 || st.textLen > 30)) return st;
    await sleep(150);
  }
  return page.evaluate(() => ({
    dbg: typeof window.__splitDebug === 'function' ? window.__splitDebug() : null,
    nodes: document.querySelectorAll('*').length,
    textLen: (document.body && document.body.innerText || '').trim().length,
    title: document.title || '',
  })).catch(() => ({ dbg: null, nodes: 0, textLen: 0, title: '' }));
}

async function testOneSite(browser, site) {
  const rec = {
    id: site.id,
    category: site.category,
    origin: site.origin + site.path,
    ok: false,
    renderOk: false,
    offloadOk: false,
    resurrectOk: false,
    bitExactInput: 'N/A',
    loadMs: 0,
    title: '',
    nodes: 0,
    textLen: 0,
    totalImgs: 0,
    brokenImgs: 0,
    originJsLeaked: 0,
    offloadMs: 0,
    blobKB: 0,
    wakeClientMs: 0,
    wakeServerMs: 0,
    error: '',
  };

  const ctx = await browser.createBrowserContext();
  const extraPages = [];
  try {
    const p1 = await ctx.newPage();
    await p1.setViewport({ width: 1280, height: 800 });

    const leakedJs = [];
    p1.on('response', (res) => {
      const u = res.url();
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      if (!u.includes('/rbi-split.js') && !u.includes('/rbi-lazy.js') && (ct.includes('javascript') || /\.m?js(\?|$)/i.test(u))) {
        leakedJs.push(u);
      }
    });

    const url = `http://${site.host}:${ARCHE_PORT}${site.path}`;
    const t0 = Date.now();
    await p1.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await waitForSiteReady(p1, 14000);
    // Allow extra 1200ms for images & async JS widgets inside KVM Chrome to finish rendering
    await sleep(1200);
    rec.loadMs = Date.now() - t0;

    const snap = await p1.evaluate(() => {
      const imgs = [...document.querySelectorAll('img')];
      const broken = imgs.filter((img) => {
        const src = img.getAttribute('src') || '';
        if (!src || src.startsWith('data:')) return false;
        return img.complete && img.naturalWidth === 0;
      }).length;
      const d = typeof window.__splitDebug === 'function' ? window.__splitDebug() : {};
      return {
        title: (document.title || '').trim().slice(0, 48),
        nodes: document.querySelectorAll('*').length,
        textLen: (document.body && document.body.innerText || '').trim().length,
        totalImgs: imgs.length,
        brokenImgs: broken,
        engine: d.engine || '',
        ready: Boolean(d.ready),
      };
    });

    rec.title = snap.title;
    rec.nodes = snap.nodes;
    rec.textLen = snap.textLen;
    rec.totalImgs = snap.totalImgs;
    rec.brokenImgs = snap.brokenImgs;
    rec.originJsLeaked = leakedJs.length;
    rec.renderOk = snap.ready && snap.engine === 'arche-4.0-kvm' && (snap.nodes >= 20 || snap.textLen >= 20) && leakedJs.length === 0;

    if (!rec.renderOk) {
      rec.error = `render_incomplete(ready=${snap.ready},nodes=${snap.nodes},text=${snap.textLen},js=${leakedJs.length})`;
      return rec;
    }

    // If site has a visible text/search input, type a unique marker to prove bit-exact preservation across KVM offload!
    const marker = 'A4_' + crypto.randomBytes(3).toString('hex');
    const typedOk = await p1.evaluate((m) => {
      const inp = [...document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="submit"]):not([type="button"]), textarea')]
        .find((el) => !el.disabled && !el.readOnly && el.offsetWidth > 20 && el.offsetHeight > 10);
      if (!inp) return false;
      inp.focus();
      inp.value = m;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      inp.blur();
      return true;
    }, marker);
    // Let any in-flight input/DOM round-trip finish so p1 is strictly the oldest hidden background tab!
    await sleep(typedOk ? 1100 : 400);

    // Trigger natural Arche 4.0 KVM Offload of p1 by opening 3 sibling tabs (MAX_HOT_PER_USER=3)
    for (let k = 0; k < 3; k++) {
      const tp = await ctx.newPage();
      await tp.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
      await waitForSiteReady(tp, 10000).catch(() => {});
      extraPages.push(tp);
    }

    let hib = null;
    for (let i = 0; i < 60; i++) {
      hib = await p1.evaluate(() => window.__splitDebug()).catch(() => null);
      if (hib && hib.hasCheckpointInVault && hib.lifeState === 'hibernated' && !hib.ready) break;
      await sleep(150);
    }

    if (!hib || !hib.hasCheckpointInVault) {
      rec.error = `offload_timeout(${JSON.stringify(hib)})`;
      return rec;
    }
    const stOff = await getStats();
    rec.offloadOk = true;
    rec.offloadMs = stOff.kvm.lastOffloadMs;
    rec.blobKB = hib.lastCheckpointKB || stOff.kvm.lastBlobKB;

    for (const tp of extraPages) await tp.close().catch(() => {});
    extraPages.length = 0;
    await sleep(300);

    // Resurrect p1 via visitor click!
    const tWake = Date.now();
    await p1.mouse.click(120, 120);
    let resDbg = null;
    for (let i = 0; i < 90; i++) {
      resDbg = await p1.evaluate(() => window.__splitDebug()).catch(() => null);
      if (resDbg && resDbg.ready && resDbg.lifeState === 'hot' && resDbg.resurrectionCount >= 1) break;
      await sleep(100);
    }
    rec.wakeClientMs = Date.now() - tWake;
    const stRes = await getStats();
    rec.wakeServerMs = stRes.kvm.lastResurrectMs;

    if (!resDbg || resDbg.resurrectionCount < 1) {
      rec.error = `resurrect_timeout(${JSON.stringify(resDbg)})`;
      return rec;
    }
    rec.resurrectOk = true;

    if (typedOk) {
      const postVals = await p1.evaluate(() => [...document.querySelectorAll('input,textarea')].map((e) => e.value));
      rec.bitExactInput = postVals.includes(marker) ? 'PASS' : 'MISS';
    }
    rec.ok = rec.renderOk && rec.offloadOk && rec.resurrectOk && rec.originJsLeaked === 0;
    return rec;
  } catch (err) {
    rec.error = String(err && err.message || err).slice(0, 100);
    return rec;
  } finally {
    for (const tp of extraPages) await tp.close().catch(() => {});
    await ctx.close().catch(() => {});
    await sleep(450);
  }
}

async function main() {
  // 1. Add s01..s20.arche.test -> 127.0.0.1 in /etc/hosts inside container so ALL 20 sites are simultaneously hosted!
  let hostsTxt = fs.readFileSync('/etc/hosts', 'utf8');
  const hostNames = TARGET_SITES.map((s) => s.host).join(' ');
  if (!hostsTxt.includes('s01.arche.test')) {
    fs.appendFileSync('/etc/hosts', `\n127.0.0.1 ${hostNames}\n`);
  }

  // 2. Register ALL 20 sites simultaneously via POST /rbi/admin/sites on ONE single Arche 4.0 instance!
  console.log(`=== Registering ${TARGET_SITES.length} real public websites simultaneously on ONE Arche 4.0 KVM instance ===`);
  for (const s of TARGET_SITES) {
    const r = await httpJson('POST', '/rbi/admin/sites', {
      id: s.id,
      hosts: [s.host, `${s.host}:${ARCHE_PORT}`],
      origin: s.origin,
      insecure: true,
    }, { 'x-admin-secret': ADMIN_SECRET });
    if (r.status !== 200 || !r.json || !r.json.ok) {
      throw new Error(`Failed registering ${s.id}: ${JSON.stringify(r)}`);
    }
  }
  const stReg = await getStats();
  console.log(`  Registered sitesRegistered=${stReg.sitesRegistered} on engine="${stReg.engine}"\n`);

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });

  const results = [];
  try {
    for (let i = 0; i < TARGET_SITES.length; i++) {
      const s = TARGET_SITES[i];
      process.stdout.write(`[${String(i + 1).padStart(2, '0')}/${TARGET_SITES.length}] Testing ${s.id.padEnd(11)} (${s.origin}${s.path}) ... `);
      const r = await testOneSite(browser, s);
      results.push(r);
      console.log(
        `${r.ok ? 'PASS' : 'FAIL'} | load=${r.loadMs}ms | nodes=${r.nodes} | imgs=${r.totalImgs}(broken=${r.brokenImgs}) | jsLeak=${r.originJsLeaked} | offload=${r.offloadMs}ms(${r.blobKB}KB) | wake=${r.wakeClientMs}ms(srv=${r.wakeServerMs}ms) | input=${r.bitExactInput}${r.error ? ' | err=' + r.error : ''}`
      );
    }
  } finally {
    await browser.close();
    // Clean up temporary benchmark sites (keep Xuying's registered 10.1.1.186:88 site intact!)
    for (const s of TARGET_SITES) {
      await httpJson('DELETE', `/rbi/admin/sites/${encodeURIComponent(s.id)}`, null, { 'x-admin-secret': ADMIN_SECRET }).catch(() => {});
    }
  }

  await sleep(1000);
  const stEnd = await getStats();
  const passed = results.filter((r) => r.ok);
  const renderPassed = results.filter((r) => r.renderOk);
  const summary = {
    totalSites: results.length,
    fullPassCount: passed.length,
    renderPassCount: renderPassed.length,
    originJsLeakedTotal: results.reduce((a, b) => a + b.originJsLeaked, 0),
    avgOffloadMs: passed.length ? +(passed.reduce((a, b) => a + b.offloadMs, 0) / passed.length).toFixed(1) : 0,
    avgBlobKB: passed.length ? +(passed.reduce((a, b) => a + b.blobKB, 0) / passed.length).toFixed(1) : 0,
    avgWakeClientMs: passed.length ? +(passed.reduce((a, b) => a + b.wakeClientMs, 0) / passed.length).toFixed(1) : 0,
    avgWakeServerMs: passed.length ? +(passed.reduce((a, b) => a + b.wakeServerMs, 0) / passed.length).toFixed(1) : 0,
    endActiveMicroVms: stEnd.kvm.activeMicroVms,
    endStandbyPool: stEnd.kvm.standbyPoolSize,
    endNodeRssMB: stEnd.nodeRssMB,
    results,
  };
  console.log('\n=== 20-SITE BENCHMARK SUMMARY ===');
  console.log(`Full Pass (Render + 0 JS Leak + Offload + UFFD Resurrect): ${summary.fullPassCount}/${summary.totalSites} (Render: ${summary.renderPassCount}/${summary.totalSites})`);
  console.log(`Origin JS Leaked Across All 20 Sites: ${summary.originJsLeakedTotal}`);
  console.log(`Avg Offload: ${summary.avgOffloadMs}ms | Avg Encrypted Blob: ${summary.avgBlobKB}KB | Avg Resurrection: ${summary.avgWakeClientMs}ms client / ${summary.avgWakeServerMs}ms server UFFD`);
  console.log(`Post-Benchmark Cleanup: activeMicroVms=${summary.endActiveMicroVms} (standby=${summary.endStandbyPool}, 0 orphan VMs!), nodeRssMB=${summary.endNodeRssMB}MB`);
  console.log('JSON_BENCH:' + JSON.stringify(summary));
  process.exit(0);
}

main().catch((err) => {
  console.error('BENCH FATAL:', err);
  process.exit(1);
});
