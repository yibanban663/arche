# 作为依赖：引擎库

唯一入口是 `createEngine(options)`，CommonJS，附 `index.d.ts`。引入包不会监听端口、启动浏览器，也不占进程信号。创建实例不启动浏览器：第一次收页时才启动，之后每次收页在它里面开一个新的浏览器上下文，收完连同页面一起关掉。这个实例是边缘后面的引擎，不是按每个访客留着的浏览器。宿主开了 `keepAliveMs` 才有一条例外：收完的一页可以冻着留一小会儿，只交给同一个 `key` 的下一次收页（见下面“留着的页”）。

仓库里带着现成的宿主：边缘 `edge/edge.js` 和收 DOM 的服务 `service/collector.js`（见 [EDGE.md](EDGE.md)）。自己写宿主时才需要读这一份。

## 接法

```js
const { createEngine, capture } = require('@lizhen-xxaq/dom-mirror');

const engine = createEngine({ originUrl: 'https://your-site.example/' });
const doc = await engine.capture({
  path: '/somewhere',
  storage: { 'session': standInToken },                 // 页面脚本一开始就读的本地存储：里面只有替身凭证
  data: async (call) => {                                // 页面的每一个数据请求都来到这里
    const answer = await fetchWithTheRealCredential(call);
    return answer;                                       // { status, headers, body }；不转就返回 null
  },
});
// doc：没有源站脚本的文档
await engine.close();
```

`capture(options, job)` 是“建一个引擎、收一页、关掉”的简写，给用不着留实例的宿主。最小的完整例子在 [examples/host.cjs](../examples/host.cjs)。

## 选项

| 选项 | 缺省 | 含义 |
|---|---|---|
| `originUrl` | 必填 | 源站地址，http(s)，不带 URL 凭据。只有它的源有用：页面都开在这个源上 |
| `requestOrigins` | `[]` | 页面还可以去的几个源（CDN、接口域）。源站和这张表之外的请求一律拦下，包括导航、表单提交、弹窗；主框架导航被拦时这一页以 `NAVIGATION_BLOCKED` 失败。这不是浏览器的出站过滤器：宿主还要在网络上把它隔开。**WebSocket 的握手不在其中**：请求拦截看不到它，页面开的实时连接是从引擎的浏览器直接连出去的，引擎只数着（结果里的 `live`）——所以更要在网络上隔开 |
| `maxConcurrent` | `8` | 同时在收的页面上限。到了就回绝（`LIMIT`），引擎里不排队：排不排队、等多久由宿主定 |
| `quietMs` | `300` | 页面静止多久算静止（毫秒）：没有在途的数据请求、最近这段时间没有新的请求、DOM 这段时间没变。读不到页面此刻的样子（页面正忙，这一读超时了）算“还在变”：静止只能建立在实际读到的一张上 |
| `maxWaitMs` | `8000` | 页面一直不静止时最多等多久。等满了照样拍一张，`settled` 是 `timeout` |
| `bridgeTimeoutMs` | `15000` | 等宿主答复一个数据请求最多多久。超时页面收到 504，宿主抛错页面收到 502 |
| `stepTimeoutMs` | `20000` | 开一页（新上下文、新页面、导航）最多多久 |
| `snapshotTimeoutMs` | `10000` | 拍一张文档最多多久。第一张拍不成隔 1.5 秒再试，最多两次 |
| `bodyMaxChars` | 1 MiB | 交给宿主的请求体上限（字符）。超出的不转，页面收到 413 |
| `keepAliveMs` | `0` | 收完的一页最多留多久（毫秒），留给同一个 `key` 的下一次收页（见“留着的页”）。`0`：不留，收完就关 |
| `keepAliveMax` | `8` | 同时最多留几页。到了先关留得最久的那一页 |
| `chromiumSandbox` | `true` | 保留 Chromium 的沙箱。宿主要以非 root 运行并提供用户命名空间（容器见 `docker/seccomp-chromium.json`）。`false` 只用在拿不到的环境：渲染进程被攻破就拿到宿主进程的权限 |
| `viewport` | `1400 x 900` | 引擎页面的视口 |
| `launchOptions` | `{}` | 覆盖 Puppeteer 的启动选项。`args` 替换整个参数表（包括沙箱那两个） |
| `logger` | `console` | 有 `log(...args)` 的对象。引擎只记计数、方法、路径和毫秒；宿主负责过滤和脱敏 |

选项不成形抛 `TypeError`，这时什么都没建。

## 一页（job）

| 字段 | 含义 |
|---|---|
| `path` | 必填。要开的地址：单个 `/` 开头、没有反斜杠和协议，可以带 `?查询` 和 `#锚点`，最长 2000 |
| `storage` | 页面脚本开始跑之前写进 `localStorage` 的键值（只要字符串、数字、布尔）。**里面只能是替身凭证**：真凭证不进引擎 |
| `actions` | 拍文档之前在页面上重放的操作，最多 80 个：`{ kind: 'click' \| 'input' \| 'change', path \| id, value? }`，或 `{ kind: 'key', key, text? }`。元素按结构位置（从 body 往下数子元素的序号）或编号找。有好几步的，一步做完、它带出来的数据请求都回来了再做下一步（访客真做的时候是看得到这一步的结果才做下一步的；这一步之前就在途的请求不算，每一步最多等 2 秒） |
| `settle` | 要求页面至少多静止这么多毫秒再拍（0–8000）：一边没画完、要两份对照时用 |
| `data` | 必填。页面的每一个数据请求（fetch、xhr、SSE、WebSocket，连同跨源接口的预检）都交给它，**引擎不把这些请求发给源站**。回 `{ status, headers, body }` 给页面；回 `null` 页面收到 403；宿主抛错页面收到 502，超时 504。WebSocket 没法答复，直接断开 |
| `precheck` | 拍完第一张先问宿主：返回 `false` 就不重放操作，拿到的就是这第一张，带 `dropped: true` |
| `dpr` `width` `height` | 像素比（1–3）、视口（320–2560 x 240–1600）。缺省取引擎的视口 |
| `lang` `langs` `tz` | 页面的界面语言、Accept-Language、时区，先于首跳导航设好：页面脚本一启动就按它们建排序器、读本地时间。UA 字符串原样带回 |
| `key` | 开了 `keepAliveMs` 才有用：这一页是谁的。`keep()` 之后只交给同一个 `key`、带 `again` 的下一次收页。**谁的页就写谁**（边缘写会话号） |
| `again` | 接着用这个 `key` 留着的那一页：`true` 不管它停在哪儿。停在要的路径上就不用动它（`at()`），停在别处宿主接着 `goto()` 过去 |

`path` 不在源站上（`//host`、带协议）是 `BAD_PATH`；`data` 不是函数、任务不是对象是 `BAD_JOB`。任务不成形时浏览器都不会启动。

## 拿到的文档

```js
{ path, title, html, css, w, h, docClass, docAttrs, docStyle, bodyClass, bodyAttrs, bodyStyleAttr, docType, live?, timing?, settled?, dropped? }
```

- `html` 是 body 里面的内容，没有源站脚本；`path` 是真正落地的地方（源站跳转之后）。
- `live` 是这一页开过几条实时连接（WebSocket）：只有个数。引擎拦不住它们（见上面 `requestOrigins` 那一行），宿主看到它自己决定怎么办。
- `timing` 是到这一张为止各段用了多少毫秒（只有整数）：`ctx` 开上下文和页面、`setup` 开场的其余几样、`goto` 打开、`settle` 等静止（第一张之前）、`shot` 拍、`act` 操作和等它带出来的请求、`wait` 操作之后等静止、`calls` / `callMs` 数据请求几次和一共多久。各段不求加起来等于整次（宿主拿第一张核对的那一会儿没算）。留着的一页接着用时从头数。
- `css` 是文档序的样式：`<style>` 原样，样式表每个只剩一句 `@import url(/m/<路径>)`。正文由宿主自己去源站取——样式表是站上公开的静态文件，不带谁的凭证。别的源上的样式表写成 `@import url("/m/o/<编码的源>/<路径>")`。段与段之间用 `/*__xy_css_segment_v76__*/` 隔开。
- 同源的资源地址（图片、字体）改写成 `/m/<路径>`，别的源的是 `/m/o/<编码的源>/<路径>`：宿主按自己的清单决定给不给。
- `settled` 是 `quiet`（静止了）或 `timeout`（等满了）；`dropped: true` 只在 `precheck` 说不的时候有。
- 文档里还有事件属性、`javascript:` 一类、外站地址：发出之前由宿主净化。边缘的做法在 `edge/lib/clean.js`。

## 一次收页的会话

`engine.open(job)` 开一页，返回会话；用完必须 `close()`，页面和它的上下文才会关。

- `goto()`：打开，回落地的路径。
- `settle(quiet?)`：等页面静止。`quiet` 是至少要静止的毫秒数（不小于 `quietMs`）。在途的数据请求到答复交到页面手里才算完。
- `snapshot()`：拍一张。
- `lastSnapshot()`：这一页最近拍成的那一张（一张也没拍过是 `null`）。留着的页是拍完就冻住的，冻着不会变：接着用它的时候不用再等、再拍，这一张就是它现在的样子。
- `act(action)`：一次操作（同 `actions` 里的一个，写成 `{ type: 'dom', … }` 或 `{ type: 'key', … }`）。
- `run()`：`goto`、等静止、第一张、`precheck`、操作、再等静止、再拍一张。`capture()` 用的就是它。
- `keep()`：把这一页冻着留一小会儿，给同一个 `key` 的下一次收页（宿主得开 `keepAliveMs`，任务里得有 `key`）。留不成回 `false`，页已经关了。
- `unchangedSinceShot()`：最近一张拍了之后页面动过没有（元素的次序没变、中间没有做过操作、没有数据请求在途或者刚回来）。核对的那一次（`precheck`）靠它决定要不要再拍一张。
- `close()`：幂等。

`engine.capture(job)` 是 `open` + `run` + `close`，从来不留页。`engine.stats()` 只有计数：`opened`、`done`、`failed`、`refused`、`active`、`peak`、`ms`、`launches`、`reused`（接着用了留着的那一页的次数）、`keptClosed`、`kept`（此刻留着的页数，算在 `active` 里）、`browser`。`engine.close()` 幂等：在收的几页（留着的也算）一起收掉，浏览器关掉；关了以后再 `open` 是 `CLOSED`。

## 留着的页

缺省什么都不留。宿主开了 `keepAliveMs`，收完的一页可以 `keep()` 留一小会儿：同一个人的下一次操作接着用它，省掉重新开上下文、打开、等静止。

- 留着的页是**冻住**的：不跑脚本、不发请求，样子停在拍完最后一张的那一刻。它不会拿上一次的任务号去要数据，也不会自己变。
- 只交给同一个 `key`：别的 `key` 来要同一页，开的是新页。两个人共用一个 `key`，后面那个人就拿到了前面那个人的页。
- 到时间就关（`keepAliveMs`）；同时留着的页到了 `keepAliveMax`，先关留得最久的。
- 新来的收页不等着它：页数到了 `maxConcurrent`，先关留着的页；留着的都关了还满，才回 `LIMIT`。
- 接着用的时候：`again: true`。引擎解冻、交回这一页；它停在要的路径上就不用再打开（`at()`），停在别处宿主接着 `goto()` 过去。第一张直接用 `lastSnapshot()`——冻着的那一页就是最近那一张的样子，不必等它静止、不必再拍。解冻之后排着的定时器会跑一遍，不去陪它等：一直在动的页面等它静止，比重新打开还慢。
- 留着的页里是这个人的数据（和收页的时候一样），留多久就在多久。`keepAliveMs` 也是“一个人的页面在引擎里最多多留多久”。

出错都是带 `code` 的 `Error`：`BAD_JOB`、`BAD_PATH`、`LIMIT`、`CLOSED`、`TIMEOUT`、`SNAPSHOT`、`NAVIGATION_BLOCKED`。

## 边界

- 引擎里的令牌是宿主给的替身。真凭证只在宿主答复数据请求时加上；页面带来的凭证、Cookie 不替宿主转发，也不写进日志。
- 新的浏览器上下文：cookie、本地存储都是空的，这次收完什么都不留。预置的本地存储只写进源站自己的文档。宿主开了 `keepAliveMs` 的例外见上面“留着的页”。
- 页面自己的网络请求不经过服务工作线程（工作线程里的请求不在拦截范围里）。弹窗改成在当前页跳转；脚本自己在定时器里开的新页面不开。
- 这不是通用 sanitizer，也不是授权体系：鉴权、登录、限流、审计、部署策略归宿主。
- 关掉沙箱、放开 `requestOrigins`、把数据请求原样转给源站，都是宿主的决定。

回归在 `test/`：不启动浏览器的一层（选项、任务、上限、关闭、留着的页的调度）和真浏览器的一层（数据请求只经宿主、源站接口只见到真凭证、操作重放、跳到没点名的主机被拒、预置存储只写进源站文档、留着的页冻着不跑不请求、只给同一个 key、到时间就关、新来的收页不等着它），见 [test/README.md](../test/README.md)。
