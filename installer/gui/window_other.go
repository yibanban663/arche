//go:build !windows

package main

func runDesktopApp(uiURL string) bool {
	return false
}

func runViewerApp(targetURL string, title string) {
	openNormalBrowser(targetURL)
}

func openIsolatedViewport(previewURL string, targetSite string) {
	openNormalBrowser(previewURL)
}
