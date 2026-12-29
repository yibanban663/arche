# Arche 3.3 图形化一键安装部署与全球网站测试台 (`installer/`)

提供 **Windows 单文件图形化 `.exe`** 与 **Linux / macOS 图形化 `.sh`**，支持一键安装部署、全球任意网站一键切换隔离测试、0-JS 实时安全体检与一键彻底卸载。

## 1. Windows（官方标准安装包 + 原生商业级桌面客户端）

- **官方安装与卸载包（推荐）**：从 GitHub Releases 下载 **`Arche-3.3-Setup-win64.exe`**（~10 MB，纯白无边框安装/卸载向导，免管理员权限安装到 `%LOCALAPPDATA%\Programs\Arche 3.3`，自动创建桌面与开始菜单快捷方式、注册 Windows「设置 → 已安装的应用 / 控制面板卸载程序」，并附带独立 `Uninstall.exe` 支持一键零残留卸载）。
- **绿色免安装单文件版**：从 GitHub Releases 下载 **`Arche-3.3-Installer-win64.exe`**（~7.5 MB 单文件，基于原生 Win32 + WebView2 封装，内置多分辨率 Arche 盾牌图标、Windows 文件版本元数据、`asInvoker` + `PerMonitorV2` 高分屏清单，双击免 UAC 弹窗秒开，**不弹任何浏览器窗口**）。
- **无边框纯白商业桌面体验**：
  - 集成一体化极简纯白可拖拽标题栏 + Windows 11 原生圆角与阴影 + 原生最小化/最大化/关闭按钮，彻底禁用网页右键审查、DevTools、地址栏与浏览器快捷键。
  - 点击右上角「**打开隔离视窗**」直接拉起 Arche 原生隔离视窗承载隔离目标站，全链路与商业客户端一致。
- **双运行模式自动适配**：
  - **本机免 Docker 极速模式（默认推荐体验）**：直接复用本机 Node.js 与 Chrome / Edge，无需启动 Docker Desktop，实测 **1.4 秒即可拉起并隔离访问全球任意网站**。
  - **Docker 生产沙箱模式**：启动 Docker Desktop 后自动构建并运行非 root（`uid=10042`）+ `seccomp-chromium` 生产隔离容器，与 186 生产交付环境完全一致。
- **内置四大工作台**：
  - **一键安装部署**：选定运行模式、端口、隔离档位（`iframe-mux` / `strict`）与默认网址，一键拉起服务。
  - **全球网站测试台**：输入全球任意网址（或点击内置 12 个全球/国内热门站点快捷标签），实测 1.3 秒一键切换测试并运行 5 项安全与 0-JS 体检。
  - **实时运行监控**：实时查看热/温/冷会话、引擎内存占用、源站 JS 拦截与非法 WS 拦截计数。
  - **一键彻底卸载**：一键停止进程/删除容器、可选清理镜像与本地配置目录，系统零残留。

### 本地自行编译 `.exe`（Go 1.22+，零第三方依赖）

```powershell
cd installer/gui
$env:GOOS='windows'; $env:GOARCH='amd64'; $env:CGO_ENABLED='0'
go build -ldflags="-H=windowsgui -s -w" -o ..\..\Arche-3.3-Installer-win64.exe .
```

## 2. Linux / macOS（图形化 `.sh`）

```bash
# 图形化交互菜单（自动启用 whiptail 弹窗或全彩终端菜单）
bash installer/install-arche.sh

# 启动浏览器纯白图形化 Web 控制台（:18299）
bash installer/install-arche.sh --ui

# 非交互一键命令
bash installer/install-arche.sh --install --url https://cn.bing.com --port 18210
bash installer/install-arche.sh --switch-url https://github.com
bash installer/install-arche.sh --status
bash installer/install-arche.sh --uninstall --purge
```
