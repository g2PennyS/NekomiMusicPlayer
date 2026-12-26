/* ============================================================
   js/mediasession.js · 把播放状态接进系统的媒体会话（Media Session API）

   这是「系统集成」里唯一纯渲染进程的一件，也是唯一一件**零副作用**的：
   它不抢任何快捷键、不占任何系统资源，只是告诉系统「这个页面在放歌，
   现在放到第几秒」。接上之后：

     · 系统的媒体浮层里会显示歌名、歌手、专辑，还带一根能拖的进度条
       （Windows 11 上就是点音量 / 按媒体键时弹出来那块）；
     · 硬件媒体键在「本应用是当前媒体会话」时会走 MediaSession 的动作 ——
       因为那是系统**主动派**过来的，不需要 globalShortcut 去抢，
       也就不会让别的程序按了没反应。

   为什么不能只靠 <audio>：Chromium 只会拿音频流的时长当进度，
   它不知道这首歌叫什么、歌手是谁。MediaMetadata 才是那件事的接口。

   ⚠️ 有一个已知的边界，写在这儿免得下一个人以为漏了：
   **封面进不了系统浮层。** Windows 是自己拿着 artwork 里的 URL 去下载的，
   而播放器的封面是进程内的 anp-art:// 协议和 objectURL —— 系统那边取不到。
   歌名 / 歌手 / 专辑 / 进度 / 媒体键都到位，就封面这一项空着。
   （真要补，路是现成的：本机那个静态服务上加一条封面路由，让系统能 http 取。
     那是另一件事，得连同封面缓存目录的结构一起动。）

   降级：没有这个 API（老内核 / 被裁过的构建）就整个安静地关掉，
   install 返回 { ok: false }，调用方什么都不用管 —— 播放本身完全不受影响。
   ============================================================ */

/** 系统里有没有这套 API。没有就整个功能安静地缺席，不是错误。 */
export function mediaSessionSupported() {
  return typeof navigator !== 'undefined'
    && !!navigator.mediaSession
    && typeof globalThis.MediaMetadata === 'function';
}

/* 这个内核真的认下来的动作名 —— 不是「我们请求装的」。
   有的实现只认一部分（seekto 这类要 positionState 配着才生效），
   记账下来比假装都装上了强。给自检和设置页读。 */
let installedActions = [];
let installedOk = false;

export function installedInfo() {
  return { ok: installedOk, installed: installedActions.slice() };
}

/**
 * 装上动作处理。
 * @param {object} actions 动作名 → 处理函数。系统发来的 details 会原样传进去。
 * @returns {{ok:boolean, installed:string[], missing:string[]}}
 */
export function installHandlers(actions) {
  const names = Object.keys(actions || {});
  if (!mediaSessionSupported()) {
    installedOk = false;
    installedActions = [];
    return { ok: false, installed: [], missing: names };
  }
  const installed = [];
  const missing = [];
  for (const name of names) {
    try {
      const fn = actions[name];
      navigator.mediaSession.setActionHandler(name, (details) => fn(details || {}));
      installed.push(name);
    } catch (_) {
      /* 内核不认这个动作名（规范允许它抛）。跳过，别的照装。 */
      missing.push(name);
    }
  }
  installedOk = true;
  installedActions = installed.slice();
  return { ok: true, installed, missing };
}

/** 把当前这首歌报给系统。字段缺了就报空串，别留 undefined（内核会拒）。 */
export function setMetadata({ title, artist, album } = {}) {
  if (!mediaSessionSupported()) return false;
  try {
    navigator.mediaSession.metadata = new globalThis.MediaMetadata({
      title: String(title || ''),
      artist: String(artist || ''),
      album: String(album || '')
    });
    return true;
  } catch (_) { return false; }
}

/** 播放 / 暂停。系统浮层上那颗键亮哪一边，看的就是它。 */
export function setPlaybackState(playing) {
  if (!mediaSessionSupported()) return false;
  try {
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    return true;
  } catch (_) { return false; }
}

/* 我们**报上去**的那组位置。为什么要自己记一笔：setPositionState 没有 getter，
   报完就读不回来了（metadata / playbackState 都能读回来，就它不行）。
   自检里要用，所以记着 —— 但它是「发出去的收据」，不是「系统收到的」，
   这两者的区别在自检输出里会写明。 */
let lastPos = null;

/**
 * 进度。系统那根滑条的位置、以及「还剩多久」都靠它。
 *
 * ⚠️ 参数越界会**抛异常**（规范要求 0 ≤ position ≤ duration，duration > 0），
 * 所以这里先夹一遍。不给它算干净的数是这套 API 最经典的崩法。
 */
export function setPosition({ duration, position, rate } = {}) {
  if (!mediaSessionSupported()) return false;
  try {
    const d = Number(duration);
    if (!isFinite(d) || d <= 0) {
      navigator.mediaSession.setPositionState();     // 清掉
      lastPos = null;
      return true;
    }
    const r = isFinite(Number(rate)) && Number(rate) > 0 ? Number(rate) : 1;
    let p = Number(position);
    if (!isFinite(p) || p < 0) p = 0;
    if (p > d) p = d;
    navigator.mediaSession.setPositionState({ duration: d, position: p, playbackRate: r });
    lastPos = { duration: d, position: p, rate: r };
    return true;
  } catch (_) { return false; }
}

/** 最近一次报上去的位置（自检用；没有就是 null）。见上面 lastPos 的注释。 */
export function lastPosition() {
  return lastPos ? Object.assign({}, lastPos) : null;
}

/** 没歌了（清空队列 / 停止）—— 把元数据和进度一起撤掉，免得浮层里挂着上一首。 */
export function clear() {
  if (!mediaSessionSupported()) return false;
  try { navigator.mediaSession.metadata = null; } catch (_) { /* noop */ }
  try { navigator.mediaSession.setPositionState(); } catch (_) { /* noop */ }
  try { navigator.mediaSession.playbackState = 'none'; } catch (_) { /* noop */ }
  lastPos = null;
  return true;
}

/* 那些动作名。名字取自规范里 MediaSessionAction 那枚举 ——
   写错一个的后果是「系统发过来了但没人接」，系统那边完全静默。
   所以这份名单在 static-check 里是按**代码里真实用到的键**核对的。 */
export const ACTION_NAMES = [
  'play', 'pause', 'stop',
  'previoustrack', 'nexttrack',
  'seekbackward', 'seekforward', 'seekto'
];
