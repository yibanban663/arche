//go:build windows

package main

import (
	"bytes"
	"compress/gzip"
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"

	webview2 "github.com/jchv/go-webview2"
	"golang.org/x/sys/windows/registry"
)

//go:embed ui/setup.html
var uiFS embed.FS

//go:embed payload/arche-desktop.exe.gz
var payloadGz []byte

const (
	appDisplayName = "Arche 3.3 原刻"
	appVersion     = "3.3.1"
	appPublisher   = "Arche Security"
	appExeName     = "Arche 3.3 原刻.exe"
	uninstExeName  = "Uninstall.exe"
	uninstallKey   = `Software\Microsoft\Windows\CurrentVersion\Uninstall\Arche33Desktop`
)

func init() {
	runtime.LockOSThread()
}

var (
	modUser32                    = syscall.NewLazyDLL("user32.dll")
	modDwmapi                    = syscall.NewLazyDLL("dwmapi.dll")
	procGetWindowLongPtrW        = modUser32.NewProc("GetWindowLongPtrW")
	procSetWindowLongPtrW        = modUser32.NewProc("SetWindowLongPtrW")
	procCallWindowProcW          = modUser32.NewProc("CallWindowProcW")
	procSetWindowPos             = modUser32.NewProc("SetWindowPos")
	procShowWindow               = modUser32.NewProc("ShowWindow")
	procReleaseCapture           = modUser32.NewProc("ReleaseCapture")
	procSendMessageW             = modUser32.NewProc("SendMessageW")
	procSetForegroundWindow      = modUser32.NewProc("SetForegroundWindow")
	procDwmExtendFrameIntoClient = modDwmapi.NewProc("DwmExtendFrameIntoClientArea")
	procDwmSetWindowAttribute    = modDwmapi.NewProc("DwmSetWindowAttribute")
	origWndProc                  uintptr
	pendingSelfCleanDir          string
)

const (
	gwlStyle        = ^uintptr(15)
	gwlpWndProc     = ^uintptr(3)
	wsCaption       = 0x00C00000
	wsThickFrame    = 0x00040000
	wsMinimizeBox   = 0x00020000
	wsSysMenu       = 0x00080000
	swpNoSize       = 0x0001
	swpNoMove       = 0x0002
	swpNoZOrder     = 0x0004
	swpFrameChanged = 0x0020
	swRestore       = 9
	swMinimize      = 6
	wmNCCalcSize    = 0x0083
	wmNCLButtonDown = 0x00A1
	htCaption       = 2

	dwmwaWindowCornerPreference = 33
	dwmwaBorderColor            = 34
	dwmwcpRound                 = 2
)

type dwmMargins struct{ Left, Right, Top, Bottom int32 }

func setupWndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	if msg == wmNCCalcSize && wParam != 0 {
		return 0
	}
	ret, _, _ := procCallWindowProcW.Call(origWndProc, hwnd, msg, wParam, lParam)
	return ret
}

func applyFramelessDialog(hwnd uintptr) {
	style, _, _ := procGetWindowLongPtrW.Call(hwnd, gwlStyle)
	style = (style &^ (wsCaption | wsThickFrame)) | wsMinimizeBox | wsSysMenu
	procSetWindowLongPtrW.Call(hwnd, gwlStyle, style)

	cb := syscall.NewCallback(setupWndProc)
	origWndProc, _, _ = procSetWindowLongPtrW.Call(hwnd, gwlpWndProc, cb)

	margins := dwmMargins{0, 0, 0, 1}
	procDwmExtendFrameIntoClient.Call(hwnd, uintptr(unsafe.Pointer(&margins)))

	corner := uint32(dwmwcpRound)
	procDwmSetWindowAttribute.Call(hwnd, dwmwaWindowCornerPreference, uintptr(unsafe.Pointer(&corner)), unsafe.Sizeof(corner))

	borderCol := uint32(0x00EAE2DC)
	procDwmSetWindowAttribute.Call(hwnd, dwmwaBorderColor, uintptr(unsafe.Pointer(&borderCol)), unsafe.Sizeof(borderCol))

	procSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0, swpFrameChanged|swpNoMove|swpNoSize|swpNoZOrder)
}

func hideCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}

func defaultInstallDir() string {
	localApp := os.Getenv("LOCALAPPDATA")
	if localApp == "" {
		if home, err := os.UserHomeDir(); err == nil {
			localApp = filepath.Join(home, "AppData", "Local")
		}
	}
	return filepath.Join(localApp, "Programs", "Arche 3.3")
}

func desktopDir() string {
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, "Desktop")
	}
	return filepath.Join(os.Getenv("USERPROFILE"), "Desktop")
}

func startMenuFolder() string {
	appData := os.Getenv("APPDATA")
	if appData == "" {
		if home, err := os.UserHomeDir(); err == nil {
			appData = filepath.Join(home, "AppData", "Roaming")
		}
	}
	return filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", appDisplayName)
}

func getInstalledDir() (string, bool) {
	k, err := registry.OpenKey(registry.CURRENT_USER, uninstallKey, registry.QUERY_VALUE)
	if err != nil {
		return "", false
	}
	defer k.Close()
	dir, _, err := k.GetStringValue("InstallLocation")
	if err != nil || dir == "" {
		return "", false
	}
	if _, err := os.Stat(filepath.Join(dir, appExeName)); err == nil {
		return dir, true
	}
	return dir, true
}

func psQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func createShortcut(lnkPath, targetPath, args, workDir, iconPath, desc string) error {
	_ = os.MkdirAll(filepath.Dir(lnkPath), 0o755)
	script := fmt.Sprintf(`
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut(%s)
$sc.TargetPath = %s
$sc.Arguments = %s
$sc.WorkingDirectory = %s
$sc.IconLocation = %s
$sc.Description = %s
$sc.Save()
`, psQuote(lnkPath), psQuote(targetPath), psQuote(args), psQuote(workDir), psQuote(iconPath), psQuote(desc))
	cmd := exec.Command("powershell", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script)
	hideCmd(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("create shortcut failed: %v (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func browseFolderDialog(initial string) string {
	script := fmt.Sprintf(`
Add-Type -AssemblyName System.Windows.Forms
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = '选择 Arche 3.3 原刻 安装目录'
$d.SelectedPath = %s
if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }
`, psQuote(initial))
	cmd := exec.Command("powershell", "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", script)
	hideCmd(cmd)
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	p := strings.TrimSpace(string(out))
	if p != "" && !strings.HasSuffix(strings.ToLower(p), "arche 3.3") {
		p = filepath.Join(p, "Arche 3.3")
	}
	return p
}

func stopRunningArche(installDir string) {
	// Stop installed desktop app (do NOT kill our own setup/uninstaller PID!)
	for _, img := range []string{appExeName, "Arche-3.3-Installer-win64.exe"} {
		cmd := exec.Command("taskkill", "/F", "/IM", img)
		hideCmd(cmd)
		_ = cmd.Run()
	}
	// Stop native Arche Node/Chrome engine if running
	pidDirs := []string{}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		pidDirs = append(pidDirs, filepath.Join(home, ".arche-v3"))
	}
	if installDir != "" {
		pidDirs = append(pidDirs, filepath.Join(installDir, ".arche-v3"))
	}
	for _, d := range pidDirs {
		if b, err := os.ReadFile(filepath.Join(d, "native.pid")); err == nil {
			pid := strings.TrimSpace(string(b))
			if pid != "" {
				cmd := exec.Command("taskkill", "/F", "/T", "/PID", pid)
				hideCmd(cmd)
				_ = cmd.Run()
			}
			_ = os.Remove(filepath.Join(d, "native.pid"))
		}
	}
	// Stop Docker container if Docker happens to be running
	dk := exec.Command("docker", "rm", "-f", "arche-v3-blink")
	hideCmd(dk)
	_ = dk.Run()
	time.Sleep(350 * time.Millisecond)
}

type installReq struct {
	Dir             string `json:"dir"`
	CreateDesktop   bool   `json:"createDesktop"`
	CreateStartMenu bool   `json:"createStartMenu"`
	AutoLaunch      bool   `json:"autoLaunch"`
}

type opResp struct {
	OK         bool     `json:"ok"`
	Error      string   `json:"error,omitempty"`
	InstallDir string   `json:"installDir,omitempty"`
	Steps      []string `json:"steps,omitempty"`
}

func doInstall(req installReq) opResp {
	dir := strings.TrimSpace(req.Dir)
	if dir == "" {
		dir = defaultInstallDir()
	}
	if len(payloadGz) == 0 {
		return opResp{OK: false, Error: "安装包缺少内嵌主程序数据"}
	}

	steps := []string{}
	stopRunningArche(dir)

	if err := os.MkdirAll(dir, 0o755); err != nil {
		return opResp{OK: false, Error: "无法创建安装目录：" + err.Error()}
	}

	// 1. Decompress embedded desktop app
	gz, err := gzip.NewReader(bytes.NewReader(payloadGz))
	if err != nil {
		return opResp{OK: false, Error: "解压主程序失败：" + err.Error()}
	}
	appPath := filepath.Join(dir, appExeName)
	f, err := os.OpenFile(appPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		gz.Close()
		return opResp{OK: false, Error: "写入主程序失败（请确认应用已关闭）：" + err.Error()}
	}
	written, err := io.Copy(f, gz)
	gz.Close()
	f.Close()
	if err != nil {
		return opResp{OK: false, Error: "写入主程序失败：" + err.Error()}
	}
	steps = append(steps, fmt.Sprintf("已安装主程序 %s (%.2f MB)", appExeName, float64(written)/1024.0/1024.0))

	// 2. Copy self as Uninstall.exe inside installDir
	uninstPath := filepath.Join(dir, uninstExeName)
	if selfExe, err := os.Executable(); err == nil && selfExe != "" {
		if !strings.EqualFold(filepath.Clean(selfExe), filepath.Clean(uninstPath)) {
			if raw, err := os.ReadFile(selfExe); err == nil {
				_ = os.WriteFile(uninstPath, raw, 0o755)
			}
		}
	}
	steps = append(steps, "已写入独立卸载程序 Uninstall.exe")

	// 3. Desktop shortcut
	if req.CreateDesktop {
		deskLnk := filepath.Join(desktopDir(), appDisplayName+".lnk")
		if err := createShortcut(deskLnk, appPath, "", dir, appPath+",0", "Arche 3.3 原刻 — 零适配浏览器隔离桌面客户端"); err == nil {
			steps = append(steps, "已创建桌面快捷方式「Arche 3.3 原刻」")
		}
	}

	// 4. Start Menu shortcuts + Windows Uninstall registry
	if req.CreateStartMenu {
		smDir := startMenuFolder()
		_ = createShortcut(filepath.Join(smDir, appDisplayName+".lnk"), appPath, "", dir, appPath+",0", "启动 Arche 3.3 原刻")
		_ = createShortcut(filepath.Join(smDir, "卸载 "+appDisplayName+".lnk"), uninstPath, "--uninstall", dir, uninstPath+",0", "彻底卸载 Arche 3.3 原刻")
		steps = append(steps, "已添加开始菜单快捷方式（含卸载入口）")
	}

	k, _, err := registry.CreateKey(registry.CURRENT_USER, uninstallKey, registry.SET_VALUE)
	if err == nil {
		_ = k.SetStringValue("DisplayName", appDisplayName)
		_ = k.SetStringValue("DisplayVersion", appVersion)
		_ = k.SetStringValue("Publisher", appPublisher)
		_ = k.SetStringValue("InstallLocation", dir)
		_ = k.SetStringValue("DisplayIcon", appPath+",0")
		_ = k.SetStringValue("UninstallString", fmt.Sprintf(`"%s" --uninstall`, uninstPath))
		_ = k.SetStringValue("QuietUninstallString", fmt.Sprintf(`"%s" --silent-uninstall`, uninstPath))
		_ = k.SetDWordValue("EstimatedSize", 18500)
		_ = k.SetDWordValue("NoModify", 1)
		_ = k.SetDWordValue("NoRepair", 1)
		k.Close()
		steps = append(steps, "已注册到 Windows「设置 → 已安装的应用 / 卸载程序」")
	}

	if req.AutoLaunch {
		cmd := exec.Command(appPath)
		cmd.Dir = dir
		_ = cmd.Start()
		steps = append(steps, "已自动启动 Arche 3.3 原刻 客户端")
	}

	return opResp{OK: true, InstallDir: dir, Steps: steps}
}

type uninstallReq struct {
	RemoveData bool `json:"removeData"`
}

func doUninstall(req uninstallReq) opResp {
	dir, _ := getInstalledDir()
	if dir == "" {
		if selfExe, err := os.Executable(); err == nil {
			cand := filepath.Dir(selfExe)
			if _, err := os.Stat(filepath.Join(cand, appExeName)); err == nil {
				dir = cand
			}
		}
	}
	if dir == "" {
		dir = defaultInstallDir()
	}

	steps := []string{}

	// 1. Stop running processes & engine
	stopRunningArche(dir)
	steps = append(steps, "已停止正在运行的 Arche 3.3 桌面端与隔离引擎")

	// 2. Remove Desktop & Start Menu shortcuts
	_ = os.Remove(filepath.Join(desktopDir(), appDisplayName+".lnk"))
	_ = os.RemoveAll(startMenuFolder())
	steps = append(steps, "已删除桌面快捷方式与开始菜单目录")

	// 3. Remove Windows Uninstall Registry entry
	_ = registry.DeleteKey(registry.CURRENT_USER, uninstallKey)
	steps = append(steps, "已从 Windows「已安装的应用 / 卸载程序」注销")

	// 4. Remove app binary & optional user data
	_ = os.Remove(filepath.Join(dir, appExeName))
	if req.RemoveData {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			_ = os.RemoveAll(filepath.Join(home, ".arche-v3"))
		}
		_ = os.RemoveAll(filepath.Join(dir, ".arche-v3"))
		steps = append(steps, "已清理本地配置与 WebView2 缓存目录")
	}

	// 5. Remove installDir directly if not running from inside it, otherwise schedule clean self-deletion on exit
	selfExe, _ := os.Executable()
	if selfExe != "" && strings.HasPrefix(strings.ToLower(filepath.Clean(selfExe)), strings.ToLower(filepath.Clean(dir))) {
		pendingSelfCleanDir = dir
		steps = append(steps, "退出向导后将自动清空安装目录（零残留）")
	} else {
		_ = os.RemoveAll(dir)
		steps = append(steps, "已彻底删除安装目录："+dir)
	}

	return opResp{OK: true, InstallDir: dir, Steps: steps}
}

func scheduleDirCleanup(dir string) {
	if dir == "" {
		return
	}
	script := fmt.Sprintf("Start-Sleep -Seconds 2; Remove-Item -LiteralPath %s -Recurse -Force -ErrorAction SilentlyContinue", psQuote(dir))
	cmd := exec.Command("powershell", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script)
	hideCmd(cmd)
	_ = cmd.Start()
}

func wv2DataDir() string {
	// Put setup wizard's ephemeral WebView2 cache in %TEMP% (never inside installDir so uninstall deletes installDir cleanly!)
	d := filepath.Join(os.TempDir(), "arche-setup-wv2")
	if os.MkdirAll(d, 0o755) == nil {
		probe := filepath.Join(d, ".p")
		if os.WriteFile(probe, []byte("ok"), 0o600) == nil {
			_ = os.Remove(probe)
			return d
		}
	}
	if exe, err := os.Executable(); err == nil {
		d2 := filepath.Join(filepath.Dir(exe), ".arche-setup-wv2")
		_ = os.MkdirAll(d2, 0o755)
		return d2
	}
	return d
}

const initLockJS = `
document.addEventListener('contextmenu', function(e) {
  if (e.target && e.target.tagName === 'INPUT') return;
  e.preventDefault();
});
document.addEventListener('keydown', function(e) {
  const k = (e.key || '').toLowerCase();
  if (k === 'f5' || k === 'f12' || ((e.ctrlKey || e.metaKey) && (k === 'r' || k === 'p' || k === 's' || k === 'u'))) {
    e.preventDefault();
  }
}, true);
`

func main() {
	flagUninstall := flag.Bool("uninstall", false, "Open uninstall wizard")
	flagSilentInstall := flag.Bool("silent-install", false, "Silent install to default or -dir")
	flagSilentUninstall := flag.Bool("silent-uninstall", false, "Silent uninstall")
	flagDir := flag.String("dir", "", "Target install directory")
	flagNoLaunch := flag.Bool("no-launch", false, "Do not auto-launch after silent install")
	flag.Parse()

	if *flagSilentInstall {
		res := doInstall(installReq{
			Dir:             *flagDir,
			CreateDesktop:   true,
			CreateStartMenu: true,
			AutoLaunch:      !*flagNoLaunch,
		})
		b, _ := json.MarshalIndent(res, "", "  ")
		fmt.Println(string(b))
		if !res.OK {
			os.Exit(1)
		}
		return
	}
	if *flagSilentUninstall {
		res := doUninstall(uninstallReq{RemoveData: true})
		b, _ := json.MarshalIndent(res, "", "  ")
		fmt.Println(string(b))
		if pendingSelfCleanDir != "" {
			scheduleDirCleanup(pendingSelfCleanDir)
		}
		if !res.OK {
			os.Exit(1)
		}
		return
	}

	selfExe, _ := os.Executable()
	mode := "install"
	if *flagUninstall || strings.Contains(strings.ToLower(filepath.Base(selfExe)), "uninstall") {
		mode = "uninstall"
	}

	// Serve embedded wizard HTML on an ephemeral loopback port
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		os.Exit(1)
	}
	defer ln.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		data, _ := uiFS.ReadFile("ui/setup.html")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(data)
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	uiURL := fmt.Sprintf("http://127.0.0.1:%d/", ln.Addr().(*net.TCPAddr).Port)
	title := "Arche 3.3 原刻 · 安装向导"
	if mode == "uninstall" {
		title = "Arche 3.3 原刻 · 卸载向导"
	}

	w := webview2.NewWithOptions(webview2.WebViewOptions{
		Debug:     false,
		AutoFocus: true,
		DataPath:  wv2DataDir(),
		WindowOptions: webview2.WindowOptions{
			Title:  title,
			Width:  720,
			Height: 560,
			IconId: 1,
			Center: true,
		},
	})
	if w == nil {
		os.Exit(1)
	}
	defer w.Destroy()

	hwnd := uintptr(w.Window())
	if hwnd != 0 {
		applyFramelessDialog(hwnd)
	}

	var lastInstallDir string

	_ = w.Bind("__setupDrag", func() {
		w.Dispatch(func() {
			if hwnd != 0 {
				procReleaseCapture.Call()
				procSendMessageW.Call(hwnd, wmNCLButtonDown, htCaption, 0)
			}
		})
	})
	_ = w.Bind("__setupMin", func() {
		w.Dispatch(func() {
			if hwnd != 0 {
				procShowWindow.Call(hwnd, swMinimize)
			}
		})
	})
	_ = w.Bind("__setupClose", func() {
		w.Terminate()
	})
	_ = w.Bind("__setupInfo", func() map[string]any {
		instDir, installed := getInstalledDir()
		return map[string]any{
			"mode":         mode,
			"defaultDir":   defaultInstallDir(),
			"installed":    installed,
			"installedDir": instDir,
			"hasPayload":   len(payloadGz) > 0,
		}
	})
	_ = w.Bind("__setupBrowse", func(cur string) string {
		return browseFolderDialog(cur)
	})
	_ = w.Bind("__setupRunInstall", func(req installReq) opResp {
		res := doInstall(req)
		if res.OK {
			lastInstallDir = res.InstallDir
		}
		return res
	})
	_ = w.Bind("__setupRunUninstall", func(req uninstallReq) opResp {
		return doUninstall(req)
	})
	_ = w.Bind("__setupLaunchApp", func() bool {
		d := lastInstallDir
		if d == "" {
			d, _ = getInstalledDir()
		}
		if d == "" {
			d = defaultInstallDir()
		}
		appPath := filepath.Join(d, appExeName)
		cmd := exec.Command(appPath)
		cmd.Dir = d
		return cmd.Start() == nil
	})

	w.Init(initLockJS)
	w.Navigate(uiURL)
	if hwnd != 0 {
		go func() {
			w.Dispatch(func() {
				procShowWindow.Call(hwnd, swRestore)
				procSetForegroundWindow.Call(hwnd)
			})
		}()
	}
	w.Run()

	if pendingSelfCleanDir != "" {
		scheduleDirCleanup(pendingSelfCleanDir)
	}
}
