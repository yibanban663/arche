'use strict';
// v0.156 大图占位：隔离浏览器取到的图片如果解码后很大，引擎在读到响应时换成一张同样尺寸的空白 SVG。
// 为什么：隔离浏览器里的页面不绘制（v0.144），图片的像素没有人看；可浏览器照样会在某些条件下把图解码出来。实测公司 www：点顶部目录往下滚，
// 隔离页面的主线程卡 109ms（其中解码 68ms），这 100 多毫秒里的滚动上报、补丁全都晚到——卡的是站点图标：<link rel="icon"> 指向一张
// 3000×3000 的 PNG（文件只有 84KB），点击之后站点把它重新取了一遍，浏览器在主线程上把它整张解码出来；页面里两张标志图（3000×3000、
// 10000×3000）解码后共 150MB 常驻，一个页面的渲染进程 225MB（名额预占按 160MB 算）。直连同一站点时访客自己的浏览器解码同样的图，
// 但那是访客自己的事；隔离浏览器再解码一遍纯属浪费。
// 做法：在本会话页面的 CDP 会话上按“响应阶段”开拦截——图片类，加上 Other 类（站点图标不算图片类，要单列一类才拦得到；Other 类里不是图的
// 响应看一眼类型就放行）。读到响应后取响应体、只读文件头算出尺寸（lib/image-meta.js），
// 宽×高×4 超过阈值的，用 <svg width=W height=H> 代答。隔离浏览器里这张图的 naturalWidth / naturalHeight、排版尺寸与原图完全一致
// （实测 10000×3000：显式宽高、按比例、不指定宽高三种排版都一致），onload / decode() 照常，只是没有像素。
// 访客不受影响：访客的浏览器按地址自己取真实图片（/m 资产代理），不经过这里。
//
// 什么时候不能换（闸门）——换了以后站点脚本从这张图里拿到的就是空白：
//   · 截图模式（frame）：访客看的就是隔离页面的画面；
//   · 这个页面会把图交给画布（裁剪头像、生成分享图、贴图）：文档里有 <canvas>、文件选择框，或者脚本调过 drawImage / createPattern /
//     createImageBitmap / 贴图上传（页面里的钩子记在 window.__xyPixelGate，见 lib/page-helpers.js）。
// 闸门关过一次，本会话之后取到的图都照原样放行；页面里已经换成占位的 <img> 由钩子重新取一遍真实图片。
// 救不回来的一种：关闸之前取的图，站点紧接着把它画到画布上的那一次还是空白（刷新后正常）。阈值 0 可以整个关掉。
// 代价：阈值以上的图在隔离浏览器里没有像素；响应阶段多一次“取响应体 + 问页面”的往返（每张图几毫秒）。
// 阈值缺省 16MB（约 400 万像素），普通照片不受影响，只管导出尺寸过大的标志、背景图这类。
const { imageMeta } = require('./image-meta');

const DEFAULT_THRESHOLD_BYTES = 16 * 1024 * 1024;
// 响应体要整段取到网关进程里才能读文件头：超过这个大小的图不碰（多 MB 的高分辨率照片少见，为它拷几十 MB 不值得）
const DEFAULT_MAX_BODY_BYTES = 24 * 1024 * 1024;
// 问页面要不要真实像素：返回空串 = 可以换图；否则是原因。页面里的钩子还没装上时也当作“不能换”
const GATE = `(() => { const g = window.__xyPixelGate; if (!g || typeof g.close !== 'function') return 'no hook in the page';
  try { if (document.querySelector('canvas')) g.close('a canvas is in the page'); if (document.querySelector('input[type=file]')) g.close('a file input is in the page'); } catch (e) { return 'unknown'; }
  return g.closed ? g.why : ''; })()`;
const sizeText = (n) => (n >= 1048576 ? Math.round(n / 1048576) + 'MB' : Math.max(1, Math.round(n / 1024)) + 'KB');
// 问页面要不要真实像素时最多等多久。页面主线程忙的时候（首拍、站点自己的长任务）这一问要等到主线程空下来——它空下来之前
// 这张图到了也处理不了，所以多等没有代价（响应先扣着）；等不到才照原样放行，而放行的是真实像素，主线程一空下来就可能为它卡一下。
// 起初是 1 秒：满负载的机器上首拍到过 1.1 秒，同一批图全都刚好没等到
const DEFAULT_ASK_MS = 3000;

function createImagePlaceholder(config) {
  const cdp = config.cdp;
  const logger = config.logger || console;
  const active = typeof config.active === 'function' ? config.active : () => true; // 截图模式的会话不换图（访客看的就是隔离页面的画面）
  const askMs = Number(config.askMs) > 0 ? Number(config.askMs) : DEFAULT_ASK_MS;
  const thresholdBytes = Number(config.thresholdBytes) > 0 ? Number(config.thresholdBytes) : DEFAULT_THRESHOLD_BYTES;
  const maxBodyBytes = Number(config.maxBodyBytes) > 0 ? Number(config.maxBodyBytes) : DEFAULT_MAX_BODY_BYTES;
  const known = new Map(); // 地址 → { width, height }（要占位）或 null（不用占位）。同一张图一个会话里只读一次文件头
  const logged = new Set();
  let count = 0, savedBytes = 0, closed = false, told = '', toldBusy = false;
  const log = (s) => { try { logger.log(s); } catch (e) {} };
  const svgFor = (w, h) => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '"></svg>');
  const within = (p, ms) => Promise.race([p.catch(() => null), new Promise((r) => setTimeout(() => r(null), ms))]);
  const pathOf = (url) => { try { return new URL(url).pathname; } catch (e) { return url; } };
  const inPage = (expression, ms) => within(cdp.send('Runtime.evaluate', { expression, returnByValue: true }).then((r) => (r && r.result ? String(r.result.value) : 'unknown')), ms);
  const paused = async (e) => {
    const requestId = e.requestId;
    const pass = () => cdp.send('Fetch.continueResponse', { requestId }).catch(() => {});
    // 闸门关了：之后不用再问，原因只记一次
    const shut = (why, url) => {
      closed = true;
      if (!told) { told = why; log('[imgph ] real pixels kept from here on (' + why + ')' + (url ? ' ' + pathOf(url).slice(0, 70) : '')); }
      return pass();
    };
    try {
      if (!e.responseStatusCode) return pass(); // 不是响应阶段（只开了响应阶段，保险）
      const url = String((e.request && e.request.url) || '');
      if (e.responseStatusCode !== 200 || !/^https?:/i.test(url)) return pass();
      if (!active()) return shut('screenshot mode');
      const headers = e.responseHeaders || [];
      const find = (name) => { const h = headers.find((x) => String(x.name).toLowerCase() === name); return h ? String(h.value) : ''; };
      const type = find('content-type').toLowerCase();
      if (/svg/i.test(type)) return pass(); // 本来就是矢量图
      if (type && !type.startsWith('image/')) return pass(); // Other 类里不是图的（清单、信标之类）不读响应体
      let info = known.get(url);
      if (info === undefined) {
        const len = Number(find('content-length'));
        if (Number.isFinite(len) && len > maxBodyBytes) { known.set(url, null); return pass(); }
        const body = await within(cdp.send('Fetch.getResponseBody', { requestId }), 8000);
        if (!body || typeof body.body !== 'string') return pass(); // 读不到响应体：照原样放行
        const buf = body.base64Encoded ? Buffer.from(body.body, 'base64') : Buffer.from(body.body, 'latin1');
        const meta = imageMeta(buf);
        const decoded = meta ? meta.width * meta.height * 4 : 0;
        info = decoded > thresholdBytes ? meta : null;
        if (known.size > 4000) known.clear();
        known.set(url, info);
      }
      if (!info) return pass();
      if (closed) return pass();
      // 这个页面要不要真实像素：页面主线程忙的时候这一问要等。等不到、或者页面里的钩子还没装上，这一张照原样放行，不关闸
      const answer = await inPage(GATE, askMs);
      if (answer === null || answer === 'no hook in the page') {
        if (!toldBusy) { toldBusy = true; log('[imgph ] the page could not be asked in time — this image keeps its pixels: ' + pathOf(url).slice(0, 70)); }
        return pass();
      }
      if (answer !== '') return shut(answer, url);
      count++; savedBytes += info.width * info.height * 4;
      if (!logged.has(url)) {
        logged.add(url);
        log('[imgph ] placeholder ' + info.width + 'x' + info.height + ' (' + sizeText(info.width * info.height * 4) + ' decoded, ' + info.format + ') ' + pathOf(url).slice(0, 70));
      }
      const svg = svgFor(info.width, info.height);
      const out = headers.filter((h) => !/^(content-type|content-length|content-encoding|transfer-encoding)$/i.test(String(h.name)));
      out.push({ name: 'Content-Type', value: 'image/svg+xml' }, { name: 'Content-Length', value: String(svg.length) });
      // 先把地址告诉页面里的闸门（它关闸时按这个清单把 <img> 换回真实图片），再代答
      await within(cdp.send('Runtime.evaluate', { expression: '(window.__xyPixelGate.replaced || (window.__xyPixelGate.replaced = [])).push(' + JSON.stringify(url) + ');' }), 1000);
      await cdp.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: out, body: svg.toString('base64') });
    } catch (e) { pass(); }
  };
  cdp.on('Fetch.requestPaused', paused);
  return {
    async enable() { await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Image', requestStage: 'Response' }, { urlPattern: '*', resourceType: 'Other', requestStage: 'Response' }] }); }, // 站点图标走 Other 类
    // 截图模式接手这个会话时调用：页面里已经换成占位的 <img> 重新取真实图片
    repair(why) { closed = true; return cdp.send('Runtime.evaluate', { expression: 'window.__xyPixelGate && window.__xyPixelGate.close && window.__xyPixelGate.close(' + JSON.stringify(String(why)) + ')' }).catch(() => {}); },
    stats() { return { count, savedBytes, known: known.size }; },
  };
}

module.exports = { createImagePlaceholder, DEFAULT_THRESHOLD_BYTES, DEFAULT_MAX_BODY_BYTES, DEFAULT_ASK_MS };
