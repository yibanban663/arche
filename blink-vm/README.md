# Arche 3.3 — True-Blink Rasterless Split-Browser RBI Engine (`blink-vm/`)

基于上游无修改 `chrome-headless-shell`（无光栅模式）的生产级浏览器隔离引擎，完整文档与实测数据见 [docs/arche-3.0-true-blink.md](../docs/arche-3.0-true-blink.md)，治理规范见 [docs/ARCHITECTURE_GRADUATION_GATE.md](../docs/ARCHITECTURE_GRADUATION_GATE.md)。

## 目录结构

```text
blink-vm/
├── Dockerfile               # 非 root (uid=10042) 镜像构建文件
├── package.json             # 运行时依赖清单
├── server.js                # 边缘服务入口（多站点托管 / 3 层防 DoS / L0 快照 / 监控）
├── lib/                     # 核心引擎模块
│   ├── blink-bridge.js      # In-Blink DOM/ShadowDOM/Canvas2D/CSS-in-JS 裂脑桥
│   ├── blink-session.js     # strict / shared-shard 会话生命周期与 3 级温/冷管理
│   ├── iframe-mux.js        # Iframe-Mux 多租户宿主复用与 frameId 隔离路由
│   ├── dos-guard.js         # HMAC 签名 Cookie / ws_ticket / 冷唤醒令牌桶 / 双池准入
│   ├── site-registry.js     # 虚影多站点动态注册表与 X-RBI-Upstream 直连
│   ├── state-store.js       # AES-256-GCM 加密 Redis RESP2 冷脱水状态总线
│   ├── net-guard.js         # 共享 Keep-Alive 连接池 / 跨站 SSRF 防护 / LRU 缓存安全校验
│   ├── img-header.js        # Header-Only 图片尺寸解析与 SVG 占位桩
│   ├── phantom.js           # PhantomDOM 2.0 动态字体混淆与 AI 隐形诱饵
│   └── protocol.js          # 二进制/JSON 操作码协议与静态资源白名单
├── public/                  # 访客浏览器轻量执行壳（0 源站 JS）
│   ├── split-client.js      # 真 Blink 指令重放执行器
│   └── l0-lazy.js           # L0 静态页按需点击懒升级探针
├── native/
│   └── arche_ksm.c          # Linux KSM 辅助 LD_PRELOAD 库（可选）
├── tests/                   # 自动化回归与毕业门测试套件
│   ├── test-generality-suite.js   # 7 大现代 Web 技术通用性（8/8）
│   ├── test-v33-full.js           # 多站点 / 6 隔离面 / 加密 Redis / L0 / 防 DoS（6/6）
│   └── test-v33-graduation.js     # SIGKILL 故障切换 / 单人单热页 / 零泄漏 / 并发防串号 / SSRF（4/4）
├── benchmarks/              # 可复现压测脚本
│   ├── bench-v3-ksm.js            # 独立 OS 进程 KSM 压测
│   └── bench-v3-online-500.js     # 500 标签热/温/冷混合压测
└── deploy/                  # 部署脚本与虚影网关模板
    ├── deploy-186-v33.sh
    └── waf-integration/xuying-gateway.conf
```

## 一键图形化安装 / 卸载与全球网站测试

见仓库根目录 [`installer/`](../installer/README.md)：
- **Windows**：双击 `Arche-3.3-Installer-win64.exe`（图形化界面：一键安装、全球任意网址一键切换测试、实时监控与 0-JS 体检、一键彻底卸载）。
- **Linux / macOS**：运行 `bash installer/install-arche.sh`（支持图形化终端菜单 + `--ui` 浏览器暗夜控制台 + `--install` / `--uninstall` 一键命令）。
