// launcher-bridge.js · 与原生启动器的握手桥（v2.5.4）
//
// ══════════════════════════════════════════════════════════════
// 这条链路解决的是本机实测到的最大启动痛点
// ──────────────────────────────────────────────────────────────
// tools/dev/probe-portalive.cjs 实测（v2.5.3 产物）：
//     portable SFX（当前交付）  首轮 6047ms / 后续 306ms
//     win-unpacked               首轮  770ms / 后续 171ms
//
// 差的 ~5.9 秒**不在 Electron 里** —— 是 electron-builder 的
// portable target 每次运行都要把 269MB 解压到 %TEMP%
// （node_modules/app-builder-lib/templates/nsis/portable.nsi:86
//   ExecWait "$INSTDIR\${APP_EXECUTABLE_FILENAME} $R0"
//  跑完还会 RMDir /r $INSTDIR —— 所以下次还得再解压一遍）。
//
// → 原生启动器（tools/native/launcher，Go 写的 1.8MB 单文件）
//   正好卡在这个位置：它在解压**之前**就上屏了。
//   用户看到的是启动器画的画面，而不是「双击了没反应」。
//
// ══════════════════════════════════════════════════════════════
// 握手协议
// ──────────────────────────────────────────────────────────────
// 启动器创建命名管道，把管道名通过两条通道传给本进程：
//     ① 环境变量 ANP_LAUNCHER_PIPE   ← 主通道
//     ② 命令行 --anp-launcher-pipe=  ← 备用
//
// ★ 为什么环境变量是主通道：
//   portable 场景下参数要穿过 electron-builder 的 NSIS 解包层，
//   那层是 ${StdUtils.GetAllParameters} 拼出来的，
//   管道名里的反斜杠前缀（\\.\pipe\...）转义不可控。
//   环境变量则是一路继承的：启动器 → NSIS → NekomiMusicPlayer.exe，
//   中间零转义。
//
// 本进程在**主窗口第一帧画出来**之后往管道写一行：
//     READY <pid>\n
// 启动器收到后撤掉自己的启动画面，把前台让给主窗口。
//
// ★ 为什么用 Node 的 net 而不是原生代码：
//   Windows 上 net.connect({path: '\\\\.\\pipe\\xxx'}) 直接支持命名管道。
//   → Electron 端**不需要任何原生代码**，握手可以纯 JS 写完。
//   （这条是 probe-launcher-handshake.cjs 真跑验过的，
//     不是看文档推断的。）
// ══════════════════════════════════════════════════════════════

const net = require('net');

/* 管道名：从环境变量拿（主），命令行拿（备）。 */
function resolvePipeName() {
  const fromEnv = String(process.env.ANP_LAUNCHER_PIPE || '').trim();
  if (fromEnv) return fromEnv;
  const arg = '--anp-launcher-pipe=';
  for (const a of process.argv) {
    if (a.startsWith(arg)) {
      const v = a.slice(arg.length).trim();
      if (v) return v;
    }
  }
  return '';
}

/* 是否处于「原生启动器模式」。
   ★ 这个判定只认**环境变量**，不认命令行 ——
     因为命令行那条通道在 portable 的 NSIS 层可能被弄坏，
     认了它反而会出现「以为有启动器、其实连不上」的半吊子状态。
     命令行那条只在环境变量缺失时作为兜底（开发态手工调试用）。 */
function isLauncherMode() {
  return !!String(process.env.ANP_LAUNCHER_PIPE || '').trim();
}

const state = {
  pipeName: '',
  sock: null,
  connected: false,
  readySent: false,
  failed: false,
};

/**
 * 连上启动器的管道。
 *
 * ★ 刻意**不 await**：握手失败绝不能挡住启动。
 *   连不上只是「没人替我们画启动画面」而已 —— 那就退回
 *   Electron 自己的 splash.html（v2.1.1 起就有的那套）。
 *   启动路径上任何一步都不该因为一个装饰而卡住。
 *
 * @returns {boolean} 是否发起了连接
 */
function connect() {
  const name = resolvePipeName();
  if (!name) return false;
  state.pipeName = name;
  let sock;
  try {
    sock = net.connect({ path: name });
  } catch (e) {
    state.failed = true;
    return false;
  }
  state.sock = sock;
  sock.on('connect', () => { state.connected = true; });
  sock.on('error', () => {
    // 启动器可能已经退出了（比如用户先关了它）—— 无所谓，忽略。
    state.failed = true;
    state.connected = false;
  });
  sock.on('close', () => { state.connected = false; });
  return true;
}

/**
 * 往管道写一行。
 *
 * @param {string} line 不带换行的内容
 */
function send(line) {
  if (!state.sock || state.failed) return false;
  try {
    state.sock.write(String(line) + '\n');
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 报告「主窗口第一帧好了」。
 *
 * ★ 只发一次。重复发不会出错，但启动器那边是 close(readyChan)，
 *   多发一次就可能撞上「channel already closed」的 panic。
 *   → 用 state.readySent 挡住。
 */
function reportReady() {
  if (state.readySent) return false;
  state.readySent = true;
  return send('READY ' + process.pid);
}

/**
 * 报告「我要退出了」—— 启动器据此收尾。
 */
function reportQuit() {
  return send('QUIT');
}

module.exports = {
  resolvePipeName,
  isLauncherMode,
  connect,
  send,
  reportReady,
  reportQuit,
  state,
};
