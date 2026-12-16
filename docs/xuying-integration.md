# 虚影 × 原刻：改造记录与前后端同步清单

- 日期：2026-12-16
- 范围：`yibanban663/arche`（原刻引擎）+ `ZacharyZcR/DynamicDefend`（虚影 WAF 产品）；实验环境
- 口径：只写结构、开关、接口、字段与验收；不含内网地址、主机名、路径、账号与凭据
- 关联：[不做 F5 的演进计划](no-f5-plan.md)、[EDGE.md](EDGE.md)、[升级进度](upgrade-progress.md)

## 0. 摘要

1. **实验环境已把最小虚影栈拉起来**（代理、管理、控制台、授权、Redis、Postgres、ES、RBI 网关），并修掉一个“整份 WAF 策略被拒”的配置问题；现在 **WAF 挡在原刻边缘 / 源站前面**。
2. 验证结果：正常请求透传、SQL 注入返回 403、挑战页生效、带浏览器 UA 访问原刻边缘可跳转登录页；管理控制台可打开。
3. **改造分三条线**：原刻引擎（S0–S7，见 `no-f5-plan.md`）、虚影后端（观察器 / 配置 / 网关接入）、**虚影前端 admin-v3（必须同批同步）**。
4. 当前虚影跑的是旧镜像、旧 RBI 网关；proxy 改源码需 Go 工具链与外网/离线构建条件（现状：无 Go、外网镜像仓库不可达）。
5. 全流程不做 F5（客户端动作本地执行）；不承诺全站原生、全站高并发、数据不可复制。

## 1. 实验环境改造记录（已完成，未改代码、未提 PR）

### 1.1 起最小虚影栈

| 服务 | 作用 | 说明 |
|---|---|---|
| proxy-nginx | 站点入口（HTTP/HTTPS） | 现有 nginx 镜像；对外端口按部署配置 |
| proxy-endpoint | WAF/行为/挑战/分流/审计 | 用现有 rollback 镜像打 `latest` 启动 |
| manage-backend / manage-nginx | 管理 API 与控制台 | 用现有 latest 镜像；控制台可达 |
| license-service | 授权 | 用现有 rollback 镜像 + 实验授权文件 |
| redis / postgres / elasticsearch | 状态、配置、审计 | 已有数据目录；ES 用于审计/规则 |
| rbi-gateway | 虚影侧旧 RBI 网关（镜像内核） | 用现有 `ours-137` 镜像打 `latest`；内网监听，健康检查通过 |

- 旧容器已停 8 天，先备份再清理同名旧容器；按最小集合启动，仅 1 个 proxy 副本。
- 数据：Postgres 为当前站点/租户配置来源；SQLite 为旧数据（已备份，不用于新配置）。

### 1.2 配置修复：整份 WAF 策略被拒 → 全部 421

- 现象：代理启动日志 `[ServerWAF] policy snapshot rejected: build WAF policy for <旧测试域名>: invalid monitor WAF config: unsupported compatibility profile "gwt-rpc"`；随后所有请求 `421 host config not found`。
- 根因：6 个旧测试域名的 WAF 兼容档位里含旧 proxy 不认识的 `gwt-rpc`；**一个域名不合法导致整份快照被拒**。
- 处理：备份 Postgres 后，从这 6 个域名的 `waf_setting.compatibility_profiles` 移除 `gwt-rpc`；重启代理 → 日志 `成功从远程获取配置，共 6 个域名`，无策略拒绝。
- 后续建议：manage 保存前校验兼容档位；proxy 对单域名策略失败做隔离（只拒绝该域名），不要整份拒绝。

### 1.3 站点配置与两档链路

复用两条旧测试域名（保留其他字段）：

| 用途 | 源站/上游 | RBI |
|---|---|---|
| 站点直连（WAF → 源站） | 实验源站 | `rbi_enabled=false` |
| 原刻链路（WAF → 原刻边缘） | 原刻边缘地址 | `rbi_enabled=false`（RBI 由原刻做） |

- 两档都只走 `proxy-endpoint`；原刻链路的入口是虚影，**WAF/挑战/审计在前，原刻的隔离在后**。
- 旧测试域名（旧 RBI 目标）保留未动，待清理。

### 1.4 验证结果（现状）

| 用例 | 结果 |
|---|---|
| 正常访问站点直连 | 透传到源站（源站自己的 401 等状态原样返回） |
| SQL 注入探测 | `403 {"error":"request blocked by security policy"}` |
| 访问原刻链路（curl） | `403` 挑战页（`data-kind="challenge"`） |
| 访问原刻链路（浏览器 UA） | `302`（挑战通过/放行后到原刻登录跳转） |
| 管理控制台 | HTTP 200 |
| proxy 配置 | 6 个域名加载成功；无策略拒绝；健康检查通过 |

### 1.5 备份与回退

- Postgres：`pg_dump` 全库备份（改动前）。
- 旧 SQLite：文件级备份。
- 回退：`docker compose down`（只停虚影栈，不影响原刻边缘）；还原 Postgres 备份；proxy 重启加载旧配置。
- 修改过的 compose/配置已留副本。

### 1.6 当前限制

1. **旧镜像**：proxy / 授权 / 文档 / 入站为 11 月 rollback 镜像；manage 为 11 月底镜像；`rbi-gateway` 为现有引擎镜像。与最新源码不完全一致。
2. **改 proxy 源码的条件**：实验主机无 Go、外网镜像仓库不可达；需先从可达镜像装 Go 并离线构建，或在外网构建后再导入。
3. **RBI 引擎仍是旧的**：`rbi-gateway` 尚未换成原刻；「虚影分流 → 原刻隔离」的合并要改 proxy/gateway 路由。
4. **旧测试域名**未清理（源站不可达时访问会失败）。

## 2. 改造总清单

| 域 | 改动 | 开关/默认 | 验收 |
|---|---|---|---|
| 原刻 | S0 配置：直达兜底、重试页、角色指纹；S1 动作预取/导航学习/回放压短；S2 观察+AUTOLEARN+SELFHEAL；S3 路 B；S4 多副本；S5 可选；S6 简化；S7 虚影集成 | 全部新能力缺省关，按 Gate 打开 | 见 `no-f5-plan.md` G0–G7 |
| 虚影后端 | 观察器（只出元数据）；域名新字段与校验；管理 API；网关/引擎接入；策略单域失败隔离 | 观察/新字段缺省关；按站 opt-in | 见 §3、§6 |
| **虚影前端** | admin-v3 字段、表单、状态面板、文案、mock/测试 | 旧配置兼容；新面板默认折叠/灰度 | 见 §4 |

**硬规则**：后端字段/接口一变，`admin-v3` 的 types/adapters/site-shared/mocks/tests/文案**同批改**；不允许只改后端。

## 3. 虚影后端改造

### 3.1 观察器（只出元数据）

- 复用 `services/proxy/internal/event` 的请求/响应观察与审计抓包，**另起一条元数据通道**：
  - 字段：站点、会话哈希、角色提示、方法、路径、状态、内容类型、大小、参考页（Referer/路由）、外壳 hash、JSON schema 指纹（字段名/类型/集合大小）、耗时；
  - **不落 body、不落值、不落凭据**；内存滚动窗口；按站点 `observe` 开关；出口 Redis/内部 API 给原刻边缘。
- 认证事件只记“登录端点/字段名/令牌与角色位置”，不记值。
- 校验：`observe` 关时零采集；开了无 body/凭据落盘；代理延迟增量目标 ≤5ms。

### 3.2 域名配置与字段

现有：`rbi_enabled`、`rbi_paths`、`rbi_risk`、`rbi_fallback`（迁移 0035/0036/0093）。

建议新增（缺省关，旧配置兼容）：

| 字段 | 取值 | 作用 |
|---|---|---|
| `rbi_engine` | `mirror` / `arche` / `auto` | 隔离引擎：旧镜像 / 原刻 / 自动（按页决定） |
| `rbi_observe` | bool | 开观察器（元数据） |
| `rbi_autolearn` | bool | 首访即学（原刻侧开关，虚影下发） |
| `rbi_selfheal` | bool | 升级自愈（原刻侧，虚影下发） |
| `rbi_external_policy` | `block` / `allowlist` / `direct` | 页面调外站：拒绝 / 白名单 / 该站直连 |
| `rbi_page_status`（只读，状态接口） | 每页：形状/按人收/直连/原因、命中/回退计数 | 控制台展示 |

- `rbi_paths` 空 + `rbi_risk` 关 = 原链路（直连）；`/` = 全站；列表 = 指定路径/子树（沿用现有语义）。
- 写入校验：`rbi_engine=arche` 需原刻边缘可达；`rbi_external_policy=direct` 需显式确认。

### 3.3 网关 / 引擎接入

- 现状：proxy 的 RBI 分流走 `rbi-gateway`（旧引擎，`/ws`、`/m/*`、准入票据、容量 503）。
- 目标：隔离域名在 `rbi_engine=arche` 时，分流到原刻边缘；保留现有准入/容量/故障语义（失败保持隔离、普通流量按路径策略）。
- 需要动：`services/proxy/internal/web_server/service/rbi.go`（分流目标/健康探测/回退）、`rbi_routing.go`、准入票据/透传头、请求转发路径；`rbi-gateway` 或新增适配层负责把准入票据转成原刻会话。
- 回退：`rbi_engine=mirror` 保持旧网关；`auto` 出问题自动回落 mirror。

### 3.4 管理 API/状态（供前端）

建议在现有 domain 配置 API 上增字段；状态接口（示例）：

```json
{
  "domain": "<site>",
  "engine": "arche",
  "observe": true,
  "autolearn": true,
  "selfheal": true,
  "external_policy": "block",
  "fallback": true,
  "pages": [
    {"path": "/projects", "tier": "shape", "hits": 26, "fallbacks": 2, "reason": null},
    {"path": "/beacon", "tier": "capture", "hits": 0, "fallbacks": 0, "reason": "unfinished"}
  ],
  "observation": {"pages": 11, "apis": 18, "stale": false, "last_change": "..."},
  "heal": {"state": "idle", "since": null, "recovered": 0},
  "capacity": {"max_parallel": 14, "queued": 0, "busy": 0}
}
```

## 4. 虚影前端（admin-v3）同步清单

**原则**：字段、接口、默认值、状态、文案、mock、测试同批改；旧站点（新字段缺省）行为不变；敏感操作（切引擎/直连/外站白名单）需二次确认与权限控制。

### 4.1 页面与组件

| 文件 | 改什么 | 验收 |
|---|---|---|
| `web/admin-v3/src/components/rbi.tsx` | 引擎档（镜像/原刻/自动）、观察/自愈开关、外站策略、回退开关；新字段读写与校验 | 保存生效；回读一致；缺省不改变旧行为 |
| `web/admin-v3/src/pages/site/SiteProtection.tsx` | 防护页展示引擎/路径/风险/直连/状态；每页档位与回退原因；观察与自愈进度；容量/健康 | 配置页可配、状态页可看；错误态有提示 |
| `web/admin-v3/src/pages/site/site-shared.tsx` | 字段 schema/默认值/校验（引擎/策略/开关） | 校验失败有明确提示；旧配置可读 |
| `web/admin-v3/src/api/real/adapters.ts` | 新字段映射；枚举/缺省；状态接口解析 | 单测覆盖双向映射 |
| `web/admin-v3/src/api/real/backend.ts` | 请求/响应类型；PUT 字段；状态拉取 | 与后端契约一致 |
| `web/admin-v3/src/api/real/index.ts` | 导出/组合；兼容旧响应 | 旧后端不崩（字段可选） |
| `web/admin-v3/src/mocks/api.ts`、`types.ts`、`scripts/gen-mock.mjs` | mock 数据含新字段与状态样例 | 前端在 mock 下能完整演示 |
| `web/admin-v3/src/components/rbi.test.tsx`、`pages/site/SiteProtection.test.tsx`、`api/real/*.test.ts`、`mocks/smart.test.ts` | 新字段/新状态/默认/回退/保存/权限用例 | 测试通过；旧用例保持 |

### 4.2 字段与交互

- **引擎**：三选一单选（镜像 / 原刻 / 自动）+ 说明“自动=有形状按原刻、否则镜像”；切换需二次确认。
- **路径**：常驻隔离路径（列表/`/`）；风险升档开关（沿用现有）。
- **观察/自愈/首访即学**：高级开关（默认关；开启提示“只收元数据、不收正文与凭据”）。
- **外站策略**：拒绝 / 白名单 / 直连（选直连需明确确认“该站不走隔离”）。
- **状态**：每页一行（路径、档位、命中、回退、原因）；观察（页/接口数、是否过期、最近变更）；自愈（状态、开始时间、已恢复页数）；容量（并发/排队/忙）。
- **降级/错误**：原刻不可达、观察未开、自愈中、授权/容量满，各有中文提示与下一步。

### 4.3 文案与边界（必须同批改）

- 删掉/避免“全站隔离、全站原生、零维护、数据不可复制”等承诺；改为：
  - “全站由 WAF 防护；关键路径可选远程浏览器隔离（高风险页可升档）。”
  - “直连：只过 WAF，不隔离；页面原样给浏览器。”
  - “镜像：每会话隔离浏览器；原刻：按角色形状填充，未命中按人收。”
- 直连/镜像/原刻三档在 UI 上有说明；切换前提示影响（体验/成本/隔离）。
- 任何“只出元数据、不存正文与凭据”的开关旁要有说明与文档链接。
- 状态页不要显示内网地址/凭据/业务原文。

### 4.4 兼容、权限与灰度

- 新字段缺省：`engine=mirror`（等价旧行为）、`observe/autolearn/selfheal=false`、`external_policy=block`；
- 旧配置读取不报错；未升级后端时前端不发送新字段或忽略 400；
- 仅管理员可改引擎/直连/外站策略/观察；操作留审计；
- 新面板默认折叠或按 license/开关显示；灰度站点先看状态再切。

### 4.5 前端验收（六维摘要）

| 维度 | 用例 | 通过线 |
|---|---|---|
| 功能 | 配置读写、三种引擎、观察/自愈/外站、状态展示、回退 | 全部可配可读；保存后状态正确 |
| 正确性 | 旧配置/旧后端兼容；默认值；枚举 | 旧行为不变；缺省不改变链路 |
| 性能 | 配置保存/状态拉取 | 常规内网请求不阻塞页面；状态失败有降级展示 |
| 安全 | 权限、二次确认、敏感信息 | 非管理员不可改；无凭据/内网地址展示 |
| 回退 | 关闭新开关/切回 mirror | 行为回到旧版；页面不报错 |
| 观测 | 保存失败/状态接口失败的提示；审计 | 有明确错误信息；操作可追溯 |

## 5. 原刻侧改造

见 `no-f5-plan.md`：S0 配置、S1 交互加速、S2 观察+AUTOLEARN+SELFHEAL、S3 路 B、S4 多副本、S5 可选边缘动作编译、S6 简化、S7 集成；本次不做 F5。

## 6. 联调与验收（一次交付，按顺序过 Gate）

| 顺序 | 阶段 | Gate |
|---|---|---|
| 1 | 虚影最小栈 + 配置修复 + 两档链路（§1） | WAF 透传、SQLi 403、挑战、原刻链路可达、控制台可达 |
| 2 | 原刻 S0/S1 | G0/G1（见 `no-f5-plan.md`） |
| 3 | 虚影观察器 + 原刻 S2 | 观察元数据契约；无正文/凭据；页↔接口自动入表；升级自愈 |
| 4 | 虚影后端字段/管理 API + 前端同步（§4） | 字段读写、默认兼容、状态展示、组件/API 测试全绿 |
| 5 | 虚影分流接原刻（`rbi_engine=arche`）+ 回退 | 路径×风险分流、隔离内直连 0、故障回落 mirror、审计 |
| 6 | 原刻 S3/S4 | 80 并发 ≤3s（目标 1–2s）；多副本扩展 |
| 7 | 简化/外站/清理 | 预设收口、指标不劣化、测试全绿 |

## 7. 安全、隐私与回退

- 观察器只出元数据（无 body/值/凭据），按站 opt-in，可随时关。
- 不改红线：源站脚本不下发、接口 JSON 不下发、凭证只在边缘、写操作经边缘、残留扫描不放松。
- 虚影配置写入与切换有审计；`rbi_engine`/外站策略切换有二次确认。
- 回退：虚影 `compose down` 不影响原刻；旧网关 `rbi_engine=mirror`；原刻新能力全部开关缺省关；Postgres/SQLite 改动前均有备份。

## 8. 不做与边界

- 不做 F5（客户端动作执行）；不承诺任意交互 <100ms（S1 目标 100–300ms）。
- 不承诺：全站原生、全站高并发、数据不可复制、零维护、升级零感知。
- 不归 RBI：数据复制（脱敏/水印/额度）、盗号/共享（身份风控+并发会话限制）、移动端/直调 API（WAF API 网关）、CC（WAF/清洗）。
- 外站依赖：按页政策分类（白名单/镜像/直连），不自动变通用。

## 9. 索引

- 原刻：`edge/edge.js`、`edge/public/rbi.js`、`edge/lib/roles.js`、`edge/lib/shape/*`、`edge/lib/standin.js`、`edge/lib/pagecalls.js`、`service/collector.js`、`lib/engine.js`；
- 虚影：`services/proxy/internal/web_server/service/rbi.go`、`rbi_routing.go`、`services/proxy/internal/event/*`、`services/rbi-gateway/*`、`services/manage/manager/{models.py,views/domain.py}`、`web/admin-v3/src/{components/rbi.tsx,pages/site/SiteProtection.tsx,pages/site/site-shared.tsx,api/real/*,mocks/*}`；
- 文档：`docs/design/RBI按风险分流.md`（产品仓）、`docs/no-f5-plan.md`、`docs/upgrade-progress.md`（本仓）。
