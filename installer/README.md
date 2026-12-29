# Arche 3.3 图形化一键安装部署与全球网站测试台 (`installer/`)

提供 **Windows 单文件图形化 `.exe`** 与 **Linux / macOS 图形化 `.sh`**，支持一键安装部署、全球任意网站一键切换隔离测试、0-JS 实时安全体检与一键彻底卸载。

## 1. Windows（图形化单文件 `.exe`）

- **直接下载**：从本仓库 GitHub Releases 下载 `Arche-3.3-Installer-win64.exe`（零依赖单文件，无需安装运行库）。
- **使用方式**：确保 Docker Desktop 已启动，**双击运行 `Arche-3.3-Installer-win64.exe`**，自动以独立桌面窗口打开暗夜玻璃态图形控制台：
  - **一键安装部署**：选定端口、隔离档位（`iframe-mux` / `strict`）、内存上限与默认网址，点按钮一键拉取、构建并启动非 root 沙箱容器。
  - **全球网站测试台**：输入全球任意网址（或点击内置 12 个全球/国内热门站点快捷标签），一键切换测试并运行 5 项安全与 0-JS 体检。
  - **实时运行监控**：实时查看热/温/冷会话、Chromium PSS 内存、源站 JS 拦截与非法 WS 拦截计数。
  - **一键彻底卸载**：一键停止并删除容器、可选清理镜像与 `~/.arche-v3` 配置，系统零残留。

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

# 启动浏览器暗夜图形化 Web 控制台（:18299）
bash installer/install-arche.sh --ui

# 非交互一键命令
bash installer/install-arche.sh --install --url https://cn.bing.com --port 18210
bash installer/install-arche.sh --switch-url https://github.com
bash installer/install-arche.sh --status
bash installer/install-arche.sh --uninstall --purge
```
