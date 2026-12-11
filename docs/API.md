# 作为依赖：引擎库

唯一入口是 `createEngine(options)`，CommonJS，附 `index.d.ts`。引入包不会监听端口、启动浏览器，也不占进程信号。创建实例不启动浏览器：第一次收页时才启动，之后每次收页在它里面开一个新的浏览器上下文，收完连同页面一起关掉。这个实例是边缘后面的引擎，不是按每个访客留着的浏览器。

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
| `requestOrigins` | `[]` | 页面还可以去的几个源（CDN、接口域）。源站和这张表之外的请求一律拦下，包括导航、表单提交、弹窗；主框架导航被拦时这一页以 `NAVIGATION_BLOCKED` 失败。这不是浏览器的出站过滤器：宿主还要在网络上把它隔开 |
| `maxConcurrent` | `8` | 同时在收的页面上限。到了就回绝（`LIMIT`），引擎里不排队：排不排队、等多久由宿主定 |
| `quietMs` | `300` | 页面静止多久算静止（毫秒）：没有在途的数据请求、最近这段时间没有新的请求、DOM 这段时间没变。读不到页面此刻的样子（页面正忙，这一读超时了）算“还在变”：静止只能建立在实际读到的一张上 |
| `maxWaitMs` | `8000` | 页面一直不静止时最多等多久。等满了照样拍一张，`settled` 是 `timeout` |
| `bridgeTimeoutMs` | `15000` | 等宿主答复一个数据请求最多多久。超时页面收到 504，宿主抛错页面收到 502 |
| `stepTimeoutMs` | `20000` | 开一页（新上下文、新页面、导航）最多多久 |
| `snapshotTimeoutMs` | `10000` | 拍一张文档最多多久。第一张拍不成隔 1.5 秒再试，最多两次 |
| `bodyMaxChars` | 1 MiB | 交给宿主的请求体上限（字符）。超出的不转，页面收到 413 |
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
| `actions` | 拍文档之前在页面上重放的操作，最多 80 个：`{ kind: 'click' \| 'input' \| 'change', path \| id, value? }`，或 `{ kind: 'key', key, text? }`。元素按结构位置（从 body 往下数子元素的序号）或编号找 |
| `settle` | 要求页面至少多静止这么多毫秒再拍（0–8000）：一边没画完、要两份对照时用 |
| `data` | 必填。页面的每一个数据请求（fetch、xhr、SSE、WebSocket，连同跨源接口的预检）都交给它，**引擎不把这些请求发给源站**。回 `{ status, headers, body }` 给页面；回 `null` 页面收到 403；宿主抛错页面收到 502，超时 504。WebSocket 没法答复，直接断开 |
| `precheck` | 拍完第一张先问宿主：返回 `false` 就不重放操作，拿到的就是这第一张，带 `dropped: true` |
| `dpr` `width` `height` | 像素比（1–3）、视口（320–2560 x 240–1600）。缺省取引擎的视口 |
| `lang` `langs` `tz` | 页面的界面语言、Accept-Language、时区，先于首跳导航设好：页面脚本一启动就按它们建排序器、读本地时间。UA 字符串原样带回 |

`path` 不在源站上（`//host`、带协议）是 `BAD_PATH`；`data` 不是函数、任务不是对象是 `BAD_JOB`。任务不成形时浏览器都不会启动。

## 拿到的文档

```js
{ path, title, html, css, w, h, docClass, docAttrs, docStyle, bodyClass, bodyAttrs, bodyStyleAttr, docType, settled?, dropped? }
```

- `html` 是 body 里面的内容，没有源站脚本；`path` 是真正落地的地方（源站跳转之后）。
- `css` 是文档序的样式：`<style>` 原样，样式表每个只剩一句 `@import url(/m/<路径>)`。正文由宿主自己去源站取——样式表是站上公开的静态文件，不带谁的凭证。别的源上的样式表写成 `@import url("/m/o/<编码的源>/<路径>")`。段与段之间用 `/*__xy_css_segment_v76__*/` 隔开。
- 同源的资源地址（图片、字体）改写成 `/m/<路径>`，别的源的是 `/m/o/<编码的源>/<路径>`：宿主按自己的清单决定给不给。
- `settled` 是 `quiet`（静止了）或 `timeout`（等满了）；`dropped: true` 只在 `precheck` 说不的时候有。
- 文档里还有事件属性、`javascript:` 一类、外站地址：发出之前由宿主净化。边缘的做法在 `edge/lib/clean.js`。

## 一次收页的会话

`engine.open(job)` 开一页，返回会话；用完必须 `close()`，页面和它的上下文才会关。

- `goto()`：打开，回落地的路径。
- `settle(quiet?)`：等页面静止。`quiet` 是至少要静止的毫秒数（不小于 `quietMs`）。在途的数据请求到答复交到页面手里才算完。
- `snapshot()`：拍一张。
- `act(action)`：一次操作（同 `actions` 里的一个，写成 `{ type: 'dom', … }` 或 `{ type: 'key', … }`）。
- `run()`：`goto`、等静止、第一张、`precheck`、操作、再等静止、再拍一张。`capture()` 用的就是它。
- `close()`：幂等。

`engine.capture(job)` 是 `open` + `run` + `close`。`engine.stats()` 只有计数：`opened`、`done`、`failed`、`refused`、`active`、`peak`、`ms`、`launches`、`browser`。`engine.close()` 幂等：在收的几页一起收掉，浏览器关掉；关了以后再 `open` 是 `CLOSED`。

出错都是带 `code` 的 `Error`：`BAD_JOB`、`BAD_PATH`、`LIMIT`、`CLOSED`、`TIMEOUT`、`SNAPSHOT`、`NAVIGATION_BLOCKED`。

## 边界

- 引擎里的令牌是宿主给的替身。真凭证只在宿主答复数据请求时加上；页面带来的凭证、Cookie 不替宿主转发，也不写进日志。
- 新的浏览器上下文：cookie、本地存储都是空的，这次收完什么都不留。预置的本地存储只写进源站自己的文档。
- 页面自己的网络请求不经过服务工作线程（工作线程里的请求不在拦截范围里）。弹窗改成在当前页跳转；脚本自己在定时器里开的新页面不开。
- 这不是通用 sanitizer，也不是授权体系：鉴权、登录、限流、审计、部署策略归宿主。
- 关掉沙箱、放开 `requestOrigins`、把数据请求原样转给源站，都是宿主的决定。

回归在 `test/`：不启动浏览器的一层（选项、任务、上限、关闭）和真浏览器的一层（数据请求只经宿主、源站接口只见到真凭证、操作重放、跳到没点名的主机被拒、预置存储只写进源站文档），见 [test/README.md](../test/README.md)。
