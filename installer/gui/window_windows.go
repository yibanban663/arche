//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"

	webview2 "github.com/jchv/go-webview2"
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
	procIsZoomed                 = modUser32.NewProc("IsZoomed")
	procReleaseCapture           = modUser32.NewProc("ReleaseCapture")
	procSendMessageW             = modUser32.NewProc("SendMessageW")
	procGetWindowRect            = modUser32.NewProc("GetWindowRect")
	procGetSystemMetrics         = modUser32.NewProc("GetSystemMetrics")
	procSetForegroundWindow      = modUser32.NewProc("SetForegroundWindow")
	procDwmExtendFrameIntoClient = modDwmapi.NewProc("DwmExtendFrameIntoClientArea")
	procDwmSetWindowAttribute    = modDwmapi.NewProc("DwmSetWindowAttribute")
)

const (
	swShowNormal = 1
	gwlStyle        = ^uintptr(15) // -16 (GWL_STYLE)
	gwlpWndProc     = ^uintptr(3)  // -4  (GWLP_WNDPROC)
	wsCaption       = 0x00C00000
	wsThickFrame    = 0x00040000
	wsMinimizeBox   = 0x00020000
	wsMaximizeBox   = 0x00010000
	wsSysMenu       = 0x00080000
	swpNoSize       = 0x0001
	swpNoMove       = 0x0002
	swpNoZOrder     = 0x0004
	swpFrameChanged = 0x0020

	swMinimize = 6
	swMaximize = 3
	swRestore  = 9

	wmNCCalcSize    = 0x0083
	wmNCHitTest     = 0x0084
	wmGetMinMaxInfo = 0x0024
	wmNCLButtonDown = 0x00A1

	htClient      = 1
	htCaption     = 2
	htLeft        = 10
	htRight       = 11
	htTop         = 12
	htTopLeft     = 13
	htTopRight    = 14
	htBottom      = 15
	htBottomLeft  = 16
	htBottomRight = 17

	smCXFrame       = 32
	smCYFrame       = 33
	smCXPaddedFrame = 92

	dwmwaUseImmersiveDarkMode   = 20
	dwmwaWindowCornerPreference = 33
	dwmwaBorderColor            = 34
	dwmwaCaptionColor           = 35
	dwmwaTextColor              = 36
	dwmwcpRound                 = 2
)

type winRect struct {
	Left, Top, Right, Bottom int32
}

type winPoint struct {
	X, Y int32
}

type minMaxInfo struct {
	Reserved     winPoint
	MaxSize      winPoint
	MaxPosition  winPoint
	MinTrackSize winPoint
	MaxTrackSize winPoint
}

type dwmMargins struct {
	Left, Right, Top, Bottom int32
}

var (
	origWndProc uintptr
	mainHwnd    uintptr
)

func loword(l uintptr) int32 {
	return int32(int16(l & 0xFFFF))
}

func hiword(l uintptr) int32 {
	return int32(int16((l >> 16) & 0xFFFF))
}

func isHwndZoomed(hwnd uintptr) bool {
	r, _, _ := procIsZoomed.Call(hwnd)
	return r != 0
}

//go:nocheckptr
func lParamPtr(l uintptr) unsafe.Pointer {
	return *(*unsafe.Pointer)(unsafe.Pointer(&l))
}

func framelessWndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	switch msg {
	case wmNCCalcSize:
		if wParam != 0 {
			// Remove the standard OS titlebar while keeping native Windows 11 resize & snap behavior.
			// When maximized, inset by the invisible DWM resize border so content never clips off-screen.
			if isHwndZoomed(hwnd) {
				cx, _, _ := procGetSystemMetrics.Call(smCXFrame)
				cy, _, _ := procGetSystemMetrics.Call(smCYFrame)
				pad, _, _ := procGetSystemMetrics.Call(smCXPaddedFrame)
				bx := int32(cx + pad)
				by := int32(cy + pad)
				rc := (*winRect)(lParamPtr(lParam))
				rc.Left += bx
				rc.Top += by
				rc.Right -= bx
				rc.Bottom -= by
			}
			return 0
		}
	case wmGetMinMaxInfo:
		mmi := (*minMaxInfo)(lParamPtr(lParam))
		mmi.MinTrackSize.X = 1040
		mmi.MinTrackSize.Y = 680
		return 0
	case wmNCHitTest:
		if !isHwndZoomed(hwnd) {
			var rc winRect
			procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
			x := loword(lParam)
			y := hiword(lParam)
			const edge = 6
			onLeft := x >= rc.Left && x < rc.Left+edge
			onRight := x <= rc.Right && x > rc.Right-edge
			onTop := y >= rc.Top && y < rc.Top+edge
			onBottom := y <= rc.Bottom && y > rc.Bottom-edge
			switch {
			case onTop && onLeft:
				return htTopLeft
			case onTop && onRight:
				return htTopRight
			case onBottom && onLeft:
				return htBottomLeft
			case onBottom && onRight:
				return htBottomRight
			case onLeft:
				return htLeft
			case onRight:
				return htRight
			case onTop:
				return htTop
			case onBottom:
				return htBottom
			}
		}
	}
	ret, _, _ := procCallWindowProcW.Call(origWndProc, hwnd, msg, wParam, lParam)
	return ret
}

func applyFramelessChrome(hwnd uintptr) {
	mainHwnd = hwnd
	style, _, _ := procGetWindowLongPtrW.Call(hwnd, gwlStyle)
	style = (style &^ wsCaption) | wsThickFrame | wsMinimizeBox | wsMaximizeBox | wsSysMenu
	procSetWindowLongPtrW.Call(hwnd, gwlStyle, style)

	cb := syscall.NewCallback(framelessWndProc)
	origWndProc, _, _ = procSetWindowLongPtrW.Call(hwnd, gwlpWndProc, cb)

	// Keep native Windows 10/11 ambient drop shadow + Windows 11 rounded corners + hairline border
	margins := dwmMargins{0, 0, 0, 1}
	procDwmExtendFrameIntoClient.Call(hwnd, uintptr(unsafe.Pointer(&margins)))

	corner := uint32(dwmwcpRound)
	procDwmSetWindowAttribute.Call(hwnd, dwmwaWindowCornerPreference, uintptr(unsafe.Pointer(&corner)), unsafe.Sizeof(corner))

	// COLORREF is 0x00BBGGRR: #E2E8F0 -> R=E2, G=E8, B=F0
	borderCol := uint32(0x00F0E8E2)
	procDwmSetWindowAttribute.Call(hwnd, dwmwaBorderColor, uintptr(unsafe.Pointer(&borderCol)), unsafe.Sizeof(borderCol))

	procSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0, swpFrameChanged|swpNoMove|swpNoSize|swpNoZOrder)
	procShowWindow.Call(hwnd, swShowNormal)
	procSetForegroundWindow.Call(hwnd)
}

func applyLightTitlebarChrome(hwnd uintptr) {
	dark := uint32(0)
	procDwmSetWindowAttribute.Call(hwnd, dwmwaUseImmersiveDarkMode, uintptr(unsafe.Pointer(&dark)), unsafe.Sizeof(dark))
	// Pure white caption (#FFFFFF) + dark ink text (#111827 -> 0x00271811) + rounded corners
	captionCol := uint32(0x00FFFFFF)
	procDwmSetWindowAttribute.Call(hwnd, dwmwaCaptionColor, uintptr(unsafe.Pointer(&captionCol)), unsafe.Sizeof(captionCol))
	textCol := uint32(0x00271811)
	procDwmSetWindowAttribute.Call(hwnd, dwmwaTextColor, uintptr(unsafe.Pointer(&textCol)), unsafe.Sizeof(textCol))
	corner := uint32(dwmwcpRound)
	procDwmSetWindowAttribute.Call(hwnd, dwmwaWindowCornerPreference, uintptr(unsafe.Pointer(&corner)), unsafe.Sizeof(corner))
	procShowWindow.Call(hwnd, swShowNormal)
	procSetForegroundWindow.Call(hwnd)
}

const nativeInitJS = `
window.__ARCHE_NATIVE_APP__ = true;
document.addEventListener('contextmenu', function(e) {
  const el = e.target;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.closest('.log-box') || el.closest('pre'))) {
    return;
  }
  e.preventDefault();
});
document.addEventListener('keydown', function(e) {
  const k = (e.key || '').toLowerCase();
  if (k === 'f5' || k === 'f12' ||
      ((e.ctrlKey || e.metaKey) && (k === 'r' || k === 'p' || k === 's' || k === 'u')) ||
      (e.altKey && (k === 'arrowleft' || k === 'arrowright'))) {
    e.preventDefault();
  }
}, true);
window.addEventListener('dragover', function(e) { e.preventDefault(); }, false);
window.addEventListener('drop', function(e) { e.preventDefault(); }, false);
`

func runDesktopApp(uiURL string) bool {
	wvData := filepath.Join(dataDir(), "webview2-main")
	_ = os.MkdirAll(wvData, 0o755)

	w := webview2.NewWithOptions(webview2.WebViewOptions{
		Debug:     false,
		AutoFocus: true,
		DataPath:  wvData,
		WindowOptions: webview2.WindowOptions{
			Title:  "Arche 3.3 原刻",
			Width:  1260,
			Height: 840,
			IconId: 1,
			Center: true,
		},
	})
	if w == nil {
		return false
	}
	defer w.Destroy()

	hwnd := uintptr(w.Window())
	if hwnd != 0 {
		applyFramelessChrome(hwnd)
	}

	_ = w.Bind("__archeWinStartDrag", func() {
		w.Dispatch(func() {
			if hwnd != 0 {
				procReleaseCapture.Call()
				procSendMessageW.Call(hwnd, wmNCLButtonDown, htCaption, 0)
			}
		})
	})
	_ = w.Bind("__archeWinMinimize", func() {
		w.Dispatch(func() {
			if hwnd != 0 {
				procShowWindow.Call(hwnd, swMinimize)
			}
		})
	})
	_ = w.Bind("__archeWinToggleMax", func() bool {
		zoomed := isHwndZoomed(hwnd)
		w.Dispatch(func() {
			if hwnd != 0 {
				if zoomed {
					procShowWindow.Call(hwnd, swRestore)
				} else {
					procShowWindow.Call(hwnd, swMaximize)
				}
			}
		})
		return !zoomed
	})
	_ = w.Bind("__archeWinIsMaximized", func() bool {
		return isHwndZoomed(hwnd)
	})
	_ = w.Bind("__archeWinClose", func() {
		w.Terminate()
	})

	w.Init(nativeInitJS)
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
	return true
}

func runViewerApp(targetURL string, title string) {
	wvData := filepath.Join(dataDir(), "webview2-viewer")
	_ = os.MkdirAll(wvData, 0o755)
	if title == "" {
		title = "Arche 3.3 隔离视窗"
	}
	w := webview2.NewWithOptions(webview2.WebViewOptions{
		Debug:     false,
		AutoFocus: true,
		DataPath:  wvData,
		WindowOptions: webview2.WindowOptions{
			Title:  title,
			Width:  1280,
			Height: 860,
			IconId: 1,
			Center: true,
		},
	})
	if w == nil {
		openNormalBrowser(targetURL)
		return
	}
	defer w.Destroy()
	hwnd := uintptr(w.Window())
	if hwnd != 0 {
		applyLightTitlebarChrome(hwnd)
	}
	w.Navigate(targetURL)
	w.Run()
}

func openIsolatedViewport(previewURL string, targetSite string) {
	exe, err := os.Executable()
	if err == nil && exe != "" {
		title := fmt.Sprintf("Arche 3.3 隔离视窗 · %s（0 源站 JS 已隔离）", targetSite)
		cmd := exec.Command(exe, "--viewer", previewURL, "--title", title)
		if cmd.Start() == nil {
			return
		}
	}
	openNormalBrowser(previewURL)
}
