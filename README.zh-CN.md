<p align="center">
  <img src="docs/assets/logo.png" width="144" alt="原刻">
</p>
<h1 align="center">原刻 Arche</h1>
<p align="center">源站脚本只在引擎里跑。访客拿到的是没有脚本的文档。连接停在边缘。</p>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

原刻是虚影里的页面引擎，代号 Arche。边缘对人。它认人，留下真凭证，转发这个人的数据，不按人留浏览器。引擎只在要新收一页时跑源站脚本，收完就放开浏览器。访客拿到的是这份文档，不是源站程序。

## 架构

```mermaid
flowchart TB
  访客[访客浏览器]
  边缘[边缘]
  引擎[引擎]
  源站[源站]

  访客 -->|只有这一条连接| 边缘
  边缘 -->|要新的一页，只带替身令牌| 引擎
  引擎 -->|数据请求回到边缘| 边缘
  边缘 -->|这个人自己的真凭证| 源站
  源站 -->|只返回数据| 边缘
  边缘 -->|喂回这一次收页| 引擎
  引擎 -->|没有源站脚本的文档，然后放开| 边缘
  边缘 -->|文档加边缘自己的脚本| 访客
```

边缘里没有浏览器。引擎不对人。引擎里的令牌是随机替身，真凭证只在边缘补上。

## 一次访问

- 登录页是一份文档，大家用。打开它不按人开浏览器。
- 登录在边缘完成。真凭证留在边缘。
- 登录后的页面，这个角色已经有样子，就用这个人的凭证取数据，填进样子，不占浏览器。
- 还没有样子时，这个角色收一次，再收一遍做对照。同角色的人等抠完的样子，再用自己的数据填。他们拿不到第一个人填好的那一页。抠不干净，就按这个人收，只发给他自己。
- 只是去另一个已有样子的页的点击，用这个人的凭证填那一页，不再收。输入、停在本页、落到带编号的地址，仍在引擎里重放，只发给这个人。

样子按角色和页面形态留，不按账号留。低权限不读高权限的样子。收页时的业务原文不留在样子里。填进去的文字和属性按 HTML 转义，链接只填回站内路径。

## 现状

方法是通用的。眼前这个源站只用来验证，页面和字段不能写进规则。换源站只改边缘上的站点配置：地址、登录、角色字段和空壳路径。

已经能指回接口的列表页，打开不再为每个人开浏览器。有的页是空壳。有的样子没有槽。对不上接口、两边差得极大的块仍按人收。

只是去另一个已有样子的页的点击，可以记下从哪到哪。同角色再点，用这个人自己的凭证填目标页，不再为他开浏览器。带输入、停在本页、落到带编号的地址，仍按人收。

样子还没成时，大约 80 个人同时打开同一页、每人收一次，能在排队时限里拿到。那不是连接数上限，也不是现在已有样子的页的数字。样子成了之后，几十人同时打开，新收可以是 0。

两个不同账号、同一个角色，同时打开过主列表和第二个列表页，各 40 个会话：新收是 0；每份文档里都是本人那一行的值，没有另一个人的；落盘的样子里两个人的值都没有。页面自己算出来、指不回接口字段的格子留空。另有两个列表页没有通过同样的核对，照旧按人收。

完工路线和逐项检查写在 [接着干](docs/standing.md)。顺序是：两个不同账号核对主列表，不过就停；核对过了再按同一条通用规则学习「只是去另一页」；图形黑块和图点击要么修好且不放回脚本和外站地址，要么写明哪一格指不回接口所以留空；对不上的块继续按人收；源站换版本只按角色重收一次。

完成要同时满足：两个账号的槽只等于本人的字段，规则里没有源站专名；第二个列表页用同一套规则也能过；已核实的跳转第二个人点时新收是 0，数据是他自己的；输入和带编号的落地仍按人收。然后停。不要加矢量，不要加每人一个浏览器。

## DOM 不是矢量

DOM 是现在这条。发出去的是文档，访客的浏览器自己排版、自己画。文字还是文字，输入框还是输入框。

矢量是另一条。引擎把已经画好的结果录成绘制指令或 SVG，访客只重放这张画面。文档不发出去。点哪里、怎么输入，都要在画面旁边另做。画面只在那一刻成立，下一张不同的画面要重新录，绘制也不能关。图片、画布、视频在矢量里仍是位图。

两条都不把源站脚本交给访客。差别是访客手里拿着文档，还是拿着某一个时刻的画面。

## 这个仓库

引擎是一个库。边缘只在要新收一页时调用它。引入包不会监听端口，也不会自己启动浏览器。宿主创建引擎实例，用完关闭。这个实例是边缘后面的引擎，不是按每个访客留着的浏览器。宿主可以让刚收完的一页冻着留几秒钟，留给同一个人的下一次收页（`keepAliveMs`，见 [API.md](docs/API.md)）：有时间上限和数量上限，不挡新来的收页。

```
lib/       引擎：createEngine(options) 开一页，拿回一份没有源站脚本的文档            docs/API.md
service/   收 DOM 的服务：替边缘开着引擎，只挂在内部网络上                              docs/PROTOCOL.md
edge/      对人的那一层：登录、会话、真凭证、按角色留样子、发出前的净化、
           访客固定脚本、站点配置                                                        docs/EDGE.md
blink-vm/  Arche 3.3 无光栅真 Blink 裂脑隔离引擎（iframe-mux / strict / 加密 Redis / L0） blink-vm/README.md
installer/ 商业级原生桌面客户端、Windows 官方安装/卸载包 (.exe) 与 Linux/macOS (.sh)     installer/README.md
docs/      standing.md、roadmap.md、arche-3.0-true-blink.md、ARCHITECTURE_GRADUATION_GATE.md
test/      不启动浏览器的单测，和对着合成源站的真浏览器用例                              test/README.md
tools/     检查脚本；走查每一步的读数 → 六个体验数（只出数）                            tools/ux-metrics.js
```

## Arche 3.3（`blink-vm/`）原生桌面客户端、一键安装卸载与全球网站测试

`blink-vm/` 基于上游无修改 `chrome-headless-shell`（无光栅模式）实现生产级浏览器隔离（186 8C/14.7G 实测：8 GiB 容器 `iframe-mux` 模式 **1,500 热会话 / 4.58 MB 每活页**、60 站公网首屏 **60/60**、控件答复 **26 ms**、403 降 **83%**、**0** 源站 JS 泄露；详细数据见 [docs/arche-3.0-true-blink.md](docs/arche-3.0-true-blink.md)）。

### Windows：官方标准安装/卸载包 & 原生纯白桌面客户端

前往 [GitHub Releases（`v3.3.1-installer`）](https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer) 下载：

- **官方标准安装包（推荐）**：**`Arche-3.3-Setup-win64.exe`**（~10 MB）
  - 纯白无边框原生安装/卸载向导，免管理员权限安装到 `%LOCALAPPDATA%\Programs\Arche 3.3`，自动创建桌面与开始菜单快捷方式，并正式注册到 **Windows「设置 → 应用 → 已安装的应用」/「控制面板 → 卸载程序」**。
  - 内置独立卸载程序 `Uninstall.exe`，可从系统设置、开始菜单或再次双击安装包一键彻底卸载，自动停止引擎与进程并清空安装目录与缓存，系统零残留。
- **绿色免安装单文件版**：**`Arche-3.3-Installer-win64.exe`**（~7.5 MB，下载即双击运行）。

客户端基于 **Win32 + WebView2 原生无边框封装**（内置多分辨率 Arche 盾牌图标、`VS_VERSION_INFO` 版本属性与 `asInvoker` + `PerMonitorV2` 高分屏清单，免 UAC 弹窗、不依赖外部浏览器窗口）：

- **双运行模式自动适配**：
  - **本机免 Docker 极速模式**：直接复用本机 Node.js 与 Chrome / Edge，无需启动 Docker Desktop，秒级拉起并隔离测试全球任意 HTTP/HTTPS 站点。
  - **Docker 生产沙箱模式**：开启 Docker Desktop 后一键构建并运行非 root（`uid=10042`）+ `seccomp-chromium.json` + `no-new-privileges` 生产隔离容器。
- **独立原生隔离视窗**：点击「打开隔离视窗」直接拉起 Arche 原生视窗访问隔离目标站，不弹外部浏览器，完整保留 `X-Frame-Options: SAMEORIGIN` 与严格 CSP。
- **四大工作台**：
  - **一键安装部署**：选择运行模式、端口、隔离档位（`iframe-mux` / `strict`）与默认目标站，一键拉起服务（底部无冗余调试日志框，状态以右下角轻提示反馈）。
  - **全球网站测试台**：输入全球任意网址（或点选内置 12 个热门站点快捷标签）秒级热切测试，并支持 5 项安全与 0-JS 实时体检（首屏外壳、CSP、`/rbi/m/*.js` 403、`/rbi/stats` 401、`/rbi/x/` SSRF 403）。
  - **实时运行监控**：实时查看热/温/冷会话、引擎内存占用、源站 JS 拦截与非法 WS 拦截计数。
  - **一键彻底卸载**：一键停止本机引擎与 Docker 容器，可选清理镜像与本地配置目录。

### Linux / macOS：图形化 `.sh` 与独立二进制

```bash
# 图形化交互菜单（自动启用 whiptail 弹窗或全彩终端菜单）
bash installer/install-arche.sh

# 启动纯白图形化 Web 控制台 (:18299)
bash installer/install-arche.sh --ui

# 非交互一键命令
bash installer/install-arche.sh --install --url https://cn.bing.com --port 18210
bash installer/install-arche.sh --switch-url https://github.com
bash installer/install-arche.sh --status
bash installer/install-arche.sh --uninstall --purge
```

也可直接从 [GitHub Releases（`v3.3.1-installer`）](https://github.com/yibanban663/arche/releases/tag/v3.3.1-installer) 下载独立 Linux 二进制 **`arche-installer-linux-amd64`**。更多说明与本地源码编译方式见 [installer/README.md](installer/README.md)。

**Node.js ≥ 22.12 · Apache-2.0**

```
RBI_ORIGIN=https://your-site.example RBI_COLLECT_SECRET=<共享密钥> node service/collector.js
RBI_SITE=/path/to/site.js RBI_COLLECT_SECRET=<共享密钥> node edge/edge.js
```

没有站点配置、只给回源地址也能起：`RBI_ZEROCONF=1` 加 `RBI_ORIGIN`，其余按缺省（这时登不了）。见 [EDGE.md](docs/EDGE.md)“只给回源地址”。

当前版本是 [CHANGELOG](CHANGELOG.md) 的头一个标题，README 里不再重复写。源码版本不代表已发布 npm。当前为实验阶段的依赖包，兼容性与安全边界见 [API.md](docs/API.md)。

0.30.0 删掉了按访客留浏览器的镜像和它的画布指令流、帧通道、上传、热页、共看页、退出交接，演示和混淆字体，连同那一套测试和工具。内嵌图形上的点击修复在里面。细目见 [CHANGELOG](CHANGELOG.md)。

## 现在这个包做什么

边缘在要新收一页时调用本包：在浏览器里跑源站脚本，拍下没有源站脚本的文档，然后关掉这一页。人只连边缘。本包缺省不按访客留会话（宿主可以让刚收完的一页冻着留几秒钟，有上限，见 API.md），不把页面收成图片条带，也不在访客里用影子树重放画布。

## 许可证

代码采用 [Apache-2.0](LICENSE)。Logo 来源见[视觉资源说明](docs/assets/README.md)。
