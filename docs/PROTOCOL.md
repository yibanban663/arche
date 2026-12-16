# 边缘与收 DOM 的服务之间的对话

边缘（`edge/edge.js`）要新收一页时找引擎。缺省的接法是经收 DOM 的服务（`service/collector.js`）：边缘是 WebSocket 的客户端，服务只挂在内部网络上、不发布端口，连接要带共享密钥。引擎开在边缘自己进程里的时候（`RBI_ENGINE=local`）不走网络，消息原样直接递过去——两半是同一套代码：服务那一半在 `service/channel.js`，边缘那一半在 `collect` 里。

## 连接

- `GET /ws`，请求头 `authorization: Bearer <共享密钥>`。路径不对、密钥不对的连接直接断开，不开任何页。
- 消息都是 JSON 文本，一条上限 2 MiB。
- 一条连接就是一次收页：`hello` → 第一张 → 操作 → 再拍 → 放手。连接断了，这一页就关了。放手时边缘说留的（`release { keep: true }`），这一页冻着留给同一个人的下一次收页（见下面 `again`）。

## 一次收页

```mermaid
sequenceDiagram
  participant E as 边缘
  participant C as 收 DOM 的服务
  participant O as 源站
  E->>C: hello { path, storage, collector: { sid, job, again?, fresh?, quiet?, expectCalls? } }
  C->>O: 打开这一页（这个人留着的那一页正停在要的路径上、也没要求从头做，就不打开，解冻，第一张用最近那一张）
  O-->>C: 数据请求
  C->>E: POST /rbi/data { job, call }
  E->>O: 拿这个人的真凭证去取
  O-->>E: 数据
  E-->>C: { status, headers, body }
  C-->>O: 喂回页面
  E->>C: hello { collector: { …, early?, more? } }
  C-->>E: dom-snapshot（early: true——打开之后页面刚变了、稳了一小会儿的样子；宿主要了才有）
  C-->>E: dom-snapshot（early: true, more: true——之后页面又变了一段的；宿主要了才有，最多 more 张）
  C-->>E: dom-snapshot（页面静止之后）
  C-->>E: sync-ready { kept? }
  E->>C: dom / key（访客的操作）
  E->>C: collect { id, wait, early?, more? }
  C-->>E: dom-snapshot（early: true——操作之后页面刚变了、稳了一小会儿的样子；宿主要了才有）
  C-->>E: dom-snapshot（early: true, more: true——之后页面又变了一段的；宿主要了才有，最多 more 张）
  C-->>E: dom-snapshot（页面静止之后）
  C-->>E: collect-done { id, ok, settled, path }
  E->>C: release { keep? }
```

## 边缘 → 服务

| type | 字段 | 用途 |
|---|---|---|
| `hello` | `dpr, w, h, path, lang, langs?, tz, collector: { sid, job, storage, again?, fresh?, quiet?, expectCalls?, early?, more? }` | 开一页。必须是第一条。`collector.storage` 是宿主给的本地存储（里面是替身凭证）；`job` 是边缘给这次收页的编号，数据请求按它找回；`sid` 是会话号。缺了任务号、会话号、存储的不开页：回 `error COLLECTOR_DENIED`。`collector.quiet`：这一次收页的静止窗口（毫秒）；不给就是引擎自己的。`collector.expectCalls`：这一页往常有几个数据请求（只有个数）；还没到这个数，静止窗口是引擎的长窗口（`quietLongMs`，没开就是平常的）。`collector.early: true`：打开一页也先发一帧（`RBI_EARLY_OPEN`）——页面打开之后先记下那一刻的样子当基准，和等静止同时看，变了、稳了一会儿就先拍一张、带 `early` 发出去，然后照常等静止、拍停稳的那一张（同 `collect` 的 `early`，只是不等操作）。`collector.more`（整数）：接着发——先发了一帧以后最多再发几帧，同 `collect` 的 `more`。`collector.again: true`：接着用这个会话号留着的那一页。它正停在 `path` 上：不打开、不等、不拍，解冻之后第一张就是它冻起来之前拍的最近那一张（回话里带 `kept`）；停在别处，先把它打开到 `path`。`collector.fresh`：接着用的时候也先把它打开到 `path`，从头做起——宿主要在新打开的这一页上对骨架，或者要把一串操作从头重放 |
| `dom` | `kind, path?, id?, value?, more?` | 一次操作：`click`、`input`、`change`。有结构位置就用位置，没有就用编号。`more: true`：后面还有一步——这一步带出来的数据请求都回来了再做下一步 |
| `key` | `key, text?, action?, more?` | 一次按键；`action: 'up'` 是抬起。`more` 同上 |
| `collect` | `id, wait, early?, more?` | 等页面静止（至少 `wait` 毫秒）再拍一张。`id: 0` 是边缘核对骨架的那一次：第一张拍了之后页面没再动过（元素的次序没变、中间没有做过操作、没有数据请求在途或者刚回来）就不再等、不再拍，只回 `collect-done`，边缘拿第一张核对。`early: true`（`id` 不是 0）：先发一帧——和等着静止同时看，操作之后页面头一回变了、又稳了一小会儿（没有数据请求在途、刚回来），先拍一张、带 `early` 发出去，然后照常等静止、拍停稳的那一张；页面在 0.8 秒里没变，或者已经静止了（停稳的那一张马上就到），就不多拍这一张。`more`（整数，`RBI_MORE_FRAMES`）：先发了一帧以后接着看，这一张之后页面又变了、又稳了一小会儿，再拍一张、带 `early`、`more` 发出去，最多再发这么多张；页面不再变、或者先静止了，就不接着发 |
| `release` | `keep?` | 放手：这一页关掉。`keep: true`：这一页冻着留给这个会话号（服务得开着 `RBI_KEEP_PAGE_MS`）；到时间就关，新来的收页不够用时也先关它，留不成照样关。只给访客自己的页说留 |

同一条连接上的消息按来的先后处理：操作先于后面那一次拍。

## 服务 → 边缘

| type | 字段 | 用途 |
|---|---|---|
| `dom-snapshot` | `path, title, html, css, docClass, docAttrs, docStyle, bodyClass, bodyAttrs, bodyStyleAttr, docType, live, timing, kept?, early?, more?` | 一份没有源站脚本的文档。每一次收页的每一张都带样式（这里不留会话状态）。`kept: true` 只出现在接着用他留着的那一页、而且没有重新打开的时候：这一张就是上一次的那一张，这一页上之前替他做过的操作都还在。`early: true` 只出现在“先发一帧”的那一张上（见 `collect` 的 `early`）：它后面还有停稳的那一张，宿主别把它当成结果。`more: true` 只出现在“接着发”的那几张上（见 `collect` 的 `more`）：先发的那一帧之后、停稳的那一张之前的，后面同样还有停稳的那一张。`live` 是这一页开过几条实时连接（WebSocket；引擎拦不住，只数着），只有个数。`timing` 是到这一张为止各段用了多少毫秒（只有整数，见 [API.md](API.md)“拿到的文档”），原样带过去 |
| `sync-ready` | `kept?` | 第一张已经发了。`kept` 同上 |
| `collect-done` | `id, ok, settled, path` | `collect` 做完了。`settled` 是 `quiet`（页面静止了）或 `timeout`（等满了） |
| `error` | `code, terminal?` | `COLLECTOR_DENIED`（没给够东西，带 `terminal`）、`LIMIT`（同时在收的页到了上限）、`NAVIGATION_BLOCKED`（要的地址或源站跳去的地方不在许可的源里）、`TIMEOUT`（哪一步没在时限内完成）、`SNAPSHOT`（拍不出文档）、`CLOSED`（引擎已经关了）、`CAPTURE_FAILED`（别的错）。出错之后这一页就关了 |

边缘那边的次序：

1. 收到第一张 `dom-snapshot`：没有操作要转、也不要求多等，这一张就是结果，放手。
2. 否则等到 `sync-ready`：访客手上是填好的页面时先 `collect { id: 0, wait: 200 }`，拿他真实的页面对一对骨架（页面没动过就是第一张，动过才再拍一张）；对得上再转操作，对不上把真实页面给他、操作丢掉。
3. 转操作（`dom`、`key`），然后 `collect { id: 1, wait: 300 }`（开着 `RBI_EARLY_FRAME`、这一位要先发一帧的带 `early: true`）；`collect-done` 之后拿最近一张。带 `early` 的那一张不当结果：先给访客换上，停稳的那一张随后再给。
4. `release`（访客自己的页收成了带 `keep: true`）。

## 页面里的数据请求

页面发的 fetch、xhr、SSE、WebSocket 不发给源站。服务把每一个转给边缘：

`POST <边缘>/rbi/data`，请求头 `x-collect-secret`，正文 `{ job, page, call: { method, url, type, headers, body } }`。`headers` 只带内容类型、`accept` 和自定义头（`x-` 开头、`x-xy-` 除外）：页面手里的替身令牌、Cookie 不带。

- 边缘回 `200 { status, headers, body, b64: true }`（正文 base64）：喂回页面。
- 边缘回 `403`（不转）或 `410`（不认识这个任务）：页面收到 403，计在 `denied` 里。
- 边缘没答上来（过了时限，缺省 14 秒；或者连不上）：这不算“不转”。页面收到 504 / 502，计在 `failed` 里。

边缘拿这个人的真凭证去源站取，答复原路喂回。真凭证只在这一步加上。

## 探活

`GET /healthz` 回 `{ ok: true, engine: { … } }`，里面只有计数。
