# Arche 4.0（Firecracker KVM 算存分离）架构审计、三项硬问题分析与毕业验收门

> **当前状态**：`⚠️ Experimental / Pending Graduation Gate`
> 依据 [ARCHITECTURE_GRADUATION_GATE.md](./ARCHITECTURE_GRADUATION_GATE.md)，**Arche 4.0 目前尚未通过全部 8 项毕业门禁，不得作为生产默认引擎替代 Arche 3.3**。本 PR 仅作为独立实验分支供评审、压测与安全审计。

---

## 一、三个硬问题的工程实话与收口方案

### 硬问题 1：跨节点 / 重启后的 Checkpoint 密钥管理（共享 KMS 还是粘性？）

- **当前实现现状（明确缺口）**：
  - [crypto-vault.js](../blink-vm/lib/crypto-vault.js) 当前使用**单进程纯内存随机 `epochKeys`**（默认 15 分钟轮换，保留最近 4 个 Epoch）与**进程内存 `generationTable`**。
  - **直接后果**：
    1. 节点一旦重启，所有已卸载到访客 IndexedDB 的 checkpoint **全部无法解封**（`EPOCH_KEY_DESTROYED`），访客必须冷重连重新加载页面（丢失未提交态/弹窗）；
    2. 在多节点负载均衡集群下，如果用户卸载在 Node A、唤醒落到 Node B，不仅 Epoch 密钥对不上，Node B 上也缺少对应的 `site_<hash>/base.mem`（与 `generationTable` 单调代际表），无法跨节点复活。
- **生产级收口方案（毕业前必选，推荐“双层：共享 KMS/Redis + 一致性哈希粘性”）**：
  1. **密钥与防重放层（共享 Envelope KMS + Redis）**：
     - Epoch Master Key 由独立 KMS（如 HashiCorp Vault / 国密 HSM / 集群统一主密钥 KEK）按 `epochId` 派生并加密存入共享 Redis（TTL = `maxKeptEpochs × epochRotateMs`，到期自动销毁，仍保持前向安全）；
     - `generationTable`（每标签仅 8 字节）写入 Redis（`INCR` / Lua CAS 原子校验消费），确保**跨节点防重放与重启不丢代际**。
  2. **Base 快照一致性与路由层（确定性 Base 版本 + 一致性哈希粘性）**：
     - 即使共享密钥，Firecracker `Diff` 增量页是相对**特定 `base.mem` 字节镜像**做 XOR 打包的；不同节点各自现算的 `base.mem` 内存布局（ASLR、堆地址、时间片）完全不同，**不能混用**！
     - 因此跨节点复活只有两条可行路径：
       - **路径 A（推荐，工程成本低）**：网关层按 `split_sid` 做**一致性哈希粘性路由**（优先回原节点命中本地 `base.mem` 与热备池），同时把 `universal_base` 与热点站 `site_<hash>` 的 `base.mem + base.vmstate` 通过只读对象存储/共享只读 NFS 同步给集群内所有节点（以 `baseSha256` 校验一致性），节点故障漂移时任意节点可按相同 `baseSha256` 镜像完成复活；
       - **路径 B（降级兜底）**：若原节点重启且 `baseSha256` 已失效，`/rbi/checkpoint/restore` 返回明确 `410 BASE_EXPIRED`，前端无缝降级冷重连（保留 `stateStore` 中 Redis 托管的 Cookie/Token，仅丢失瞬时未提交弹窗）。
- **结论**：**当前 v4 尚未通过“跨节点/重启验收门”**，必须在合入生产前补齐共享 KMS/Redis 密钥总线与确定性 `base.mem` 分发，并实测杀进程/跨节点复活通过。

---

### 硬问题 2：客户端大体积 IndexedDB（实测 2.05–54.5 MB，典型登录后 10.8 MB）的合规、配额与清理

- **真实实测体积分布（`10.1.1.186` 实测）**：
  - 轻量/政企页（`10.1.1.192` 登录页、搜狗、中国政府网、博客园）：**`2.05 – 6.72 MB`**；
  - 重型登录后 SPA（`10.1.1.192` `/beacon` 实测）：**`10.8 MB`**；
  - 超重型公网门户/视频站（百度/必应/小米/网易/B 站）：**`24 – 54.5 MB`**；新浪门户达 `68.35 MB` 触发 64 MB 拒绝。
- **四个硬风险点与工程边界**：
  1. **浏览器存储配额与驱逐**：
     - Chrome/Edge 默认单源配额约为可用磁盘 60%，通常可存数十个标签；
     - **Safari / iOS WebKit**：非持久化源配额严苛，且 ITP 会在 **7 天无交互**后整库清空；
     - **无痕/隐私模式**：Chrome 无痕模式配额大幅缩水（常见 100 MB–1 GB 级别），用户多开 10 个重型标签即触发 `QuotaExceededError`；
     - **当前兜底**：`vaultSave()` 失败时安全回退为普通冷休眠，不阻塞页面，但会失去比特级恢复能力。
  2. **清理与客户端磁盘膨胀**：
     - 当前 [split-client.js](../blink-vm/public/split-client.js) 仅在页面启动时清理超过 `4 小时` 的过期条目，缺少**总字节上限（LRU 淘汰）**和**登出时主动 `indexedDB.deleteDatabase('arche4_vault')`**。
     - **毕业前必补**：前端增加硬配额上限（如单源总密文 `<= 64 MB` 或最多 `8` 个标签，超限按最老 `at` LRU 删除）+ 登出/会话失效强制清库。
  3. **网络上行带宽与弱网延迟**：
     - 局域网/光纤下上传 `10.8 MB` 密文约 `0.2–0.5 s`（加上服务端 UFFD 复活 `0.68 s`，实测 `1.17 s`）；
     - **但在 10 Mbps 上行（常见家庭/移动弱网）下，上传 `10.8 MB` 仅传输就需 `8.6 秒`，`30 MB` 需 `24 秒`**，且虚影 Coraza WAF 对 >1 MB 请求体会触发 `bodyInspection=truncated` 告警（已在 186 线上日志实测观察到）。
     - **结论**：密文体积超过 `8–10 MB` 的超重型站点**不适合**走客户端上传，需要设定体积阈值（例如 `> 8 MB` 改为存边缘本地 NVMe/Redis 临时池或直接走 v3.3 冷脱水，不推给浏览器）。
  4. **数据合规与等保/金融审计**：
     - 虽然密文采用 `HKDF-SHA3-256 + AES-256-GCM + ChaCha20-Poly1305` 加密且密钥不落地，但**在金融/政务强合规场景下，客户安全团队可能明令禁止任何形式的“服务端内存快照（即便加密）”落盘到不可控终端浏览器磁盘**（涉及数据主权、终端取证审计、未来密文留存风险）。
     - **结论**：客户端 IndexedDB 卸载必须做成**显式可关闭策略开关**（默认关闭或仅限非高密业务），高密场景必须支持“纯服务端卸载 / v3.3 模式”。

---

### 硬问题 3：KVM / `userfaultfd` / `AF_VSOCK` / `SYS_ADMIN` / `seccomp=unconfined` 攻击面审计

- **当前 `arche-v4` 容器运行权限现状（真实配置，绝不粉饰）**：
  - `--user root` + `--device /dev/kvm` + `--cap-add SYS_ADMIN` + `--security-opt seccomp=unconfined` + `--network host`；
  - 相比 Arche 3.3（`Uid=10042`、`--cap-drop=ALL`、`no-new-privileges`），**容器侧宿主机权限面显著扩大**。
- **逐项攻击面审计**：
  1. **`CAP_SYS_ADMIN` + `seccomp=unconfined` + `root`**：
     - 容器一旦被 Node 层漏洞（如原型污染、依赖 RCE、恶意上游响应解析漏洞）攻破，攻击者等同拥有宿主机 `CAP_SYS_ADMIN` + `/dev/kvm` + `--network host`，**存在容器逃逸到宿主机的直接路径**（如挂载 cgroup/宿主机文件系统、直接操作 host 网络）。
     - **当前原因**：仅为了执行 `unshare -m` + `mount --bind <slotDir> /tmp/fc-run`。
  2. **宿主机内核 CVE 暴露面（已在 186 真实踩坑！）**：
     - Firecracker 依赖宿主机 `/dev/kvm`、`userfaultfd`、`AF_VSOCK` 与大量 `ioctl`/syscall；
     - 在 186（Kylin V10 Linux 4.19）上已**真实复现过宿主机级内核 Panic**：Docker 默认 `RLIMIT_NOFILE=1073741816` 触发 Firecracker `dup2(0, 0x3ffffff7)` 命中 Linux 4.19 `expand_files()` 空指针解引用导致整机连续重启（现已通过 `ulimit -n 4096` 规避，但老内核仍存在其他 `kvm`/`userfaultfd` 潜在内核 bug 风险）。
  3. **Firecracker `jailer` 尚未启用**：
     - `/opt/arche4-fc/bin/jailer` 已下载但当前 [kvm-engine.js](../blink-vm/lib/kvm-engine.js) 直接启动裸 `firecracker`，未通过 `jailer` 做 `chroot` + 独立非特权 UID/GID + cgroup 限额 + Firecracker 内置 seccomp 过滤器隔离。
  4. **`arche4_uffd` / `fc_diff_tool` 原生 C 进程**：
     - 已补齐 `dirty_count <= total_pages` 与 `vms_len <= 16 MiB` 头边界校验及 `-Wall -Wextra` 零告警编译，但仍处理来自外部解封的二进制布局，属于高敏感 C 解析面，应放进独立低权限 UID + seccomp 沙箱。
  5. **`AF_VSOCK` Host 代理（`startVsockUpstreamProxy`）**：
     - 虽然已有私有 IP 正则过滤（拦 `127./169.254./0.0.0.0/localhost/[::1]`），但**未拦截 DNS Rebinding 和 RFC1918 内网段（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）**（因测试源站是 `10.1.1.192`），生产部署必须改为显式目标源站白名单 + 仅放行已注册 `site.origin`。
- **毕业前必须落地的权限收口路线**：
  1. 改用 **Firecracker `jailer` + 独立非特权宿主机 systemd 服务**（或将 `unshare`/`mount` 替换为 Firecracker 原生独立 `uds_path` 或 chroot 路径），彻底取消 `--network host`、`seccomp=unconfined` 与 `CAP_SYS_ADMIN`；
  2. 为 `arche4_uffd`、`fc_diff_tool` 启用非 root 专用 UID + 只读挂载 + seccomp-bpf；
  3. 明确声明支持的**最低宿主机内核基线（Linux >= 5.10 LTS）**，禁止在 Linux 4.19 老内核生产集群启用 v4；
  4. `startVsockUpstreamProxy` 改为严格源站/白名单出站控制，封禁 DNS Rebinding。

---

## 二、Arche 4.0 实测数据与四项验收门现状（`10.1.1.186`，8C / 14G，嵌套 KVM）

| 验收门 | 脚本路径 | 实测原始结果 | 当前门禁状态 |
|---|---|---|---|
| **门 1：E2E（Suites A–D）+ 红队** | [test-arche4-e2e.js](../blink-vm/test-arche4-e2e.js) | • Suite A（2 轮卸载/复活）：Cycle 1 `179.2 ms / 2.05 MB`、复活 `1,433 ms`（服务端 UFFD `660 ms`）；Cycle 2 `287.5 ms / 2.49 MB`、复活 `778 ms`（服务端 `582.4 ms`）；双轮表单输入比特级无损；<br>• Suite B（8 标签）：3 热 + 5 卸载，Tab 0 复活 `1,124 ms`；<br>• Suite C（6 项红队）：裸 WS `471/403`、重放 `403`、1-bit 篡改 `403`、跨用户替换 `403`、`.js` 拉取 `403`（6/6 拦截）；<br>• 典型线上登录后 `/beacon` 观察均值：卸载 **`552.8 ms` / `10.8 MB`**，服务端 UFFD 复活 **`681.0 ms`** | ✅ 单机功能通过（待补跨节点） |
| **门 2：20 站公网零适配基准** | [bench-arche4-public-sites.js](../blink-vm/bench-arche4-public-sites.js) | **15 / 20 全链路通过**（已渲染站 15/16 = 93.8%），**0 源站 JS 泄露**，12/12 含输入框站输入无损；未通过 5 站原因：`yuzhian.com.cn` 外部虚影 WAF 471、`aliyun.com` 阿里云 ESA 反爬、`sina.com.cn` 68.35 MB 超 64 MB 限额、`qq.com` 与 `oschina.net` 第 2 轮超时（第 1 轮已渲染） | 🟡 部分通过（重型站密文过大待设阈值） |
| **门 3：并发与资源稳定性** | [test-arche4-e2e.js](../blink-vm/test-arche4-e2e.js) Suite D | 20 并发硬件隔离 MicroVM 同时在线（`1 vCPU + 512 MiB` 稀疏打洞）：`kvmPssMB = 676.6 MB`，`avgPrivPerVmMB = 21.14 MB`，首帧 `P50 = 816 ms / P95 = 996 ms`，单活跃页空闲 CPU `3.3%`，单事件 `P50 = 2.24 ms`，断连后 `0` 孤儿 VM；尚未完成 100+ 并发与 24h 浸泡压测 | 🟡 仅完成 20 并发验证 |
| **门 4：跨节点 / 重启持久化验收** | 待补 `test-arche4-failover.js` | 当前 Epoch 密钥与 `generationTable` 为纯内存单机存储，重启或跨节点漂移后密文无法复活（降级冷重连） | 🔴 **未通过（毕业硬阻塞项）** |
| **门 5：权限收口与合规门** | 见本文一.2 / 一.3 | 仍使用 `root + SYS_ADMIN + seccomp=unconfined` 且未启用 `jailer`；前端未设 IndexedDB 总量 LRU 限额与登出清库 | 🔴 **未通过（毕业硬阻塞项）** |

---

## 三、毕业前待办清单（未全部勾完前，绝不切换生产默认引擎）

- [ ] 接入共享 KMS/Redis Epoch 密钥与原子 `generationTable`，支持确定性 `base.mem` 分发与 `test-arche4-failover.js`（杀进程 + 跨节点复活）通过
- [ ] 前端 IndexedDB 补齐单源总字节 LRU 上限（默认 `<= 64 MB`）、登出清库与策略开关；服务端对超过阈值（如 `> 8 MB`）的大密文自动改走边缘存储或 v3.3 冷脱水
- [ ] 启用 Firecracker `jailer` + 非特权 UID + seccomp，移除 `CAP_SYS_ADMIN` / `seccomp=unconfined` / `--network host`；`startVsockUpstreamProxy` 收口至白名单
- [ ] 在 Linux >= 5.10 裸金属环境补齐 100+ 并发与 24 小时稳定性浸泡压测
