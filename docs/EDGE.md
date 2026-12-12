# 边缘

边缘对人。访客的连接止在这里；要新的页面时找引擎，数据请求由它拿这个人的真凭证去源站取。凭证只在边缘进程的内存里，不发给任何浏览器。

```
边缘 edge/edge.js（node edge/edge.js）
  ├── 对访客：登录、换文档、交回操作、静态资源、一份固定脚本（public/rbi.js）
  ├── 对引擎：缺省经收 DOM 的服务（service/collector.js）；RBI_ENGINE=local 时开在本进程里
  └── 状态目录：清单 manifest.json、样子 shapes.json
```

## 起法

```
# 收 DOM 的服务（只挂在内部网络上，不发布端口）
RBI_ORIGIN=https://your-site.example RBI_COLLECT_SECRET=<至少 16 个字符> \
RBI_EDGE_URL=http://edge:18135 node service/collector.js

# 边缘
RBI_SITE=/path/to/site.js RBI_COLLECT_SECRET=<同一个密钥> \
RBI_COLLECT_URL=ws://collector:18136/ws node edge/edge.js
```

小一点的部署可以把引擎开在边缘自己的进程里：边缘不设 `RBI_COLLECT_URL`，改设 `RBI_ENGINE=local`，不起服务。

## 站点配置

站点的东西只在一个模块里：地址、登录、登录结果里怎么取出角色、空壳路径。`RBI_SITE` 给它的路径，样子见 [edge/site/example.js](../edge/site/example.js)。配置里不写凭证。边缘入口、`edge/lib/`、固定脚本里搜不到站点的键名和路径（`npm run check` 会核）。

| 字段 | 含义 |
|---|---|
| `origin` | 源站地址 |
| `loginPath` / `homePath` | 没登录的人去的那一页；登录之后落地的第一页（每个角色都给） |
| `loginRequest(username, password)` | 替访客向源站换令牌的请求。方法、路径、头、请求体照源站自己的来 |
| `loginResult(status, json)` | 取出 `{ token, user: { username, display_name, role } }`；没换到回 `{ status, msg }` |
| `storage({ fake, user })` | 引擎页面里预置的本地存储：`fake` 是替身令牌，`user` 是登录结果里的那几样。只放界面要显示的非凭证信息 |
| `held` | 只留空壳的页面：照常渲染，页面自己的数据接口一个都不转 |
| `shellRules` | 空壳页面、登录页也放行的接口（`GET /路径`）：外壳要用的 |
| `viewport` | 引擎页面的视口 |
| `locale` | 引擎页面的语言和时区（`lang`、`tz`，可选 `tzOffsetMin`） |

## 访客能拿到什么

- 去掉源站脚本的页面文档，加边缘自己的固定脚本（`/rbi-<编号>.js`，不含任何站点业务）。
- 固定脚本只做三件事：点按、输入变成操作交给边缘重放；站内链接向边缘要那一页；把新文档换到页面上。手上还在忙（上一次还没回来）的时候访客又做的排着，完了接着发——链接只认最后点的那个，点按要先看一眼他点的那个元素还在不在，不在就不替他点、跟他说一声。
- 样式：同源样式表的正文由边缘自己去源站取，拼进文档；取不到的那一张少掉，别的不受影响。
- 静态资源 `/m/<路径>`：只给收过的页面、样式里引用到的；源站脚本文件永远不给。
- 发出之前先解析再写回（`edge/lib/clean.js`）：脚本、事件属性、`javascript:`、外站地址、内嵌框架不留；文字按 HTML 转义。

访客的入口：

| 路径 | 用途 |
|---|---|
| `POST /rbi/enter` | 登录：边缘替访客向源站换令牌，令牌不出边缘 |
| `POST /rbi/leave` | 退出 |
| `GET <页面>` | 整页打开 |
| `POST /rbi/page`、`GET /rbi/page?path=` | 固定脚本换文档 |
| `POST /rbi/act` | 交回操作（点按、输入、选择、回车一类的按键）；值限长，元素用结构位置 |
| `GET /m/<路径>` | 静态资源 |
| `GET /healthz` | 探活：只有计数 |

## 清单和样子

- **清单**（`manifest.json`）：哪些页面可以给、哪些接口可以转、哪些资源可以给。还没有清单是侦察模式：每页都给，照着页面真正发出的请求学；`POST /rbi/admin/learn {"on":false}` 关掉之后，清单以外的不给、不转。
- **样子**（`shapes.json`）：登录后按角色留的样子，见 [role-shape.md](role-shape.md)。样子已经在的打开不去收页、不占同时收页的名额；边缘用这个访客自己的凭证按样子记下的接口取数据，把槽填进样子。抠不干净的页面不共用，退回按人收。
- **后台收样子给访客让路**：为抠样子在后台再收的那几次（第一个来的人收完之后抠这一页、操作之后落地的一页、只是去了另一页的点击、模板账号预先收）不和访客抢浏览器。访客在用的时候（有请求还没回，或者刚拿到页面不到 1.5 秒）不开新的收页；收到一半访客又来了就停；后台那一次已经开跑了、访客紧接着要收页，那一次当场停下，页马上放开。停下的都过 15 秒再来，不算抠失败。已经有人挂着等这次收页的（同角色同页，第一个人触发的），开门不等那 1.5 秒。所以访客一页接一页走得快的时候，一页的样子要等他回到这一页停一停才抠得出来。开门之前最多等 30 秒，等满了照样开，开了就不再让路：访客一个接一个的时候，样子不能一直抠不出来。

## 管理入口

`/rbi/admin/*` 要请求头 `x-collect-secret`（与收 DOM 的服务共用的密钥）。

| 入口 | 用途 |
|---|---|
| `GET /rbi/admin/state` | 计数、清单、样子的概况 |
| `POST /rbi/admin/learn {"on":true\|false}` | 侦察模式开、关 |
| `POST /rbi/admin/share {"page":"/路径形态","on":…}` | 这一页人人相同：跨账号也给同一份。缺省一个都没有 |
| `POST /rbi/admin/per-person {"page":"/路径形态","on":…}` | 这一页按人收：有样子也不用，也不再去收样子（两个账号核对不过的页这样退回去） |
| `POST /rbi/admin/forget` | 清清单；样子一起清，登录页下一回重新收 |
| `POST /rbi/admin/shell-check` | 去看源站外壳的资源文件名：变了（连着两次看到同一个新的）所有角色的样子作废，按角色重收 |

模板账号由环境变量 `RBI_TEMPLATE_ACCOUNTS` 给（一个角色一组），不写进仓库、清单、日志、样子文件。`RBI_TEST_SESSIONS=1` 时才有压测用的会话入口和只读重放的入口，正式对外不开。

## 环境变量

| 变量 | 缺省 | 含义 |
|---|---|---|
| `RBI_SITE` | 必填 | 站点配置模块的路径 |
| `RBI_ORIGIN` | 配置里的 | 源站地址。给了就用它（验收时把边缘指向另一层用） |
| `RBI_COLLECT_SECRET` | 必填 | 与收 DOM 的服务、管理入口共用的密钥，至少 16 个字符 |
| `RBI_COLLECT_URL` | `ws://rbi-collector:18136/ws` | 收 DOM 的服务的地址。`RBI_ENGINE=local` 时不填 |
| `RBI_ENGINE` | `remote` | `local`：引擎开在边缘进程里 |
| `RBI_CHROME` / `RBI_NO_SANDBOX` | 无 | 只在 `local` 时：浏览器程序的位置；`RBI_NO_SANDBOX=1` 关掉浏览器沙箱（只在拿不到用户命名空间的环境里用） |
| `RBI_STATE_DIR` | `/state` | 清单、样子放哪 |
| `RBI_PORT` / `RBI_BIND` | `18135` / `0.0.0.0` | 监听端口、地址 |
| `RBI_MAX_PAR` | `6` | 同时在收的页面上限。到了排一小会儿队，队满或等太久回“忙”。不要靠调大它当完成 |
| `RBI_MAX_QUEUE` / `RBI_QUEUE_MAX_MS` | `200` / `20000` | 队多长、最多等多久 |
| `RBI_JOB_TIMEOUT_MS` | `30000` | 一次收页多久算超时 |
| `RBI_SESSION_TTL_MS` / `RBI_MAX_SESSIONS` | `7200000` / `2000` | 会话多久不用作废、最多留几个 |
| `RBI_PAGE_TTL_MS` / `RBI_PAGE_CACHE_MAX` | `5000` / `200` | 收下的同一份页面给多长时间（刷新拿到的仍是新数据）、最多留几份 |
| `RBI_UPSTREAM_TIMEOUT_MS` | `15000` | 去源站取一次最多多久 |
| `RBI_SHAPES` | 开 | `0`：不用样子，都按人收 |
| `RBI_SHAPE_RETRY_MS` | `600000` | 抠不干净的页面过多久再试 |
| `RBI_SHAPE_QUIET_MS` | `1500` | 后台收样子给访客让路：访客拿到页面之后多久没有新请求，后台才开始为抠样子收页 |
| `RBI_SHAPE_GATE_MS` | `30000` | 每个后台收样子的任务开门之前最多等访客多久；等满了照样开，开了就不再让路 |
| `RBI_SHAPE_YIELD_MS` | `15000` | 后台收样子让了路之后过多久再试 |
| `RBI_SHELL_PATH` / `RBI_SHELL_CHECK_MS` | 登录页 / `60000` | 盯源站外壳的哪一页、多久看一次 |
| `RBI_SCRUB_ORIGIN` | 开 | `0`：页面文字里出现的源站地址不换成圆点 |
| `RBI_TEMPLATE_ACCOUNTS` | 无 | 模板账号（JSON） |
| `RBI_TEST_SESSIONS` | 无 | `1`：压测用的会话入口（只在试运行、只绑回环时开） |
| `RBI_DEBUG` | 无 | `1`：排查用的行（只有路径、长度、计数） |

边缘重启会清掉内存里的登录；清单和样子在状态目录里，重启不丢。
