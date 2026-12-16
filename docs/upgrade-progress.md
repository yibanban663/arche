# 虚影 / 原刻（RBI）升级进度

- 日期：2026-12-16
- 范围：186 实验环境（`main-62876c40`）+ 仓库 `yibanban663/arche`（v0.67.0）
- 口径：数字都来自实验室同一套 28 步走查、边缘计时行或合成压测；只记数与毫秒，不记页面正文与凭据。
- 关联：[docs/EDGE.md](EDGE.md)、[docs/ux-two-days.md](ux-two-days.md)、[docs/universal-mode-tests.md](universal-mode-tests.md)

## 一、总览

| 方向 | 12/13 → 12/16 的变化 | 状态 |
|---|---|---|
| 延迟 | 合入 #127–#136 十个性能改动，186 全开 | 命中路径 50–250ms；现收页 1.0–1.4s（原 1.5s） |
| 权限 | 替身令牌结构保真 + 页接口表（#125）；`/settings` 学进清单、旧空壳形状删掉 | 已上线；发现“外站调用”硬边界 |
| 通用性 | 零配置启动、角色指纹、直达兜底、重试页、时长/单位槽 | 代码已合；**这四个开关在 186 没开** |
| 并发 | 配置：edge `MAX_PAR=14`、collector `MAX_PAGES=16`、队列 200 / 20s | 合成压测已跑；**真实 80 会话未跑** |
| 形状 | 11 页 / 4 个形状（`/projects` `/skills` `/settings` `/assistant`）；`/beacon` 卡 unfinished | 覆盖 36% |

## 二、延迟

### 2.1 仓库侧（PR 内实测，同一套 28 步走查）

| PR | 改动 | 访客看到的（毫秒） |
|---|---|---|
| #127 | 空白页预热（warmPrepare） | 收页 setup 58–65 → 24–28；整回中位 1523 → 1357 |
| #128 | 请求记录落盘、两回就认 | 重开边缘后：等静止 p50 1205 → 702；整回 1482 → 926；第一帧 1504 → 1073 |
| #129 | 预取不等鼠标；没样子的页也预取收一页 | 侧栏四页第一帧 446/630/170/188 → 116/255/84/109；现收 15 步第一帧 p50 1013 → 255 |
| #130 | 页内先发一帧 | 现收第一帧 p50 1350 → 1171；停稳 1651 → 1289 |
| #131 | 落页备真页 | 页内输入 1914 → 855 |
| #133 | 打开一页也先发一帧 | 停稳不变（1403→1423）；地图页不变 |
| #134 | 只发变了的那一块（DELTA） | **真站没有变快**（每遍只出 1 回）；缺省关 |
| #135 | 先发帧稳住时间 120→50ms | 再省约 100ms |
| #136 | 输字不等 | 清空筛选 787 → 475/502；停稳 1608 → 909/873；筛选仍 500–600（源站自己 140） |

### 2.2 186 当前（12/16 15:00 快照）

- 收页均 1370ms（6 次）；计时 n=4：`ctx 455 / setup 130 / goto 599 / settle 3200 / shot 175 / callMs 1099 / tidy 230 / pack 54`
- 填充 avg 62ms（fill 10 次，fillCalls 26）
- 预取/备用帧/落页备真页已开；`RBI_DELTA` 未开（建议不要开）

### 2.3 剩余瓶颈

1. **settle（等静止）**：4 个样本合计 3200ms，是现收页最大一段；短窗口/长窗口已调到 150/600ms，但 `/beacon` 这类 150 个请求的页仍要 2s+；
2. **首访无预取**：1.0–1.4s，只能靠“预取 + 先发帧”把感知压到 0.3–0.6s；
3. **2 核**：并发时排队；
4. 两次“先发帧”的实测收益在 10–25%，**收益远小于预取**（1013→255）；后续优化应优先投预取覆盖与形状覆盖，而不是继续加两段式。

## 三、权限与通用性

### 3.1 已修并上线

- **替身令牌结构保真**（#125）：JWT 的 `role/permissions/scope/exp` 原样保留、`sub/email/name` 按会话换假名；不透明令牌用 `RBI_REAL_TOKEN_IN_ENGINE=1` 兜底。
- **页接口表**：页面自己请求过的 GET 记在 `pages[<页面>].rules`（收页时记，填页只放行这一页记过的 + 全局旧清单）。清单里每页有 5–9 条。
- **`/settings`**：从 `held` 移除 → 学进清单（7 条接口）→ 删旧空壳形状 → 新形状 8 槽 / 5 留空。之后设设置页能加载（待最终确认）。
- `/assistant/sessions/*` 也补进了清单与页接口表。

### 3.2 发现的问题

1. **外站调用被拒 142/178（80%）**：原因全是 `other origin`。计数里是助手页在调外部工具服务（MCP / 检索）：
   ```
   GET /mcp.gzmpc.com（简道云私有部署 v11.12.5）
   GET /106.55.66.193 易行宝商旅平台（ve 平台）
   GET /sqlmap-demo.pcap    GET /challenge.onnx
   ```
   这是“页面直接调第三方”的边界：安全上正确（外站不出），功能上助手页的工具在镜像里不可用。
2. **形状覆盖 4/11**：`/beacon` 因 150 请求 + 3721 节点卡 unfinished；`/projects/*`、`/campaigns`、`/dashboard`、`/reports`、`/users` 无形状；`/assistant` 报过 `reason=error`。
3. **填槽留空**：`/projects` 6/8、`/settings` 5/8（`RBI_SHAPE_TEXT` 没开；开了也要重抠）。
4. **四个通用性开关在 186 没开**：`RBI_SHAPE_TEXT`、`RBI_REACH`、`RBI_RETRY_PAGE`、`RBI_ROLE_FP`。表现：整页输地址打开没走过的页会 404（“这一页没有开放”）、超时/忙时回一段 JSON、有留空、无角色站点分组退化为单组。
5. 旧空壳页按 `shellRules` 只放行两条接口；把页从 `held` 拿掉后若不进清单会 404——已通过“先学再删形状”修好。

## 四、并发

### 4.1 配置

| 项 | 186 |
|---|---|
| edge | 2 核 / 1GiB；`MAX_PAR=14`；`MAX_QUEUE=200`；`QUEUE_MAX_MS=20000` |
| collector | 6 核 / 6GiB；`MAX_PAGES=16`；`WARM_PAGES=1` |
| 当前会话 | 2；空闲时 running=0、queued=0、busy=0 |

### 4.2 合成压测（12/16，仓库自带 stack；80 个“人”用测试会话各算各的账号，3 核）

| 场景 | 结果 |
|---|---|
| **形状填充 80 并发**（`/projects`） | **80/80 成功**；p50 **184ms**，p95 **291ms**，wall 312ms；80 次填；无 busy/queue |
| 同上，照 186 的开关（预取/先发帧/落页备真页/输字流） | 80/80 成功；p50 **166ms**，p95 **262ms**，wall 277ms |
| **按人收 80 并发**（noShapes） | 8 成功、**72 个 503**，wall 2.7s；renders 80、renderFail 72 |

**解读**：
- 填充路径并发没问题（合成页；真实页更大，预计 2 核下 p50 约 0.5–1s，需真实压测确认）；
- 按人收的 503 来自**测试台 collector 并发 8 < edge MAX_PAR 14**（collector 满了直接回绝、不排队）——说明一条规则：**edge `MAX_PAR` 必须 ≤ collector `MAX_PAGES`**；186 是 14/16，不会这样；
- 186 的 80 个按人收：14 并发 × 约 1.4s → 尾部约 8–9s（和 12/13 的 8.8s 对得上）；尾部的队超过 20s 会回 503，而 `RBI_RETRY_PAGE` 没开 → 回一段 JSON。
- **真实 80 会话压测还没有跑**（新构建）：`rw_load.sh` 需要 `METIS_USER/METIS_PW`（不落盘）。建议组：`fill20 fill80 hold20 person5 person10 person20 beacon10 type10 type20`。

**12/13 旧构建的真实站点基线（同一套压测，fill80 = 80 人同时开 `/projects`）**：

```
wallMs=8863  n=80  min=498  p50=8811  p90=8828  p99=8839  max=8839
statuses={200:80}  collects=0  cacheHits=0  busy=0
edge-load CPU 峰值 185%，内存 569MB；机器可用内存最低 11.7GB
```

即：旧构建 80 个“人”同时开同一个已填好的列表页，中位 **8.8s**；新构建（预取/先发帧/重排/落盘等）还没在真实站点上测过同一组。**这是当前最重要的待测项。**

**队列推算（186 现配置）**：`MAX_PAR=14`、`MAX_QUEUE=200`、`QUEUE_MAX_MS=20000`、`MAX_PAGES=16`。
80 个按人收并发 → 14 个在跑，其余排队；按每个 ~1.4s 算，最后一个约等 **8–9s**；若个别页 >20s 会回 503。

### 4.3 并发风险

- 预取（含 eager/capture）+ 落页备真页 + 预热都在额外开浏览器，2 核下会和访客收页抢资源；
- `PREFETCH_CAPTURE` 开时，80 并发首访可能“预取 + 真实”双份收页（`prefetch capture calls` 已限制 300 次）；
- `MAX_QUEUE=200` 相对 80 会话够；强建议开 `RBI_RETRY_PAGE=1`，让等超 20s 的访客拿到“稍后重试”页而不是 JSON。

## 五、简化建议（减少开关、减少问题）

现在的复杂主要不在算法，在**开关多、路径多、概念多**。186 上开着 17 个开关，而真正影响用户的关键四类（留空/直达/错误页/角色）反而没开——**开关本身成了问题来源**。

| # | 复杂点 | 建议 | 收益 |
|---|---|---|---|
| 1 | 17+ 环境变量组合 | 引入**预设** `RBI_UX_MODE=fast|safe|compat`（一组测过的开关），个体开关只做覆盖；CI 把预设当一组跑 | 消除“开错组合”；避免 186 这种“性能全开、通用性全关” |
| 2 | `RBI_DELTA` 无实测收益 | **删除或长期休眠**（doc ID、票、回退整份三套逻辑只为它） | 少一套状态机；少一类“改了没变快”的负担 |
| 3 | 预取 5 个开关（PREFETCH / EAGER / CAPTURE / CALLS_FILE / CALLS_SOON） | 收成 1 个档位（off / hover / eager / eager+capture），calls 记录自动 | 组合从 32 种降到 4 种；#132 这类组合 bug 更难出现 |
| 4 | 时序 6 个开关（QUIET / QUIET_LONG / QUIET_SHORT / EARLY_HOLD / TYPE_PAUSE） | short 由 calls 数自动算；type pause 固定 250ms；只留一个总旋钮 | 少 4 个调参 |
| 5 | 规则 6 个概念（全局 rules / 页 rules / shellRules / held / perPerson / share） | 统一到**每页一张表**：`pages[p].rules` + `noShape` / `noShare` 标志；`shellRules` 并入登录页与空壳页的页规则 | 少两个概念；`held` 与 `perPerson` 合并 |
| 6 | 外站调用硬拒 | 先给页面**分类**（依赖外站的页 → 镜像或直连），不为它加复杂白名单；确有客户要求再做站点级外站白名单 | 把“80% 请求被拒”变成显式策略 |
| 7 | 预热页 + 落页备真页，两套“提前开页” | 只保留**落页备真页**（#131 收益明确）；`warmPages/warmPrepare` 降为可选或只在空闲开 | 少常驻浏览器；少一处抢核 |

**建议的落地顺序**：① 预设 + 打开关键四开关（1–2 天）；② 删 DELTA、合并预取档位（2–3 天）；③ 时序自动（2 天）；④ 规则收敛（3–5 天，需过安全评审）。

## 六、下一步（按优先级）

1. **真实 80 会话压测**（需账号）：
   ```
   METIS_USER=… METIS_PW=… bash /opt/builds/col178/rewrite/rw_load.sh up
   bash /opt/builds/col178/rewrite/rw_load.sh suite fill20 fill80 hold20 person5 person10 beacon10 type10 type20
   ```
   记：中位/p95、503 数、busy/queue、CPU/内存峰值。
2. **打开通用性四开关**（或并入预设）：`RBI_REACH=1`、`RBI_RETRY_PAGE=1`、`RBI_ROLE_FP=1`、`RBI_SHAPE_TEXT=1`（开了要重抠形状才吃满）；256MB 边缘内存不变。
3. **外站调用策略**：先给 `/assistant` 选“镜像档 / 直连 / 不支持”之一，写进站点配置。
4. **简化 PR**：预设、删 DELTA、合并预取（见第五节 1–3）。
5. 清 PR：#113（测试文档）可合；#94、#81–#85 旧 PR 可关。

## 七、快照（12/16 15:00）

```
镜像      arche:main-62876c40（edge 2 核/1GiB，collector 6 核/6GiB）
清单      11 页 / 18 条；页级 4–9 条/页；按人收：/dashboard /reports /users；held: []
形状      ok=4（projects skills settings assistant）；failed=1 pending=1；fill 10 / avg 62ms
统计      renders 6 / ok 6 / fail 0；calls 178；denied 142（other origin 142）；busy 0；queue 0
开关      PREFETCH* PREFETCH_EAGER PREFETCH_CAPTURE* EARLY_FRAME EARLY_OPEN PREPARE_PAGE TYPE_STREAM
          QUIET_LONG=600 QUIET_SHORT=150 EARLY_HOLD=50 WARM_PREPARE CALLS_FILE CALLS_SOON MORPH
未开      SHAPE_TEXT REACH RETRY_PAGE ROLE_FP ZEROCONF DELTA
```
