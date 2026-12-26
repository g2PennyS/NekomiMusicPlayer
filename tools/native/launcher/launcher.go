// NekomiMusicPlayer Windows 启动器。
// 便携版启动时需要先解压 Electron。轻量的 GDI 启动画面可以在这段时间提供反馈。
// 在 tools/native/launcher 下运行 go test ./... 检查文件选择和退出流程。
// 在项目根目录运行 npm run release 构建 GUI 程序。
//
// 启动器创建一个命名管道，名字通过**命令行参数**传给 Electron：
//
//	NekomiMusicPlayer.exe --anp-launcher-pipe=\\.\pipe\anp-launcher-<pid>
//
// 管道消息是**纯文本行**（一行一条，\n 结尾）：
//
//	READY <pid>            ← Electron 启动完，第一帧画出来了
//	PROGRESS <0..100> <字>  ← 可选：启动阶段进度
//	QUIT                   ← Electron 说「我要退出了」
//
// 启动器收到 READY 后：关掉自己的启动画面，把前台让给 Electron。
// 启动器收到 QUIT 后：自己退出（Electron 的托盘退出也会走这条路）。
//
// ★ 为什么用 Named Pipe 而不是 localhost TCP：
//
//	固定端口会跟别的程序撞（还要处理「端口被占」）。
//	Named Pipe 的名字空间由系统管理，且可以带上 pid 做唯一名，
//	撞的概率约等于零。
//
// ══════════════════════════════════════════════════════════════
// 用法
// ──────────────────────────────────────────────────────────────
//
//	NekomiMusicPlayer-Launcher.exe            ← 正常启动
//	NekomiMusicPlayer-Launcher.exe --target <NekomiMusicPlayer.exe 的完整路径>
//	                               ← 指定目标（打包时由 electron-builder
//	                                 生成的快捷方式/包装脚本传入）
package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// ───────────────────────────────────────────────────────────────
// Win32 API 绑定
//
// ★ 全部手写 syscall 绑定，不引第三方包（golang.org/x/sys/windows）：
//   · 少一个依赖 = 少一层「这个包在别的机器上装不上」的风险
//   · 本项目要的就是「一个文件的事」
// ───────────────────────────────────────────────────────────────

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	gdi32    = syscall.NewLazyDLL("gdi32.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")
)

var (
	procRegisterClassExW = user32.NewProc("RegisterClassExW")
	procCreateWindowExW  = user32.NewProc("CreateWindowExW")
	procDefWindowProcW   = user32.NewProc("DefWindowProcW")
	procShowWindow       = user32.NewProc("ShowWindow")
	procUpdateWindow     = user32.NewProc("UpdateWindow")
	procGetMessageW      = user32.NewProc("GetMessageW")
	procTranslateMessage = user32.NewProc("TranslateMessage")
	procDispatchMessageW = user32.NewProc("DispatchMessageW")
	procPostQuitMessage  = user32.NewProc("PostQuitMessage")
	procPostMessageW     = user32.NewProc("PostMessageW")
	procBeginPaint       = user32.NewProc("BeginPaint")
	procEndPaint         = user32.NewProc("EndPaint")
	procFillRect         = user32.NewProc("FillRect")
	// ★ SetBkMode 在 **gdi32.dll**，不在 user32.dll。
	//   绑错 DLL 的后果不是"调不通"，而是 LazyProc.Call 直接 panic：
	//   「Failed to find SetBkMode procedure in user32.dll」。
	//   而 panic 发生在 WM_PAINT 里 → 整个进程当场崩掉 →
	//   启动画面一闪就没了（或者干脆没出现）。
	//   这个 bug 是靠 tools/dev/probe-launcher-handshake.cjs 真跑一次抓到的，
	//   静态看代码看不出来（函数名、参数、返回值全对）。
	procSetBkMode                = gdi32.NewProc("SetBkMode")
	procCreateSolidBrush         = gdi32.NewProc("CreateSolidBrush")
	procDeleteObject             = gdi32.NewProc("DeleteObject")
	procSelectObject             = gdi32.NewProc("SelectObject")
	procGetStockObject           = gdi32.NewProc("GetStockObject")
	procGetClientRect            = user32.NewProc("GetClientRect")
	procInvalidateRect           = user32.NewProc("InvalidateRect")
	procSetTimer                 = user32.NewProc("SetTimer")
	procKillTimer                = user32.NewProc("KillTimer")
	procSetForegroundWindow      = user32.NewProc("SetForegroundWindow")
	procGetForegroundWindow      = user32.NewProc("GetForegroundWindow")
	procSetWindowPos             = user32.NewProc("SetWindowPos")
	procFindWindowW              = user32.NewProc("FindWindowW")
	procGetWindowThreadProcessId = user32.NewProc("GetWindowThreadProcessId")
	procLoadCursorW              = user32.NewProc("LoadCursorW")
	procSetCursor                = user32.NewProc("SetCursor")
	procDestroyWindow            = user32.NewProc("DestroyWindow")
	procMoveWindow               = user32.NewProc("MoveWindow")
	procGetSystemMetrics         = user32.NewProc("GetSystemMetrics")
	procSystemParametersInfoW    = user32.NewProc("SystemParametersInfoW")
	procSetWindowRgn             = user32.NewProc("SetWindowRgn")
	procCreateRoundRectRgn       = gdi32.NewProc("CreateRoundRectRgn")
	procCreateFontW              = gdi32.NewProc("CreateFontW")
	procGetDpiForSystem          = user32.NewProc("GetDpiForSystem")
	procGetDpiForWindow          = user32.NewProc("GetDpiForWindow")

	procCreateNamedPipeW        = kernel32.NewProc("CreateNamedPipeW")
	procConnectNamedPipe        = kernel32.NewProc("ConnectNamedPipe")
	procDisconnectNamedPipe     = kernel32.NewProc("DisconnectNamedPipe")
	procCreatePipe              = kernel32.NewProc("CreatePipe")
	procCloseHandle             = kernel32.NewProc("CloseHandle")
	procWriteFile               = kernel32.NewProc("WriteFile")
	procReadFile                = kernel32.NewProc("ReadFile")
	procSetNamedPipeHandleState = kernel32.NewProc("SetNamedPipeHandleState")
	procGetExitCodeProcess      = kernel32.NewProc("GetExitCodeProcess")
	procWaitForSingleObject     = kernel32.NewProc("WaitForSingleObject")
	procCloseHandle2            = kernel32.NewProc("CloseHandle")
)

const (
	WS_POPUP          = 0x80000000
	WS_VISIBLE        = 0x10000000
	WS_EX_TOOLWINDOW  = 0x00000080
	WS_EX_NOACTIVATE  = 0x08000000
	SW_SHOWNOACTIVATE = 4
	SW_HIDE           = 0
	TRANSPARENT       = 1
	WM_DESTROY        = 0x0002
	WM_PAINT          = 0x000F
	WM_TIMER          = 0x0113
	WM_CLOSE          = 0x0010
	/* 自定义消息：内部请求隐藏启动画面。
	   必须走 PostMessage（异步）—— 见 hideSplash 的注释。 */
	WM_APP_SPLASH_HIDE   = 0x8001
	CS_HREDRAW           = 0x0002
	CS_VREDRAW           = 0x0001
	IDC_ARROW            = 32512
	PIPE_ACCESS_DUPLEX   = 0x00000003
	PIPE_TYPE_BYTE       = 0x00000000
	PIPE_READMODE_BYTE   = 0x00000000
	PIPE_WAIT            = 0x00000000
	PIPE_UNLIMITED       = 0xFFFFFFFF
	INVALID_HANDLE_VALUE = -1
	STILL_ACTIVE         = 259
	SM_CXSCREEN          = 0
	SM_CYSCREEN          = 1
	SPI_GETWORKAREA      = 0x0030
	/* SetWindowPos 的常量 */
	HWND_TOPMOST   = ^uintptr(0) // (HWND)-1
	SWP_NOSIZE     = 0x0001
	SWP_NOMOVE     = 0x0002
	SWP_NOACTIVATE = 0x0010
	/* 启动画面等多久还没等到 READY 就放弃。
	   实测本机 win-unpacked 约 0.8s、portable 首次约 6s（解压 269MB），
	   给 90s 的上限足够宽裕，又不至于「出问题时永远杵着一个窗」。 */
	READY_TIMEOUT_MS = 90000
)

// 颜色（与 splash.html 的 --anp-bg 同值，见 SPLASH_BG_HINT）
//
// ★ COLORREF 是 0x00BBGGRR —— **不是** RGB。
//
//	写成 RGB 会得到一个完全不同的颜色（红蓝互换）。
//	逐个换算（RGB → COLORREF 要把 R 和 B 对调）：
//	  --anp-bg     #12100f → R=12 G=10 B=0f → 0x0F1012
//	  --anp-fg     #f0ece7 → R=f0 G=ec B=e7 → 0xE7ECF0
//	  --anp-accent #b8977a → R=b8 G=97 B=7a → 0x7A97B8
//	⚠️ accent 一开始写成了 0x7A978B（R 和 B 没对调）——
//	  那个色显示出来是「青灰」，而 splash.html 里是「暖褐」，
//	  两边并排看会一眼看出不是同一个品牌。
const (
	colBG     = 0x0F1012 // #12100f  ← 必须与 SPLASH_BG_HINT 同值
	colFG     = 0xE7ECF0 // #f0ece7
	colAccent = 0x7A97B8 // #b8977a
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     syscall.Handle
	hIcon         syscall.Handle
	hCursor       syscall.Handle
	hbrBackground syscall.Handle
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       syscall.Handle
}

type rect struct {
	left, top, right, bottom int32
}

type paintStruct struct {
	hdc         syscall.Handle
	fErase      int32
	rcPaint     rect
	fRestore    int32
	fIncUpdate  int32
	rgbReserved [32]byte
}

var (
	splashHwnd syscall.Handle
	appProcess *os.Process
	pipeName   string
	quitChan   = make(chan struct{})
	quitOnce   sync.Once
	readyChan  = make(chan struct{})
	pipeHandle syscall.Handle
	/* 启动画面画布大小（物理像素）。DPI 不是 96 时按比例放大 ——
	   150% 缩放的屏幕上，一个 300×190 物理像素的窗口只有 200×127 逻辑像素，
	   比 Electron 里那个 splash.html 小一大圈，交接时肉眼能看出「缩了一下」。 */
	splashPxW int32   = splashW
	splashPxH int32   = splashH
	dpiScale  float64 = 1.0
)

// ───────────────────────────────────────────────────────────────
// 工具
// ───────────────────────────────────────────────────────────────

// utf16Buf 转成 UTF-16 切片（**保持存活**，可以安全地取 &buf[0]）。
//
// 用法：
//
//	buf := utf16Buf("安")
//	procXxx.Call(uintptr(unsafe.Pointer(&buf[0])), ...)
//
// ★ 为什么不能直接用 *uint16：
//
//	uintptr 不是指针类型，GC 看不见它 → 那个 *uint16 可能被回收/移动
//	→ 访问违例 0xC0000005。
//	切片是 GC 看得见的引用，在调用期间一定存活。
//
//	这个坑在启动画面上表现是「一画就崩」，必崩，但代码看着完全正常。
//	是靠 probe-launcher-handshake.cjs 真跑一次抓到的。
func utf16Buf(s string) []uint16 {
	buf, err := syscall.UTF16FromString(s)
	if err != nil {
		// 含 NUL 的字符串没法传给 Win32 —— 截断到第一个 NUL
		if i := indexNUL(s); i >= 0 {
			buf, _ = syscall.UTF16FromString(s[:i])
		} else {
			buf = []uint16{0}
		}
	}
	if len(buf) == 0 {
		buf = []uint16{0}
	}
	return buf
}

func indexNUL(s string) int {
	for i := 0; i < len(s); i++ {
		if s[i] == 0 {
			return i
		}
	}
	return -1
}

// getExecutableDir 返回当前 exe 所在目录
func getExecutableDir() string {
	exe, err := os.Executable()
	if err != nil {
		return "."
	}
	return filepath.Dir(exe)
}

// findTarget 找要启动的 NekomiMusicPlayer
//
// 优先级：
//
//	① --target 参数显式指定（指错就报错，不许回退）
//	② 同目录下 NekomiMusicPlayer.exe（开发态：electron.exe）
//	③ 同目录下的 win-unpacked/NekomiMusicPlayer.exe
//	④ 同目录下的 portable SFX（NekomiMusicPlayer-<版本>.exe）★ v2.5.4 新增
//	⑤ 上级目录（同上）
//
// ★★ v2.5.4：候选 ④ 为什么必须有（这是这一版最重要的一处改动）：
//
//	打包产物是 electron-builder 的 **portable** target —— 一个 NSIS 自解压壳。
//	那个壳**每次运行**都要把 269MB 解压到 %TEMP%，跑完再删掉。
//	（node_modules/app-builder-lib/templates/nsis/portable.nsi:86 是
//	  ExecWait "$INSTDIR\${APP_EXECUTABLE_FILENAME} $R0"
//	 :90 是 RMDir /r $INSTDIR —— 一次运行 = 一次全量解压 + 一次全量删除。）
//
//	★★ 实测真值（tools/dev/probe-portalive.cjs，v2.5.4 修好探针之后）：
//	    portable SFX   每轮 5901ms   [5795~5995]  有效 3/3
//	    win-unpacked   每轮  898ms   [ 822~1037]  有效 3/3
//	—— 注意是**每轮**都 5.9 秒，不是「只有第一次慢」。
//	  （第一版探针量出「后续 306ms」，那是**假读数**：
//	    NSIS 用 ExecWait 拉起真程序，kill 外壳杀不掉孙进程，
//	    于是第二轮连的是上一轮残留实例的端口。探针已修，
//	    现在 kill 之后必须确认端口真的不通，否则该轮作废。）
//
//	→ 所以启动器摆在发布目录里时，它启动的就是这个 SFX 壳：
//	  **启动器的原生画面正好盖住那 5.9 秒**。
//	  用户双击启动器 → 26ms 就看到画面（不是"双击了没反应"），
//	  5.9 秒后主窗口接管。
//
//	⚠ 候选顺序里 portable SFX 排在 win-unpacked **之后**：
//	  同目录下有 win-unpacked 就直接用那个（898ms，没有解压），
//	  只有拿不到 win-unpacked 时才退回 SFX。
//	  —— 这样「整个发布目录一起拷走」是最快的路径，
//	     而「只拷一个 exe」也仍然能跑（走 SFX 路径）。
func findTarget() (string, error) {
	// ★ --target 显式指定时，**不许回退**。
	//   第一版是「--target 指的文件不存在 → 继续往下找候选」，
	//   结果是：用户（或测试）明确指了一个错路径，
	//   启动器却一声不吭地去启动了同目录下的另一个 NekomiMusicPlayer.exe。
	//   这比报错坏得多 —— 它启动了一个用户没要求的程序。
	//   → 显式指定 = 明确意图，指错了就报错退出。
	// ★ --target-arg 后面跟额外的参数（可重复），原样传给目标。
	//   开发态用得上：electron.exe 后面要跟项目目录才能加载应用。
	for i, a := range os.Args {
		if a == "--target" {
			if i+1 >= len(os.Args) {
				return "", fmt.Errorf("--target 后需要指定可执行文件")
			}
			p := os.Args[i+1]
			if info, err := os.Stat(p); err != nil || !info.Mode().IsRegular() {
				return "", fmt.Errorf("--target 需要指定可执行文件: %s", p)
			}
			abs, _ := filepath.Abs(p)
			return abs, nil
		}
	}
	candidates := []string{}
	dir := getExecutableDir()
	// 同目录下的 NekomiMusicPlayer.exe（开发态）
	candidates = append(candidates, filepath.Join(dir, "NekomiMusicPlayer.exe"))
	// 同目录下的 win-unpacked/NekomiMusicPlayer.exe（发布目录里带着 win-unpacked 时）
	candidates = append(candidates, filepath.Join(dir, "win-unpacked", "NekomiMusicPlayer.exe"))
	// ★ 同目录下的 portable SFX：NekomiMusicPlayer-<版本>.exe
	//   用 glob 找，因为版本号会变（NekomiMusicPlayer-2.5.4.exe）。
	//   ⚠ 排除 NekomiMusicPlayer-Launcher.exe 自己 —— 它也匹配这个模式！
	//     （不排除的话启动器会把自己当目标拉起来 → 无限套娃。）
	for _, p := range findPortableSfx(dir) {
		candidates = append(candidates, p)
	}
	// 上级目录（同上）
	candidates = append(candidates,
		filepath.Join(dir, "..", "NekomiMusicPlayer.exe"),
		filepath.Join(dir, "..", "win-unpacked", "NekomiMusicPlayer.exe"),
	)
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.Mode().IsRegular() {
			abs, _ := filepath.Abs(c)
			return abs, nil
		}
	}
	return "", fmt.Errorf("找不到 NekomiMusicPlayer 可执行文件（试过 %d 个位置）", len(candidates))
}

// findPortableSfx 在 dir 里找 portable SFX：NekomiMusicPlayer-<版本>.exe
//
// ★ 必须排除 NekomiMusicPlayer-Launcher.exe —— 它的名字也匹配 NekomiMusicPlayer-*.exe。
//
//	不排除的话，启动器会把**自己**当成目标拉起来，
//	然后那个副本再找一个目标、再拉起来…… 无限套娃，
//	而且每一层都在屏幕上画一个启动画面。
//
// ★ 匹配规则收紧成「NekomiMusicPlayer-数字.数字.数字.exe」：
//
//	单纯 NekomiMusicPlayer-*.exe 会把 NekomiMusicPlayer-Launcher.exe、
//	NekomiMusicPlayer-setup.exe 之类的也捞进来。
func findPortableSfx(dir string) []string {
	matches, err := filepath.Glob(filepath.Join(dir, "NekomiMusicPlayer-*.exe"))
	if err != nil {
		return nil
	}
	type portable struct {
		path    string
		version [3]string
	}
	var versions []portable
	for _, m := range matches {
		base := filepath.Base(m)
		if strings.EqualFold(base, "NekomiMusicPlayer-Launcher.exe") {
			continue
		}
		// 去掉 NekomiMusicPlayer- 前缀和 .exe 后缀，中间必须是 x.y.z 形态
		ver := strings.TrimSuffix(strings.TrimPrefix(base, "NekomiMusicPlayer-"), ".exe")
		if ver == "" {
			continue
		}
		parts := strings.Split(ver, ".")
		if len(parts) != 3 {
			continue
		}
		nums := true
		var version [3]string
		for i, p := range parts {
			if p == "" {
				nums = false
				break
			}
			for _, c := range p {
				if c < '0' || c > '9' {
					nums = false
					break
				}
			}
			if !nums {
				break
			}
			version[i] = strings.TrimLeft(p, "0")
		}
		if nums {
			versions = append(versions, portable{path: m, version: version})
		}
	}
	sort.SliceStable(versions, func(i, j int) bool {
		for k, a := range versions[i].version {
			b := versions[j].version[k]
			if len(a) != len(b) {
				return len(a) > len(b)
			}
			if a != b {
				return a > b
			}
		}
		return false
	})
	out := make([]string, 0, len(versions))
	for _, v := range versions {
		out = append(out, v.path)
	}
	return out
}

// ───────────────────────────────────────────────────────────────
// 启动画面（纯 GDI）
// ───────────────────────────────────────────────────────────────

const (
	splashW = 300
	splashH = 190
	/* 圆角半径（物理像素）。splash.html 的 .box 用的是 14px，
	   高 DPI 下要跟着放大 —— 不放大的话交接瞬间能看出「形状变了」。 */
	cornerRadius = 14
)

// 窗口过程
func wndProc(hwnd syscall.Handle, msg uint32, wparam, lparam uintptr) uintptr {
	switch msg {
	case WM_PAINT:
		var ps paintStruct
		hdc, _, _ := procBeginPaint.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&ps)))
		drawSplash(hdc)
		procEndPaint.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&ps)))
		return 0
	case WM_TIMER:
		// 动画心跳：让呼吸光动起来
		procInvalidateRect.Call(uintptr(hwnd), 0, 0)
		return 0
	case WM_APP_SPLASH_HIDE:
		// ★ 内部请求隐藏（收到 READY 后由主 goroutine PostMessage 过来）。
		//   在**窗口自己的线程**上做：隐藏 + 停动画定时器。
		//   这一步必须是同步的（这里就是窗口线程本身），所以不会有跨线程阻塞。
		procShowWindow.Call(uintptr(hwnd), SW_HIDE)
		procKillTimer.Call(uintptr(hwnd), 1)
		return 0
	case WM_CLOSE:
		// 用户手动关掉启动画面 —— 不代表要退出程序，
		// Electron 还在跑。让它隐藏，Electron 会接管。
		procShowWindow.Call(uintptr(hwnd), SW_HIDE)
		return 0
	case WM_DESTROY:
		procPostQuitMessage.Call(0)
		return 0
	}
	r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wparam, lparam)
	return r
}

// drawSplash 用 GDI 画启动画面。
//
// ★ hdc 用 uintptr 而不是 syscall.Handle：
//
//	BeginPaint 返回的是 HDC（内核句柄），通过 syscall.Call 拿到的是
//	uintptr。统一用 uintptr 一路传下去，少一次转换就少一个出错的地方。
//
// ★ 为什么是纯 GDI 而不是 WebView：
//
//	WebView2 = 一个 Chromium 实例 = 几十 MB 依赖 + 几百 ms 启动。
//	那等于「为了快而引入更慢的东西」。
//	纯 GDI 的绘制从 WM_PAINT 到几个 FillRect，微秒级。
//
// ★ 画的是什么：
//
//	一块深色圆角底 + 中间的名字 + 下面一条来回跑的细线。
//	和 Electron 里的 splash.html 视觉一致 —— 用户看到的是同一个品牌。
func drawSplash(hdc uintptr) {
	var rc rect
	procGetClientRect.Call(uintptr(splashHwnd), uintptr(unsafe.Pointer(&rc)))
	w := rc.right - rc.left
	h := rc.bottom - rc.top

	// 底色
	brush, _, _ := procCreateSolidBrush.Call(uintptr(colBG))
	old, _, _ := procSelectObject.Call(uintptr(hdc), brush)
	var full rect
	full.right = w
	full.bottom = h
	procFillRect.Call(uintptr(hdc), uintptr(unsafe.Pointer(&full)), brush)
	procSelectObject.Call(uintptr(hdc), old)
	procDeleteObject.Call(brush)

	// 文字：名字
	procSetBkMode.Call(uintptr(hdc), TRANSPARENT)
	text := "NekomiMusicPlayer"
	drawCenteredText(hdc, w, h, text, int32(float64(h)/2-14*dpiScale), colFG)

	// 副标题
	drawCenteredText(hdc, w, h, "LOCAL MUSIC", int32(float64(h)/2+8*dpiScale), colAccent)

	// 进度条：一条来回跑的短线
	barW := int32(46 * dpiScale)
	barH := int32(2 * dpiScale)
	if barH < 1 {
		barH = 1
	}
	barX := (w - barW) / 2
	barY := int32(float64(h)/2 + 30*dpiScale)
	var bar rect
	bar.left, bar.top, bar.right, bar.bottom = barX, barY, barX+barW, barY+barH
	brush2, _, _ := procCreateSolidBrush.Call(uintptr(0x2A2320))
	old2, _, _ := procSelectObject.Call(uintptr(hdc), brush2)
	procFillRect.Call(uintptr(hdc), uintptr(unsafe.Pointer(&bar)), brush2)
	procSelectObject.Call(uintptr(hdc), old2)
	procDeleteObject.Call(brush2)

	// 跑动的那一段（三角波：来回走）
	//
	// ★ 整数运算，不要用 0.8 这种无类型浮点常量去乘 int64 ——
	//   Go 会报 "untyped float constant truncated to int64"。
	//   这里用整数百分比推进，视觉上一样顺滑。
	phase := time.Now().UnixNano() / int64(time.Millisecond) // 毫秒
	// 一个来回周期 1600ms：0~800 走右边，800~1600 走左边
	cycle := phase % 1600
	var travel int32
	if cycle < 800 {
		travel = int32(cycle) * barW / 800
	} else {
		travel = int32(1600-cycle) * barW / 800
	}
	pos := travel
	segW := barH * 3
	if pos > barW-segW {
		pos = barW - segW
	}
	if pos < 0 {
		pos = 0
	}
	var dot rect
	dot.left, dot.top = barX+pos, barY
	dot.right, dot.bottom = barX+pos+segW, barY+barH
	brush3, _, _ := procCreateSolidBrush.Call(uintptr(colAccent))
	old3, _, _ := procSelectObject.Call(uintptr(hdc), brush3)
	procFillRect.Call(uintptr(hdc), uintptr(unsafe.Pointer(&dot)), brush3)
	procSelectObject.Call(uintptr(hdc), old3)
	procDeleteObject.Call(brush3)
}

// drawCenteredText 画一行居中的文字。
//
// ★ 字体必须自己建：
//
//	不建字体的话 GDI 用的是系统默认的位图字体（MS Sans Serif 8pt），
//	屏幕上会是一个小小的、带锯齿的、字号完全不对的字 ——
//	跟 Electron 里 splash.html 的 15px 无衬线差了一个量级。
//	高 DPI 下还要按 dpiScale 放大，否则 150% 屏幕上字会小一半。
func drawCenteredText(hdc uintptr, w, h int32, text string, y int32, color uint32) {
	// 15px（splash.html 的 .name 字号），负值表示字符高度而非整个单元格
	fontH := -int32(15 * dpiScale)
	if fontH > -1 {
		fontH = -1
	}
	// ★★ CreateFontW 有 **14 个**参数：
	//     nHeight, nWidth, nEscapement, nOrientation, nWeight,
	//     bItalic, bUnderline, bStrikeOut, iCharSet,
	//     iOutPrecision, iClipPrecision, iQuality, iPitchAndFamily,
	//     pszFaceName
	//   第一版只写了 13 个 —— 少的那一档在中间（iCharSet），
	//   于是后面全部错位：pszFaceName 的字符串指针被塞进了
	//   iPitchAndFamily（整数位），CreateFontW 拿到一个乱七八糟的
	//   指针 → 访问违例 0xC0000005 → 进程当场崩。
	//
	//   ★ 这种 bug 静态看代码几乎看不出来（参数个数"看着差不多"），
	//     是靠 probe-launcher-handshake.cjs 真跑一次抓到的。
	//   → 所以这里**逐个参数换行写**，并在旁边标出名字。
	//     数错位的机会因此降到最低 —— 少一行一眼看得见。
	const (
		DEFAULT_CHARSET     = 1 // DEFAULT_CHARSET
		OUT_TT_PRECIS       = 4
		CLIP_DEFAULT_PRECIS = 0
		DEFAULT_QUALITY     = 0
		DEFAULT_PITCH       = 0
	)
	faceName := utf16Buf("Microsoft YaHei UI")
	font, _, _ := procCreateFontW.Call(
		uintptr(fontH),                        // nHeight
		0,                                     // nWidth
		0,                                     // nEscapement
		0,                                     // nOrientation
		400,                                   // nWeight（FW_NORMAL）
		0,                                     // bItalic
		0,                                     // bUnderline
		0,                                     // bStrikeOut
		DEFAULT_CHARSET,                       // iCharSet
		OUT_TT_PRECIS,                         // iOutPrecision
		CLIP_DEFAULT_PRECIS,                   // iClipPrecision
		DEFAULT_QUALITY,                       // iQuality
		DEFAULT_PITCH,                         // iPitchAndFamily
		uintptr(unsafe.Pointer(&faceName[0])), // pszFaceName
	)
	if font != 0 {
		oldFont, _, _ := procSelectObject.Call(uintptr(hdc), font)
		defer procDeleteObject.Call(font)
		_ = oldFont
	}
	procSetBkMode.Call(uintptr(hdc), TRANSPARENT)
	// 用 DrawText 更省事：DT_CENTER | DT_SINGLELINE
	const DT_CENTER = 0x00000001
	const DT_SINGLELINE = 0x00000020
	const DT_NOPREFIX = 0x00000800
	var r rect
	r.left, r.top, r.right, r.bottom = 0, y, w, y+int32(20*dpiScale)
	procSetTextColor.Call(uintptr(hdc), uintptr(color))
	// ★★ DrawTextW 有 **5 个**参数：
	//     hdc, lpchText, cchText, lprc, dwDTFormat
	//   第一版只写了 4 个 —— **少了 cchText**（字符串长度）。
	//   于是 lprc 被当成了 cchText（整数）、dwDTFormat 被当成了 lprc 指针，
	//   全线错位 → 访问违例 0xC0000005 → 启动画面一画就崩。
	//
	//   ★ 注意：DrawTextW **不像** ANSI 版的 DrawText 那样支持
	//     cchText = -1（自动按 NUL 截断）。W 版必须显式给长度。
	//     （记成"DrawTextW 也能传 -1"是个很自然但错的直觉。）
	//
	//   ★ 又一次是"少传一个中间参数"型 bug —— 跟 CreateFontW 那次同款。
	//     这类 bug 静态看不出来，只能真跑。所以这个文件里每一个
	//     Win32 调用都逐参数换行写了名字。
	buf, err := syscall.UTF16FromString(text)
	if err != nil || len(buf) == 0 {
		return
	}
	procDrawTextW.Call(
		uintptr(hdc),                                 // hdc
		uintptr(unsafe.Pointer(&buf[0])),             // lpchText
		uintptr(len(buf)-1),                          // cchText（不含结尾的 NUL）
		uintptr(unsafe.Pointer(&r)),                  // lprc
		uintptr(DT_CENTER|DT_SINGLELINE|DT_NOPREFIX), // dwDTFormat
	)
}

var procDrawTextW = user32.NewProc("DrawTextW")
var procSetTextColor = gdi32.NewProc("SetTextColor")

// createSplashWindow 建启动画面窗口并显示（不抢焦点）。
//
// ★★★ 必须和 messageLoop 在**同一个 OS 线程**上（v2.5.4 修）：
//
//	Win32 里窗口消息投递给「创建它的那个线程」。
//	Go 的 goroutine 会迁移到不同的 OS 线程 ——
//	如果建窗在主 goroutine（OS 线程 A）、
//	而 GetMessageW 跑在 messageLoop goroutine（OS 线程 B），
//	那么 WM_PAINT 会被投递到线程 A，而线程 A 根本不跑消息循环
//	→ 窗口永远不绘制 → **启动画面是全透明的**（用户看到的是桌面）。
//
//	实测症状：截图抓到的是启动画面位置上的**桌面内容**（一个终端窗口），
//	尺寸位置都对（300×190，居中），但什么都没有。
//
//	→ 正确做法：把「建窗 + 消息循环」整体放进**一个**goroutine，
//	  并用 runtime.LockOSThread() 把它钉在同一个 OS 线程上。
func createSplashWindow() error {
	// ★ 字符串一律用 utf16Buf（切片保持存活），不用 utf16Ptr 的裸指针。
	className := utf16Buf("NekomiMusicPlayerLauncherSplash")
	winTitle := utf16Buf("NekomiMusicPlayer")
	hInst, _, _ := kernel32.NewProc("GetModuleHandleW").Call(0)

	// ★ 先量 DPI，按比例放大窗口。
	//   GetDpiForSystem 在 Win10 1803+ 才有；老系统上调用会失败，
	//   返回值是 0 —— 那就当 96（DPI 100%）处理，不能让它变成 0 倍尺寸。
	dpi, _, _ := procGetDpiForSystem.Call()
	if dpi < 96 {
		dpi = 96
	}
	dpiScale = float64(dpi) / 96.0
	splashPxW = int32(float64(splashW) * dpiScale)
	splashPxH = int32(float64(splashH) * dpiScale)

	wc := wndClassExW{
		style:         CS_HREDRAW | CS_VREDRAW,
		lpfnWndProc:   syscall.NewCallback(wndProc),
		hInstance:     syscall.Handle(hInst),
		hCursor:       loadCursor(),
		lpszClassName: &className[0],
	}
	wc.cbSize = uint32(unsafe.Sizeof(wc))

	atom, _, err := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
	if atom == 0 {
		return fmt.Errorf("RegisterClassEx 失败: %v", err)
	}

	// ★ 居中要按**工作区**算，不是按屏幕。
	//   任务栏/程序坞占掉的那一条不算可用区域 ——
	//   按屏幕算的话，有任务栏的机器上启动画面会偏上几十像素，
	//   看起来"没居中"。Electron 那边用的是 screen.getPrimaryDisplay().workArea，
	//   两边必须一致，否则交接瞬间会看到位置跳一下。
	var wa rect
	ok, _, _ := procSystemParametersInfoW.Call(SPI_GETWORKAREA, 0, uintptr(unsafe.Pointer(&wa)), 0)
	if ok == 0 {
		// 老系统兜底：退回整块屏幕
		sw, _, _ := procGetSystemMetrics.Call(SM_CXSCREEN)
		sh, _, _ := procGetSystemMetrics.Call(SM_CYSCREEN)
		wa.right = int32(sw)
		wa.bottom = int32(sh)
	}
	x := (wa.right - wa.left - splashPxW) / 2
	y := (wa.bottom - wa.top - splashPxH) / 2

	// ★ ex-style 和 style 是**两个参数**，别混。
	//   WS_EX_TOOLWINDOW（不进任务栏）、WS_EX_NOACTIVATE（不抢焦点）
	//   必须放 dwExStyle；WS_POPUP | WS_VISIBLE 放 dwStyle。
	//   之前把 WS_EX_TOOLWINDOW 塞进 dwStyle —— 那个位在 dwStyle 里
	//   是个没定义的样式位，**启动画面会出现在任务栏上**，
	//   跟 Electron 里那个 skipTaskbar:true 的小窗行为不一致。
	style := uint32(WS_POPUP | WS_VISIBLE)
	exStyle := uint32(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
	hwnd, _, err := procCreateWindowExW.Call(
		uintptr(exStyle),
		uintptr(unsafe.Pointer(&className[0])),
		uintptr(unsafe.Pointer(&winTitle[0])),
		uintptr(style),
		uintptr(x), uintptr(y), uintptr(splashPxW), uintptr(splashPxH),
		0, 0, hInst, 0)
	if hwnd == 0 {
		return fmt.Errorf("CreateWindowEx 失败: %v", err)
	}
	splashHwnd = syscall.Handle(hwnd)

	// ★ 圆角：splash.html 的 .box 用 border-radius:14px。
	//   GDI 里对应的是 CreateRoundRectRgn + SetWindowRgn ——
	//   给窗口套一个圆角区域，Windows 就按这个形状裁剪。
	//   不套的话是直角方块，跟 Electron 那个圆角小窗并排看很出戏。
	radius := int32(float64(cornerRadius) * dpiScale)
	if radius < 1 {
		radius = 1
	}
	hRgn, _, _ := procCreateRoundRectRgn.Call(
		0, 0, uintptr(splashPxW+1), uintptr(splashPxH+1),
		uintptr(radius*2), uintptr(radius*2))
	if hRgn != 0 {
		// SetWindowRgn 成功时系统接管了这个区域，不能再 DeleteObject
		okRgn, _, _ := procSetWindowRgn.Call(uintptr(hwnd), hRgn, 1)
		if okRgn == 0 {
			procDeleteObject.Call(hRgn)
		}
	}

	procShowWindow.Call(uintptr(hwnd), SW_SHOWNOACTIVATE)
	procUpdateWindow.Call(uintptr(hwnd))
	/* ★★ 置顶（HWND_TOPMOST）。
	   启动画面存在的全部意义是「让用户看到正在启动」——
	   如果它被别的窗口盖住（用户切了个程序、或者有个终端弹在前面），
	   那就等于没有。启动期间它必须是屏幕最上面那一层。
	   注意这跟"抢焦点"是两回事：置顶只影响 z-order，不激活窗口。
	   ★ 但要注意：置顶之后**必须**在退出前撤掉（HWND_NOTOPMOST），
	     否则那个窗口会永远压在别的程序上面。这个窗口是 WS_POPUP + TOOLWINDOW，
	     退出时窗口就销毁了，置顶随之消失，不会留残留。 */
	okPos, _, _ := procSetWindowPos.Call(uintptr(hwnd), HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE)
	if okPos == 0 {
		// 置顶失败不是致命的：画面照样能显示，只是可能被别的窗口盖住。
		logf("置顶失败（画面可能被别人盖住）")
	}
	/* 动画心跳：60ms 一次，够顺滑又不费 CPU */
	procSetTimer.Call(uintptr(hwnd), 1, 60, 0)
	return nil
}

func loadCursor() syscall.Handle {
	// ★ IDC_ARROW 是 **资源 ID（32512）**，不是字符串。
	//   原来传的是 utf16Ptr("IDC_ARROW") —— 一个指向字面量的指针。
	//   LoadCursorW 收到一个非 MAKEINTRESOURCE 的指针会去加载
	//   一个叫 "IDC_ARROW" 的**文件**，找不到就返回 NULL，
	//   窗口没光标（虽然不影响能不能用，但没必要错）。
	//   传 ID 才是对的：LoadCursorW(NULL, MAKEINTRESOURCE(32512))。
	//   MAKEINTRESOURCE(i) 在 64 位下就是把 i 当指针用，
	//   所以直接 uintptr(IDC_ARROW) 即可。
	c, _, _ := procLoadCursorW.Call(0, uintptr(IDC_ARROW))
	return syscall.Handle(c)
}

// ───────────────────────────────────────────────────────────────
// Named Pipe
// ───────────────────────────────────────────────────────────────

// makePipeName 生成唯一的管道名（带 pid，撞的概率约等于零）
func makePipeName() string {
	return fmt.Sprintf("\\\\.\\pipe\\anp-launcher-%d", os.Getpid())
}

// pipeServer 监听管道，等 Electron 来报告「准备好了」。
//
// ★ 关键：管道名**同时**用命令行参数和环境变量传给 Electron ——
//
//	Electron 启动后主动连过来，写 "READY"。
//	这样启动器不需要知道 Electron 长什么样（不用扫窗口、不用猜标题）。
//
// ★★ 返回一个 error 而不是内部吞掉：
//
//	管道建不出来时必须让调用方知道 ——
//	否则启动器会「拉起了 Electron，但永远等不到 READY」，
//	只能干等到 90 秒超时。管道建不出来基本只可能是名字被占，
//	那种情况下直接报错退出比干等强得多。
func pipeServer(name string, onLine func(string)) error {
	// 未连上的实例必须允许 ERROR_PIPE_CONNECTED
	const PIPE_UNLIMITED_INSTANCES = 255
	nameBuf := utf16Buf(name)
	h, _, err := procCreateNamedPipeW.Call(
		uintptr(unsafe.Pointer(&nameBuf[0])),
		PIPE_ACCESS_DUPLEX,
		PIPE_TYPE_BYTE|PIPE_READMODE_BYTE|PIPE_WAIT,
		PIPE_UNLIMITED_INSTANCES,
		PIPE_UNLIMITED, PIPE_UNLIMITED, 0, 0)
	if h == 0 || int(h) == INVALID_HANDLE_VALUE {
		return fmt.Errorf("命名管道创建失败: %v", err)
	}
	pipeHandle = syscall.Handle(h)

	// 读模式改成 byte（建的时候已经指定了，这里只是确保状态一致）
	type mode uint32
	m := mode(0) // PIPE_READMODE_BYTE
	procSetNamedPipeHandleState.Call(h, uintptr(unsafe.Pointer(&m)), 0, 0)

	go pipeReadLoop(syscall.Handle(h), onLine)
	return nil
}

// pipeReadLoop 读管道里的行。
//
// ★ 为什么 ConnectNamedPipe 的结果不用管：
//
//	它返回 0 有两种常见情况 ——
//	  ① ERROR_PIPE_CONNECTED(535)：客户端在 Connect 之前就连上了（正常）
//	  ② 其它错误
//	两种情况都直接往下读：① 能读到东西；② 读会立刻失败并 break。
//	真正要防的是「客户端先连、我们后 Connect」这个顺序问题 ——
//	那个已经由**同步建管道**解决了（见 pipeServer 的调用处）。
func pipeReadLoop(h syscall.Handle, onLine func(string)) {
	defer procCloseHandle.Call(uintptr(h))

	for {
		procConnectNamedPipe.Call(uintptr(h), 0)

		buf := make([]byte, 4096)
		var acc []byte
		for {
			var n uint32
			ok, _, e := procReadFile.Call(uintptr(h), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), uintptr(unsafe.Pointer(&n)), 0)
			if ok == 0 {
				if e != nil && e != syscall.ERROR_BROKEN_PIPE {
					logf("管道读错误: %v", e)
				}
				break
			}
			if n == 0 {
				break
			}
			acc = append(acc, buf[:n]...)
			for {
				idx := indexByte(acc, '\n')
				if idx < 0 {
					break
				}
				line := string(acc[:idx])
				acc = acc[idx+1:]
				line = strings.TrimSpace(line)
				if line != "" {
					onLine(line)
				}
			}
			if len(acc) > 1<<20 {
				acc = nil
			}
		}
		procDisconnectNamedPipe.Call(uintptr(h))
	}
}

func indexByte(b []byte, c byte) int {
	for i := range b {
		if b[i] == c {
			return i
		}
	}
	return -1
}

// ───────────────────────────────────────────────────────────────
// 主流程
// ───────────────────────────────────────────────────────────────

// hasFlag 判断命令行里有没有某个开关
func hasFlag(name string) bool {
	for _, a := range os.Args {
		if a == name {
			return true
		}
	}
	return false
}

// runHandshakeSim 扮演 Electron：建管道 → 自己连上去 → 写 READY。
//
// ★ 这个自测必须**用真实的管道 API**（CreateNamedPipeW + 客户端
//
//	CreateFile 连过来），不能用"假装写了个字符串"糊弄过去 ——
//	要验的恰恰是管道这一层的时序（先建后连、客户端先连后建）。
func runHandshakeSim() {
	name := makePipeName()
	if err := pipeServer(name, func(line string) {
		logf("sim 收到: %s", line)
		// ★ 这里必须触发 readyChan —— 上游的 select 等的就是它。
		//   第一版只 logf 不 close，结果 READY 明明写进去了、
		//   select 却等到超时（ACK-TIMEOUT）。
		//   自测模式自己也得走和真实路径**同一个**信号通道，
		//   否则这个自测验的就不是生产逻辑。
		select {
		case <-readyChan:
		default:
			close(readyChan)
		}
	}); err != nil {
		fmt.Println("PIPE-ERR", err.Error())
		os.Exit(1)
	}
	fmt.Println("PIPE=" + name)
	os.Stdout.Sync()

	// 客户端那一端用 Go 自己实现：CreateFile 打开管道 → WriteFile。
	// （这里不用 Node 是因为这个模式要独立于 Node 验证 Go 侧逻辑；
	//   Node 客户端那条路由 probe-launcher-handshake.cjs 的 ② 验。）
	if err := pipeSelfClient(name, "READY self-test\n"); err != nil {
		fmt.Println("CLIENT-ERR", err.Error())
		os.Exit(1)
	}
	fmt.Println("READY")
	os.Stdout.Sync()

	// 等主循环收到消息
	select {
	case <-readyChan:
		fmt.Println("ACK-READY")
		os.Stdout.Sync()
	case <-time.After(3 * time.Second):
		fmt.Println("ACK-TIMEOUT")
		os.Exit(2)
	}
}

// runSplashOnly 只建启动画面，然后停着不动。
//
// 用途：人工查看 / 截图（tools/dev/shot-launcher.ps1）。
func runSplashOnly() {
	if err := startSplash(); err != nil {
		fmt.Println("SPLASH-ERR", err.Error())
		os.Exit(1)
	}
	logf("splash-only：启动画面已显示 %dx%d", splashPxW, splashPxH)
	fmt.Printf("SPLASH %dx%d\n", splashPxW, splashPxH)
	os.Stdout.Sync()
	// 停 60 秒，够截图工具抓，也够人看一眼。
	time.Sleep(60 * time.Second)
}

// runHandshakeServer 只建管道，把管道名打到 stdout，然后等着。
// 外部（Node）客户端来连、连上后写 READY —— 这条路才是 Electron 走的路。
func runHandshakeServer() {
	name := makePipeName()
	if err := pipeServer(name, func(line string) {
		logf("server 收到: %s", line)
		if strings.HasPrefix(strings.ToUpper(line), "READY") {
			fmt.Println("GOT-READY")
			os.Stdout.Sync()
		}
	}); err != nil {
		fmt.Println("PIPE-ERR", err.Error())
		os.Exit(1)
	}
	fmt.Println("PIPE=" + name)
	os.Stdout.Sync()
	// 等一小会儿，让外部客户端有时间连
	time.Sleep(10 * time.Second)
}

// pipeSelfClient 用 CreateFile 连上管道并写一行。
func pipeSelfClient(name string, msg string) error {
	// GENERIC_READ|GENERIC_WRITE|OPEN_EXISTING
	const (
		GENERIC_READ  = 0x80000000
		GENERIC_WRITE = 0x40000000
		OPEN_EXISTING = 3
	)
	procCreateFileW := kernel32.NewProc("CreateFileW")
	nameBuf := utf16Buf(name)
	h, _, err := procCreateFileW.Call(
		uintptr(unsafe.Pointer(&nameBuf[0])),
		GENERIC_READ|GENERIC_WRITE,
		0, 0, OPEN_EXISTING, 0, 0)
	if h == 0 || int(h) == INVALID_HANDLE_VALUE {
		return fmt.Errorf("CreateFile 连管道失败: %v", err)
	}
	defer procCloseHandle.Call(h)

	buf := []byte(msg)
	var n uint32
	ok, _, err := procWriteFile.Call(h, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), uintptr(unsafe.Pointer(&n)), 0)
	if ok == 0 {
		return fmt.Errorf("WriteFile 失败: %v", err)
	}
	return nil
}

// logf 往日志文件写一行。
//
// ★ 为什么不用 fmt.Println：
//
//	这个 exe 是用 -H=windowsgui 编的（GUI 子系统，不带控制台）。
//	那种 exe 里 os.Stdout 是无效句柄，fmt.Println 写出去的东西
//	**一个字都看不到** —— 但启动器恰恰是最需要留证据的地方
//	（"为什么没弹出来""为什么卡在解压"）。
//	→ 落到 %TEMP%\anp-launcher.log，用户报问题时让他把这个文件发过来。
var logFile *os.File

func openLog() {
	p := filepath.Join(os.TempDir(), "anp-launcher.log")
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		return
	}
	logFile = f
}

func logf(format string, args ...interface{}) {
	if logFile == nil {
		return
	}
	line := fmt.Sprintf("[%s] %s\n",
		time.Now().Format("15:04:05.000"),
		fmt.Sprintf(format, args...))
	_, _ = logFile.WriteString(line)
	_ = logFile.Sync()
}

func main() {
	openLog()
	defer func() {
		if logFile != nil {
			_ = logFile.Close()
		}
	}()

	// ★ 自测模式（两个）。它们存在的理由不是"好玩"，
	//   而是这条链路的两端分属两个进程、两个语言、两个运行时：
	//     · Go 服务端（这个 exe）
	//     · Node 客户端（Electron 那边）
	//   两边任何一边写错了，光看代码看不出来 —— 必须真跑一次。
	//   而"真跑一次"需要有个东西扮演 Electron：
	//     --handshake-sim   → 启动器自己扮演 Electron（写 READY）
	//     --handshake-server → 启动器只建管道并把管道名打到 stdout，
	//                          让外部的 Node 客户端来连
	//   tools/dev/probe-launcher-handshake.cjs 用这两个模式验协议。
	switch {
	case hasFlag("--handshake-sim"):
		runHandshakeSim()
		return
	case hasFlag("--handshake-server"):
		runHandshakeServer()
		return
	case hasFlag("--splash-only"):
		// ★ 只建启动画面，然后一直停着。
		//   用途：人工看一眼这个画面长什么样 / 截图工具抓它。
		//   （截图脚本 tools/dev/shot-launcher.ps1 用的就是这个模式。）
		//   → 必须真的走到建画面那一行，不能像上面两个模式那样提前 return。
		runSplashOnly()
		return
	}

	pipeName = makePipeName()
	logf("启动器 pid=%d pipe=%s", os.Getpid(), pipeName)

	// ① 先把启动画面画出来 —— 这是整个启动器存在的意义。
	//    这一步要**在启动 Electron 之前**，否则就没意义了。
	if err := startSplash(); err != nil {
		logf("启动画面建不起来: %v", err)
		// 画不出来也要把程序拉起来（不能因为装饰把功能搞挂）
	} else {
		logf("启动画面已显示 %dx%d", splashPxW, splashPxH)
	}

	// ② 起管道监听（Electron 会连过来）
	//
	// ★ 必须**同步**建管道，不能丢进 goroutine：
	//   管道是给 Electron 连的，而 Electron 是下一步才拉起来的。
	//   如果建管道在 goroutine 里，就有一段窗口管道还不存在 ——
	//   Electron 恰好在这段窗口里连，会得到 ERROR_FILE_NOT_FOUND，
	//   然后 READY 永远不来，启动画面只能干等到超时。
	//   这个竞态在慢机器上必现（实测启动器到 Electron 连上要几百 ms）。
	if err := pipeServer(pipeName, onPipeLine); err != nil {
		logf("管道起不来: %v", err)
		hideSplash()
		os.Exit(1)
	}

	// ③ 找目标并拉起
	target, err := findTarget()
	if err != nil {
		logf("找不到目标: %v", err)
		hideSplash()
		os.Exit(1)
	}

	args := []string{"--anp-launcher-pipe=" + pipeName}
	// ★ --target-arg 的值原样追加（放在管道参数**之后**）。
	//   开发态：electron.exe 需要跟项目目录才能加载应用，
	//   没有它 electron.exe 会开一个空窗口然后什么都不干。
	args = append(args, extraArgs()...)
	cmd := exec.Command(target, args...)
	cmd.Dir = filepath.Dir(target)
	// ★ 传一份干净的 env：
	//   ELECTRON_RUN_AS_NODE=1 会让 Electron 把自己当 node 跑
	//   （打包产物会报 "bad option" 然后秒退）。
	//   NODE_OPTIONS 同理 —— 那是给 node 的 --require 注入，
	//   Electron 主进程不认它。
	cmd.Env = buildEnv(os.Environ(), pipeName)
	// ★★ 不要把启动器自己的 stdout/stderr 传给子进程。
	//
	//   两个理由，第二个更要命：
	//   ① 启动器是 GUI 子系统进程（-H=windowsgui），它没有控制台，
	//      os.Stdout 是**无效句柄** —— 传给子进程也没用，
	//      只会让 Electron 的输出写到一个不存在的设备上。
	//   ② 更糟的是：子进程继承了这个句柄 → 只要子进程还在跑，
	//      启动器这一侧的管道就不算关闭 →
	//      「等启动器退出」的调用方（探针、脚本）永远等不到。
	//      这个坑在 e2e 探针里真出现过（'close' 事件不来，
	//      'exit' 事件才来）。
	//
	//   → 干脆不设（Go 会把子进程的 stdout/stderr 接到 /dev/null）。
	cmd.Stdout = nil
	cmd.Stderr = nil

	if err := cmd.Start(); err != nil {
		logf("拉起 Electron 失败: %v", err)
		hideSplash()
		os.Exit(1)
	}
	appProcess = cmd.Process
	logf("已拉起 %s（pid %d）", target, cmd.Process.Pid)

	// ④ 等两件事之一：Electron 说 READY / 进程退出 / 超时
	go waitProcess(cmd)

	select {
	case <-readyChan:
		// Electron 的首帧出来了 → 撤掉启动画面，把前台给它
		logf("收到 READY，撤启动画面")
		hideSplash()
		forwardForeground()
		logf("前台已让给 Electron，退出")
	case <-quitChan:
		logf("Electron 退出，撤启动画面")
		hideSplash()
	case <-time.After(READY_TIMEOUT_MS * time.Millisecond):
		// ★ 超时兜底：
		//   READY 一直没来（Electron 版本旧、管道被中间件挡了、
		//   或者内层 app 起不来）也不能让这个启动画面永远杵在屏幕正中。
		//   撤掉它，让用户看到真实的桌面 —— 至少知道"启动卡住了"，
		//   而不是被一个假窗口骗着以为还在加载。
		logf("等待 READY 超时 %dms，撤启动画面", READY_TIMEOUT_MS)
		hideSplash()
	}
	// main 返回后 Go runtime 直接 os.Exit(0)，不等其它 goroutine。
	logf("启动器收尾，退出")
}

// extraArgs 收集 --target-arg 后面的值（可重复，按出现顺序）。
//
// ★ 这些参数是给**目标程序**的，不是给启动器自己的。
//
//	开发态最典型的用途：electron.exe 后面要跟项目目录，
//	否则 electron.exe 会开一个空窗口（它不知道该加载哪个 app）。
func extraArgs() []string {
	var out []string
	for i, a := range os.Args {
		if a == "--target-arg" && i+1 < len(os.Args) {
			out = append(out, os.Args[i+1])
		}
	}
	return out
}

// buildEnv 组装子进程的环境变量。
//
// ★ 管道名要走**两条**通道，环境变量是主通道：
//
//	命令行参数（--anp-launcher-pipe=）在 portable 场景下要穿过
//	electron-builder 的 NSIS 解包层 —— 那层是 ${StdUtils.GetAllParameters}
//	拼出来的，参数里带反斜杠和管道名前缀，转义不可控。
//	环境变量则是一路继承的：启动器 → NSIS → 内层 NekomiMusicPlayer.exe，
//	中间不需要任何转义，稳。
//	命令行参数也照样传（两害相权取其轻，而且便于手工调试）。
func buildEnv(env []string, pipe string) []string {
	out := make([]string, 0, len(env)+1)
	for _, e := range env {
		k := e
		if i := strings.IndexByte(e, '='); i > 0 {
			k = e[:i]
		}
		switch strings.ToUpper(k) {
		case "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS":
			continue
		}
		out = append(out, e)
	}
	out = append(out, "ANP_LAUNCHER_PIPE="+pipe)
	return out
}

func onPipeLine(line string) {
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return
	}
	switch strings.ToUpper(fields[0]) {
	case "READY":
		logf("管道收到 READY")
		select {
		case <-readyChan:
		default:
			close(readyChan)
		}
	case "PROGRESS":
		// Electron 报进度（可选）。目前只记日志 ——
		// 启动画面上不显示百分比，因为那个百分比没有真实含义
		// （splash.html 里也是刻意不假装有进度的）。
		logf("管道收到 PROGRESS %s", strings.Join(fields[1:], " "))
	case "QUIT":
		logf("管道收到 QUIT")
		signalQuit()
	default:
		logf("管道收到未知消息: %s", line)
	}
}

func waitProcess(cmd *exec.Cmd) {
	err := cmd.Wait()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		code = -1
	}
	logf("Electron 退出，码 %d", code)
	signalQuit()
}

func signalQuit() {
	quitOnce.Do(func() { close(quitChan) })
}

// hideSplash 撤掉启动画面。
//
// ★★★ 这里必须用 **PostMessage** 而不是 ShowWindow（v2.5.4 修）：
//
//	ShowWindow / KillTimer 都是**跨线程同步**调用 ——
//	它们会给窗口所属的线程发消息，并且**等那个线程处理完才返回**。
//	而 Go 的 goroutine 会迁移到不同的 OS 线程：
//	建窗在主 goroutine（当时的 OS 线程 A），
//	跑消息循环的 messageLoop goroutine 可能在 OS 线程 B。
//	→ 从主 goroutine 调 ShowWindow(hwnd) = 线程 A 同步等线程 B。
//	→ 线程 B 正卡在 GetMessageW（它本来就在等消息），
//	  那个「等」就永远不结束 → 启动器卡死。
//	实测症状：日志停在「收到 READY，撤启动画面」，进程永不退出（3/3 复现）。
//
//	→ 改成 PostMessage（异步投递，不等）：让窗口自己的线程去关自己。
//	  这是 Win32 的标准做法：跨线程改窗口状态一律走 PostMessage。
//
// ★ 用自己定义的 WM_APP_SPLASH_HIDE 而不是 WM_CLOSE：
//
//	WM_CLOSE 在窗口过程里被当成了「用户手动关掉」→ SW_HIDE，
//	语义不对（内部收尾 ≠ 用户操作），而且那条路径不 KillTimer，
//	动画心跳会一直转。自己的消息可以一次性做对：隐藏 + 停定时器。
func hideSplash() {
	if splashHwnd == 0 {
		return
	}
	procPostMessageW.Call(uintptr(splashHwnd), WM_APP_SPLASH_HIDE, 0, 0)
}

// forwardForeground 把前台焦点让给 Electron 的窗口。
//
// ★★★ 为什么这里**什么都不做**（v2.5.4 改）：
//
//	原来这里是 FindWindowW(nil, "NekomiMusicPlayer") + SetForegroundWindow。
//	★★ FindWindowW 会**跨进程发 WM_GETTEXT 消息**给目标窗口，
//	   并且**同步等它回应**。如果目标窗口的主线程正忙
//	   （Chromium 在起 GPU 进程、编译 V8 快照、做首帧光栅化 ——
//	   这恰恰是启动器收到 READY 的那个时刻），
//	   FindWindowW 就会**一直阻塞在那儿**。
//	   → 启动器卡死，日志停在「收到 READY，撤启动画面」，
//	     进程永远不退出（判据实测 3/3 稳定复现）。
//
//	而且**根本不需要它**：READY 的语义就是「主窗口第一帧画出来了」，
//	而 Electron 那边 mainWin.show() 本身就会把窗口激活、抢到前台。
//	启动器再抢一次是多余的，多这一次反而多一个跨进程阻塞点。
//
//	→ 只保留「不抢焦点」这一侧就够了：启动器全程用
//	  SW_SHOWNOACTIVATE + WS_EX_NOACTIVATE 显示，自己从不激活，
//	  焦点自然留给 Electron。
func forwardForeground() {
	// 故意空实现。理由见上面的注释。
	// （保留这个函数是为了让调用点的意图明确：
	//   "收到 READY 后要做的最后一件跟焦点有关的事" —— 现在答案是"什么都不做"。）
	logf("焦点交给 Electron，退出")
}

// cleanEnv 去掉会让 Electron 出问题的环境变量。
//
// ★ 已被 buildEnv 取代（那边还要多塞一个 ANP_LAUNCHER_PIPE）。
//
//	留着这个函数会让人以为有两处逻辑在管 env —— 删掉。
//
// startSplash 启动画面线程：建窗 + 跑消息循环，**全程钉在同一个 OS 线程**。
//
// ★ 为什么必须 LockOSThread：
//
//	见 createSplashWindow 的注释 —— 窗口消息投递给创建它的线程，
//	建窗和 GetMessageW 必须在同一个 OS 线程上，否则窗口永远不绘制。
//
// ★ 为什么不用「建窗在主线程、循环在 goroutine」：
//
//	那样窗口属于主 goroutine 当时的线程，循环却在别的线程上，
//	WM_PAINT 没人处理 → 透明窗口。实测过。
//
// 返回一个 error：建窗失败要告诉调用方（画不出来还能启动，但不能装作成功）。
func startSplash() error {
	errCh := make(chan error, 1)
	go func() {
		// ★ LockOSThread：这个 goroutine 从此固定在一个 OS 线程上，
		//   后面无论 Go 怎么调度迁移，它都在那个线程上。
		//   （配套要 defer UnlockOSThread，否则那个线程的资源一直被占着。）
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()

		if err := createSplashWindow(); err != nil {
			errCh <- err
			return
		}
		errCh <- nil
		// 消息循环在这里跑，直到窗口销毁
		messageLoop()
	}()
	return <-errCh
}

// messageLoop 跑 Win32 消息循环（启动画面要靠它重绘）。
func messageLoop() {
	type msg struct {
		hwnd    syscall.Handle
		message uint32
		wParam  uintptr
		lParam  uintptr
		time    uint32
		pt      struct{ x, y int32 }
	}
	var m msg
	for {
		r, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(r) <= 0 {
			return
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}
}
