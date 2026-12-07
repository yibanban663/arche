'use strict';
// v0.122 访客可见性纯逻辑（单元测试锚点）：访客的标签页在后台时，服务端把源站页面“退到后台”——
// 同一 BrowserContext 里把一个空白页置前，源站页面随之变为 hidden，合成/rAF/CSS 动画全部停摆
// （实测动画密集页 126% CPU → 个位数）。这里只管“什么时候该退、什么时候该回”的判定，
// 不碰 Puppeteer，可直接 node 断言；server.js 负责真正的置前/置后动作。

const HIDE_DELAY_MS = 3000; // 标签页切到后台满 3 秒才退：快速切换标签页不来回折腾
// 不代表“访客在场”的消息：后台标签页也会发的被动应答 / 生命周期通知
const PASSIVE_TYPES = new Set(['ping', 'fp', 'repair', 'repaint', 'release', 'upload-begin', 'upload-chunk', 'upload-end']);

function createVisitorVisibility(opts) {
  const hideDelayMs = (opts && opts.hideDelayMs) || HIDE_DELAY_MS;
  const self = { hidden: false, hiddenAt: 0, backgrounded: false };
  // 每条客户端消息过一遍；返回 'show' 表示处理这条消息之前必须先把页面置回前台
  self.onMessage = (type, vis, now) => {
    if (type === 'ping') {
      if (vis !== undefined) {
        const h = vis === 'hidden';
        if (h !== self.hidden) {
          self.hidden = h;
          self.hiddenAt = h ? now : 0;
          if (!h && self.backgrounded) return 'show';
        }
      }
      return null;
    }
    if (PASSIVE_TYPES.has(type)) return null;
    self.hidden = false;
    self.hiddenAt = 0;
    return self.backgrounded ? 'show' : null;
  };
  self.wantHide = (now) => self.hidden && !self.backgrounded && now - self.hiddenAt >= hideDelayMs;
  self.markBackgrounded = () => { self.backgrounded = true; };
  self.markForegrounded = () => { self.backgrounded = false; };
  self.reset = () => { self.backgrounded = false; }; // 页面被让出/复活：新页面按前台处理
  return self;
}

// v0.131 “管家类”消息：后台标签页也会自发、且不代表访客在场的消息——fp 是服务端对账请求(fp-req)的应答，
// repair / mode 是客户端的定点修复 / 全量重同步请求，repaint 是像素模式的区域重绘请求，release 是访客放手。
// 页面因“访客不在”被释放后它们不能把页面复活：没有页面时它们本来就无事可做，而 v0.76 的持续对账每 45s
// 发一次 fp-req，旧规则（任何非 ping 消息先复活）会让后台会话变成“释放 → 应答到达 → 复活 → 下一秒再释放”
//（线上实测 22 秒内源站页面重建 6 次，每次都是一次完整的页面加载）
const HOUSEKEEPING_TYPES = new Set(['fp', 'repair', 'repaint', 'release', 'mode']);
// 因访客不在而释放页面的原因（evictPage 的 reason）：hidden = 后台太久，idle = 在线但久无输入
const AWAY_EVICT_REASONS = new Set(['hidden', 'idle']);

// 页面已释放（evict = { reason }）或释放动作在途（evicting）时，这条客户端消息要不要先复活页面。
// ping 永不复活（客户端周期发送，否则释放永不生效）；访客不在时的管家消息也不复活。
// 上传不在管家之列：访客刚回来（心跳还没到）就选了文件，是真实操作，必须复活
function messageRevivesPage(type, evict, evicting, visitorHidden) {
  if (type === 'ping') return false;
  const away = evict ? AWAY_EVICT_REASONS.has(evict.reason) : !!(evicting && visitorHidden);
  return !(away && HOUSEKEEPING_TYPES.has(type));
}

module.exports = { createVisitorVisibility, PASSIVE_TYPES, HIDE_DELAY_MS, HOUSEKEEPING_TYPES, AWAY_EVICT_REASONS, messageRevivesPage };
