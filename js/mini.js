/**
 * NekomiMusicPlayer · 迷你窗
 *
 * 这个窗口**不播歌**：<audio> 一直在主窗口里。它只做两件事 ——
 *   1. 把主窗口推过来的状态画出来（歌名 + 歌手 / 歌词那一小段 / 封面 / 播放中与否）
 *   2. 把按键变成命令发回去（上一首 / 播放暂停 / 下一首）
 *
 * 两个窗口之间没有直接通道，命令和状态都过主进程转发
 * （见 electron-main.js 的 anp:mini-cmd / anp:mini-state）。
 * 之所以不自己读曲库、不自己播：同一个应用里两份播放状态必然对不上，
 * 而「对不上的那两份状态」是最难解释的 bug。
 *
 * 迷你窗和主窗口是**互斥的两种外观**：小窗一开，主窗口就藏起来了
 * （主进程 enterMiniMode / exitMiniMode）。所以「关掉小窗」和
 * 「回到主播放器」是同一件事 —— 这里所有回去的入口都调 focusMain()。
 *
 * 交互（窗里没有标题栏也没有关闭键，全靠这几个手势）：
 *   · 按住「按钮和菜单以外」的任意处拖动 → 移动窗口，含左边那块装饰方块
 *   · 按住窗口**边缘 / 四角**拖动 → 改窗口大小（主进程会用光标屏幕坐标算）
 *   · 双击同一区域 → 回主播放器
 *   · Esc → 回主播放器；右键方块 → 菜单（回主播放器 / 退出程序）
 *
 * 窗口的大小和位置由主进程记着（userData/mini-bounds.json），
 * 所以这里不用管「记住上次」这件事。
 *
 * 主题不需要 IPC —— 两个窗口同源，共享同一份 localStorage，
 * 这里读得到「当前主题是谁」，直接用同一套 ThemeManager 套上就行。
 */

import { ThemeManager } from './theme.js';
import { readAppearance, applyAppearance, LS_LIBRARY, LS_SETTINGS } from './appearance.js';

/* 和 js/theme.js 里那个常量同一个键。这里没直接 import 它：
   它是模块私有的，特意不做成公开 API —— 主题存哪是主题引擎的事，
   别的地方只该问「当前主题是哪个」，不该直接摸 storage。
   这一个例外是「别人换了主题我要跟着换」，那确实只能靠 storage 事件。 */
const LS_THEMES = 'anplayer.themes.v1';

const $ = (id) => document.getElementById(id);

/* 菜单节点在这儿就取好：下面的拖动区里 blur 回调要收菜单，
   声明点排在它后面虽然也跑得通（函数会提升、事件也不会同步触发），
   但没必要留一个「靠时序才成立」的地方。 */
const menu = $('miniMenu');
let menuOrigin = null;

/* ══════════════ 主题 ══════════════ */

const themes = new ThemeManager();

/* 字号那两个倍率的乘积。fitLyricLine 的**下限**要跟着它走：
   用户把「界面字号」调到 1.3 却还按 11px 兜底的话，长句会被压到 11px，
   看起来像设置没生效。每次套主题 / 改设置时重算一次。 */
let lyScale = 1;

/**
 * 套用当前主题。
 *
 * surface: 'mini' —— 一个主题里主界面和小窗各有一套配色。两个窗口是
 * 两份独立文档，小窗往自己的 :root 写小窗那套就行（mini.html 加载的
 * css/mini.css 用的变量名和主窗口一模一样，它不需要知道这是"另一套"）。
 *
 * 明暗用设置里那个（'auto' = 跟主题自己声明的）。
 *
 * silent: 不写回 localStorage。迷你窗只是个显示窗，没资格决定
 * 「当前主题是什么」—— 同源共享 storage，它要是也存一遍，
 * 两边就会对着写同一份数据。内容一样也不该这么干。
 */
function applyTheme() {
  try {
    const a = readAppearance();
    lyScale = a.font.ui * a.font.lyricMini;
    // 小窗不传 appEl：它的字号本来就是按窗口尺寸算的，再叠一层 zoom
    // 会让内容撑出窗口（100vh 不跟着缩）。
    applyAppearance(a, { appEl: null });
    themes.load();
    themes.setMode(a.mode === 'auto' ? null : a.mode);
    themes.apply(themes.currentId, { silent: true, surface: 'mini' });
    // Artwork source belongs to the theme; legacy settings must not override it.

  } catch (e) {
    console.warn('[mini] 主题套用失败', e);
  }
}

applyTheme();

/* 主窗口或工坊换了主题 → 这份量会变，跟着换。
   storage 事件只发给「同源的其他文档」，动笔的那一方收不到，
   所以这里不会自己触发自己。e.key 为 null 表示 storage 被整体清空。
   设置（字号 / 配色模式）也存在 localStorage 里，同样要跟着变 ——
   少了设置那把钥匙（LS_SETTINGS）这一条，用户改完字号小窗纹丝不动：
   设置写的是 anplayer.settings.v1，不是曲库那把 anplayer.library.v1。 */
window.addEventListener('storage', (e) => {
  if (!e || e.key === null || e.key === LS_THEMES || e.key === LS_SETTINGS || e.key === LS_LIBRARY) {
    applyTheme();
    fitLyricLine(renderedLyric?.el);
  }
});

/* ══════════════ 状态 ══════════════ */

/** 主窗口推来的东西。字段全给默认值，缺哪个都不至于画出 NaN。
 *  lines / idx / pending 是 v1.6.8 新增的「歌词上下文」：
 *  lines 是当前句前后各几句，idx 是当前句在这个数组里的下标
 *  （不是全曲行号），pending = 还没唱到第一句。 */
let cur = {
  hasTrack: false, title: '', artist: '', line: '',
  lines: [], idx: -1, pending: false, trackId: '', lyricIndex: -1, lyricJump: true,
  playing: false, cover: ''
};

/** 上一次真正渲染过的值。状态推送挺频繁（每句歌词一条），
 *  没变的就别碰 DOM —— 反复写同一个 textContent 会让长标题的省略号抖。
 *  歌词那一块自己有一份指纹（lyKey），不在这儿。 */
let painted = { title: null, artist: null, cover: null, playing: null, hasTrack: null };

/* ══════════════ 歌词视窗 ══════════════ */
const lyricBox = $('miniLyric');
const roll = $('miniLyricRoll');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const LY_MIN_PX = 11;
let renderedLyric;

function fitLyricLine(el) {
  const width = lyricBox.clientWidth;
  if (!el || !width) return;
  el.style.fontSize = '';
  const preferred = parseFloat(getComputedStyle(el).fontSize);
  const textWidth = el.scrollWidth;
  if (textWidth <= width) return;
  const minimum = Math.min(preferred, LY_MIN_PX * lyScale);
  const fitted = Math.max(minimum, preferred * (width - 1) / textWidth);
  el.style.fontSize = fitted + 'px';
}

function settleLyricMotion() {
  const current = renderedLyric?.el;
  if (!current) return;
  current.classList.remove('entering');
  roll.replaceChildren(current);
}
reducedMotion.addEventListener('change', () => {
  if (reducedMotion.matches) settleLyricMotion();
});

function paintLyric() {
  const currentLine = cur.lines?.[cur.idx] || cur.line;
  const text = currentLine || (cur.hasTrack ? '暂无歌词' : '拖动移动 · 双击回主界面');
  const kind = currentLine ? (cur.pending ? 'preview' : 'active') : 'none';
  const track = cur.trackId;
  const index = cur.lyricIndex;
  const previous = renderedLyric;
  if (previous && previous.track === track && previous.index === index &&
      previous.text === text && previous.kind === kind) return;

  const el = document.createElement('div');
  el.className = 'ly-line ' + kind;
  el.textContent = text;
  lyricBox.title = currentLine || '';
  lyricBox.classList.toggle('idle', !currentLine);
  renderedLyric = { el, track, index, text, kind };
  roll.replaceChildren(el);
  fitLyricLine(el);

  const advances = previous && track && previous.track === track && previous.index >= 0 &&
    index === previous.index + 1 && previous.kind === 'active' && kind === 'active';
  if (advances && cur.playing && !cur.lyricJump && !reducedMotion.matches) {
    previous.el.classList.remove('entering');
    previous.el.classList.add('leaving');
    previous.el.setAttribute('aria-hidden', 'true');
    roll.append(previous.el);
    el.classList.add('entering');
    previous.el.addEventListener('animationend', () => previous.el.remove(), { once: true });
    previous.el.addEventListener('animationcancel', () => previous.el.remove(), { once: true });
  }
}

// The available width and font can change independently of playback.
const lyricResize = new ResizeObserver(() => fitLyricLine(renderedLyric?.el));
lyricResize.observe(lyricBox);
document.fonts.addEventListener('loadingdone', () => fitLyricLine(renderedLyric?.el));

function paint() {
  const body = document.body;

  if (painted.playing !== !!cur.playing) {
    body.classList.toggle('playing', !!cur.playing);
    if (!cur.playing) settleLyricMotion();
    const label = cur.playing ? '暂停' : '播放';
    const button = document.querySelector('[data-mc="toggle"]');
    button.setAttribute('aria-label', label);
    button.title = label + ' (空格)';
    painted.playing = !!cur.playing;
  }

  if (painted.title !== cur.title || painted.artist !== cur.artist
      || painted.hasTrack !== !!cur.hasTrack) {
    const box = $('miniTitle');
    const title = cur.title || '未在播放';
    $('miniTitleName').textContent = title;
    /* 歌手跟在歌名**后面**，同一行 —— 小窗一共就三行，再分一行出去
       歌词就没地方站了。没有歌手时这个 span 是空的，CSS 用 :empty
       把前面那个分隔点一起收掉，不会留下一个孤零零的「·」。 */
    $('miniTitleArtist').textContent = (cur.hasTrack && cur.artist) ? cur.artist : '';
    box.classList.toggle('idle', !cur.hasTrack);
    box.title = cur.hasTrack ? (cur.artist ? `${title} · ${cur.artist}` : title) : '';
    painted.title = cur.title;
    painted.artist = cur.artist;
    painted.hasTrack = !!cur.hasTrack;
  }

  // Keep the displayed lyric in sync with the current playback state.
  paintLyric();

  if (painted.cover !== cur.cover) {
    const img = $('miniCover');
    const placeholder = $('miniPh');
    const cover = cur.cover;
    painted.cover = cover;
    img.hidden = true;
    placeholder.hidden = false;
    if (!cover) {
      img.removeAttribute('src');
    } else {
      img.src = cover;
      img.decode().then(() => {
        if (img.getAttribute('src') !== cover || !img.naturalWidth) return;
        img.hidden = false;
        placeholder.hidden = true;
      }).catch(() => { /* Keep the placeholder when artwork is unreadable. */ });
    }
  }
}

// 主进程转发的状态
window.anp.onMiniState((s) => { cur = Object.assign({}, cur, s || {}); paint(); });

/* ══════════════ 命令 ══════════════ */

function cmd(a) { window.anp.miniCmd({ a }); }

/* ══════════════ 拖动 / 双击 / 改大小 ══════════════ */

/* 为什么不直接用 CSS 的 -webkit-app-region: drag：
   那块区域会把鼠标事件整个吞掉，右键菜单和双击就都做不出来了。
   改成手动拖 —— 渲染进程在位移超过阈值时报「开始/结束」，
   主进程按「每一步」拿光标屏幕坐标算位置（和主窗口侧栏拖窗同一对 IPC）。
   不靠渲染进程传增量，DPI 缩放不同的屏之间也不会漂。
   ⚠️ 移动那一侧必须**连尺寸一起**写回（setBounds 而不是 setPosition）：
   150% 缩放下 setPosition 会让外框每次长 1px，拖动一秒就肉眼可见地涨。
   见 electron-main.js 里 winMove 那段注释和 tools/probe-frame-move.cjs。

   能按的地方 = 按钮和菜单**以外**的一切，包括左边那块 1:1 装饰方块
   （它面积最大，是最好按的把手；主题里铺的 gif 装饰也在它上面）。

   两个手势只差「按下去的位置」：
     · 贴着窗口内侧的边缘 / 四角（RESIZE_BAND 像素内）→ 改大小
     · 其它任何地方 → 移窗
   无边框窗口在 Windows 上只剩几像素的原生边框可以拉，实际非常难点中，
   而且整窗都是把手的时候，那几像素还会和移动抢事件。所以自己判边。 */
const DRAG_MIN = 4;          // 位移小于这个数算「点击」，不算拖
const DRAG_LOCK_MS = 250;    // 拖完这段时间内的 click / dblclick 一律不认账
const RESIZE_BAND = 8;       // 窗口内侧几像素算「边缘」

let drag = null;             // { x, y, moving }
let resizeEdge = null;       // 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
let dragEndAt = 0;

/** 按钮和菜单不吃拖动 —— 它们是「按」的东西，不是把手 */
function isChrome(t) {
  return !!(t && t.closest && (t.closest('button') || t.closest('#miniMenu')));
}

/** 光标贴在窗口的哪条边 / 哪个角上；不在边缘返回空串 */
function edgeAt(x, y) {
  const w = window.innerWidth, h = window.innerHeight;
  const n = y < RESIZE_BAND, s = y > h - RESIZE_BAND;
  const west = x < RESIZE_BAND, e = x > w - RESIZE_BAND;
  if (n && west) return 'nw';
  if (n && e) return 'ne';
  if (s && west) return 'sw';
  if (s && e) return 'se';
  if (n) return 'n';
  if (s) return 's';
  if (west) return 'w';
  if (e) return 'e';
  return '';
}

/* 容器上写死了 cursor: grab（小窗里没有标题栏，光标是「这里能拖」的唯一提示），
   可边缘还得说明「这里能拉」，所以把当前贴着的边写进 body 的 data-edge，
   由 CSS 换成对应的缩放光标。 */
function setEdgeCursor(ed) {
  if (ed) document.body.dataset.edge = ed;
  else if (document.body.dataset.edge) delete document.body.dataset.edge;
}

document.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || isChrome(e.target)) return;
  e.preventDefault(); // Prevent native image dragging/text selection from taking the gesture.
  const ed = edgeAt(e.clientX, e.clientY);
  if (ed) {
    resizeEdge = ed;
    setEdgeCursor(ed);
    document.body.classList.add('resizing');
    window.anp.winResizeStart(ed);
    return;                     // 改大小和移动是两件事，不能都开
  }
  setEdgeCursor('');            // 开始拖了，光标回到手型
  drag = { x: e.clientX, y: e.clientY, moving: false };
});

document.addEventListener('dragstart',e=>{if(e.target.closest?.('#miniArt'))e.preventDefault();});

document.addEventListener('mousemove', (e) => {
  /* 松手时光标在窗口外面 → mouseup 收不到，drag / resizeEdge 会一直挂着，
     再动鼠标就成了「明明没按住，窗口还在跟」。
     e.buttons 是浏览器给的按键快照，拿它兜底比等 blur 靠谱：左键已经抬起
     就地收尾。 */
  if (!(e.buttons & 1)) {
    if (drag || resizeEdge) endDrag();
    setEdgeCursor(edgeAt(e.clientX, e.clientY));
    return;
  }
  /* 正在改大小：每动一下通知主进程重新算一次尺寸。
     不在这里算 offset 传过去 —— 主进程自己读光标屏幕坐标，跨 DPI 不漂。 */
  if (resizeEdge) { window.anp.winResizeStep(); return; }
  if (!drag) { setEdgeCursor(edgeAt(e.clientX, e.clientY)); return; }
  if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_MIN) return;
  if (!drag.moving) {
    drag.moving = true;
    document.body.classList.add('dragging');
    window.anp.winMoveStart();
  }
  window.anp.winMoveStep();     // 拖到哪儿报到哪儿：主进程收到才动
});

function endDrag() {
  /* 改大小那条：松手就告诉主进程停。浏览器随后照样会派发一次 click ——
     不认它（dragEndAt），否则正好停在播放键上就会白切一首。 */
  if (resizeEdge) {
    resizeEdge = null;
    document.body.classList.remove('resizing');
    window.anp.winResizeEnd();
    dragEndAt = Date.now();
    return;
  }
  if (!drag) return;
  const moved = !!drag.moving;
  drag = null;
  if (moved) {
    window.anp.winMoveEnd();
    document.body.classList.remove('dragging');
    dragEndAt = Date.now();
  }
}

document.addEventListener('mouseup', endDrag);
/* 失焦也收尾。真正指望的是上面 mousemove 里那条 e.buttons 判断（它能在
   下一次鼠标动起来时立刻发现「其实早就松手了」），这里是第二道闸：
   窗口失焦时（Alt+Tab、Win+D、被别的窗口抢走）也别让手势挂着。 */
window.addEventListener('blur', () => {
  endDrag();
  drag = null;
  closeMenu();
});

/* 拖完浏览器还是会照常派发一次 click —— 按住拖一把再松手，
   如果正好停在播放键上就会白切一次播放/暂停。捕获阶段拦掉。 */
document.addEventListener('click', (e) => {
  if (Date.now() - dragEndAt < DRAG_LOCK_MS) {
    e.stopPropagation();
    e.preventDefault();
  }
}, true);

/* 双击按钮以外的任何地方 = 回主播放器（互斥模式的出口） */
document.addEventListener('dblclick', (e) => {
  if (Date.now() - dragEndAt < DRAG_LOCK_MS) return;   // 刚拖完，别当成双击
  if (isChrome(e.target)) return;                      // 按钮上的双击不算
  window.anp.focusMain();
});

/* ══════════════ 右键菜单 ══════════════ */

/** 菜单贴着鼠标弹，但不能弹出窗口外 —— 这窗才 400px 宽，
 *  在右下角右键时不做钳制就只能看到半个菜单。 */
function openMenu(x, y) {
  if (!menu.classList.contains('open')) menuOrigin = document.activeElement;
  menu.classList.add('open');
  const r = menu.getBoundingClientRect();
  const mx = Math.max(4, Math.min(x, window.innerWidth - r.width - 4));
  const my = Math.max(4, Math.min(y, window.innerHeight - r.height - 4));
  menu.style.left = mx + 'px';
  menu.style.top = my + 'px';
  menu.querySelector('button').focus({ preventScroll: true });
}

function closeMenu(restoreFocus = false) {
  menu.classList.remove('open');
  if (restoreFocus) (menuOrigin?.closest('button') ?? document.querySelector('[data-mc="toggle"]')).focus();
  menuOrigin = null;
}

/* 右键挂在那块 1:1 方块上。挂它是因为它面积最大、最不会误触到按钮 ——
   拖动手势是整窗的，所以右键在哪块非按钮区其实都行。 */
$('miniArt').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  openMenu(e.clientX, e.clientY);
});

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-mc]');
  if (b) { closeMenu(); cmd(b.getAttribute('data-mc')); return; }

  const m = e.target.closest('[data-mm]');
  if (m) {
    const what = m.getAttribute('data-mm');
    closeMenu();
    // 互斥模式下「切换回主播放器」和「关掉小窗」是同一件事
    if (what === 'main') window.anp.focusMain();
    else if (what === 'quit') window.anp.quitApp();
    return;
  }

  if (!e.target.closest('#miniMenu')) closeMenu();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
    e.preventDefault();
    const anchor = (e.target.closest?.('button') ?? $('miniArt')).getBoundingClientRect();
    openMenu(anchor.left, anchor.bottom);
    return;
  }
  if (menu.classList.contains('open')) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMenu(true);
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const items = [...menu.querySelectorAll('button')];
      const index = items.indexOf(document.activeElement);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
        : (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    } else if (e.key === 'Tab') {
      closeMenu(true);
    }
    return;
  }
  /* 焦点落在按钮上时，空格/回车由按钮自己消化 —— 这里再插手就点了两次，
     等于没点。点过那颗播放键之后焦点会留在它上面，这一条很容易漏。 */
  if ((e.key === ' ' || e.key === 'Enter') && e.target && e.target.closest && e.target.closest('button')) return;
  if (e.key === 'Escape') {
    window.anp.focusMain();
    return;
  }
  if (e.key === ' ') { e.preventDefault(); cmd('toggle'); return; }
  if (e.key === 'ArrowLeft') { e.preventDefault(); cmd('prev'); return; }
  if (e.key === 'ArrowRight') { e.preventDefault(); cmd('next'); return; }
});

/* ══════════════ 启动 ══════════════ */

paint();
/* 问主窗口要一次当前状态：这小窗可能是任何时候被打开的，
   而状态只在「变了」的时候才推 —— 不主动要一次，
   打开头一眼会是空的，直到下一句歌词才活过来。 */
cmd('sync');
window.focus();   // 键盘要能用（Esc / 空格 / ←→）
