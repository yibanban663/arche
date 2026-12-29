package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

//go:embed ui/index.html
var uiFS embed.FS

const (
	containerName  = "arche-v3-blink"
	baseImageName  = "arche:v1.0.0"
	prodImageName  = "arche:v3.3.1-prod"
	defaultRepoURL = "https://github.com/yibanban663/arche.git"
	defaultBranch  = "feat/arche-3.0-true-blink"
)

type Config struct {
	TargetURL     string `json:"targetUrl"`
	Port          int    `json:"port"`
	IsolationMode string `json:"isolationMode"`
	MemoryLimit   string `json:"memoryLimit"`
	CPUs          string `json:"cpus"`
	MaxHotPerUser int    `json:"maxHotPerUser"`
	L0LazyPublic  bool   `json:"l0LazyPublic"`
	UseCNMirror   bool   `json:"useCnMirror"`
	AdminSecret   string `json:"adminSecret"`
	RepoDir       string `json:"repoDir"`
}

type LogBroker struct {
	mu      sync.Mutex
	history []string
	subs    map[chan string]struct{}
}

func newLogBroker() *LogBroker {
	return &LogBroker{subs: make(map[chan string]struct{})}
}

func (b *LogBroker) Publish(level, msg string) {
	ts := time.Now().Format("15:04:05")
	line := fmt.Sprintf("[%s] [%s] %s", ts, level, msg)
	b.mu.Lock()
	b.history = append(b.history, line)
	if len(b.history) > 400 {
		b.history = b.history[len(b.history)-400:]
	}
	for ch := range b.subs {
		select {
		case ch <- line:
		default:
		}
	}
	b.mu.Unlock()
}

func (b *LogBroker) Subscribe() (chan string, []string) {
	ch := make(chan string, 128)
	b.mu.Lock()
	hist := append([]string(nil), b.history...)
	b.subs[ch] = struct{}{}
	b.mu.Unlock()
	return ch, hist
}

func (b *LogBroker) Unsubscribe(ch chan string) {
	b.mu.Lock()
	delete(b.subs, ch)
	close(ch)
	b.mu.Unlock()
}

var (
	logs   = newLogBroker()
	opMu   sync.Mutex
	opBusy bool
	opName string
)

func dataDir() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		home = "."
	}
	dir := filepath.Join(home, ".arche-v3")
	_ = os.MkdirAll(dir, 0o755)
	return dir
}

func configPath() string {
	return filepath.Join(dataDir(), "config.json")
}

func randomSecret() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return "arche-" + hex.EncodeToString(b)
}

func defaultConfig() Config {
	return Config{
		TargetURL:     "https://cn.bing.com",
		Port:          18210,
		IsolationMode: "iframe-mux",
		MemoryLimit:   "4g",
		CPUs:          "4",
		MaxHotPerUser: 3,
		L0LazyPublic:  false,
		UseCNMirror:   true,
		AdminSecret:   randomSecret(),
		RepoDir:       findExistingRepoDir(),
	}
}

func loadConfig() Config {
	cfg := defaultConfig()
	raw, err := os.ReadFile(configPath())
	if err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	if cfg.Port <= 0 || cfg.Port > 65535 {
		cfg.Port = 18210
	}
	if cfg.AdminSecret == "" {
		cfg.AdminSecret = randomSecret()
	}
	if cfg.IsolationMode != "iframe-mux" && cfg.IsolationMode != "strict" && cfg.IsolationMode != "shared-shard" {
		cfg.IsolationMode = "iframe-mux"
	}
	if cfg.MemoryLimit == "" {
		cfg.MemoryLimit = "4g"
	}
	if cfg.CPUs == "" {
		cfg.CPUs = "4"
	}
	if cfg.MaxHotPerUser <= 0 {
		cfg.MaxHotPerUser = 3
	}
	if cfg.RepoDir == "" || !isArcheRepo(cfg.RepoDir) {
		cfg.RepoDir = findExistingRepoDir()
	}
	return cfg
}

func saveConfig(cfg Config) error {
	b, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(configPath(), b, 0o600)
}

func isArcheRepo(dir string) bool {
	if dir == "" {
		return false
	}
	_, err1 := os.Stat(filepath.Join(dir, "blink-vm", "server.js"))
	_, err2 := os.Stat(filepath.Join(dir, "Dockerfile"))
	return err1 == nil && err2 == nil
}

func findExistingRepoDir() string {
	candidates := []string{}
	if wd, err := os.Getwd(); err == nil {
		candidates = append(candidates, wd, filepath.Dir(wd), filepath.Dir(filepath.Dir(wd)))
	}
	if exe, err := os.Executable(); err == nil {
		ed := filepath.Dir(exe)
		candidates = append(candidates, ed, filepath.Dir(ed), filepath.Dir(filepath.Dir(ed)), filepath.Join(ed, "arche-pr176-sync"))
	}
	candidates = append(candidates, filepath.Join(dataDir(), "repo"))
	for _, c := range candidates {
		if isArcheRepo(c) {
			return c
		}
	}
	return ""
}

func runCmdCapture(ctx context.Context, dir string, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	hideWindow(cmd)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func runCmdStream(ctx context.Context, dir string, name string, args ...string) error {
	logs.Publish("CMD", name+" "+strings.Join(args, " "))
	cmd := exec.CommandContext(ctx, name, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	hideWindow(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		return err
	}
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 0, 64*1024), 512*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line != "" {
			logs.Publish("LOG", line)
		}
	}
	return cmd.Wait()
}

func validateTargetURL(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", fmt.Errorf("请输入有效的目标网站地址")
	}
	if !strings.HasPrefix(strings.ToLower(s), "http://") && !strings.HasPrefix(strings.ToLower(s), "https://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", fmt.Errorf("网址格式无效：%s", raw)
	}
	return strings.TrimRight(u.Scheme+"://"+u.Host, "/"), nil
}

func hasDockerImage(ctx context.Context, tag string) bool {
	_, err := runCmdCapture(ctx, "", "docker", "image", "inspect", tag)
	return err == nil
}

func getContainerStatus(ctx context.Context) (running bool, statusText string, imageTag string) {
	out, err := runCmdCapture(ctx, "", "docker", "ps", "-a", "--filter", "name=^/"+containerName+"$", "--format", "{{.State}}|{{.Status}}|{{.Image}}")
	if err != nil || out == "" {
		return false, "未安装", ""
	}
	parts := strings.Split(strings.Split(out, "\n")[0], "|")
	if len(parts) < 3 {
		return false, out, ""
	}
	return parts[0] == "running", parts[1], parts[2]
}

func fetchArcheStats(port int, secret string) map[string]any {
	client := &http.Client{Timeout: 2 * time.Second}
	req, err := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/rbi/stats", port), nil)
	if err != nil {
		return nil
	}
	if secret != "" {
		req.Header.Set("X-Admin-Secret", secret)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil
	}
	var m map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
		return nil
	}
	return m
}

func ensureRepo(ctx context.Context, cfg *Config) (string, error) {
	if isArcheRepo(cfg.RepoDir) {
		logs.Publish("INFO", "检测到本地 Arche 仓库："+cfg.RepoDir)
		return cfg.RepoDir, nil
	}
	dest := filepath.Join(dataDir(), "repo")
	if isArcheRepo(dest) {
		cfg.RepoDir = dest
		logs.Publish("INFO", "复用已拉取的本地仓库："+dest)
		return dest, nil
	}
	logs.Publish("INFO", "未检测到本地仓库，正在从 GitHub 拉取 Arche 3.3 源码...")
	_ = os.RemoveAll(dest)
	if err := runCmdStream(ctx, "", "git", "clone", "--depth", "1", "-b", defaultBranch, defaultRepoURL, dest); err != nil {
		return "", fmt.Errorf("拉取仓库失败（请检查网络或手动指定本地仓库）: %w", err)
	}
	cfg.RepoDir = dest
	return dest, nil
}

func startArcheContainer(ctx context.Context, cfg Config, repoDir string) error {
	_, _ = runCmdCapture(ctx, "", "docker", "rm", "-f", containerName)

	args := []string{
		"run", "-d",
		"--name", containerName,
		"--restart", "unless-stopped",
		"--security-opt", "no-new-privileges:true",
		"--shm-size", "1g",
		"--memory", cfg.MemoryLimit,
		"--memory-swap", cfg.MemoryLimit,
		"--cpus", cfg.CPUs,
		"-p", fmt.Sprintf("%d:18210", cfg.Port),
	}

	seccompPath := filepath.Join(repoDir, "docker", "seccomp-chromium.json")
	if _, err := os.Stat(seccompPath); err == nil {
		args = append(args, "--security-opt", "seccomp="+seccompPath)
	}
	if runtime.GOOS == "linux" {
		if _, err := os.Stat("/sys/kernel/mm/ksm"); err == nil {
			args = append(args, "-v", "/sys/kernel/mm/ksm:/sys/kernel/mm/ksm:ro")
		}
	}

	l0Flag := "0"
	if cfg.L0LazyPublic {
		l0Flag = "1"
	}

	args = append(args,
		"-e", "SPLIT_PORT=18210",
		"-e", "SPLIT_ORIGIN="+cfg.TargetURL,
		"-e", "SPLIT_ISOLATION_MODE="+cfg.IsolationMode,
		"-e", "SPLIT_BROWSER_POOL=2",
		"-e", "SPLIT_SHARDS_PER_BROWSER=2",
		"-e", "SPLIT_MUX_MAX_SLOTS=100",
		"-e", "SPLIT_MUX_HOSTS_PER_BROWSER=4",
		"-e", fmt.Sprintf("SPLIT_MAX_HOT_PER_USER=%d", cfg.MaxHotPerUser),
		"-e", "SPLIT_L0_LAZY_PUBLIC="+l0Flag,
		"-e", "SPLIT_ADMIN_SECRET="+cfg.AdminSecret,
		"-e", "SPLIT_COOKIE_SECRET="+cfg.AdminSecret,
		prodImageName,
	)

	if err := runCmdStream(ctx, "", "docker", args...); err != nil {
		return fmt.Errorf("启动容器失败: %w", err)
	}

	logs.Publish("INFO", fmt.Sprintf("等待 Arche 3.3 健康探活 (http://127.0.0.1:%d/rbi/healthz)...", cfg.Port))
	client := &http.Client{Timeout: 2 * time.Second}
	for i := 0; i < 35; i++ {
		resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/rbi/healthz", cfg.Port))
		if err == nil {
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode == 200 && bytes.Contains(body, []byte(`"ok":true`)) {
				logs.Publish("OK", fmt.Sprintf("Arche 3.3 已就绪！目标站 %s 隔离预览地址：http://127.0.0.1:%d/", cfg.TargetURL, cfg.Port))
				return nil
			}
		}
		time.Sleep(1 * time.Second)
	}
	tail, _ := runCmdCapture(ctx, "", "docker", "logs", "--tail", "25", containerName)
	return fmt.Errorf("容器启动超时，最近日志:\n%s", tail)
}

func doInstall(cfg Config) error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	defer cancel()

	cleanURL, err := validateTargetURL(cfg.TargetURL)
	if err != nil {
		return err
	}
	cfg.TargetURL = cleanURL
	if cfg.AdminSecret == "" {
		cfg.AdminSecret = randomSecret()
	}

	logs.Publish("INFO", "========== 开始一键安装部署 Arche 3.3 ==========")
	if _, err := runCmdCapture(ctx, "", "docker", "info"); err != nil {
		return fmt.Errorf("Docker 未启动或未安装，请先启动 Docker Desktop / Docker 服务")
	}
	logs.Publish("OK", "Docker 引擎检测正常")

	repoDir, err := ensureRepo(ctx, &cfg)
	if err != nil {
		return err
	}
	_ = saveConfig(cfg)

	if !hasDockerImage(ctx, baseImageName) {
		logs.Publish("INFO", "首次构建基础浏览器底座镜像 "+baseImageName+"（约需 2–4 分钟，后续复用缓存秒级完成）...")
		if err := runCmdStream(ctx, repoDir, "docker", "build", "-t", baseImageName, "."); err != nil {
			return fmt.Errorf("构建基础镜像失败: %w", err)
		}
		logs.Publish("OK", "基础镜像 "+baseImageName+" 构建完成")
	} else {
		logs.Publish("OK", "已检测到本地基础镜像 "+baseImageName+"，跳过底座构建")
	}

	logs.Publish("INFO", "正在构建 Arche 3.3 引擎镜像 "+prodImageName+"...")
	buildArgs := []string{"build", "--build-arg", "BASE_IMAGE=" + baseImageName, "-t", prodImageName}
	if cfg.UseCNMirror {
		buildArgs = append(buildArgs, "--build-arg", "NPM_REGISTRY=https://registry.npmmirror.com")
	}
	buildArgs = append(buildArgs, filepath.Join(repoDir, "blink-vm"))
	if err := runCmdStream(ctx, repoDir, "docker", buildArgs...); err != nil {
		return fmt.Errorf("构建 Arche 3.3 镜像失败: %w", err)
	}
	logs.Publish("OK", "镜像 "+prodImageName+" 构建成功")

	if err := startArcheContainer(ctx, cfg, repoDir); err != nil {
		return err
	}
	_ = saveConfig(cfg)
	return nil
}

func doSwitchSite(targetURL string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	cleanURL, err := validateTargetURL(targetURL)
	if err != nil {
		return err
	}
	cfg := loadConfig()
	if !hasDockerImage(ctx, prodImageName) {
		return fmt.Errorf("尚未安装 %s，请先点击“一键安装部署”", prodImageName)
	}
	cfg.TargetURL = cleanURL
	_ = saveConfig(cfg)
	logs.Publish("INFO", "正在切换隔离目标网站 -> "+cleanURL)
	return startArcheContainer(ctx, cfg, cfg.RepoDir)
}

func doUninstall(removeImages bool, removeData bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	logs.Publish("INFO", "========== 开始一键彻底卸载 Arche 3.3 ==========")
	if out, err := runCmdCapture(ctx, "", "docker", "rm", "-f", containerName); err == nil {
		logs.Publish("OK", "已停止并移除容器："+out)
	} else {
		logs.Publish("INFO", "容器 "+containerName+" 不存在或已移除")
	}

	if removeImages {
		for _, img := range []string{prodImageName, baseImageName} {
			if hasDockerImage(ctx, img) {
				if err := runCmdStream(ctx, "", "docker", "rmi", "-f", img); err == nil {
					logs.Publish("OK", "已删除镜像："+img)
				}
			}
		}
	}

	if removeData {
		d := dataDir()
		if err := os.RemoveAll(d); err == nil {
			logs.Publish("OK", "已清理本地配置与缓存目录："+d)
		}
	}
	logs.Publish("OK", "Arche 3.3 已干净卸载，系统零残留！")
	return nil
}

func runSiteAudit(cfg Config) map[string]any {
	base := fmt.Sprintf("http://127.0.0.1:%d", cfg.Port)
	client := &http.Client{Timeout: 6 * time.Second}
	res := map[string]any{
		"targetUrl":  cfg.TargetURL,
		"previewUrl": base + "/",
		"checks":     []map[string]any{},
	}
	checks := []map[string]any{}
	add := func(name string, pass bool, detail string) {
		checks = append(checks, map[string]any{"name": name, "pass": pass, "detail": detail})
	}

	// 1. Shell HTML check
	t0 := time.Now()
	resp, err := client.Get(base + "/")
	if err != nil {
		add("隔离入口连通性", false, "无法连接服务："+err.Error())
		res["checks"] = checks
		return res
	}
	bodyBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	body := string(bodyBytes)
	shellMs := time.Since(t0).Milliseconds()
	csp := resp.Header.Get("Content-Security-Policy")
	tier := resp.Header.Get("X-Arche-Tier")
	hasSignedSid := strings.Contains(strings.Join(resp.Header.Values("Set-Cookie"), ";"), "split_sid=")
	hasSplitClient := strings.Contains(body, "/rbi-split.js") || strings.Contains(body, "/rbi-lazy.js")
	add("隔离首屏外壳响应", resp.StatusCode == 200 && hasSplitClient, fmt.Sprintf("HTTP %d · %dms · 档位 %s · 签名 Cookie=%v", resp.StatusCode, shellMs, tier, hasSignedSid))
	add("CSP 零源站脚本策略", strings.Contains(csp, "script-src 'self'"), csp)

	// 2. Origin .js block check
	rJs, err := client.Get(base + "/rbi/m/app-bundle.js")
	if err == nil {
		rJs.Body.Close()
		add("源站 JS 脚本拦截 (/rbi/m/*.js)", rJs.StatusCode == 403, fmt.Sprintf("返回 HTTP %d（预期 403）", rJs.StatusCode))
	} else {
		add("源站 JS 脚本拦截 (/rbi/m/*.js)", false, err.Error())
	}

	// 3. Public telemetry lock check (simulate proxy-forwarded visitor without secret)
	reqPub, _ := http.NewRequest("GET", base+"/rbi/stats", nil)
	reqPub.Header.Set("X-Forwarded-For", "203.0.113.10")
	reqPub.Header.Set("X-RBI-Client-IP", "203.0.113.10")
	rPub, err := client.Do(reqPub)
	if err == nil {
		rPub.Body.Close()
		add("公网运维接口鉴权封堵 (/rbi/stats)", rPub.StatusCode == 401, fmt.Sprintf("模拟外部访客返回 HTTP %d（预期 401）", rPub.StatusCode))
	}

	// 4. SSRF block check
	rSsrf, err := client.Get(base + "/rbi/x/aHR0cDovLzE2OS4yNTQuMTY5LjI1NC9sYXRlc3QvbWV0YS1kYXRhLw")
	if err == nil {
		rSsrf.Body.Close()
		add("跨站 SSRF 内网探测拦截 (/rbi/x/)", rSsrf.StatusCode == 403, fmt.Sprintf("探测元数据地址返回 HTTP %d（预期 403）", rSsrf.StatusCode))
	}

	// 5. Internal telemetry stats check
	stats := fetchArcheStats(cfg.Port, cfg.AdminSecret)
	if stats != nil {
		add("引擎状态与内存预算", true, fmt.Sprintf("模式=%v · 浏览器池=%v · Blink PSS=%v MB / 预算 %v MB", stats["isolationMode"], stats["browserPool"], stats["blinkPssMB"], stats["memBudgetMB"]))
		res["stats"] = stats
	}
	res["checks"] = checks
	return res
}

func openBrowserApp(targetURL string) {
	switch runtime.GOOS {
	case "windows":
		// Prefer Edge or Chrome --app mode for a sleek native desktop window!
		browserCandidates := []string{
			filepath.Join(os.Getenv("ProgramFiles(x86)"), "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(os.Getenv("ProgramFiles"), "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(os.Getenv("ProgramFiles"), "Google", "Chrome", "Application", "chrome.exe"),
			filepath.Join(os.Getenv("ProgramFiles(x86)"), "Google", "Chrome", "Application", "chrome.exe"),
			filepath.Join(os.Getenv("LocalAppData"), "Google", "Chrome", "Application", "chrome.exe"),
		}
		for _, b := range browserCandidates {
			if b != "" {
				if _, err := os.Stat(b); err == nil {
					cmd := exec.Command(b, "--app="+targetURL, "--window-size=1180,820")
					hideWindow(cmd)
					if err := cmd.Start(); err == nil {
						return
					}
				}
			}
		}
		cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", targetURL)
		hideWindow(cmd)
		_ = cmd.Start()
	case "darwin":
		_ = exec.Command("open", targetURL).Start()
	default:
		_ = exec.Command("xdg-open", targetURL).Start()
	}
}

func openNormalBrowser(targetURL string) {
	switch runtime.GOOS {
	case "windows":
		cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", targetURL)
		hideWindow(cmd)
		_ = cmd.Start()
	case "darwin":
		_ = exec.Command("open", targetURL).Start()
	default:
		_ = exec.Command("xdg-open", targetURL).Start()
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func startAsyncOp(name string, fn func() error) (bool, string) {
	opMu.Lock()
	if opBusy {
		cur := opName
		opMu.Unlock()
		return false, "正在执行任务：" + cur
	}
	opBusy = true
	opName = name
	opMu.Unlock()

	go func() {
		defer func() {
			opMu.Lock()
			opBusy = false
			opName = ""
			opMu.Unlock()
		}()
		if err := fn(); err != nil {
			logs.Publish("ERR", err.Error())
		}
	}()
	return true, "ok"
}

func main() {
	bind := flag.String("bind", "127.0.0.1", "HTTP UI bind address")
	port := flag.Int("port", 0, "HTTP UI port (0 = auto)")
	noOpen := flag.Bool("no-open", false, "Do not auto-open browser window")
	flag.Parse()

	ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", *bind, *port))
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen failed: %v\n", err)
		os.Exit(1)
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port
	uiURL := fmt.Sprintf("http://127.0.0.1:%d/", actualPort)
	if *bind == "0.0.0.0" {
		uiURL = fmt.Sprintf("http://0.0.0.0:%d/", actualPort)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		data, err := uiFS.ReadFile("ui/index.html")
		if err != nil {
			http.Error(w, "ui missing", 500)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(data)
	})

	mux.HandleFunc("/api/env", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		cfg := loadConfig()
		dockerVer, dockerErr := runCmdCapture(ctx, "", "docker", "version", "--format", "{{.Server.Version}}")
		gitVer, gitErr := runCmdCapture(ctx, "", "git", "--version")
		running, statusText, img := getContainerStatus(ctx)
		var stats map[string]any
		if running {
			stats = fetchArcheStats(cfg.Port, cfg.AdminSecret)
		}
		opMu.Lock()
		busy, curOp := opBusy, opName
		opMu.Unlock()
		writeJSON(w, 200, map[string]any{
			"os":              runtime.GOOS + "/" + runtime.GOARCH,
			"dockerOk":        dockerErr == nil && dockerVer != "",
			"dockerVersion":   dockerVer,
			"gitOk":           gitErr == nil,
			"gitVersion":      gitVer,
			"hasBaseImage":    hasDockerImage(ctx, baseImageName),
			"hasProdImage":    hasDockerImage(ctx, prodImageName),
			"running":         running,
			"containerStatus": statusText,
			"containerImage":  img,
			"busy":            busy,
			"currentOp":       curOp,
			"config":          cfg,
			"stats":           stats,
		})
	})

	mux.HandleFunc("/api/logs", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "stream unsupported", 500)
			return
		}
		ch, hist := logs.Subscribe()
		defer logs.Unsubscribe(ch)
		for _, line := range hist {
			fmt.Fprintf(w, "data: %s\n\n", line)
		}
		flusher.Flush()
		for {
			select {
			case <-r.Context().Done():
				return
			case line, ok := <-ch:
				if !ok {
					return
				}
				fmt.Fprintf(w, "data: %s\n\n", line)
				flusher.Flush()
			}
		}
	})

	mux.HandleFunc("/api/install", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]any{"ok": false, "error": "method not allowed"})
			return
		}
		cfg := loadConfig()
		if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
			writeJSON(w, 400, map[string]any{"ok": false, "error": "invalid json"})
			return
		}
		ok, msg := startAsyncOp("一键安装部署", func() error { return doInstall(cfg) })
		if !ok {
			writeJSON(w, 409, map[string]any{"ok": false, "error": msg})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	})

	mux.HandleFunc("/api/switch-site", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]any{"ok": false, "error": "method not allowed"})
			return
		}
		var req struct {
			TargetURL string `json:"targetUrl"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, 400, map[string]any{"ok": false, "error": "invalid json"})
			return
		}
		ok, msg := startAsyncOp("切换全球测试网站", func() error { return doSwitchSite(req.TargetURL) })
		if !ok {
			writeJSON(w, 409, map[string]any{"ok": false, "error": msg})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	})

	mux.HandleFunc("/api/uninstall", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]any{"ok": false, "error": "method not allowed"})
			return
		}
		var req struct {
			RemoveImages bool `json:"removeImages"`
			RemoveData   bool `json:"removeData"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		ok, msg := startAsyncOp("一键彻底卸载", func() error { return doUninstall(req.RemoveImages, req.RemoveData) })
		if !ok {
			writeJSON(w, 409, map[string]any{"ok": false, "error": msg})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	})

	mux.HandleFunc("/api/audit-site", func(w http.ResponseWriter, r *http.Request) {
		cfg := loadConfig()
		writeJSON(w, 200, runSiteAudit(cfg))
	})

	mux.HandleFunc("/api/open-preview", func(w http.ResponseWriter, r *http.Request) {
		cfg := loadConfig()
		openNormalBrowser(fmt.Sprintf("http://127.0.0.1:%d/", cfg.Port))
		writeJSON(w, 200, map[string]any{"ok": true})
	})

	mux.HandleFunc("/api/shutdown", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true})
		go func() {
			time.Sleep(250 * time.Millisecond)
			os.Exit(0)
		}()
	})

	logs.Publish("INFO", "Arche 3.3 图形化部署与全球网站测试台已启动 -> "+uiURL)
	if !*noOpen {
		go func() {
			time.Sleep(250 * time.Millisecond)
			openBrowserApp(uiURL)
		}()
	} else {
		fmt.Println("ARCHE_INSTALLER_READY " + uiURL)
	}

	srv := &http.Server{Handler: mux}
	if err := srv.Serve(ln); err != nil {
		fmt.Fprintf(os.Stderr, "server error: %v\n", err)
		os.Exit(1)
	}
}
