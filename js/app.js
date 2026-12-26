import { STAGE_STYLES, STAGE_MOTIONS } from './lyric-stage-effects.js';
import { SCENE_PALETTES, PALETTE_PRESETS, scenePalette, applyScenePalette } from './lyric-palette.js';
import { portableMiniCover } from './mini-cover.js';
import { manualTrackTags, saveManualTrackTags, musicTagMatcher } from './music-memory.js';
/* ============================================================
   app.js · 应用主体
   把 Player / Library / 视图 / 交互串起来。
   视图是纯函数式渲染：renderXxx() 返回 HTML 片段，
   交互统一走 data-action / data-id 委托，不绑定一堆 listener。
   ============================================================ */

import { Player, Repeat } from './player.js';
import {
  // 不再导入 parseFromFilename：它假设「艺人 - 标题」，而真实曲库里两种顺序
  // 并存（一人之境 - 林家谦 / 张敬轩 - 樱花树下），猜错就是把歌名和艺人调个个儿。
  // 标签不可用时统一走 library.js 的 titleFromFileName（按原名称，不拆）。
  Library, sortTracks, trackMatchScore, splitArtists, OV_FIELDS, trackKey
} from './library.js';
import { parseTimedLyrics, findLocalLyrics } from './tags.js';
import { shiftTimedLyrics, repairedLyric, saveLyricRepair, removeLyricRepair } from './lyric-repair.js';
/* 搜索能不能敲首字母，取决于内核的拼音排序在不在（pinyin.js 里当场自检）。
   界面上那句「也可以敲首字母」得按这个来，不能写死在 HTML 里。
   initialsOf 只给自检用：把「此去半生 → cqbs」放在页面上算一遍，
   验的是这个内核的 ICU，而不是开发机上 Node 的那一份。 */
import { pinyinAvailable, initialsOf } from './pinyin.js';
/* v1.9.0：配色编辑整块搬去了主题工坊，这边只剩「套用 / 切换 / 导入导出」，
   所以令牌表、取色器、方块图源那一串都不再需要 —— 工坊自己做这些事。
   这里只留真的用得到的：ThemeManager 和序列化。 */
import { ThemeManager, serializeTheme } from './theme.js';
import {
  readAppearance, applyAppearance, normalizeFont,
  normalizeLyricFx,
  FONT_RANGES, DEFAULT_FONT
} from './appearance.js';
/* 歌词面板的动态背景。**频谱链不在它那儿** —— 整条 Web Audio 链归
   audio-graph.js（createMediaElementSource 一个元素只能调一次，
   而 EQ 也要用同一条链）。这里只负责「开面板时起、收起时停」
   和把用户选的那一套传进去。装不上就在内部降级成纯时间驱动的动画。 */
import {
  startLyricBackground as _startLyricBg,
  stopLyricBackground as _stopLyricBg,
  syncLyricBackground as _syncLyricBg,
  registerLyricBackground as registerLyricBackground,
  lyricBackgroundIds as lyricBackgroundIds,
  lyricBackgroundLabel as lyricBackgroundLabel,
  /* v2.5.1：切换器要按「现在真的在跑哪一套」点亮，不能按设置里存的值
     （startLyricBackground 对不认识的 id 会悄悄回退到第一套）。 */
  currentLyricBackground as currentLyricBackground
} from './lyric-bg.js';
/* v2.4.5：歌词面板的第 3、4 套皮肤（canvas 版）——「频谱」与「漂浮」。
   ★ 这一行**只是副作用导入**：它 import 的瞬间就把自己注册进
     lyric-bg.js 的注册表，于是设置页那个下拉（选项从注册表读）
     自动多出这两项 —— **设置页一行都不用改**。
   ⚠ 顺序有意义：ES 模块按 import 语句的先后求值，
     所以这一行必须排在上面那句 lyric-bg.js **之后**，
     否则「极光 / 律动」会排到后面，默认选中项就变了
     （默认是 ids[0]）。 */
import './lyric-bg-visual.js';
import './lyric-backgrounds-modern.js';
import { LyricStage } from './lyric-stage.js';
import { findLyricIndex, lyricGlyphs, lyricHighlightStarts, createCuePlan, lyricSweepFills, lyricLineDuration } from './lyric-timing.js';
import { UNKNOWN_ARTIST_ART, UNKNOWN_ALBUM_ART, isUnknownArtist, isUnknownAlbum } from './unknown-art.js';
import { createArtworkResolver, observeAlbumArtwork, createThumbnailObserver } from './album-artwork.js';
import { createDeskControls } from './desk-controls.js';
import { createQuickFind } from './quick-find.js';
import { createAtlas } from './atlas.js';
import { createImmersive, IMMERSIVE_TONES, lyricLayout } from './immersive.js';
import { createSimpleMode } from './simple-mode.js';
import { buildListeningMix, MIX_LENGTHS, MIX_MODES, mixTiming } from './listening-mix.js';
/* v2.5.1：歌词面板里的**皮肤切换器**（面板标题行那颗调色盘）。
   ★ 它是纯逻辑：给「注册表里的 id + 中文名 + 此刻实际生效的 id」，
     算出这一排 chip 各自该不该亮。判据直接 import 它跑真值。
   ★ 「关」也是一颗 chip：以前没有关掉背景的路 ——
     startLyricBackground 收到空 id 会**回退到第一套**，
     所以设置里选什么都不可能没有背景。 */
import { SKIN_OFF, skinChips, normalizeSkin, isOffSelected } from './lyric-skin-chips.js';
/* v2.3.9：桌宠 Agent 的「脑」。它自己不发网络（那在主进程，见 llm-agent.js），
   只负责拼 prompt、调工具、以及把工具结果喂回去。
   ⚠️ AGENT_TOOLS 从**主进程**拿，不在这里再抄一份 ——
     两份工具表迟早走偏（llm-agent.js 那边的才是模型看到的那张）。 */
/* v2.3.9：桌宠 Agent 的「脑」。它自己不发网络（那在主进程，见 llm-agent.js），
   只负责拼 prompt、调工具、以及把工具结果喂回去。
   ⚠️ AGENT_TOOLS 从**主进程**拿，不在这里再抄一份 ——
     两份工具表迟早走偏（llm-agent.js 那边的才是模型看到的那张）。

   ★★ v2.5.4：改成**动态 import**（45KB，不在首屏模块图里）★★

   为什么：agent.js 只在用户**开桌宠对话**时才用得上，
   而启动路径上一次都不碰它 —— 却要为它的 45KB 解析付出代价。
   实测（probe-boot-trace）首屏模块图解析要 207ms，
   这 45KB 占了其中相当一块。

   ★★ 为什么用「预热 + 同步取用」而不是把 ensureAgent 改成 async ★★
     ensureAgent() 是**同步**的，而且它被 5 个地方调用，
     其中 syncAgentConfig() 和 installTestHook() 是同步函数。
     把 ensureAgent 改成 async 会牵连一串调用点 ——
     而「把一堆同步调用点改成异步」正是最容易引入回归的改法。

     所以这里换个思路：
       · 启动完成后**后台** import()（预热）—— 这时首屏已经出来了，
         用户正在看界面，解析这 45KB 不影响观感；
       · ensureAgent() 仍然同步：它读一个模块级变量。
         预热没完成时，它**同步等不到** —— 那就退化成「此刻才加载」。

     ⚠️ 但同步 import 一个 ES module 在浏览器里是**做不到**的
       （import() 一定返回 Promise）。
       → 所以 ensureAgent() 的做法是：预热未完成时**抛一个明确的错**，
         由调用方在 async 上下文里 await 一次加载再重试。
         而实际上：桌宠对话窗打开 → 用户说话 → 这中间一定有网络往返，
         预热早完成了。真正"预热未完成就用"的窗口极窄。

   简化后的做法（更稳）：
     · 启动后 setTimeout(0) 就开始预热 import()；
     · ensureAgent() 同步返回实例，**如果模块还没到**，
       它记一笔"待重试"，并由 ensureAgentAsync() 供 async 调用点使用；
     · 所有 async 调用点改用 await ensureAgentAsync()。

   ⚠️ 判据（tools/dev/_judge-agent-*.mjs）直接 import 源文件跑真值，
     不经过这里 —— 改造不影响那些闸。 */
let agentMod = null;
let agentModPromise = null;

/** 加载 agent.js（只加载一次）。返回 Promise<模块>。 */
function loadAgentModule() {
  if (!agentModPromise) {
    agentModPromise = import('./agent.js').then((m) => {
      agentMod = m;
      return m;
    });
  }
  return agentModPromise;
}

/** 启动完成后后台预热（v2.5.4）。
    ★ 用 setTimeout 而不是直接调 —— 直接调会让这个 import()
      排在当前任务后面，可能推迟 first-paint。 */
function warmAgentModule() {
  setTimeout(() => { loadAgentModule().catch(() => { /* 预热失败不算错 */ }); }, 0);
}

/** 桌宠对话相关的一堆辅助函数，全走这个（模块级变量，未加载时抛明确错）。 */
function agentApi() {
  if (!agentMod) throw new Error('agent 模块尚未加载（先 await ensureAgentAsync()）');
  return agentMod;
}
/* v2.4.3：模型下拉框的「过滤 + 排序」。
   为什么要单独一个文件：这两件事都是**纯函数**（模型名数组 → 模型名数组），
   抽出来才能被 tools/dev/_judge-agent-models.mjs **真的 import** 跑，
   用实测清单卡「零错杀」和「不是摆设」两条硬指标。
   ⚠ 规则表是**从实测数据反推**的，不是猜的 —— 见 agent-models.js 文件头。 */
import { prepareModels } from './agent-models.js';
/* v2.4.0：随机话题池（60 条）+ 抽样器。
  ⚠ 单独一个文件而不是塞进 agent.js：「恰好 60 条」得**数字数**才判得准，
    塞在大文件里用正则数容易把注释里的一次也算进去。
  ★ v2.4.2：随机话题的**渲染**搬到桌宠对话窗了（js/pet-chat.js），
    主窗口不再 import 它 —— 两处都 import 的话，哪天改了一处忘了另一处，
    就会出现「主窗口那份面板抽到的是旧池子」。 */
/* 图形均衡器。与动态背景**共用**一条链（见 audio-graph.js 文件头）。
   频点表 / 预设 / 归一化都在那边，界面只读不改。 */
import {
  EQ_BANDS, EQ_RANGE, EQ_PRESETS, EQ_USER_PREFIX,
  normalizeEq, applyEq, currentEq, readBands,
  ensureAudioChain, resumeAudioChain, audioGraphInfo,
  normalizeEqCustom, upsertEqUser, removeEqUser
} from './audio-graph.js';
/* 系统媒体会话（歌名/歌手/进度报给系统浮层，硬件媒体键也走这里）。
   零副作用，装不上就整个安静地缺席 —— 所以它不需要开关。 */
import {
  installHandlers as msInstallHandlers,
  setMetadata as msSetMetadata,
  setPlaybackState as msSetPlaybackState,
  setPosition as msSetPosition,
  lastPosition as msLastPosition,
  clear as msClear
} from './mediasession.js';
/* v2.5.0：「一键替换曲库信息」的计划 / 备份 / 还原。
   ★ 全是**纯函数**，所以才能被 tools/dev/judge-meta-replace.mjs 直接 import
     跑真值 —— "该不该改标题""空字段算不算改""备份漏了哪个字段"
     这些都是**返回值**问题，静态断言一个也答不了（MEMORY 失效模式 24）。

   ★★ v2.5.4：改成**动态 import**，不在首屏的模块图里 ★★

   为什么：实测（tools/dev/probe-boot-trace.cjs）
     render:first-paint  302ms
     render:boot:start   509ms
   中间那 **207ms** 是 app.js 的 ES module 依赖图解析期 —— 页面已经
   解析完、但 app.js 还在解析它那 15 个依赖（共 322KB）。
   这段时间用户看到的是**一个空白的播放器外壳**。

   而 meta-replace.js（18KB）只在用户点「一键替换/还原」时才用得上 ——
   绝大多数启动里它一行都不执行。静态 import 却是**无条件**付解析代价。

   为什么用动态 import 而不是把它挪到别处：
     它是 app.js 的直接依赖，静态 import 一定进模块图。
     动态 import() 才是在**真正调用时**才去下载+解析。

   ⚠️ 三条纪律：
     ① 动态 import 返回 Promise，所以**所有用它的地方都必须 await**。
        好消息：它的使用点全在 async 函数里（runMetaReplace / runMetaRestore）。
     ② 判据（tools/dev/judge-meta-replace.mjs）**直接 import 源文件**跑真值，
        不经过这里 —— 所以改造不影响那道闸，它验的还是同一份实现。
     ③ 模块只加载一次（浏览器会缓存），第二次调用 import() 是微秒级。 */
let metaReplaceMod = null;
async function metaReplace() {
  if (!metaReplaceMod) {
    metaReplaceMod = await import('./meta-replace.js');
  }
  return metaReplaceMod;
}
/* v2.5.0：歌词「换前 / 换后」的选择逻辑。
   单独一个文件同上：两份都在时默认用哪份、切过之后记不记得、
   只有一份时显示什么 —— 全是返回值。 */
import { SRC_ORIG, SRC_NET, pickSource, chipsFor, prefAfterSwitch } from './lyric-src.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

/* ══════════════════ 小工具 ══════════════════ */

function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  if (h) return h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
  return m + ':' + String(sec).padStart(2, '0');
}

function fmtLongTime(s) {
  if (!isFinite(s) || s <= 0) return '—';
  const minutes = Math.round(s / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h) return h + ' 小时' + (m ? ' ' + m + ' 分' : '');
  return m ? m + ' 分钟' : '不足 1 分钟';
}

function fmtSize(b) {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0, v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (v < 10 ? v.toFixed(1) : Math.round(v)) + ' ' + u[i];
}

/** 「x 分钟前 / x 小时前 / x 天前」，超过一周直接给日期 */
function fmtAgo(ts) {
  if (!ts) return '—';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  if (s < 86400 * 7) return Math.floor(s / 86400) + ' 天前';
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 由字符串稳定地推一个柔和的颜色（封面兜底用） */
function colorOf(str) {
  let h = 0;
  for (let i = 0; i < String(str).length; i++) h = (h * 31 + String(str).charCodeAt(i)) >>> 0;
  const hue = h % 360;
  const sat = 26 + (h >> 8) % 16;
  const lig = 46 + (h >> 16) % 12;
  return `hsl(${hue} ${sat}% ${lig}%)`;
}

/* 占位方块里显示的那一个字。
   叫 avatarText 而不是 initials：v1.9.0 起「首字母」在搜索里指的是拼音首字母
   （library.js 的 pyScore），两个「首字母」混在一起太容易看错。 */
function avatarText(str) {
  const s = String(str || '?').trim();
  if (!s) return '?';
  // 中文取首字，英文取首字母
  if (/[\u4e00-\u9fa5]/.test(s[0])) return s.slice(0, 1);
  const m = s.match(/[A-Za-z0-9]/);
  return m ? m[0].toUpperCase() : s.slice(0, 1);
}

function debounce(fn, ms) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/* ══════════════════ 长列表窗口化 ══════════════════
   曲库一大（几千首），整表 DOM 一次画完会把界面拖垮：
   点一下要等半秒、滚动掉帧、内存一路涨到崩。
   改成只画「看得见的那一截 + 上下各留几行」，滚到哪画到哪：
   整表高度由一个空壳撑着，滚动条的手感和以前一样。
   行少的时候（< VL_MIN）完全不走这条路，行为和原来一模一样。 */

const VL_MIN = 150;    // 少于这么多行就整表画，不值得为十几行折腾
const VL_OVER = 5;     // 视野外上下各多画几行，快速滚动时不会白一下

function makeVList(fallbackRowH) {
  return {
    host: null, win: null, scroller: null,
    items: [], build: null,
    rowH: 0, fallback: fallbackRowH,
    start: -1, end: -1, dirty: true
  };
}

/** 挂一次滚动监听就够：#view / #qBody 本身不会被 innerHTML 换掉 */
function vlWatch(v, scroller) {
  v.scroller = scroller;
  scroller.addEventListener('scroll', () => vlPaint(v), { passive: true });
  // Font and container changes can resize a row without resizing the window.
  // Observe the painted window, not every row, and keep the same song in view.
  v.observer = new ResizeObserver(() => {
    const first = v.win?.firstElementChild;
    if (!v.host?.isConnected || !first || !v.rowH) return;
    const height = parseFloat(getComputedStyle(first).height);
    if (!height || Math.abs(height - v.rowH) < .01) return;
    const outer = scroller.getBoundingClientRect();
    const scale = outer.height / scroller.offsetHeight || 1;
    const lost = Math.max(0, (outer.top - v.host.getBoundingClientRect().top) / scale);
    const offset = scroller.scrollTop + lost * (height / v.rowH - 1);
    v.rowH = height;
    v.host.style.height = v.items.length * height + 'px';
    scroller.scrollTop = offset;
    v.dirty = true;
    vlPaint(v);
  });
}

function vlUnmount(v) {
  v.observer?.disconnect();
  v.host = v.win = v.build = null;
  v.items = [];
  v.rowH = 0;
}

function vlMount(v, host, items, build) {
  v.observer?.disconnect();
  v.host = host;
  v.win = host ? host.firstElementChild : null;
  v.items = items;
  v.build = build;
  v.rowH = 0; v.start = -1; v.end = -1; v.dirty = true;
  vlPaint(v);
  if (v.win) v.observer?.observe(v.win);
}

function vlPaint(v) {
  const host = v.host;
  if (!host || !host.isConnected || !v.win) return;
  const sc = v.scroller;
  const n = v.items.length;
  if (!n || !sc) { if (v.win) v.win.innerHTML = ''; return; }

  // 行高第一次真量一次：密度 / 字号 / 字体都会影响，写死会在换主题后错位
  if (!v.rowH) {
    v.win.innerHTML = v.build(0);
    const first = v.win.firstElementChild;
    v.rowH = first ? parseFloat(getComputedStyle(first).height) || first.offsetHeight : 0;
    if (!v.rowH) v.rowH = v.fallback;   // 面板还没显示（量不到）就用兜底值
    host.style.height = (n * v.rowH) + 'px';
    v.start = -1;
  }

  const scRect = sc.getBoundingClientRect();
  const hostRect = host.getBoundingClientRect();
  const scale = sc.offsetHeight ? scRect.height / sc.offsetHeight : 1;
  const hidden = scale > 0 ? Math.max(0, scRect.top - hostRect.top) / scale : 0;
  const viewH = sc.clientHeight || 600;
  const start = Math.max(0, Math.min(n - 1, Math.floor(hidden / v.rowH) - VL_OVER));
  const end = Math.min(n, start + Math.ceil(viewH / v.rowH) + 1 + VL_OVER * 2);

  if (!v.dirty && start === v.start && end === v.end) return;
  v.start = start; v.end = end; v.dirty = false;
  let html = '';
  for (let i = start; i < end; i++) html += v.build(i);
  v.win.innerHTML = html;
  v.win.style.transform = `translateY(${start * v.rowH}px)`;
  if (v === VL.tracks) trackThumbs.watch(v.win);
}

/** 把某一行滚进视野（只在它确实不在视野里时才动，别抢用户的滚动位置） */
function vlScrollTo(v, idx) {
  if (!v || !v.scroller || !v.rowH || idx < 0) return;
  const sc = v.scroller;
  const top = idx * v.rowH;
  if (top >= sc.scrollTop && top + v.rowH <= sc.scrollTop + sc.clientHeight) return;
  sc.scrollTop = Math.max(0, idx * v.rowH - sc.clientHeight / 2);
  vlPaint(v);
}

/* 主列表和右侧队列各一份；行高兜底值按各自密度给 */
const VL = { tracks: makeVList(40), queue: makeVList(44) };

/* ══════════════════ 图标 ══════════════════ */
const I = {
  postcard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="2" y="4" width="20" height="16" rx="2"/><circle cx="8" cy="10" r="2"/><path d="m3 18 5-4 3 2 5-6 6 7"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>',
  playCircle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><path d="M10 8.5l6 3.5-6 3.5z" fill="currentColor" stroke="none"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 5.6a5.2 5.2 0 0 0-7.4 0L12 7l-1.4-1.4a5.2 5.2 0 1 0-7.4 7.4L12 21.4l8.8-8.4a5.2 5.2 0 0 0 0-7.4z"/></svg>',
  heartFill: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"><path d="M20.8 5.6a5.2 5.2 0 0 0-7.4 0L12 7l-1.4-1.4a5.2 5.2 0 1 0-7.4 7.4L12 21.4l8.8-8.4a5.2 5.2 0 0 0 0-7.4z"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  note: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  dir: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>',
  grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
  chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
  music: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  export: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M8 11l4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/></svg>',
  window: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>'
};

/* ══════════════════ 全局状态 ══════════════════ */

const lib = new Library();
const themes = new ThemeManager();
const player = new Player({
  urlFor: (id) => {
    const t = lib.get(id);
    return t ? window.anp.artUrl(t.path) : '';
  }
});

/* 循环档位 → 给用户看的话。
   放在这里（文件靠前）而不是用到它的分支旁边：
   const 没有提升，写在后面的话「看起来能跑」只因为用它的都在事件回调里
   （模块顶层那会儿已经跑完了）—— 哪天有人在顶层用一次就是 TDZ 崩。
   同一个对象被两处用：主窗口那颗循环键、桌宠那颗循环键。 */
const REPEAT_LABEL = { off: '循环：关', all: '循环：列表', one: '循环：单曲' };

/* ══════════════ 设置页的分类（v2.5.3）══════════════

   用户原话：「设置太乱了，归类」。

   v1.9.0 之前设置页是**一页到底**的十几个组，滚半天找不到东西。
   现在收成 6 个二级分类，顶部一排按钮切。

   ★ 为什么是 6 个而不是更多/更少：
     · 少于 5 个就等于没分（「界面」和「播放」会挤成一坨）
     · 多于 6 个按钮一排就换行了，窄窗口下更乱
     13 个组按「用户什么时候会来改它」分：
     基础（目录/曲库/快捷操作）、播放、界面、系统、桌宠、关于。

   ⚠️ **所有组始终都在 DOM 里**，非当前分类的只是被 .hidden 藏起来。
     为什么不能「只渲染当前分类的」：
       settingsProbe() 用 querySelectorAll 数控件个数，
       electron-main.js 的自检钉死了 fontRows===3 / eqSliders===10 /
       sysStatus===1 …… 少画一个控件，那道闸直接红。
       —— 「省掉几行 DOM」不值得把自检改到失去意义。 */
const SET_CATS = [
  { id: 'basic',  name: '基础' },
  { id: 'play',   name: '播放' },
  { id: 'ui',     name: '界面' },
  { id: 'system', name: '系统' },
  { id: 'pet',    name: '桌宠' },
  { id: 'about',  name: '关于' }
];

/* ══════════════ 设置项说明气泡（v2.5.3）══════════════

   用户原话：「设置的具体说明内容改成鼠标悬停显示，正常情况下只有设置名称」。

   ★ 为什么说明文字不删掉、只是「藏起来」：
     说明藏在 .set-tip-src 这个 span 里（CSS 藏掉，DOM 里还在），
     鼠标悬停时把它的 innerHTML 搬进气泡。
     —— 不能用 CSS 的 content: attr(data-tip)：
       ① 说明里有 <b> 和 <br>（「键盘上<b>播放 / 上一首</b>」这种），
          attr() 只能出纯文本，标签会变成字面量；
       ② 更要紧的是**安全**：说明里嵌了用户数据（如 ${esc(currentViewName())}）。
          走属性的话浏览器会先把 &lt; 解码回 <，再塞进 innerHTML
          就变成了真标签 —— 用户曲库名里一个 < 就能注入。
          走 DOM 的话 span.innerHTML 序列化后 &lt; 仍是 &lt;，
          塞进气泡里只显示字面 <，安全。

   ★ 白名单（永远常驻显示，不进气泡）：
     sysStatus / eqStatus / metaBackupTip / metaStats
     —— 这几条**是状态值**（不是说明），而且是异步回填的；
     setDataDir / setLauncherCfg
     —— 这两条是路径，用户要看得见、能照着找。 */
const SET_TIP_LIVE_IDS = [
  'sysStatus', 'eqStatus', 'metaBackupTip', 'metaStats',
  'setDataDir', 'setLauncherCfg'
];

const ui = {
  view: 'library',
  viewArg: null,           // 专辑 key / 艺人 key / 播放列表 id
  query: '',
  libraryFilter: 'all',
  bookmarkFilter: 'all',
  sortKey: 'title',
  sortDir: 'asc',
  // 用户在某个视图里手动点过表头就记下来：之后进这个视图不再套默认排序
  sortTouched: {},
  density: 'list',
  queueTab: 'queue',
  currentCoverUrl: '',
  scanning: false,
  lyrics: [],
  plainLyrics: [],
  lyricIndex: -1,
  /* 上一次扫描里「标签用不了、改用文件名」和「歌词编码读不出来」的记录。
     给设置页展示用，让用户能看出名字为什么长这样。 */
  lastScanNotes: [],
  artistFilter: null,
  playerRate: 1,
  /* 设置页里哪些折叠分组是收起来的（目前只有「字号」）。
     放在 ui 而不是 DOM 的 class 上：renderSettings() 会把整段重画，
     状态挂在 DOM 上时点一下开关就被冲掉了。 */
  foldedSets: {},
  /* 设置页当前看的分类（v2.5.3）。13 个组收成 6 个二级分类，
     切分类只改 class、不重画 —— 重画会把滚动位置和正在填的输入框冲掉。
     放在 ui 上同理：renderSettings() 重画后还得回到同一个分类。 */
  setTab: 'basic',
  /* 迷你窗开着吗。它由主进程通知（anp:mini-win），这里只镜像一份：
     推送状态时得先知道有没有人在听，没开就一个字节都不发。 */
  miniOpen: false,
  /* 推给迷你窗的封面（dataURL）。迷你窗是独立文档，blob: URL 出了这个
     文档就是死的，所以只能转成 dataURL —— 每次换歌算一次，见 renderNowCover。 */
  miniCover: '',
  /* 桌宠窗开着吗（v2.0.6）。和 miniOpen 是**两个独立开关** ——
     两者可以同时开着：迷你窗让位主界面，桌宠不碰主界面。
     所以它不是 miniOpen 的镜像，而是自己一份。
     同样是主进程通知（anp:pet-win），这里只存一份用于「要不要推状态」。 */
  petOpen: false,
  /* 主进程回报的「系统集成实际生效情况」（托盘建没建起来、媒体键抢到几颗）。
     设置页那行状态和自检都读它 —— 记的是**事实**，不是用户点的那个开关。 */
  sysSnap: null,
  /**
   * 上一次 syncPlayerUI() 同步进度时对应的曲目 id。
   * 用来区分「换歌」（要从 0 开始）和「同一首歌被重新同步」（要保留当前进度），
   * 否则任何在 seek 之后调用 syncPlayerUI 的操作都会把进度条打回 0。
   */
  syncedTrackId: null,

  /* 「这首歌已经补过封面/歌词了吗」的镜像，键是 trackKey（相对路径）。
     不能用运行时 id 当键 —— 那玩意儿含 mtime，改一次标签就换一个，
     用户会看到「明明补过的封面又没了」。真身在主进程的 index.json。 */
  fetched: {},
  /** 正在补的 key 集合。防同一首被「播放事件 + 批量任务」同时抓两次 */
  metaBusy: new Set(),
  metaRunning: false
};

/**
 * 视图历史栈（「返回上一页」用）。
 * 只存 {view, viewArg} 两个值 —— 这两个就足以完整还原一个视图，
 * 因为 renderMain() / updateHeader() 完全由它们驱动。
 * 上限 20：超过就丢掉最早的一条，避免长时间使用后无限增长。
 */
const VIEW_STACK_MAX = 20;
const viewStack = [];

function capturePage() {
  return {
    view: ui.view, viewArg: ui.viewArg, query: ui.query, libraryFilter: ui.libraryFilter,
    bookmarkFilter: ui.bookmarkFilter, sortKey: ui.sortKey, sortDir: ui.sortDir,
    scrollTop: $('#view').scrollTop
  };
}

const simpleMode = createSimpleMode({
  lib, ui, player, gotoView, toggleQueue, handleAction, openMenu, closeMenu, isFsMode,
  viewStack, capture: capturePage,
  applyLayout(page) {
    if (page?.view === 'playlist' && !lib.playlists.some(p => p.id === page.viewArg)) page = null;
    gotoView(page?.view || 'library', page?.viewArg || null, { noHistory:true, restore:page });
  }
});

/** 压栈。同一视图重复进入（含 viewArg 相同）不重复压，否则「返回」会原地打转。 */
function pushView(v, arg) {
  const top = viewStack[viewStack.length - 1];
  if (top && top.view === v && top.viewArg === arg) return;
  viewStack.push({ ...capturePage(), view: v, viewArg: arg });
  if (viewStack.length > VIEW_STACK_MAX) viewStack.shift();
}

/* ══════════════════ 初始化 ══════════════════ */

/* ══════════════════ 「启动器」文件夹 ══════════════════ */

/**
 * 读取 exe 同级「启动器」目录下的用户配置并应用。
 * 设计原则：任何一项坏掉都只回退那一项，绝不让启动失败。
 *   config.json  → 覆盖默认设置（只认已知键）
 *   folders.txt  → 追加扫描目录（去重）
 *   playlist.m3u → 导入成一个播放列表
 */
async function applyLauncher() {
  if (!window.anp || !window.anp.readLauncher) return;
  let r = null;
  try { r = await window.anp.readLauncher(); } catch (_) { return; }
  if (!r || !r.dir) return;

  app._launcherDir = r.dir;

  // ---- config.json：只接受我们认识的键，并做类型/范围收敛 ----
  if (r.config && typeof r.config === 'object') {
    const c = r.config;
    const S = lib.settings;
    const num = (v, lo, hi) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);

    const vol = num(c.volume, 0, 1);            if (vol != null) S.volume = vol;
    if (typeof c.muted === 'boolean')           S.muted = c.muted;
    if (typeof c.shuffle === 'boolean')         S.shuffle = c.shuffle;
    if (['off', 'all', 'one'].includes(c.repeat)) S.repeat = c.repeat;
    const fade = num(c.fadeMs, 0, 3000);        if (fade != null) S.fadeMs = fade;
    const gain = num(c.gainDb, -24, 24);        if (gain != null) S.gainDb = gain;
    if (typeof c.scanOnStart === 'boolean')     S.scanOnStart = c.scanOnStart;
    /* 启动行为。新键 startupMode 优先；老配置里那个布尔 rememberQueue
       继续认（false 就等于「空列表」），这样升上来的用户不用改配置。 */
    if (c.startupMode === 'resume' || c.startupMode === 'empty') S.startupMode = c.startupMode;
    else if (c.rememberQueue === false)         S.startupMode = 'empty';
    if (typeof c.sortKey === 'string' && c.sortKey) S.sortKey = c.sortKey;
    if (c.sortDir === 'asc' || c.sortDir === 'desc') S.sortDir = c.sortDir;
    if (typeof c.view === 'string')             S.view = c.view;

    lib.saveSettings();
    app._launcherApplied = true;
  }

  // ---- folders.txt：追加目录（相对路径已在主进程里解析成绝对路径）----
  if (Array.isArray(r.folders) && r.folders.length) {
    const known = new Set(lib.folders.map((f) => normPathKey(f)));
    let added = 0;
    for (const dir of r.folders) {
      if (!dir || known.has(normPathKey(dir))) continue;
      // 只加真实存在的目录，避免把 typo 也写进库
      let ok = false;
      try { ok = await window.anp.isDir(dir); } catch (_) { ok = false; }
      if (!ok) continue;
      if (lib.addFolder(dir)) { known.add(normPathKey(dir)); added++; }
    }
    if (added) app._launcherFolders = added;
  }

  if (r.m3u?.trim()) launcherPlaylist = { text: r.m3u, directory: r.dir };
  if (!lib.settings.scanOnStart || !lib.folders.length) importLauncherPlaylist();

  if (r.errors && r.errors.length) console.warn('[启动器] 读取告警：', r.errors);
}

let launcherPlaylist = null;

function importLauncherPlaylist() {
  if (!launcherPlaylist) return;
  const { text, directory } = launcherPlaylist;
  const ids = [...new Set(lib.importM3U(text, directory))];
  if (!ids.length) return;
  const existing = lib.playlists.find(p => !p.builtin && /^启动器歌单(?: \d+)?$/.test(p.name) &&
    p.trackIds.length === ids.length && p.trackIds.every((id, index) => id === ids[index]));
  const list = existing || lib.createPlaylist(uniquePlaylistName('启动器歌单'));
  if (!existing) lib.addToPlaylist(list.id, ids);
  app._launcherPlaylist = `${list.name}（${ids.length} 首）`;
  launcherPlaylist = null;
}

/** Windows 下路径大小写/斜杠不敏感，比较前先归一 */
function normPathKey(p) {
  return String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 播放列表重名时自动加序号 */
function uniquePlaylistName(base) {
  const names = new Set(lib.playlists.map((p) => p.name));
  if (!names.has(base)) return base;
  for (let i = 2; i < 999; i++) {
    const n = `${base} ${i}`;
    if (!names.has(n)) return n;
  }
  return `${base} ${Date.now()}`;
}

/* ══════════════════ 启动 ══════════════════ */

async function boot() {
  /* ★ 启动打点（v2.5.4）：把「首屏业务」这段拆成可定位的几步。
     为什么需要拆：这一段实测 253~715ms，方差大到平均值没意义。
     不拆就只能猜，而「猜哪里慢」正是前几版改错地方的根源。 */
  const bmark = (n) => { try { window.anp.bootMark(n); } catch (e) { /* noop */ } };
  bmark('boot:start');
  /* ★ v2.5.4：骨架屏兜底看门狗必须在**任何可能抛异常的事之前**挂上。
     它的作用是「app.js 挂了的时候把骨架收掉」——
     所以它自己得是这段里最先跑的事之一，
     挂在后面就等于「只有在没出事的时候才防出事」。 */
  watchSkeletonFallback();
  lib.load();
  setTimeout(() => { lib.refreshMusicTags().catch(() => {}); }, 2500);
  bmark('boot:lib-load');
  // 曲库读进来了，先把播放列表的「路径 key」还原成运行时 id，
  // 否则歌单要等到第一次扫描之后才有内容。
  lib.remapPlaylistKeys();
  lib.ensureLiked();

  /* 主题要尽早应用 —— 越晚应用，用户看到「默认配色闪一下再变」
     的时间越长。这里在渲染任何东西之前就把变量写进 :root。 */
  themes.load();
  /* 外观偏好（配色模式 + 字号）要先于主题套用一步读出来 ——
     模式决定主题用哪一套配色（同一主题浅色深色各一套），
     字号决定 :root 上的几个变量。两件事都在第一帧之前定下来，
     否则打开会看到"先按主题自己的明暗画一下、再跳到你选的明暗"。 */
  applyAppearanceNow();
  themes.apply(lib.settings.activeTheme || themes.currentId);
  bmark('boot:theme');

  /* exe 旁边的「启动器」文件夹：用户可以在里面改 config.json /
     folders.txt / playlist.m3u。读失败不影响启动。 */
  await applyLauncher();
  bmark('boot:launcher');

  /* 主进程那份「补过哪些封面/歌词」的账本要在这里读回来 ——
     必须赶在第一次 renderAll 之前，否则启动瞬间列表里的封面会缺一块，
     等账本回来才补上，看起来像闪了一下。 */
  await loadFetched();

  /* 账本回来了，立刻告诉曲库「除了内嵌 / 自定义，联网补回来的图也算数」。
     必须赶在第一次 renderAll 之前 —— 专辑 / 艺人卡片的封面就是按这个判据
     挑代表曲目的，晚了第一帧就会画成一片字母占位块。
     补全回来的封面躺在 cache 目录里，跟内嵌封面一样是**本地**的；
     唯一区别是它记在补全账本上，曲库这一层看不到（见 Library._hasArt）。 */
  lib.setArtResolver((t) => !!artwork.peek(t));

  // 从设置恢复播放器状态
  const s = lib.settings;
  ui.sortKey = s.sortKey || 'title';
  ui.sortDir = s.sortDir || 'asc';
  ui.density = s.view === 'compact' ? 'compact' : 'list';
  if (s.startPage === 'desk') ui.view = 'desk';
  setCompactNav(s.compactNav === true);
  simpleMode.init();
  if (MIX_LENGTHS.includes(s.mixMinutes)) mix.minutes = s.mixMinutes;
  player.setVolume(s.volume == null ? 0.8 : s.volume, { silent: true });
  player.setMuted(!!s.muted);
  player.setFadeMs(s.fadeMs || 0);
  player.setGainDb(s.gainDb || 0);
  player.setShuffle(!!s.shuffle);
  player.setRepeat(s.repeat || Repeat.OFF);

  /* 图形均衡器（v2.0.5）：现在就建链 + 把存档里的十段写进去。
     放在这里而不是等用户开设置页 —— EQ 是**常开**的（不像动态背景
     要等面板打开），晚建链的话用户第一次拖滑杆会先听到"没变化"，
     然后才开始有反应，那一下最容易被当成"这功能是坏的"。
     建链失败不阻断启动：状态行会写明没生效，播放器照常放歌。 */
  try { initEq(); } catch (e) { console.warn('[eq] 初始化失败', e); }

  bindChrome();
  bindGlobalEvents();
  desk.bind();
  bindLyricBrowsing();
  bindTrackEditor();
  bindAskDialog();
  /* v2.5.3：设置项说明气泡（悬停显示）。只绑一次，
     之后分类切换 / 设置页重画都不用重绑（用的是委托）。 */
  bindSetTip();
  /* v2.5.1：先按当前设置把皮肤切换器画好。
     不在这里画的话，第一次开歌词面板之前 #lySkins 是空的 ——
     虽然 toggleLyrics 里还会再画一次，但那意味着「面板没开过 = 里面是空的」，
     自检和用户第一次点调色盘都会看到一排空白。 */
  renderLyricSkins();
  bindKeyboard();
  bindSidebarWindowDrag();
  bindDragDrop();
  /* v2.4.2：桌宠对话面板窗的 RPC 服务端。
     ★ 必须在这里挂（而不是模块顶层）：模块顶层跑的时候
       preload 的桥可能还没就绪 —— 挂早了 onAgentAsk 会是 undefined，
       那一路就永远接不上（症状：对话窗发问，主窗口装没听见）。 */
  bindAgentRpc();
  /* v2.3.2：全屏下播放条的「底边热区」。必须在这里调一次，
     不能只等进全屏时才临时挂 —— 用户可能一开始就在全屏里启动的。 */
  bindFsBar();
  /* 全屏布局的自愈守卫（v2.3.2）。必须**紧跟 bindFsBar 单独挂** ——
     见 bindFsSelfHeal 上面那段注释：放进 bindFsBar 的 resize 里会因
     `if (!isFsMode()) return` 而恰好在要修的那个状态里空转。 */
  bindFsSelfHeal();
  /* v2.3.3：右上角那颗「最大化/还原」在全屏下改当「退出全屏」，
     靠 MutationObserver 盯 fs-lyrics 这一个信号（理由见该函数注释）。 */
  bindFsExitAffordance();
  /* 全屏状态由主进程推回来（含 F11 / Win+↓ / Esc 这些不走我们按钮的途径）。
     ⚠️ 这里只同步**布局 class**，不再反过来调 winSetFull：
     那样会形成「推给我 → 我又推回去」的回环，Windows 上
     setFullScreen 在同一帧里被调两次会让窗口状态抖动。 */
  if (window.anp && window.anp.onFsState) {
    window.anp.onFsState((on) => {
      if (!fsTransition) applyFullscreenLayout(!!on);
    });
  }

  renderAll();
  syncPlayerUI();
  updateBackBtn();   // 初始时历史为空 → 返回按钮置灰
  bmark('boot:render');

  /* ★ v2.5.4：撤掉骨架屏。
     为什么在 renderAll() **之后**才撤：
       骨架存在的意义是「内容还没就位时别让屏幕空着」。
       renderAll() 跑完 = 内容真的画出来了 = 骨架可以退了。
       提前撤（比如 DOMContentLoaded 就撤）会让那 277ms 又变成空白 ——
       骨架就白做了。

     为什么用淡出而不是直接删：
       直接删 = 内容「啪」地出现；淡出 = 内容「填上来」。
       真实列表和骨架的列宽是对齐的，所以过渡是平滑的。

     ⚠️ 兜底：如果 renderAll() 抛异常，骨架会一直留着 ——
       那时候屏幕上是一屏灰条，比空白还糟。
       所以 finally 里也要兜住（见下面 catch）。 */
  try {
    hideSkeleton();
  } catch (e) { /* noop */ }

  /* ★ v2.5.4：预热 agent 模块（45KB）。
     首屏已经画完了，这时候再加载，用户看到的是**完整界面**，
     不会因为解析这 45KB 而卡一下。
     为什么需要预热而不是纯懒加载：
       用户点开桌宠对话 → 发一句话 → 这中间一定有网络往返（几百 ms），
       预热早完成了。而「打开对话窗」到「发第一句话」通常也有几秒。
       → 预热把「第一次用时的等待」提前到「用户还在看启动画面」的时候。 */
  warmAgentModule();

  // 扫描（若开启）
  if (s.scanOnStart && lib.folders.length) {
    setTimeout(() => doScan({ silent: lib.size > 0 }), 260);
  } else if (!lib.folders.length) {
    // 首次启动：把「下载」目录建议出来
    try {
      const env = await window.anp.env();
      if (env && env.downloads) app._suggestedDir = env.downloads;
    } catch (_) { /* noop */ }
  }
  restoreQueue();

  /* 主题工坊那边点「交给播放器」时，主进程会把主题包文本发过来。
     这里负责把它存下来并立刻换上 —— 用户在工坊里改了半天，
     应该马上在主窗口看到效果，而不是还要回设置页手动导入一次。 */
  if (window.anp && window.anp.onThemeFromStudio) {
    window.anp.onThemeFromStudio((payload) => {
      if (!payload || typeof payload.text !== 'string') return;
      const v = themes.importFromText(payload.text);
      if (!v || !v.ok) {
        toast('工坊传来的主题读不出来：' + ((v && v.errors && v.errors[0]) || '格式不对'), 'error');
        return;
      }
      themes.upsert(v.theme);
      if (payload.apply !== false) switchTheme(v.theme.id, { silent: true });
      if ($('#settings').classList.contains('open')) renderSettings();
      toast(`已应用工坊的主题「${v.theme.name}」`, 'ok');
    });
  }

  /* ★ v2.5.6：工坊里拨了「小窗方块显示什么」→ 立刻生效。
     写入当前主题；内置主题先生成可编辑副本。
     迷你窗通过主题存档的 storage 事件即时换图，不再使用全局覆盖。 */
  if (window.anp && window.anp.onMiniArt) {
    window.anp.onMiniArt((v) => {
      const theme=themes.ensureEditable();
      if(!theme)return;
      themes.setMiniArt(theme.id,v);
      switchTheme(theme.id,{silent:true});
      if ($('#settings').classList.contains('open')) renderSettings();
    });
  }

  /* 迷你窗（mini.html）那边按的每一颗键都从这儿进来。
     命令只有四个，全都落在和本地按钮同一套调用上 —— 不另写一份实现，
     否则迟早出现「小窗按了没用、主窗口按了有用」这种两套行为。 */
  if (window.anp && window.anp.onMiniCmd) {
    window.anp.onMiniCmd((cmd) => {
      const a = (cmd && cmd.a) || '';
      if (a === 'prev') player.prev();
      else if (a === 'next') player.next({ user: true });
      else if (a === 'toggle') {
        // 和播放条那颗键一样：还没选歌就直接从头播，否则切播放/暂停
        togglePlayback();
      } else if (a === 'sync') refreshMini();
    });
  }

  /* 系统那边按了东西（键盘媒体键 / 托盘菜单 / 任务栏缩略图那三颗键）都从这儿
     进来。命令名和迷你窗**完全一样**，处理也走同一套调用 —— 不另写一份实现，
     否则迟早出现「小窗按了有用、媒体键按了没用」这种两套行为。 */
  if (window.anp && window.anp.onSysCmd) {
    window.anp.onSysCmd((cmd) => {
      const a = (cmd && cmd.a) || '';
      if (a === 'prev') player.prev();
      else if (a === 'next') player.next({ user: true });
      else if (a === 'toggle') {
        togglePlayback();
      } else if (a === 'stop') SYS_MEDIA_ACTIONS.stop();
    });
  }

  /* 系统集成：把四个开关推给主进程落地，并补一次播放状态。
     必须等这里才做 —— 它要读 lib.settings，也要主窗口已经建好
     （任务栏缩略图按钮是挂在窗口上的）。 */
  applySysConfigNow();

  /* v2.5.3：桌宠 / 聊天窗的层级也要推一次。
     ★ 为什么必须在启动时推：建窗那一刻（createPetWindow / createPetChatWindow）
       用的 alwaysOnTop 来自主进程里的 petLayerMode ——
       而主进程启动时那个值是默认的 'normal'，它读不到 localStorage。
       → 不推一次的话，用户上次选的是「一直置顶」，重启后就掉回「不置顶」了，
         看起来就是「设置没生效 / 存不住」。
     ⚠ 推的时候桌宠窗可能还没开（主进程那侧会按「窗不在就跳过」处理），
       但档位本身在主进程里存着，等桌宠开出来时用的就是它。 */
  applyPetLayerNow(lib.settings.petLayer || 'normal');

  /* 迷你窗开了/关了。开的时候补一次状态（见 refreshMini 的注释），
     关的时候把入口按钮的亮灯熄掉。

     注意这里**不要弹 toast**：迷你窗一开，主窗口就被藏起来了
     （互斥模式，见主进程 enterMiniMode），主窗口上的提示用户根本看不见。
     小窗该怎么用写在它自己的空闲提示和右键菜单里。 */
  if (window.anp && window.anp.onMiniWin) {
    window.anp.onMiniWin((p) => {
      ui.miniOpen = !!(p && p.open);
      syncMiniBtn();
      if (ui.miniOpen) refreshMini();
    });
  }

  /* 万一这扇窗在页面重载前就是开着的（比如开发时按了 Ctrl+R），
     入口按钮的状态得对得上，否则会出现「明明开着、按钮却是灭的」。 */
  if (window.anp && window.anp.miniIsOpen) {
    window.anp.miniIsOpen().then((open) => {
      ui.miniOpen = !!open;
      syncMiniBtn();
      if (ui.miniOpen) refreshMini();
    }).catch(() => {});
  }

  /* 桌宠窗（pet.html）按的键从这儿进来。**命令名和迷你窗完全一样**，
     处理也走同一套 player 调用 —— 不另写一份实现。
     唯一的例外是 a: 'repeat'：迷你窗没有这颗键，主窗口那边本来就有一颗
     （data-action="cycle-repeat"），所以直接调它，不去手改 player.repeat
     再存 —— 那样会漏掉按钮亮灯和存档。 */
  if (window.anp && window.anp.onPetCmd) {
    window.anp.onPetCmd((cmd) => {
      const a = (cmd && cmd.a) || '';
      if (a === 'prev') player.prev();
      else if (a === 'next') player.next({ user: true });
      /* v2.4.2：桌宠那颗「聊」键的命令。
         桌宠窗收起只有 89×160、展开 233×160，塞不下一个能打字的地方 ——
         所以这颗键的命令是「打开桌宠对话面板窗」（一扇独立的有边框窗）。
         ⚠️ 锚点必须含 onPetCmd 这行：onMiniCmd / onSysCmd / onPetCmd
           三处的命令分派**逐字相同**（那是刻意的，见上面两段注释），
           只写 `const a = (cmd...` 会命中三处 —— 编辑器直接报冲突，
           而如果当时有人点了「全部替换」就会改错分支
           （症状：迷你窗/媒体键居然会弹出桌宠对话面板）。
         ⚠️ 面板窗是**独立窗口**，不用把主窗口叫出来：
           它自己会显示（alwaysOnTop:false，正常的应用窗），
           用户点了「去设置」时主进程才把主窗口叫出来。 */
      else if (a === 'chat') {
        openPetChat();
      }
      else if (a === 'toggle') {
        // 和播放条那颗键、迷你窗那颗键一样：还没选歌就直接从头播
        togglePlayback();
      } else if (a === 'repeat') {
        /* ★ 走和主窗口那颗键**同一个分支**，不自己调 player.setRepeat。
           差别只在"从哪儿进来"，处理必须只有一份：
           手改 player.repeat 会漏掉两件事 —— 按钮亮灯（syncPlayerUI）
           和存档（lib.settings.repeat）。漏了表现是「循环切了但重启后没记住」。
           cycle-repeat 那个 case 就是抄这一段写的。 */
        player.cycleRepeat();
        lib.settings.repeat = player.repeat; lib.saveSettings();
        syncPlayerUI();
        pushPetState();
        toast(REPEAT_LABEL[player.repeat] || '循环模式', 'ok', 1200);
      }
      // 换歌 / 切播放状态之后推一份过去：桌宠那三颗键的图标
      // 和歌名都靠这一条变，它自己不会去查。
      pushPetState();
    });
  }

  /* 桌宠刚开 / 它主动来问：推一份完整状态过去。
     和 refreshMini 同一个道理 —— 桌宠可能是任何时候被打开的，
     那一刻没有任何状态在变，不主动补一次的话它头一眼是空的。 */
  if (window.anp && window.anp.onPetSyncRequest) {
    window.anp.onPetSyncRequest(() => { refreshPet(); });
  }

  if (window.anp && window.anp.onPetWin) {
    window.anp.onPetWin((p) => {
      ui.petOpen = !!(p && p.open);
      syncPetBtn();
      if (ui.petOpen) refreshPet();
    });
  }

  /* 开发时按了 Ctrl+R 重载页面，桌宠可能本来就是开着的 ——
     入口按钮的状态得对得上，否则会出现「明明开着、按钮却是灭的」。 */
  if (window.anp && window.anp.petIsOpen) {
    window.anp.petIsOpen().then((open) => {
      ui.petOpen = !!open;
      syncPetBtn();
      if (ui.petOpen) refreshPet();
    }).catch(() => {});
  }

  // 测试钩子（只在 ?test 下生效）
  /* ⚠️ 抛异常会**静默掐断整个 init()** —— 后面所有绑定与渲染都不执行，
     而页面上没有任何报错可见（模块顶层 throw 只进 console）。
     所以这里把原因落盘 + 打 console：自检/探针看到「__an 没挂上」时，
     第一个要来这里看当时到底哪一行炸了。

     ⚠️⚠️ 写这段注释时踩过一次：在块注释里用「斜杠 + 星号」写了一个
       想表示「注释结束标记」的示例（本意是「bind 开头、render 开头的那几个」），
       那个示例**本身就把注释提前闭合了** —— 后面的内容变成裸代码，
       于是整个 app.js 在这一行报 SyntaxError、一个模块都不执行，
       表现是「页面一片空白、连按钮都在但什么都不响应」。
       而且我**第二次还犯**：修的时候把那个示例原样写进新注释里，
       `node --check` 立刻又红了 —— 说明它不是「看起来危险」，是必然出错。
       → 教训：**注释里绝对不能出现注释的结束标记**（连写出来举例都不行）。
         要强调「所有以某前缀开头的函数」就写「所有 bind 与 render 开头的函数」，
         想说「注释到这儿结束」就写「注释结束标记」这几个字。 */
  if (new URLSearchParams(location.search).has('test')) {
    try { installTestHook(); } catch (e) {
      console.error('[test-hook] 挂载失败', e);
      try {
        localStorage.setItem('anp:testHookError',
          String((e && e.message) || e) + ' @ ' + ((e && e.stack) || '无栈'));
      } catch (e2) { /* 隐私模式之类，忽略 */ }
    }
  }
}

/* ══════════════════ 扫描 ══════════════════ */

async function doScan({ silent = false } = {}) {
  if (ui.scanning) return null;
  if (!lib.folders.length) { toast('还没有添加音乐目录', 'info'); return null; }
  ui.scanning = true;
  const ov = $('#overlay');
  const oText = $('#oText'), oSub = $('#oSub');
  if (!silent) { ov.classList.add('on'); oText.textContent = '正在扫描…'; oSub.textContent = ''; }

  const onProg = (p) => {
    if (silent) return;
    if (p.phase === 'walk') {
      oText.textContent = '正在遍历目录…';
      oSub.textContent = p.file || '';
    } else if (p.phase === 'parse') {
      oText.textContent = '正在读取标签…';
      oSub.textContent = `${p.done} / ${p.total}  ·  ${p.file || ''}`;
    }
  };

  let result = null;
  try {
    result = await lib.scan(onProg);
  } catch (e) {
    console.error('[scan] 失败', e);
    toast('扫描出错：' + (e && e.message || e), 'warn');
  }

  ui.scanning = false;
  ov.classList.remove('on');

  if (result) {
    const { added, updated, failed, total, ms, errors, reused, notes, byFilename, garbledLyrics, reparsed } = result;
    if (added || updated || total !== mix.size) mix.ids = null;
    atlas.invalidate();
    importLauncherPlaylist();
    renderAll();
    if (!player.currentId) syncPlayerUI();
    ui.lastScanNotes = notes || [];
    if (!silent) {
      let msg = `扫描完成 · 共 ${total} 首`;
      if (added) msg += ` · 新增 ${added}`;
      if (failed) msg += ` · 失败 ${failed}`;
      // 增量命中时把「跳过了多少」说出来，否则用户会以为扫描没生效
      if (reused && !added && !failed) msg += ` · ${reused} 首无变化`;
      if (ms >= 400) msg += ` · ${(ms / 1000).toFixed(1)}s`;
      toast(msg, failed ? 'warn' : 'ok');
      if (reparsed && updated) {
        toast(`标签解析规则已更新，${updated} 首重新读了一遍`, 'ok', 3600);
      }
      /* 标签用不了、改用文件名的那几首要说一声 —— 否则用户只看到一堆
         奇怪的名字，不知道是标签坏了还是播放器坏了。 */
      if (byFilename) {
        toast(`${byFilename} 首的标签读不出来，已按文件名显示`, 'warn', 4200);
      }
      if (garbledLyrics) {
        toast(`${garbledLyrics} 首的内嵌歌词编码识别不了，已忽略（可在设置里联网补歌词）`, 'warn', 5200);
      }
    } else if (added) {
      toast(`发现 ${added} 首新歌`, 'ok');
    }
    if (errors && errors.length) {
      console.warn('[scan] 跳过的项目:\n' + errors.map((e) => (e.dir ? e.dir + ' → ' : '') + e.err).join('\n'));
    }
    if (notes && notes.length) {
      console.warn('[scan] 标签回退/歌词忽略:\n' + notes.join('\n'));
    }
    /* 扫描完顺手补一批。默认关（见 library.js 的注释：扫描完就朝人家接口
       打几百个请求，不该默认替用户决定）。放在最后、且不 await，
       免得把「扫描完成」的反馈卡在补全后面。 */
    if (lib.settings.autoMetaAfterScan && !ui.metaRunning) {
      autoMetaBatch(lib.all(), { label: '全部音乐' }).catch(() => {});
    }

    /* ── v2.5.4：有新歌就问一句「要不要把歌名换成纯歌名」────────
       为什么挂在这里（而不是等用户自己去设置页点）：
       用户原话是「如果手动扫描增加了新的曲目，有个弹窗出来问要不要替换」。
       改之前那个弹窗只挂在「扫描全库」后面，正常用应用永远看不到它
       （实测 meta-backup 目录不存在 ⇒ 一次都没跑过）。
       ★ 不 await：这一问可能等网络/等用户，扫描本身已经结束了，
         不能把它卡在 doScan 里。
       ★ try/catch：问不动（弹窗/备份出问题）不能把「扫描完成」带崩。
       ★ 静默扫描（启动时那次）也问，但晚 1.5 秒 ——
         首屏要先画完，模态框不该抢在它前面蹦出来。 */
    if (added) {
      askMetaReplaceAfterScan(added, { delay: silent ? 1500 : 0 })
        .catch((e) => console.warn('[scan] 替换询问失败', e));
    }
  }
  return result;
}

/* ══════════════════ 导航 ══════════════════ */

function setCompactNav(compact) {
  document.body.classList.toggle('compact-nav', compact);
  const button = $('#navToggle');
  const label = compact ? '展开侧栏' : '收起侧栏';
  button.setAttribute('aria-expanded', String(!compact));
  button.setAttribute('aria-label', label);
  button.title = label + '（Ctrl+B）';
  if (compact) button.after($('#backBtn'));
  else $('.brand').appendChild($('#backBtn'));
  for (const item of $$('#nav > .nav-group > .nav-item')) {
    if (!item.title) item.title = $('.nav-txt', item)?.textContent || '';
  }
}

function toggleCompactNav() {
  lib.settings.compactNav = !document.body.classList.contains('compact-nav');
  setCompactNav(lib.settings.compactNav);
  lib.saveSettings();
  const active = $('#nav [aria-current="page"], #nav .nav-row.active');
  active?.scrollIntoView({ block: 'nearest' });
}

function renderNav() {
  desk.syncCount();
  const counts = lib.navigationCounts();
  for (const el of $$('[data-count]')) {
    const text = String(counts[el.dataset.count] || '');
    if (el.textContent !== text) el.textContent = text;
  }

  const wrap = $('#playlistItems');
  wrap.innerHTML = lib.playlists.filter(p => !(p.builtin && p.name === '我喜欢的')).map(p => `
    <div class="nav-row">
      <button class="nav-item" data-view="playlist" data-arg="${esc(p.id)}" data-letter="${esc(avatarText(p.name))}"${p.rules ? ' data-smart' : ''}>
        ${p.builtin ? I.heart : I.list}
        <span class="nav-txt">${esc(p.name)}</span>
        <span class="nav-count">${p.rules ? '智能' : p.trackIds.length || ''}</span>
      </button>
      ${p.builtin ? '' : `
      <button class="nav-more" data-pl-more="${esc(p.id)}" title="组操作">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg>
      </button>`}
    </div>`).join('');
  syncNavSelection();
}

function syncNavSelection() {
  const gid = lib.activeGroupId();
  for (const el of $$('#nav > .nav-group > .nav-item[data-view]')) {
    const view = el.dataset.view;
    const active = ui.view === view || (view === 'liked' && ui.view === 'playlist' && ui.viewArg === 'pl-liked');
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  }
  for (const row of $$('#playlistItems .nav-row')) {
    const button = $('.nav-item', row);
    const selected = gid === button.dataset.arg;
    row.classList.toggle('active', isActivePl(button.dataset.arg));
    row.classList.toggle('in-scope', selected);
    const name = $('.nav-txt', button).textContent;
    button.title = name + (button.hasAttribute('data-smart') ? ' · 智能歌单，按规则自动更新'
      : selected ? ' · 当前播放组' : '');
    if (isActivePl(button.dataset.arg)) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  const chip = $('#scopeName');
  if (chip) {
    chip.textContent = gid === '__all__' ? '播放组' : lib.activeGroupName();
    const c = $('#scopeChip');
    if (c) {
      c.classList.toggle('scoped', gid !== '__all__');
      c.title = '当前播放组：' + lib.activeGroupName() + '（点击切换）';
    }
  }
}

function isActivePl(id) { return ui.view === 'playlist' && ui.viewArg === id; }

/* ── 主题切换 ── */

function switchTheme(id, { silent = false } = {}) {
  const t = themes.get(id);
  if (!t) return false;
  themes.apply(id);
  lib.settings.activeTheme = id;
  lib.saveSettings();
  if (!silent) toast(`主题：${t.name}`, 'ok', 1600);
  return true;
}

/**
 * 从磁盘上的一个 .json 文件导入主题。
 * 失败要说清楚是「文件读不了」还是「内容不是主题包」，
 * 否则用户只会看到一个「导入失败」，不知道下一步该干嘛。
 */
async function importThemeFile(path) {
  let text;
  try { text = await window.anp.readTextFile(path); }
  catch (e) { toast('读不了这个文件：' + e.message, 'warn', 3400); return null; }
  if (!text) { toast('文件是空的', 'warn', 2400); return null; }

  const v = themes.importFromText(text);
  if (!v.ok) {
    toast('这不是一个主题包：' + v.errors.join('；'), 'warn', 4200);
    return null;
  }

  themes.upsert(v.theme);
  switchTheme(v.theme.id, { silent: true });
  renderSettings();

  if (v.warnings.length) {
    toast(`已导入「${v.theme.name}」，但 ${v.warnings.length} 处有问题`, 'warn', 4000);
    console.warn('[theme] 导入告警:\n' + v.warnings.join('\n'));
  } else {
    toast(`已导入并应用「${v.theme.name}」`, 'ok', 2400);
  }
  return v.theme;
}

/* ── 主题卡片上的小按钮（⋯：导出 / 复制 / 删除） ── */

function themeCardMenu(id, x, y, anchor) {
  const t = themes.get(id);
  if (!t) return;
  const items = [
    { label: t.name },
    /* 原来写 '✓ 正在使用'，前面又放了 I.check 图标 → 菜单里会出两个勾。
       把文字里的勾去掉，只保留图标那一个。 */
    { text: themes.currentId === id ? '正在使用' : '用这个主题',
      icon: I.check, fn: () => { switchTheme(id); renderSettings(); } },
    { sep: true },
    { text: '导出为 .json…', icon: I.export, fn: () => handleAction('export-theme', id) }
  ];
  if (!t.builtin) {
    items.push(
      /* 用户要的是非自带主题可以直接编辑，而不是先复制一份。
         传完整主题包给工坊，保留原 id，「交给播放器」时就会覆盖原主题。 */
      { text: '编辑主题…', icon: I.edit, fn: () => handleAction('open-theme-studio', id) },
      { text: '重命名…', icon: I.list, fn: async () => {
          const nm = await askText({ title: '主题名称', label: '给它起个名字', value: t.name });
          if (nm && nm.trim()) {
            t.name = nm.trim();
            themes.upsert(t); renderSettings();
            toast('已重命名', 'ok', 1400);
          }
        } },
      { sep: true },
      { text: '删除这个主题', icon: I.trash, danger: true, fn: () => {
          if (!confirm(`删除主题「${t.name}」？（只是配色，不影响音乐）`)) return;
          // 删掉正在用的那个 → 回落默认主题，不然界面会停在一个已不存在的主题上
          const wasCurrent = themes.currentId === id;
          if (themes.remove(id)) {
            if (wasCurrent) switchTheme('builtin-default', { silent: true });
            renderSettings();
            toast(`已删除「${t.name}」`, 'ok', 1800);
          }
        } }
    );
  } else {
    items.push({ sep: true },
      { text: '复制一份再改', icon: I.plus, fn: () => {
          const c = themes.duplicate(id);
          if (c) { switchTheme(c.id, { silent: true }); renderSettings(); toast(`已复制为「${c.name}」`, 'ok'); }
        } });
  }
  openMenu(x, y, items, anchor);
}

/**
 * 切换「当前播放组」。
 * 只是把侧栏/顶栏上的「我在哪一组」这个标记挪过去 —— 真正放什么由
 * 你正在看的那个列表决定（点侧栏的组 = 进组视图，见「所见即所播」）。
 * 不打断正在播的歌，队列保持不动。
 * id 可以是播放组 id、'__all__'（全部音乐）或 '__queue__'（当前序列）。
 */
function setScope(id, { silent = false } = {}) {
  const before = lib.activeGroupId();
  if (!lib.setActiveGroup(id)) return false;
  if (!silent && before !== lib.activeGroupId()) {
    const gid = lib.activeGroupId();
    if (gid === '__all__') {
      toast('当前播放组：全部音乐', 'ok', 1800);
    } else if (gid === '__queue__') {
      toast('当前播放组：当前序列', 'ok', 1800);
    } else {
      const n = lib.playlistTracks(gid).length;
      toast(`当前播放组：${lib.activeGroupName()}（${n} 首）`, 'ok', 1800);
    }
  }
  return true;
}

/**
 * 根据一首歌推断它最该属于哪个「当前播放组」。
 * 规则：
 * 1. 如果它已经在当前组里（且当前组不是「全部」/「当前序列」），保持 ——
 *    避免切歌时标签乱闪。
 * 2. 如果当前组就是「当前序列」且这首歌确实还在播放队列里，也保持。
 * 3. 否则找包含它的播放组；只在一个组里就直接归它。
 * 4. 在多个组里：优先「我喜欢的」（builtin），否则取最小的（最具体）组。
 * 5. 哪儿都不在：回到「全部音乐」。
 */
function inferGroupForTrack(id) {
  if (!id) return '__all__';
  const current = lib.activeGroupId();

  /* ① 当前组**装得下**这首歌 → 一律不动。
     尤其是「全部音乐」：它本来就包含所有歌，用户手选了它就别再
     自作主张跳去「我喜欢的」—— 这正是「切到全部音乐，一放歌又弹回
     我喜欢的」的根因（以前 __all__ 不受这条保护，只要这首歌在别的
     组里就会被拽走）。
     同理，当前组是某个具体组且这首歌还在组里，也保持（避免标签乱闪）。 */
  if (current === '__all__') return '__all__';
  if (current !== '__queue__') {
    const p = lib.playlists.find((x) => x.id === current);
    if (p && (p.rules ? player.order.includes(id) : p.trackIds.includes(id))) return current;
  }
  // 当前序列：这首歌确实还在播放队列里 → 也保持
  if (current === '__queue__' && player.order.includes(id)) return '__queue__';
  // 查找包含这首歌的播放组
  const matches = lib.playlists.filter((p) => p.trackIds.includes(id));
  if (matches.length === 0) return '__all__';
  if (matches.length === 1) return matches[0].id;
  const liked = matches.find((p) => p.builtin);
  if (liked) return liked.id;
  return matches.reduce((a, b) => (a.trackIds.length <= b.trackIds.length ? a : b)).id;
}

/** 播放组行的「⋯」菜单：设为当前播放组 / 重命名 / 新建 / 删除 / 导出。 */
function groupMenu(id, x, y, anchor) {
  const p = lib.playlists.find((v) => v.id === id);
  if (!p) return;
  const inScope = lib.activeGroupId() === id;
  const items = [
    { label: p.name },
    { text: inScope ? '✓ 当前播放组' : '设为当前播放组', icon: I.play,
      fn: () => setScope(id) },
    { sep: true },
    { text: '播放这一组', icon: I.play, fn: () => { setScope(id, { silent: true }); gotoView('playlist', id); playAll(); } },
    { text: '加入队列', icon: I.plus, fn: () => {
        const list = lib.playlistTracks(id);
        if (!list.length) return toast('这一组还是空的', 'warn');
        player.addToQueue(list.map((t) => t.id)); renderQueue(); persistQueue();
        toast(`已加入 ${list.length} 首到队列`, 'ok');
      } },
    { sep: true },
    p.rules ? { text: '编辑规则…', icon: I.edit, fn: () => editSmartPlaylist(p) } : { text: '重命名…', icon: I.export, fn: async () => {
        const nm = await askText({ title: '播放组名称', label: '改成', value: p.name });
        if (nm && lib.renamePlaylist(id, nm)) { renderView(); toast('已重命名', 'ok', 1400); }
      } },
    { text: '新建播放组…', icon: I.plus, fn: () => handleAction('new-playlist') },
    { sep: true },
    { text: '导出为 M3U…', icon: I.export, fn: () => handleAction('export-m3u', id) },
    { text: '删除这一组', icon: I.trash, danger: true, fn: () => {
        if (!confirm(`删除播放组「${p.name}」？（只删这一组，不会动文件）`)) return;
        if (lib.deletePlaylist(id)) {
          // 注意是 'library'：'all' 不是合法视图名（侧栏高亮会认不出来）
          if (ui.view === 'playlist' && ui.viewArg === id) gotoView('library');
          renderAll();
          toast(`已删除「${p.name}」`, 'ok', 1800);
        }
      } }
  ];
  openMenu(x, y, items, anchor);
}

/**
 * 切换视图。
 * @param {string} view  视图名
 * @param {*} [arg]      视图参数（专辑/艺人/文件夹 key，播放组 id）
 * @param {{noHistory?:boolean}} [opts] noHistory=true 时不入栈（用于「返回」本身）
 */
/* 各视图的默认排序。
   「最近播放 / 最多播放」不该跟着全局的标题序走：
   进来就应该看到「最后播的在前 / 播得最多的在前」。
   用户在这个视图里手动点过表头后就尊重他的选择（本次运行内）。 */
const VIEW_SORT = {
  recent: { key: 'lastPlayed', dir: 'desc' },
  most:   { key: 'plays',      dir: 'desc' }
};

function gotoView(view, arg = null, opts = {}) {
  if (lib.settings.simpleMode && document.body.classList.contains('queue-open')) toggleQueue(false);
  // ① 切视图前先收起设置浮层。
  //    设置是盖在主区上的浮层，不关掉就会挡住新页面 —— 用户点「全部音乐」
  //    却还看到设置，必须再点一次「设置」才关得掉，就是这个原因。
  if ($('#settings').classList.contains('open')) toggleSettings(false);

  // ② 歌词栏同理 —— 它也是盖在主区上的一块浮层。以前只收设置不收歌词，
  //    于是点左上角「安」回主页、点侧栏换视图，歌词还压在新页面上，
  //    看起来就像「点了没反应」，得再点一次歌词按钮才关得掉。
  if ($('#lyrics').classList.contains('open')) toggleLyrics(false);

  // ③ 记录「来处」：只有真正换到不同视图时才压栈，避免同一处反复点堆积历史。
  const changed = ui.view !== view || ui.viewArg !== arg;
  if (!opts.noHistory && changed) pushView(ui.view, ui.viewArg);

  ui.view = view;
  ui.viewArg = arg;
  if (changed || opts.restore) {
    setViewQuery(opts.restore?.query || '', false);
    ui.libraryFilter = opts.restore?.libraryFilter || 'all';
    ui.bookmarkFilter = opts.restore?.bookmarkFilter || 'all';
  }
  // 换视图套用该视图的默认排序（这个视图里手动排过就不动）
  const vs = VIEW_SORT[view];
  if (opts.restore) {
    ui.sortKey = opts.restore.sortKey;
    ui.sortDir = opts.restore.sortDir;
  } else if (vs && !ui.sortTouched[view]) {
    ui.sortKey = vs.key; ui.sortDir = vs.dir;
  } else if (changed) {
    const saved = ui.sortTouched[view];
    ui.sortKey = saved?.key || lib.settings.sortKey || 'title';
    ui.sortDir = saved?.dir || lib.settings.sortDir || 'asc';
  }
  syncNavSelection();
  renderView();
  renderQueue();
  updateBackBtn();
  const v = $('#view');
  if (v) {
    v.scrollTop = opts.restore?.scrollTop || 0;
    vlPaint(VL.tracks);
  }
}

/** 「返回上一页」按钮的可用态：栈空则禁用（不报错、不回空白）。 */
function updateBackBtn() {
  const b = $('#backBtn');
  if (b) b.disabled = viewStack.length === 0;
}

/**
 * 同步「最大化」状态到界面。
 * 只做一件事：给 body 挂/摘 .maximized —— CSS 靠它切换按钮图标。
 * 主进程会在 maximize / unmaximize 时推事件过来（用户双击标题栏、
 * Win+↑ 这类非按钮途径也能覆盖到），这里只是落状态。
 */
function applyWinState(isMax) {
  document.body.classList.toggle('maximized', !!isMax);
  const button = document.getElementById('winMaxBtn');
  if (button) {
    button.title = isMax ? '还原窗口' : '最大化窗口';
    button.setAttribute('aria-label', button.title);
  }
}

/* ── 侧栏导航行 = 窗口拖动条 ──
   无边框窗口原来只有顶栏那条 6px 能拖，太难抓。用户习惯按住侧栏
   「最近播放」那一行把窗口拖走。
   不能直接用 app-region:drag —— 它会把点击整个吞掉，导航就点不动了。
   改成手动：按住后移动超过 4px 才算拖（通知主进程跟着光标挪窗口），
   没超过就松手 → 什么都不做，click 正常导航。
   真拖过之后 250ms 内的 click 一律拦掉，不然松手会误触一次导航。

   两个必须绕开的坑：
   ① 判定"动没动"只能用屏幕坐标 clientX 不行 —— 拖动途中窗口在移动，
      光标相对视口的位置会跟着漂，一按下就被判成"已经在拖"。
      个别事件源（自动化输入之类）不填 screen 坐标，退一步用 client，
      至少还能判出"动了"，不至于整条链路哑掉。
   ② 窗口最大化时主进程会直接拒绝拖动。跟 Windows 的习惯一致：
      拖一下先还原，再跟着光标走，而不是一动不动。 */
function bindSidebarWindowDrag() {
  if (!window.anp || !window.anp.winMoveStart) return;   // 非 Electron 环境没有窗口可拖
  let st = null;        // { x, y, moved, started }
  let dragEndAt = 0;
  const HANDLE = '#sidebar .nav, #sidebar .nav-item, #sidebar .nav-row';
  // 行内的功能按钮（更多⋯、播放组操作）照常点击，不当拖动把手
  const NOT_HANDLE = 'button,input,select,textarea,a,.search,[data-act],[data-pl-more]';

  const screenPos = (e) => (e.screenX || e.screenY)
    ? [e.screenX, e.screenY]
    : [e.clientX, e.clientY];

  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (!e.target || !e.target.closest) return;
    const handle = e.target.closest(HANDLE);
    if (!handle) return;
    /* 关键：功能控件不能和「把手自己」混为一谈。
       .nav-item 本身就是 <button>，若照上面那样写 closest(NOT_HANDLE) 就
       会命中把手自己 → 整行被排除 → 按住侧栏怎么拖都拖不动。
       所以只排除「落在把手里面」的那个控件；按在 .nav-item 上时它既是
       把手也是控件，两者是同一个节点，放行。 */
    const inner = e.target.closest(NOT_HANDLE);
    if (inner && inner !== handle) return;
    const [x, y] = screenPos(e);
    st = { x, y, moved: false, started: false };
  });

  window.addEventListener('mousemove', (e) => {
    /* 左键已经抬起 → 说明 mouseup 丢在窗口外面了（拖到标题栏外面松手是常事）。
       就地收尾，否则这扇窗会一直粘着光标走 —— 用户报的「松手了还在动」。
       e.buttons 是浏览器给的按键快照，比等 blur 靠谱。 */
    if (!(e.buttons & 1)) { if (st) end(); return; }
    if (!st) return;
    if (!st.moved) {
      const [x, y] = screenPos(e);
      if (Math.abs(x - st.x) < 4 && Math.abs(y - st.y) < 4) return;
      st.moved = true;
      document.body.classList.add('win-dragging');
      const gesture = st;
      (async () => {
        const maximized = await window.anp.winIsMax?.().catch(() => false);
        if (st !== gesture) return;
        if (maximized) await window.anp.winToggleMax?.().catch(() => {});
        if (st === gesture) {
          window.anp.winMoveStart();
          gesture.started = true;
        }
      })();
      return;                       // 起始那一帧由主进程自己按光标定位
    }
    /* 之后每动一下报一次，主进程收到才挪窗口。
       以前是主进程 setInterval(16ms) 自己轮询，末班车丢了就永远在动。 */
    if (st.started && window.anp.winMoveStep) window.anp.winMoveStep();
  }, { passive: true });

  // 拖动途中别让浏览器把图标/文字拖成原生拖拽 —— 那会吞掉后续 mousemove
  document.addEventListener('dragstart', (e) => {
    if (!e.target.closest('.q-item[draggable="true"]')) e.preventDefault();
  });

  const end = () => {
    if (!st) return;
    if (st.moved) {
      if (st.started) window.anp.winMoveEnd();
      document.body.classList.remove('win-dragging');
      dragEndAt = Date.now();   // 紧跟着的 click 是拖出来的，不是想点
    }
    st = null;
  };
  window.addEventListener('mouseup', end);
  window.addEventListener('blur', end);
  document.addEventListener('click', (e) => {
    if (Date.now() - dragEndAt < 250) { e.stopPropagation(); e.preventDefault(); }
  }, { capture: true });
}

/** 回到上一个访问过的视图（含 viewArg）。栈空时什么都不做。 */
function goBackView() {
  const prev = viewStack.pop();
  if (!prev) return false;
  gotoView(prev.view, prev.viewArg, { noHistory: true, restore: prev });
  return true;
}

/* ══════════════════ 当前视图的曲目集合 ══════════════════ */

function setViewQuery(value, refresh = true) {
  ui.query = value;
  const input = $('#searchInput');
  if (input.value !== value) input.value = value;
  $('#searchBox').classList.toggle('has-val', !!value);
  if (refresh) {
    $('#view').scrollTop = 0;
    renderView();
  }
}

function viewGroups() {
  let groups;
  switch (ui.view) {
    case 'albums': groups = lib.albums(); break;
    case 'artists': groups = lib.artists(); break;
    case 'folders': groups = lib.subfolders(); break;
    default: return null;
  }
  if (ui.viewArg || !q1()) return groups;
  const q = ui.query.trim().toLowerCase();
  const matchesTag = musicTagMatcher(q);
  return groups.filter(group =>
    [group.name, group.artist, group.root].some(text => text?.toLowerCase().includes(q)) ||
    group.tracks.some(t => trackMatchScore(t, q, lib, matchesTag) >= 0));
}

const LIBRARY_FILTERS = [
  { key: 'all', name: '全部歌曲' },
  { key: 'added', name: '近 7 天入库', test: (t, now) => t.addedAt >= now - 7 * 86400000 },
  { key: 'new', name: '从未播放', test: t => !lib.playCount(t.id) && !lib.lastPlayedAt(t.id) },
  { key: 'return', name: '超过 30 天没听', test: (t, now) => lib.lastPlayedAt(t.id) > 0 && lib.lastPlayedAt(t.id) < now - 30 * 86400000 },
  { key: 'short', name: '3 分钟以内', test: t => t.duration > 0 && t.duration <= 180 },
  { key: 'long', name: '6 分钟以上', test: t => t.duration >= 360 }
];
function libraryFilter() {
  return ui.view === 'library' ? LIBRARY_FILTERS.find(filter => filter.key === ui.libraryFilter && filter.test) : null;
}

function chooseLibraryFilter(key) {
  ui.libraryFilter = key;
  $('#view').scrollTop = 0;
  renderView();
  $('[data-action="library-filter"]')?.focus({ preventScroll: true });
}

function showLibraryFilters(anchor) {
  const r = anchor.getBoundingClientRect();
  openMenu(r.left, r.bottom + 5, LIBRARY_FILTERS.map(filter => ({
    text: filter.name, checked: ui.libraryFilter === filter.key,
    fn: () => chooseLibraryFilter(filter.key)
  })), anchor);
}

const mix = { mode: 'roam', minutes: 30, ids: null, size: -1 };

function listeningTracks() {
  if (!mix.ids || mix.size !== lib.size || mix.ids.some(id => !lib.get(id))) {
    mix.ids = buildListeningMix(lib, mix).map(t => t.id);
    mix.size = lib.size;
  }
  return mix.ids.map(id => lib.get(id));
}

function changeMix(mode, minutes, reroll = false) {
  if (!MIX_MODES.some(m => m.id === mode) || !MIX_LENGTHS.includes(minutes)) return;
  if (!reroll && mode === mix.mode && minutes === mix.minutes) return;
  if (minutes !== mix.minutes) {
    lib.settings.mixMinutes = minutes;
    lib.saveSettings();
  }
  const previous = mix.ids || [];
  mix.mode = mode;
  mix.minutes = minutes;
  mix.ids = buildListeningMix(lib, { mode, minutes, previous: reroll ? previous : [] }).map(t => t.id);
  mix.size = lib.size;
  renderView();
  if (reroll && mix.ids.length && mix.ids.every((id, i) => previous[i] === id) && previous.length === mix.ids.length) {
    toast('暂时没有其他合适的曲目，试试换个时长或选曲方式', 'info', 2400);
  }
}

function isPlayingMix() {
  return !!player.currentId && !!mix.ids?.length && mix.ids.length === player.order.length &&
    mix.ids.every((id, i) => player.order[i] === id);
}

function syncMixControls() {
  if (ui.view !== 'mix') return;
  const btn = $('[data-action="mix-play"]');
  if (!btn) return;
  const current = isPlayingMix();
  const label = current ? player.playing ? '暂停播放' : '继续播放' : '播放这组';
  btn.closest('.mix-desk').classList.toggle('is-current', current);
  if (btn.textContent.trim() !== label) btn.innerHTML = (current && player.playing ? I.pause : I.play) + ' ' + label;
}

function renderMixDesk(tracks) {
  const mode = MIX_MODES.find(m => m.id === mix.mode);
  const { total, estimated } = mixTiming(tracks);
  const timing = estimated ? '预计 ' + fmtTime(total) : fmtTime(total);
  const info = total > mix.minutes * 60 ? '最短一首已超出目标时长' :
    estimated ? '未知时长按每首 3 分 30 秒估算' : mode.hint;
  return `<div class="mix-desk" data-mood="${mode.id}">
    <div class="mix-modes" role="group" aria-label="选曲方式">
      ${MIX_MODES.map(m => `<button data-action="mix-mode" data-arg="${m.id}" aria-pressed="${m === mode}" title="${m.hint}">${m.title}</button>`).join('')}
    </div>
    <div class="mix-stage">
      <div class="mix-copy">
        <div class="mix-kicker">随心听 <span></span> 本地选曲</div>
        <h2>${mode.title}</h2>
        <p>${info}</p>
        <div class="mix-lengths" role="group" aria-label="目标时长">
          ${MIX_LENGTHS.map(n => `<button data-action="mix-length" data-arg="${n}" aria-pressed="${n === mix.minutes}">${n} 分</button>`).join('')}
        </div>
      </div>
      <div class="tape" aria-hidden="true">
        <div class="tape-label">
          <div class="tape-print"><b>A</b><span>${mode.title}</span><strong>C-${mix.minutes}</strong></div>
          <div class="tape-window"><i></i><span></span><i></i></div>
          <div class="tape-legend">NEKOMI <span>STEREO</span></div>
        </div>
        <div class="tape-edge"><i></i><i></i><i></i><i></i></div>
      </div>
    </div>
    ${tracks.length ? `<div class="track-actions section-head mix-actions">
      <button class="btn primary" data-action="mix-play">${I.play} 播放这组</button>
      <button class="btn" data-action="mix-reroll" title="重新选歌，当前的播放队列不会变化">${I.refresh} 换一组</button>
      <span class="mix-total" aria-live="polite">${tracks.length} 首 · ${timing}</span>
      <span class="sh-spacer"></span>
      <button class="icon-btn" data-action="queue-all" aria-label="加入队列" title="加入队列">${I.plus}</button>
      <button class="btn mix-save" data-action="mix-save" title="按当前顺序保存为歌单" aria-label="存为歌单">${I.list}<span>存为歌单</span></button>
    </div>` : `<div class="mix-empty">
      <h3>${mode.id === 'new' ? '曲库里的歌都听过了' : mode.id === 'liked' ? '还没有收藏的歌曲' : '还没有超过 30 天没听的歌'}</h3>
      <button class="btn" data-action="mix-mode" data-arg="roam">试试自由漫游</button>
    </div>`}
  </div>`;
}

function currentTracks(groups) {
  const q = ui.query.trim();
  let list;
  switch (ui.view) {
    case 'bookmarks': return desk.tracks();
    case 'mix':
      list = listeningTracks();
      break;
    case 'albums':
    case 'artists':
    case 'folders':
      list = ui.viewArg ? (groups ?? viewGroups()).find(group => group.key === ui.viewArg)?.tracks || [] : [];
      break;
    case 'playlist':
      list = lib.playlistTracks(ui.viewArg);
      break;
    case 'liked':
      list = lib.liked();
      break;
    case 'recent':
      list = lib.recent(100);
      break;
    case 'most':
      list = lib.mostPlayed(100);
      break;
    default:
      list = lib.all();
  }
  const filter = libraryFilter();
  if (filter) {
    const now = Date.now();
    list = list.filter(t => filter.test(t, now));
  }
  if (q) {
    /* 搜索 = 命中 + 按相关度排。曲名 > 歌手 > 专辑 的优先级在 library.js 的
       SCORE 里定，这里只负责把分数高的排前面。
       同分的保持曲库原顺序：Array#sort 是稳定的，不用额外记序号。 */
    const hits = [];
    const matchesTag = musicTagMatcher(q);
    for (const t of list) {
      const s = trackMatchScore(t, q, lib, matchesTag);
      if (s >= 0) hits.push({ t, s });
    }
    hits.sort((a, b) => b.s - a.s);
    list = hits.map((h) => h.t);
  }
  return list;
}

/* ══════════════════ 渲染：主区域 ══════════════════ */

function renderAll() {
  desk.invalidate();
  renderNav();
  renderView();
  renderQueue();
}

function renderView() {
  simpleMode.syncLayout();
  const groups = viewGroups();
  const custom = ui.view === 'bookmarks' || (['desk', 'atlas'].includes(ui.view) && !q1());
  const tracks = custom ? [] : currentTracks(groups);
  renderMain(groups, tracks);
  updateHeader(groups, tracks);
}

function updateHeader(groups, tracks) {
  const t = $('#viewTitle'), s = $('#viewSub');
  const n = lib.size;
  const q = ui.query.trim();
  const durationLabel = () => q ? '' : fmtLongTime(tracks.reduce((total, track) => total + (track.duration || 0), 0));

  let title = '全部音乐', sub = '';
  switch (ui.view) {
    case 'desk': title = '唱片台'; sub = n ? `本地曲库 · ${n} 首` : '本地曲库'; break;
    case 'atlas': title = '音乐星图'; sub = n ? '点选星球，探索相关歌曲' : '本地曲库'; break;
    case 'bookmarks': title = '声音书签'; sub = desk.summary(); break;
    case 'mix': { title = '随心听'; sub = '按时长为你选歌'; break; }
    case 'albums': {
      if (ui.viewArg) {
        const a = groups.find((x) => x.key === ui.viewArg);
        title = '专辑';
        sub = a ? a.name : '';
      } else { title = '专辑'; sub = `${groups.length} 张 · ${n} 首`; }
      break;
    }
    case 'artists': {
      if (ui.viewArg) {
        const a = groups.find((x) => x.key === ui.viewArg);
        title = a ? a.name : '艺人';
        sub = a ? `${a.tracks.length} 首 · ${a.albumCount} 张专辑` : '';
      } else { title = '艺人'; sub = `${groups.length} 位 · ${n} 首`; }
      break;
    }
    case 'folders': {
      if (ui.viewArg) {
        const x = groups.find((y) => y.key === ui.viewArg);
        title = x ? x.name : '文件夹';
        sub = x ? `${x.tracks.length} 首` : '';
      } else { title = '文件夹'; sub = `${groups.length} 个位置 · ${lib.folders.length} 个已添加目录`; }
      break;
    }
    case 'playlist': {
      const p = lib.playlists.find((x) => x.id === ui.viewArg);
      title = p ? p.name : '播放组';
      sub = p ? `${p.rules ? '智能歌单 · ' : ''}${tracks.length} 首 · ${durationLabel()}` : '';
      break;
    }
    case 'liked': { title = '我喜欢的'; sub = `${tracks.length} 首 · ${durationLabel()}`; break; }
    case 'recent': { title = '最近播放'; sub = tracks.length + ' 首' + (ui.sortKey === 'lastPlayed' ? ' · 最后播的在前' : ''); break; }
    case 'most': { title = '最多播放'; sub = tracks.length + ' 首' + (ui.sortKey === 'plays' ? ' · 播得最多的在前' : ''); break; }
    default: { title = '全部音乐'; sub = n ? `${n} 首 · ${durationLabel()}` : '本地曲库'; }
  }
  const grid = groups && !ui.viewArg;
  const filter = libraryFilter();
  if (filter) sub = `${filter.name} · ${tracks.length} 首`;
  if (q && ui.view !== 'bookmarks') {
    const count = grid ? groups.length + ({ albums: ' 张专辑', artists: ' 位艺人', folders: ' 个文件夹' })[ui.view]
      : tracks.length + ' 首 · 按曲名 › 歌手 › 专辑排';
    sub = `搜索「${q}」· ${count}`;
  }
  const scope = grid ? { albums: '专辑', artists: '艺人', folders: '文件夹' }[ui.view] : '';
  const input = $('#searchInput');
  input.placeholder = ui.view === 'atlas' ? '搜索旅程起点' : ui.view === 'bookmarks' ? '搜索书签' : scope ? '搜索' + scope
    : (ui.view === 'library' && !filter) || ui.view === 'desk' ? '搜索曲库' : '搜索当前列表';
  input.setAttribute('aria-label', input.placeholder + (ui.view === 'bookmarks' ? '、歌曲或歌词' : '，支持歌曲、艺人、专辑或标签') + '（Ctrl+F）');
  t.textContent = title;
  t.title = title;
  s.textContent = sub;
  s.title = sub;
  simpleMode.update(title, sub, tracks.length, filter);
}

/**
 * 统一的「当前列表排序」入口。
 * 播放次数 / 最后播放时间都来自统计表，两把尺子从这里递给 sortTracks，
 * 别处只管喊一声，不用每人自己拼一遍访问器。
 *
 * 搜索时例外：这一屏的排序就是相关度（曲名 > 歌手 > 专辑），是 currentTracks()
 * 已经排好的结果，用户的排序键这时候让位 —— 再排一次就把它排掉了，等于没做。
 */
function orderedPlaylist() {
  if (ui.view !== 'playlist') return null;
  return lib.playlists.find((p) => p.id === ui.viewArg && (p.keepOrder || p.rules)) || null;
}

function unknownArtistLast(list) {
  const known = [], tail = [];
  for (const t of list) (isUnknownArtist(lib.displayArtist(t)) ? tail : known).push(t);
  return known.concat(tail);
}

function sortCurrent(list) {
  if (q1()) return list;
  if (ui.view === 'mix') return list;
  if (ui.view === 'albums' && ui.viewArg && !ui.sortTouched.albums) return list;
  if (orderedPlaylist() && !ui.sortTouched['playlist:' + ui.viewArg]) return list;
  const sorted = sortTracks(list, ui.sortKey, ui.sortDir,
    (t) => lib.playCount(t.id),
    (t) => lib.lastPlayedAt(t.id));
  /* 最近播放按时间排。其余列表把未知艺人放到最后：它们还在，
     只是数量多，按歌名或播放次数排时不会整片顶到前面。 */
  if (ui.sortKey === 'lastPlayed') return sorted;
  return unknownArtistLast(sorted);
}

let stopAlbumArtwork = null;
function renderMain(groups = viewGroups(), tracks = currentTracks(groups)) {
  if (stopAlbumArtwork) { stopAlbumArtwork(); stopAlbumArtwork = null; }
  desk.disconnect();
  atlas.disconnect();
  trackThumbs.clear();
  vlUnmount(VL.tracks);
  const view = $('#view');
  if (desk.render()) return;
  if (atlas.render(tracks)) return;

  // 空曲库
  if (!lib.size) {
    view.innerHTML = renderEmptyLibrary();
    return;
  }

  // 网格视图（专辑 / 艺人 / 文件夹列表）
  if (groups && !ui.viewArg && q1() && !groups.length) {
    view.innerHTML = shell(noTrackResults());
    return;
  }
  if (ui.view === 'albums' && !ui.viewArg) {
    view.innerHTML = renderAlbumGrid(groups);
    stopAlbumArtwork = observeAlbumArtwork(view, groups, artwork);
    return;
  }
  if (ui.view === 'artists' && !ui.viewArg) { view.innerHTML = renderArtistGrid(groups); return; }
  if (ui.view === 'folders' && !ui.viewArg) {
    view.innerHTML = renderFolderGrid(groups);
    trackThumbs.watch(view);
    return;
  }

  const mixDesk = ui.view === 'mix' && !q1() ? renderMixDesk(tracks) : '';
  if (mixDesk && !tracks.length) {
    view.innerHTML = shell(mixDesk);
    return;
  }

  if (!tracks.length) {
    const smart = ui.view === 'playlist' && lib.playlists.some(p => p.id === ui.viewArg && p.rules);
    view.innerHTML = shell(
      q1() || libraryFilter() ? noTrackResults() : `<div class="empty">
        <div class="e-ico">${I.note}</div>
        <h3>这里还是空的</h3>
        <p>${smart ? '当前没有符合规则的曲目。' : ui.view === 'liked' ? '在歌曲上点小心心，收藏会出现在这里。' : (ui.view === 'recent' ? '播放一些歌曲后，这里会记录你的足迹。' : '把歌曲加入这个列表，或者添加更多音乐目录。')}</p>
        <div class="e-actions">
          <button class="btn" data-action="goto" data-arg="library">浏览全部音乐</button>
          ${smart ? `<button class="btn" data-action="edit-smart-playlist" data-arg="${esc(ui.viewArg)}">编辑规则</button>` : '<button class="btn" data-action="add-folder">添加音乐目录</button>'}
        </div>
      </div>`
    );
    return;
  }

  const sorted = sortCurrent(tracks);
  const density = ui.density === 'compact' && !document.body.classList.contains('simple-split') ? 'compact' : 'list';
  // 这两个视图各自多一列：最多播放给「次数」，最近播放给「最后播放」
  const album = ui.view === 'albums' && ui.viewArg ? groups.find(group => group.key === ui.viewArg) : null;
  const showPlays = (ui.view === 'most' || !!album) && density === 'list';
  const showLast = ui.view === 'recent' && density === 'list';
  const playlist = orderedPlaylist();
  const keepOrder = (playlist && !ui.sortTouched['playlist:' + ui.viewArg]) || (album && !ui.sortTouched.albums);
  const shownSort = keepOrder ? 'queueOrder' : ui.sortKey;
  const defaultOrderLabel = album ? '按专辑碟号和曲序' : playlist?.rules ? '按歌单规则排序' : '按歌单原始顺序';
  const sortButton = (key, label, column = '') => {
    if (ui.view === 'mix' || q1()) return `<span class="${column}" data-arg="${key}">${label}</span>`;
    const active = shownSort === key;
    const direction = key === 'queueOrder' ? '' : ui.sortDir;
    const state = active ? (direction === 'desc' ? '降序' : direction ? '升序' : '当前排序') : '未排序';
    return `<button data-action="sort" data-arg="${key}" class="${column}${active ? ' sorted' : ''}" data-direction="${active ? direction : ''}" aria-label="${label === '#' ? defaultOrderLabel : label}，${state}"${label === '#' ? ` title="${defaultOrderLabel}"` : ''}>${label}</button>`;
  };

  const head = `
    <div class="tl-head">
      ${playlist || album ? sortButton('queueOrder', '#', 'c-num') : '<span class="c-num">#</span>'}
      ${sortButton('title', '标题')}
      ${density === 'compact' ? '' : sortButton('artist', '艺人') + (album ? '' : sortButton('album', '专辑'))}
      ${showPlays ? sortButton('plays', '次数', 'c-plays') : ''}
      ${showLast ? sortButton('lastPlayed', '最后播放', 'c-last') : ''}
      ${sortButton('duration', '时长', 'c-time')}
      <span></span>
    </div>`;

  const filter = libraryFilter();
  const buttons = `
    <div class="section-head track-actions">
      <button class="btn primary" data-action="play-all">
        ${I.play} 播放全部
      </button>
      <button class="btn" data-action="shuffle-all" title="随机播放" aria-label="随机播放">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M4 20L21 3"/><path d="M21 16v5h-5"/><path d="M15 15l6 6"/><path d="M4 4l5 5"/></svg>
        <span>随机播放</span>
      </button>
      <button class="btn" data-action="queue-all" title="加入队列" aria-label="加入队列">${I.plus}<span>加入队列</span></button>
      <span class="sh-spacer"></span>
      ${ui.view === 'library' ? `<button class="icon-btn library-filter" data-action="library-filter" aria-label="筛选歌曲" aria-haspopup="true" title="${filter ? '筛选：' + filter.name : '筛选歌曲'}" data-active="${!!filter}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 6h18M6 12h12M10 18h4"/></svg><span>${filter?.name || '筛选'}</span>
      </button>` : ''}
      <button class="icon-btn" data-action="locate-track" title="在列表中定位当前歌曲 (Ctrl+J)" aria-label="定位当前歌曲" ${player.currentId ? '' : 'disabled'}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2" fill="currentColor"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>
      </button>
      <!-- v2.3.0：原来是「明细 / 紧凑」两颗并排按钮（靠 .on 提示当前态），
           现在合成一颗：图标显示的是**点完会变成的那个**，
           title 也跟着说「切到XX」，不用两颗都摆在那儿占位。 -->
      <button class="icon-btn" data-action="density-toggle"
        title="${density === 'compact' ? '切到明细视图' : '切到紧凑视图'}"
        aria-label="${density === 'compact' ? '切到明细视图' : '切到紧凑视图'}"
      >${density === 'compact' ? I.list : I.grid}</button>
    </div>`;
  const actions = mixDesk || (album ? renderAlbumDetails(album, buttons) : buttons);
  function observeDetail() {
    if (album && !isUnknownAlbum(album.name)) stopAlbumArtwork = observeAlbumArtwork(view, [album], artwork);
  }

  // 这两个视图的网格多一列，模板不一样（css 里各有一份列宽）
  const tlClass = 'tracklist tl-' + density +
    (album ? ' tl-album' : showPlays ? ' tl-most' : '') + (showLast ? ' tl-recent' : '');

  // 行数一多就别整表画了：只画看得见的那一截（见「长列表窗口化」）。
  // 整表高度由空壳撑着，滚动条手感和原来一样，但 DOM 只有十几行。
  if (sorted.length > VL_MIN) {
    view.innerHTML = shell(actions +
      `<div class="${tlClass}">${head}` +
      `<div class="vl-viewport" id="vlTracks"><div class="vl-win"></div></div>` +
      `</div>` + dropHint());
    vlMount(VL.tracks, $('#vlTracks'), sorted, (i) => trackRow(sorted[i], i, density));
    observeDetail();
    syncMixControls();
    return;
  }

  const rows = sorted.map((t, i) => trackRow(t, i, density)).join('');

  view.innerHTML = shell(actions +
    `<div class="${tlClass}">${head}${rows}</div>` +
    dropHint());
  trackThumbs.watch(view);
  observeDetail();
  syncMixControls();
}

function noTrackResults() {
  return `<div class="empty">
    <div class="e-ico">${I.window}</div>
    <h3>没有匹配的结果</h3>
    <p>${libraryFilter() ? '当前筛选为「' + libraryFilter().name + '」。' : '试试其他关键词，或者清空搜索框。'}</p>
    <div class="e-actions">
      ${q1() ? '<button class="btn" data-action="clear-search">清空搜索</button>' : ''}
      ${libraryFilter() ? '<button class="btn" data-action="library-filter-clear">清除筛选</button>' : ''}
    </div>
  </div>`;
}

function q1() { return !!ui.query.trim(); }

/**
 * 封面值 → 能直接塞进 img.src 的东西。
 *
 * 自定义封面以前存的是 base64（几张就把 localStorage 撑爆，写失败还静默回滚），
 * 现在存的是 **cache 目录里的绝对路径** —— 路径不能直接当 src，
 * 得先过一遍 artUrl() 换成本机能读的 URL。
 * 老数据（data: 开头）和新产生的 blob: / http: 原样放行。
 */
function coverSrc(v) {
  if (!v) return '';
  if (/^(data|blob|https?):/i.test(v)) return v;
  return window.anp && window.anp.artUrl ? window.anp.artUrl(v) : '';
}

/** 某首歌现在该显示哪张图：
 *  自定义封面 > 内嵌封面 > 下载回来的封面 > ''（由调用方画占位块） */
const artwork = createArtworkResolver(lib, () => window.anp, fetchedCoverUrl);
function artOf(id) { return artwork.peek(lib.get(id)); }
const trackThumbs = createThumbnailObserver(lib, artwork);
const desk = createDeskControls({
  lib, player, ui, artwork, trackThumbs, renderView, playTracks, gotoView, toggleLyrics, toast, openMenu, setViewQuery,
  tokens: { I, esc, fmtTime, segmentLabel, trackSleeve, colorOf, avatarText, artOf }
});
const quickFind = createQuickFind({ lib, player, artwork, desk, gotoView, queueNextTrack, closeMenu,
  tokens: { I, esc, fmtTime, trackSleeve } });
const atlas = createAtlas({
  lib, player, ui, artwork, trackThumbs, gotoView, setViewQuery, playTracks, renderQueue, trackMenu, queueNextTrack,
  askText, openMenu, uniquePlaylistName, toast, tokens: { I, esc, fmtTime, trackSleeve }
});
const immersive = createImmersive({
  lib, player, ui, artwork, centerLyric, lyricBrowsing,
  currentCover: id => nowCoverTrackId === id ? ui.currentCoverUrl : '',
  tokens: { I, esc, fmtTime, trackSleeve, colorOf, avatarText }
});

// A real album always has the same sleeve, including when the file has no artwork.
function trackSleeve(t) {
  const key = lib.displayAlbum(t);
  const tint = colorOf(isUnknownAlbum(key) ? lib.displayArtist(t) || t.title : key);
  return `<span class="track-sleeve" aria-hidden="true" style="--sleeve:${tint}" data-thumb="${esc(t.id)}"></span>`;
}

/**
 * 列表里「歌手 / 专辑」那一格的内容：名字做成可点按钮，点了跳详情页。
 *
 * 为什么只让**文字本身**当热区，而不是让整格可点：整格可点会盖住
 * 「点这一行 = 播放」——名字旁边还有一片空白，点空白想播放却被跳走
 * 是最烦人的那种。所以热区只给文字。
 *
 * 多个艺人（"A / B"）各拆一个按钮：拿整串去算 key 会跳到一个不存在的
 * 艺人页（lib.artists() 是按拆开后的名字分组的），播放条那边同一套做法。
 *
 * tabindex="-1"：一个列表动辄几百行、每行三四个链接，全进 Tab 序列
 * 键盘就没法用了。键盘的路子留给播放条上的链接和艺人 / 专辑页本身。
 */
function cellLinks(kind, t) {
  if (kind === 'album') {
    const album = lib.displayAlbum(t);
    return `<button class="cell-link" tabindex="-1" data-action="goto-album" data-arg="${esc(lib.albumKeyOf(t))}"
              title="查看专辑：${esc(album)}">${esc(album)}</button>`;
  }
  return splitArtists(lib.displayArtist(t)).map((name) =>
    `<button class="cell-link" tabindex="-1" data-action="goto-artist" data-arg="${esc(lib.artistKeyOf(name))}"
       title="查看艺人：${esc(name)}">${esc(name)}</button>`
  ).join('<span class="cell-sep">/</span>');
}

function trackRow(t, i, density) {
  const playing = player.currentId === t.id;
  const isPlay = playing && player.playing;
  const liked = lib.isLiked(t.id);
  const album = ui.view === 'albums' && !!ui.viewArg;
  // 最多播放 → 次数；最近播放 → 最后播放时间（紧凑密度不放，省地方）
  const plays = lib.playCount(t.id);
  const extra = density === 'compact' ? '' :
    ui.view === 'most' || album ? `<div class="c-plays">${plays ? plays + ' 次' : '—'}</div>` :
    ui.view === 'recent' ? `<div class="c-last">${fmtAgo(lib.lastPlayedAt(t.id))}</div>` : '';
  const artist = cellLinks('artist', t);
  const compact = density === 'compact';
  const cols = `<div class="track-name">
      ${compact || album ? '' : trackSleeve(t)}
      <div class="c-title">
        <div class="r-title" title="${esc(t.title)}">${esc(t.title)}</div>
        <div class="r-artist">${artist}</div>
      </div>
    </div>` + (compact ? '' : `<div class="c-artist-cell">${artist}</div>`)
      + (compact || album ? '' : `<div class="c-album">${cellLinks('album', t)}</div>`);

  return `
    <div class="row ${playing ? 'playing' : ''}" data-id="${t.id}" data-index="${i}" draggable="true">
      <div class="c-num">
        <span class="num">${album && t.trackNo > 0 ? Number(t.trackNo) : i + 1}</span>
        <span class="play-hint">${I.play}</span>
        <span class="bars ${isPlay ? '' : 'paused'}"><i></i><i></i><i></i></span>
      </div>
      ${cols}
      ${extra}
      <div class="c-time">${t.duration ? fmtTime(t.duration) : '—'}</div>
      <div class="c-acts">
        <button class="mini ${liked ? 'on' : ''}" data-act="like" data-id="${t.id}" title="${liked ? '取消喜欢' : '喜欢'}">
          ${liked ? I.heartFill : I.heart}
        </button>
        <button class="mini" data-act="menu" data-id="${t.id}" title="更多">${I.more}</button>
      </div>
    </div>`;
}

/** 视图外壳：把内容包在 section 里，并在末尾补一个 24px 的底部留白 */
function shell(inner) {
  return `<div class="section">${inner}</div><div style="height:20px"></div>`;
}

function dropHint() {
  // 平时隐藏，只在拖拽期间浮出（见 css 里 body.dragging .drop-hint）
  return `<div class="drop-hint" data-drop="hint">松手即可加入曲库</div>`;
}

function renderEmptyLibrary() {
  const dir = app._suggestedDir || '';
  return `
  <div class="empty empty-library">
    <div class="sleeve-art" aria-hidden="true"><span class="record-disc"></span><span class="sleeve-front">${I.music}</span></div>
    <h3>把喜欢的音乐带进来</h3>
    <p>拖入音频文件或文件夹，自动整理专辑和艺人。</p>
    <div class="e-actions">
      <button class="btn primary" data-action="add-folder">${I.dir} 添加音乐目录</button>
      ${dir ? `<button class="btn" data-action="add-folder-arg" data-arg="${esc(dir)}">用「下载」目录试试</button>` : ''}
      <button class="btn" data-action="pick-files">选择音频文件</button>
    </div>
  </div>`;
}

function renderAlbumDetails(album, buttons) {
  const fixed = isUnknownAlbum(album.name);
  const url = fixed ? UNKNOWN_ALBUM_ART : artOf(album.cover);
  const tone = colorOf(album.name);
  return `<div class="album-detail" style="--album-color:${tone}">
    <div class="album-case">
      <span class="record-disc" aria-hidden="true"></span>
      <div class="album-jacket" ${fixed ? '' : `data-album-art="${esc(album.key)}"`}>
        ${url ? `<img src="${esc(url)}" alt="">` : `<span data-cover-need="${esc(album.cover)}">${esc(avatarText(album.name))}</span>`}
      </div>
    </div>
    <div class="album-copy">
      <h2 title="${esc(album.name)}">${esc(album.name)}</h2>
      <div class="album-byline">
        <span title="${esc(album.artist)}">${esc(album.artist)}</span>
        ${album.year ? `<span>${esc(album.year)}</span>` : ''}
        <span>${album.tracks.length} 首</span>
        <span>${fmtLongTime(album.duration)}</span>
      </div>
      ${buttons}
    </div>
  </div>`;
}

function renderAlbumGrid(albums) {
  if (!albums.length) return shell(emptyBox('还没有识别出专辑', '曲目缺少专辑标签时会归到「未知专辑」。'));
  return shell(`<div class="grid">` + albums.map((a) => {
    const fixed=isUnknownAlbum(a.name);
    const url = fixed ? UNKNOWN_ALBUM_ART : artOf(a.cover);
    return `
      <div class="card" data-act="open-album" data-arg="${esc(a.key)}">
        <div class="card-art"${fixed ? '' : ` data-album-art="${esc(a.key)}"`}>
          ${url ? `<img src="${esc(url)}" alt="" loading="lazy"${fixed ? ' data-fixed-art="album"' : ` data-cover="${esc(a.cover)}"`}>`
                : `<div class="ph" style="background:${colorOf(a.name)}" data-cover-need="${esc(a.cover)}">${esc(avatarText(a.name))}</div>`}
          <button class="card-play" data-action="play-group" data-arg="${esc(a.key)}" title="播放专辑" aria-label="播放专辑 ${esc(a.name)}">${I.play}</button>
        </div>
        <button class="card-name" title="${esc(a.name)}">${esc(a.name)}</button>
        <div class="card-sub">${esc(a.artist)} · ${a.tracks.length} 首</div>
      </div>`;
  }).join('') + `</div>` + dropHint());
}

/* ══════════════ 艺人头像（v2.3.0）══════════════

   艺人卡片以前借用「这个歌手第一首歌的封面」，那是**专辑封面** ——
   方形的、还可能是合辑或另一张碟的图。改成歌手自己的头像。

   ── 为什么是「进页面时才取」而不是渲染时就发请求 ──
     艺人页可能有几百位歌手。渲染时并行发几百个请求 =
     一次网络风暴，而且慢的那个会把整页的观感拖垮。
     改成：先画字母占位块（立刻能看），再**逐个**异步补。
     首屏不等网络。

   ── 为什么按名字做键、不按 trackId ──
     头像是**艺人级**的数据。同一歌手 200 首歌只该有一张头像，
     而且他在库里换不换歌都不影响。放在 artists.json 里按名字存（见 metadata-net.js）。

   ── 为什么要防「同一次渲染里对同一个名字发两次」──
     DOMContentLoaded 之后 renderArtistGrid 可能被重画好几次
     （补全单曲封面会触发 renderMain）。没有 in-flight 闸门的话，
     每次重画都把没取到的名字重发一遍，永远追不上。 */
const artistAvatars = new Map();   // name → { url } | { loading:true } | { fail:true }
const AVATAR_CONCURRENCY = 4;      // 同时在飞的上限，别把网络打满

function avatarKey(name) {
  return String(name || '').trim();
}

/** 已有的头像 URL；没有就空串（调用方画字母块） */
function artAvatarOf(name) {
  if(isUnknownArtist(name))return UNKNOWN_ARTIST_ART;
  const e = artistAvatars.get(avatarKey(name));
  return e && e.url ? e.url : '';
}

/** 队列式限流：一次只放 AVATAR_CONCURRENCY 个在飞 */
let avatarInFlight = 0;
const avatarQueue = [];
function avatarPump() {
  while (avatarInFlight < AVATAR_CONCURRENCY && avatarQueue.length) {
    const name = avatarQueue.shift();
    const k = avatarKey(name);
    if (!k || isUnknownArtist(k) || artistAvatars.has(k)) continue;   // 排队的这些工夫里可能已经填上了
    artistAvatars.set(k, { loading: true });
    avatarInFlight++;
    window.anp.artistAvatar(k)
      .then((r) => {
        artistAvatars.set(k, r && r.ok && r.path ? { url: artUrlOf(r.path) } : { fail: true });
      })
      .catch(() => { artistAvatars.set(k, { fail: true }); })
      .then(() => { avatarInFlight--; avatarPump(); paintArtistAvatars(k); });
  }
}

/** 把队列里排队的名字都登记一遍（重复的会被 artistAvatars 挡掉） */
function requestArtistAvatars(names) {
  if (!lib.settings.autoMetaOnPlay) return;
  for (const n of names || []) {
    const k = avatarKey(n);
    if (!k || artistAvatars.has(k)) continue;
    avatarQueue.push(k);
  }
  avatarPump();
}

/** 只重绘那一张卡 —— 整页重画会把滚动位置和 hover 状态全弄丢 */
function paintArtistAvatars(name) {
  const k = avatarKey(name);
  for (const el of $$('[data-artist-name]')) {
    if (avatarKey(el.getAttribute('data-artist-name')) !== k) continue;
    const url = artAvatarOf(k);
    const art = el.matches('.card-art') ? el : el.querySelector('.card-art');
    if (!art) continue;
    if (url) {
      art.innerHTML = `<img src="${esc(url)}" alt="" loading="lazy" data-artist-face="${esc(k)}">`;
    }
    // 取不到就**什么都不动**：保留原来的字母占位块。
    // 换成「空 div」会让卡片高度塌掉一行，比没图更难看。
  }
}

function artUrlOf(p) {
  return window.anp && window.anp.artUrl ? window.anp.artUrl(p) : '';
}

/* 艺人卡片：圆形的，**不放**那枚悬停播放键。
   它原来是跟着专辑卡一起抄过来的，但圆头像上压一个方形角落的圆按钮，
   怎么看都像头像缺了一块 —— 而且点整张卡片本来就进艺人页，这枚按钮
   并不提供额外的路。专辑卡是方的，那枚按钮留着还好看。 */
function renderArtistGrid(artists) {
  if (!artists.length) return shell(emptyBox('还没有艺人信息', '给文件加上歌手标签，或把文件名写成「歌手 - 歌名」。'));
  /* 先登记要哪几张头像，再画 —— 画的过程中就把能取到的填上，
     取不到的留字母块，等 promise 回来再单卡重绘。 */
  requestArtistAvatars(artists.map((a) => a.name));
  return shell(`<div class="grid">` + artists.map((a) => {
    const url = artAvatarOf(a.name);
    return `
      <div class="card round" data-act="open-artist" data-arg="${esc(a.key)}">
        <div class="card-art" data-artist-name="${esc(a.name)}">
          ${url ? `<img src="${esc(url)}" alt="" loading="lazy" data-artist-face="${esc(a.name)}">`
                : `<div class="ph" style="background:${colorOf(a.name)}">${esc(avatarText(a.name))}</div>`}
        </div>
        <button class="card-name" title="${esc(a.name)}">${esc(a.name)}</button>
        <div class="card-sub">${a.tracks.length} 首 · ${a.albumCount} 张专辑</div>
      </div>`;
  }).join('') + `</div>` + dropHint());
}

function folderArtwork(group) {
  const covers = [], seen = new Set();
  for (const track of group.tracks) {
    const key = lib.albumKeyOf(track);
    if (seen.has(key)) continue;
    seen.add(key);
    covers.push(trackSleeve(track));
    if (covers.length === 3) break;
  }
  return `<div class="folder-stack" aria-hidden="true" style="--folder-color:${colorOf(group.name)}">
    <div class="folder-sleeves">${covers.join('')}</div>
    <div class="folder-front">${I.dir}</div>
  </div>`;
}

function renderFolderGrid(subs) {
  if (!subs.length && !lib.folders.length) {
    return shell(`<div class="empty">
      <div class="e-ico">${I.dir}</div>
      <h3>还没有添加目录</h3>
      <p>添加音乐所在文件夹后，这里会按目录分组显示。</p>
      <div class="e-actions"><button class="btn primary" data-action="add-folder">添加音乐目录</button></div>
    </div>`);
  }
  return shell(`<div class="grid folder-grid">` + subs.map((s) => `
      <div class="card" data-act="open-folder" data-arg="${esc(s.key)}">
        <div class="card-art">
          ${folderArtwork(s)}
          <button class="card-play" data-action="play-group" data-arg="${esc(s.key)}" title="播放文件夹" aria-label="播放文件夹 ${esc(s.name)}">${I.play}</button>
        </div>
        <button class="card-name" title="${esc(s.name)}">${esc(s.name)}</button>
        <div class="card-sub" title="${esc(s.root)}">${s.tracks.length} 首 · ${s.isRoot ? '根目录' : esc(s.root.split(/[\\/]/).filter(Boolean).pop())}</div>
      </div>`).join('') + `</div>` + dropHint());
}

function emptyBox(title, desc) {
  return `<div class="empty">
    <div class="e-ico">${I.info}</div>
    <h3>${esc(title)}</h3>
    <p>${esc(desc)}</p>
  </div>`;
}

/* ══════════════════ 渲染：队列 ══════════════════ */

function renderQueue() {
  syncMixControls();
  const body = $('#qBody');
  const isHistory = ui.queueTab === 'history';
  const raw = isHistory ? player.history : player.order;
  const input = $('#qSearch');
  const query = input.value.trim();
  const matchesTag = query ? musicTagMatcher(query) : null;
  // Retain the actual queue/history index even when a search hides other rows.
  const list = [], indices = [];
  let total = 0;
  for (let i = 0; i < raw.length; i++) {
    const index = isHistory ? raw.length - 1 - i : i;
    const t = lib.get(raw[index]);
    if (!t) continue;
    total++;
    if (query && trackMatchScore(t, query, lib, matchesTag) < 0) continue;
    list.push(t.id);
    indices.push(index);
  }

  input.placeholder = isHistory ? '搜索历史' : '搜索队列';
  input.setAttribute('aria-label', input.placeholder);
  $('#qCount').textContent = query ? `${list.length}/${total}` : total ? `${total} 首` : '';
  $('#qCount').title = $('#qCount').textContent;
  $('#qTools').hidden = !total && !query;
  $('[data-action="queue-locate"]').disabled = !player.currentId || !player.order.length;
  const clear = $('[data-action="clear-queue"]');
  clear.disabled = !raw.length;
  clear.title = isHistory ? '清空本次播放历史' : '清空整个队列';
  clear.setAttribute('aria-label', clear.title);
  const saveQueue = $('[data-action="save-queue-playlist"]');
  saveQueue.hidden = isHistory;
  saveQueue.disabled = !total;
  saveQueue.title = query ? '将完整队列另存为歌单' : '队列另存为歌单';

  if (!list.length) {
    vlUnmount(VL.queue);
    if (query) {
      body.innerHTML = `<div class="q-no-match"><span>没有匹配的歌曲</span><button class="btn small" data-action="queue-search-clear">清空搜索</button></div>`;
      return;
    }
    body.innerHTML = `<div class="empty" style="min-height:180px;padding:30px 16px">
      <div class="e-ico" style="width:40px;height:40px;border-radius:11px">${isHistory ? I.clock : I.list}</div>
      <h3 style="font-size:12.5px">${isHistory ? '还没有播放记录' : '队列是空的'}</h3>
      <p style="font-size:11.5px">${isHistory ? '' : '在任何列表点播放，曲目会加到这里。'}</p>
    </div>`;
    return;
  }

  const rowOf = (i) => qRow(list[i], indices[i], isHistory, !query);

  // 「播放全部」能把几千首塞进队列，切一首重建一遍整表谁都受不了 —— 窗口化
  if (list.length > VL_MIN) {
    body.innerHTML = `<div class="vl-viewport" id="vlQueue"><div class="vl-win"></div></div>`;
    vlMount(VL.queue, $('#vlQueue'), list, rowOf);
    if (!isHistory && !query) vlScrollTo(VL.queue, list.indexOf(player.currentId));
    return;
  }

  vlUnmount(VL.queue);
  body.innerHTML = list.map((_, i) => rowOf(i)).join('');

  // 高亮当前
  const cur = body.querySelector('.q-item.playing');
  if (cur && ui.queueTab === 'queue' && !query) {
    const r = cur.getBoundingClientRect(), br = body.getBoundingClientRect();
    if (r.top < br.top || r.bottom > br.bottom) {
      cur.scrollIntoView({ block: 'nearest' });
    }
  }
}

/** 队列里的一行。抽出来是为了给窗口化复用：主列表和队列共用一套补画逻辑 */
function qRow(id, i, isHistory, canDrag) {
  const t = lib.get(id);
  if (!t) return '';
  const playing = player.currentId === id && (!isHistory || i === player.history.length - 1);
  const num = i + 1;
  const draggable = !isHistory && canDrag;
  const canMove = !isHistory && player.cursor >= 0 && !playing && (player.shuffle || i !== player.cursor + 1);
  return `
      <div class="q-item ${playing ? 'playing' : ''}" data-qid="${esc(id)}" data-qindex="${i}" draggable="${draggable}">
        <div class="qi-num" title="${draggable ? '拖动调整顺序' : num}">${num}</div>
        <button class="qi-meta" title="${isHistory ? '重新播放' : '播放'}：${esc(t.title)}">
          <span class="qi-title">${esc(t.title)}</span>
          <span class="qi-artist">${esc(lib.displayArtist(t))}</span>
        </button>
        <div class="qi-actions">
          <span class="qi-duration">${t.duration ? fmtTime(t.duration) : ''}</span>
          ${canMove ? `<button class="qi-next" data-action="queue-next" data-arg="${esc(id)}" title="移到当前歌曲之后" aria-label="下一首播放 ${esc(t.title)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16M4 11h8M4 17h6M16 11l6 4-6 4z"/></svg>
          </button>` : ''}
          <button class="qi-remove" data-act="q-remove" data-id="${esc(id)}" title="${isHistory ? '从历史移除' : '移出队列'}">
            ${I.trash}
          </button>
        </div>
      </div>`;
}

/* ══════════════════ 渲染：播放条 ══════════════════ */

/**
 * 播放条第二行（艺人 · 专辑）的 HTML —— 两个名字都是能点的：
 * 点艺人跳艺人页、点专辑跳专辑页。
 * 多个艺人（"A / B"）会拆成两个独立链接，各自跳各自的。
 * 用的 key 是 lib.artistKeyOf / lib.albumKeyOf，和详情页同一套算法，
 * 否则点进去会是一个空列表。
 */
/** 一枚可点的名字：可见文本 + 一份**隐形的加粗副本**。
 *  副本的作用是把「加粗后」的宽度先占住 —— 悬停加粗时后面的「· 专辑」
 *  不会左右跳一下（幅度只有一两像素，但盯着播放条看就是会察觉）。
 *  两个 span 叠在同一个网格格里，格子宽度取较宽的那份。
 *  tabindex 不给 -1：这里只有两三个链接，是键盘用户唯一的入口，
 *  和列表里那几百个 .cell-link 不是一回事。 */
function npLink(label, action, arg, tip) {
  return `<button class="np-link" data-action="${action}" data-arg="${esc(arg)}" title="${esc(tip)}">`
    + `<span class="np-t">${esc(label)}</span>`
    + `<span class="np-g" aria-hidden="true">${esc(label)}</span>`
    + `</button>`;
}

function npMetaLinks(t) {
  const parts = splitArtists(lib.displayArtist(t)).map((name) =>
    npLink(name, 'goto-artist', lib.artistKeyOf(name), `查看艺人：${name}`));
  const album = lib.displayAlbum(t);
  if (album) parts.push(npLink(album, 'goto-album', lib.albumKeyOf(t), `查看专辑：${album}`));
  return parts.join('<span class="np-dot">·</span>');
}

/**
 * 列表里「正在播放」那一行的高亮。
 *
 * 平时是 renderMain/renderQueue 顺手画的；但有两处是**绕过正常换歌路径**
 * 直接改 player.currentId 的（恢复上次队列、清空队列），它们不会触发
 * renderMain —— 那些地方改完要自己叫一下，否则列表高亮和播放条会对不上。
 * 用 rAF 是因为调用点常常紧接着还要重绘一遍列表，等这一帧的 DOM 落定再改类。
 */
function locatePlayingTrack() {
  const id = player.currentId;
  if (!id || !lib.get(id)) return;
  const view = $('#view');
  const findRow = () => {
    if (VL.tracks.host) {
      const i = VL.tracks.items.findIndex(t => t.id === id);
      if (i === -1) return null;
      const offset = VL.tracks.host.getBoundingClientRect().top - view.getBoundingClientRect().top + view.scrollTop;
      view.scrollTop = Math.max(0, offset + (i + .5) * VL.tracks.rowH - view.clientHeight / 2);
      vlPaint(VL.tracks);
    }
    return $(`.row[data-id="${CSS.escape(id)}"]`, view);
  };
  if ($('#lyrics').classList.contains('open')) toggleLyrics(false);
  if ($('#settings').classList.contains('open')) toggleSettings(false);
  let row = findRow();
  if (!row) {
    if (ui.view === 'library') {
      ui.libraryFilter = 'all';
      setViewQuery('');
    } else gotoView('library');
    row = findRow();
  }
  if (!row) return;
  row.scrollIntoView({ block: 'center' });
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    row.animate([{ boxShadow: 'inset 0 0 0 2px var(--accent)' }, { boxShadow: 'inset 0 0 0 2px transparent' }], { duration: 1100 });
  }
}

function markPlayingRow(id) {
  requestAnimationFrame(() => {
    for (const row of $$('#view .row')) {
      row.classList.toggle('playing', row.getAttribute('data-id') === id);
    }
  });
}

function showCurrentTime(time, duration) {
  const button = $('#tCur');
  const remaining = lib.settings.showRemainingTime === true;
  const label = remaining && Number.isFinite(duration) && duration > 0
    ? '−' + fmtTime(Math.ceil(Math.max(0, duration - time)))
    : fmtTime(time);
  if (button.textContent !== label) button.textContent = label;
}

function syncTimePreference() {
  const button = $('#tCur');
  const remaining = lib.settings.showRemainingTime === true;
  button.setAttribute('aria-pressed', String(remaining));
  button.title = remaining ? '点击显示已播放时间' : '点击显示剩余时间';
}

function syncPlayerUI() {
  simpleMode.syncTrack();
  const t = lib.get(player.currentId);
  const locate = $('[data-action="locate-track"]');
  if (locate) locate.disabled = !t;
  const playing = player.playing;
  document.body.classList.toggle('is-playing', !!playing);

  // 标题
  const npT = $('#npTitle'), npA = $('#npArtist'), fav = $('#npFav');
  const lyricTitle = $('#lyTitle');
  const lyricArtist = $('#lyArtist');
  lyricTitle.textContent = t?.title || t?.fileName || '歌词';
  lyricTitle.title = lyricTitle.textContent;
  lyricArtist.textContent = t?.artist || '';
  lyricArtist.hidden = !lyricArtist.textContent;
  if ($('#lyrics').classList.contains('open')) {
    immersive.sync();
    immersive.trackInfo();
  }
  if (t) {
    npT.textContent = t.title || t.fileName;
    npT.title = npT.textContent;
    npT.classList.remove('idle');
    npA.innerHTML = npMetaLinks(t);
    npA.classList.remove('idle');
    fav.style.display = '';
    const liked = lib.isLiked(t.id);
    fav.classList.toggle('on', liked);
    fav.innerHTML = liked ? I.heartFill : I.heart;
    document.title = (playing ? '▶ ' : '') + t.title + ' · NekomiMusicPlayer';
  } else {
    npT.textContent = '未在播放';
    npT.removeAttribute('title');
    npT.classList.add('idle');
    npA.textContent = lib.size ? '从「全部音乐」里挑一首开始' : '先添加一个音乐文件夹';
    npA.classList.add('idle');
    fav.style.display = 'none';
    document.title = 'NekomiMusicPlayer';
  }

  // 封面
  renderNowCover(t);

  // 进度
  // 注意：这里不能无条件归零。syncPlayerUI 会被「喜欢 / 随机 / 循环」等
  // 一堆与播放位置无关的操作触发，如果每次都写 0，用户 seek 完之后随手点个
  // 喜欢，进度条就会弹回开头（音频其实在正确位置），看起来像跳转失败。
  // 规则：换歌 / 换到无曲目 → 归零；同一首歌 → 按 audio 的实际位置回填。
  const audio = player.audio;
  const sameTrack = t && ui.syncedTrackId === t.id;
  const dur = (audio && isFinite(audio.duration) && audio.duration > 0) ? audio.duration : 0;
  const displayDuration = t ? dur || t.duration || 0 : 0;
  const cur = (audio && isFinite(audio.currentTime)) ? audio.currentTime : 0;
  // 拖动中不要抢滑块：用户手指还在屏幕上手动定位，此时任何 syncPlayerUI
  // 触发点（duration/timeupdate/stop/点赞/随机/循环/点队列…）都不该把 knob
  // 按 audio 当前位置抢回去，否则滑块会在拖动中途跳走。
  // 与 player.on('time') 的守卫同源（同一个 #seekSlider.dragging 标记）。
  // 注意：只跳过「写滑块/时间文字」这一步，syncedTrackId 与 #tDur 仍照常更新，
  // 否则停止播放 / 换歌的状态会被整个吞掉。
  const dragging = $('#seekSlider').classList.contains('dragging');
  if (dragging) {
    // 拖动中：滑块与 #tCur 由 setupSlider 的 onChange 独占控制，这里一律不动。
  } else if (sameTrack && dur) {
    // 同一首歌：保留/回填真实进度
    const r = Math.max(0, Math.min(1, cur / dur));
    setSliderRatio('#seekSlider', '#seekFill', '#seekKnob', r);
    showCurrentTime(cur, displayDuration);
  } else if (sameTrack && !dur) {
    // 同一首歌但时长未知（还在加载）：只更新时间文字，不动滑块填充，
    // 免得把拖动/已 seek 的位置抹掉。
    showCurrentTime(cur, displayDuration);
  } else {
    // 换歌 / 无曲目：从零开始（但拖动中也要让位给用户，上面的 dragging 分支已拦下）
    setSliderRatio('#seekSlider', '#seekFill', '#seekKnob', 0);
    showCurrentTime(0, displayDuration);
  }
  ui.syncedTrackId = t ? t.id : null;
  $('#tDur').textContent = fmtTime(displayDuration);
  syncTimePreference();

  // 模式按钮
  $('[data-action="toggle-shuffle"]').classList.toggle('on', player.shuffle);
  const ri = $('#repeatIco');
  const repBtn = $('[data-action="cycle-repeat"]');
  repBtn.classList.toggle('on', player.repeat !== Repeat.OFF);
  if (player.repeat === Repeat.ONE) {
    ri.innerHTML = '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><text x="12" y="15.6" font-size="8" font-weight="700" text-anchor="middle" fill="currentColor" stroke="none">1</text>';
  } else {
    ri.innerHTML = '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>';
  }

  // 音量
  setSliderRatio('#volSlider', '#volFill', '#volKnob', player.muted ? 0 : player.volume);
  updateVolIcon();

  /* 歌词按钮：开着就点亮。
     「这首歌有没有歌词」只走 title 的悬停提示 —— 原来还在这儿给按钮右上角
     挂过一颗小圆点（.has-lyric::after），用户说那颗点难看，已经拿掉了。
     所以这里也不再加那个类：留着它只会让下一个人以为「某个地方在用」。 */
  const lyrBtn = $('[data-action="toggle-lyrics"]');
  lyrBtn.classList.toggle('on', $('#lyrics').classList.contains('open'));
  lyrBtn.title = t && t.lyrics && t.lyrics.trim() ? '这首歌有内嵌歌词 (Ctrl+L)' : '歌词 (Ctrl+L)';

  // 行高亮
  for (const row of $$('#view .row')) {
    const id = row.getAttribute('data-id');
    row.classList.toggle('playing', id === player.currentId);
    const bars = row.querySelector('.bars');
    if (bars) bars.classList.toggle('paused', !playing);
  }

  /* 迷你窗那边跟着走。封面不在这儿推 —— 它是 renderNowCover 的活，
     那边才知道封面到底解析出来没有（见 renderNowCover 尾部）。 */
  pushMiniState();
  /* 桌宠的歌名同理（它只有一行宽度，只显示歌名）。
     封面也一样不在这儿推，见 renderNowCover 尾部那处 pushPetCover。 */
  pushPetState();
}

let nowCoverSeq=0;
let nowCoverTrackId = '';
async function renderNowCover(t) {
  const seq=++nowCoverSeq;
  const el = $('#npArt');
  const trackId = t?.id || '';
  if (nowCoverTrackId !== trackId) {
    nowCoverTrackId = trackId;
    ui.currentCoverUrl = '';
    ui.miniCover = '';
    miniLastKey = '';
    pushMiniCover();
    pushPetCover();
    if (t) el.innerHTML = `<div class="ph" style="background:${colorOf(lib.displayArtist(t))}">${esc(avatarText(lib.displayArtist(t)))}</div>`;
  }
  if (!t) {
    el.innerHTML = `<div class="ph" style="background:#2b6e6b">♪</div>`;
    return;
  }
  /* 封面优先级：用户在「编辑歌曲信息」里换的 > 文件内嵌的 > 同目录的
     cover.jpg 之类 > 联网补回来的 > 首字母占位块。
     原来那个「封面底板」是主题里的全局槽位，全库只能一张，已经移走了。 */
  let url = await artwork.resolve(t);
  if(!url&&t.album&&!isUnknownAlbum(t.album)){
    for(const candidate of lib.albumTracks(lib.albumKeyOf(t))){
      if(candidate.id===t.id)continue;
      if(seq!==nowCoverSeq||player.currentId!==t.id)return;
      url=await artwork.resolve(candidate);if(url)break;
    }
  }
  if (seq!==nowCoverSeq || player.currentId !== t.id) return;   // 期间切歌或封面已更新
  if (url) el.innerHTML = `<img src="${esc(url)}" alt="">`;
  else el.innerHTML = `<div class="ph" style="background:${colorOf(lib.displayArtist(t))}">${esc(avatarText(lib.displayArtist(t)))}</div>`;
  ui.currentCoverUrl = url;
  desk.setCover(t.id, url);
  immersive.setCover(t.id, url);
  /* 迷你窗那边也要看这张封面，但它是个独立文档：blob: URL 跨文档就是死的
     （objectURL 绑在创建它的那个 document 上），所以只能转成 dataURL。
     这笔账只在迷你窗开着的时候算 —— 转一次要 fetch 一遍封面再 base64，
     没人看的时候白干。同一首歌 + 同一个封面地址就跳过：syncPlayerUI 会因为
     「点个喜欢 / 切个随机」这类和封面无关的事被反复调用。 */
  /* 这笔账只在**有窗口要看**的时候算 —— 转一次要 fetch 一遍封面再 base64，
     没人看的时候白干。桌宠和迷你窗**共用这一份 dataURL**：
     同一首歌、同一个封面，转两次就是白花两倍时间换同一个字节串。
     所以条件是两路任一开着，但转换只做一次。
     同一首歌 + 同一个封面地址就跳过：syncPlayerUI 会因为
     「点个喜欢 / 切个随机」这类和封面无关的事被反复调用。 */
  if (ui.miniOpen || ui.petOpen) {
    const ck = miniCoverKeyFor(t, url);
    if (ck !== miniLastKey || !ui.miniCover) {
      const miniUrl = url ? await miniCoverUrl(url) : '';
      if (seq!==nowCoverSeq || player.currentId !== t.id) return;
      miniLastKey = ck;
      ui.miniCover = miniUrl;
      pushMiniCover();
      pushPetCover();
    }
  }
}

/**
 * 任意「能显示的封面地址」→ dataURL。
 *   data:  已经是了（用户在「编辑歌曲信息」里换的封面就是这个）
 *   blob:  / anp-art:\/\/  还要读一遍
 * 读不出来就返回空串：迷你窗那边会退回主题方块或占位字，不会留个破图。
 */
async function miniCoverUrl(url) { return portableMiniCover(url); }

/* ══════════════════ 迷你窗 ══════════════════

   迷你窗是主进程另开的一个窗口（见 electron-main.js 的 createMiniWindow、
   页面在 mini.html）。这里只当它的后台：收到命令就照做，状态变了就推过去。

   为什么不让迷你窗自己读曲库、自己播：同一份状态两份实现，迟早对不上，
   而「两个窗口显示的正在播放不一样」是最难跟用户解释的一类 bug。
   所以真正的播放始终在主窗口，迷你窗只是一块会画画的遥控器。

   推的是拆开的两条跑道：
     pushMiniState —— 标题/艺人/在播与否/歌词这行，小而频繁
     pushMiniCover —— 封面，一整张 dataURL，只在换歌时推一次
   合在一起推的话，每句歌词都要把封面过一遍 IPC（几十上百 KB 一次），
   播放一小时的流量全是重复的封面。 */

/** 现在推的这首歌和上次是不是同一首（含封面是否已就位） */
let miniLastKey = '';

/** 封面的身份：哪首歌 + 哪个封面地址。用来判断「值不值得再转一次」。 */
function miniCoverKeyFor(t, url) {
  if (!t) return '';
  return `${t.id}|${url || ''}`;
}

/* 迷你窗要按窗口高度显示 1~5 行歌词，只推「当前这一句」它就只能画一行。
   所以这里推的是**以当前句为中心的一小段**：前面 2 句、后面 5 句。
   前面留 2 句是因为显示到 5 行时要给「上一句」留个位；后面给到 5 句
   是因为最多显示 5 行、当前句占 1 行，下面最多还站得下 4 句，
   再多给一句是让滚动时下沿不空。
   推整首是另一回事：一首几百句，每跳一句都过一遍 IPC 太浪费。
   ⚠️ idx 是「当前句在这个数组里的下标」，不是全曲的行号 ——
   小窗只关心相对位置，绝对行号对它没有任何用。 */
const MINI_CTX_BACK = 2;
const MINI_CTX_FWD = 5;
let miniLyricSeeking = false;

/**
 * 迷你窗歌词上下文。
 * pending = 还没唱到第一句（主窗口此时把第一行摆进当前槽，但不点亮），
 * 跟主窗口那个 preview 态是同一件事。
 */
function miniLyricCtx() {
  const L = ui.lyricTrackId === player.currentId ? ui.lyrics : [];
  if (!L.length) return { lines: [], idx: -1, pending: false, lyricIndex: -1 };
  const raw = ui.lyricIndex;
  const i = raw >= 0 ? raw : 0;                 // 没开始 → 先摆第一行
  const from = Math.max(0, i - MINI_CTX_BACK);
  const to = Math.min(L.length, i + MINI_CTX_FWD);
  return {
    lines: L.slice(from, to).map((x) => x.text),
    idx: i - from,
    lyricIndex: raw,
    pending: raw < 0
  };
}

function miniPayload() {
  const t = lib.get(player.currentId);
  const c = miniLyricCtx();
  const l = c.lines[c.idx] || '';
  return {
    hasTrack: !!t,
    trackId: t?.id || '',
    title: t ? (t.title || t.fileName) : '',
    artist: t ? lib.displayArtist(t) : '',
    playing: !!player.playing,
    line: l,
    lines: c.lines,
    idx: c.idx,
    lyricIndex: c.lyricIndex,
    lyricJump: true,
    pending: c.pending
  };
}

/** 标题 / 艺人 / 播放中 / 歌词 —— 不含封面 */
function pushMiniState() {
  if (!ui.miniOpen) return;
  window.anp.miniState(miniPayload());
}

/** 封面单独一条。没开窗不发。
 *  桌宠和迷你窗共用 ui.miniCover 这一份（见 renderNowCover 里的注释），
 *  所以这里推的是同一个字符串 —— 不为了桌宠再转一次。 */
function pushMiniCover() {
  if (!ui.miniOpen) return;
  window.anp.miniState({ cover: ui.miniCover || '' });
}

function pushPetCover() {
  if (!ui.petOpen) return;
  window.anp.petState({ cover: ui.miniCover || '' });
}

/** 播放中每句歌词跳一次。推的是「当前句 + 前后几句」这一小段，
 *  不是整首 —— 这条是最频繁的，越省越好。 */
function pushMiniLine(jump = false) {
  simpleMode.syncLine();
  if (!ui.miniOpen) return;
  const c = miniLyricCtx();
  window.anp.miniState({
    line: c.lines[c.idx] || '',
    lines: c.lines,
    idx: c.idx,
    lyricIndex: c.lyricIndex,
    lyricJump: jump || miniLyricSeeking || player.audio.seeking,
    pending: c.pending
  });
}

/**
 * 迷你窗刚开、或它主动来问状态：重算一遍封面并整体重推。
 * 不能只靠「状态变了才推」—— 这小窗可能是任何时候被打开的，
 * 那一刻没有任何状态在变，不主动补一次的话头一眼是空的。
 */
async function refreshMini() {
  pushMiniState();
  const t = lib.get(player.currentId);
  if (t) await renderNowCover(t);   // 里面会顺手把封面推过去
  pushMiniCover();
}

/** 侧栏入口按钮的亮/灭要跟着窗口的实际状态走。
 *  鼠标悬停的说明顺带把「这是模式切换、不是开浮窗」讲清楚 ——
 *  点了之后主窗口会消失，不先说一声会像是把程序点没了。 */
function syncMiniBtn() {
  const b = $('#miniBtn');
  if (b) {
    b.classList.toggle('active', ui.miniOpen);
    b.title = ui.miniOpen
      ? '迷你模式进行中 —— 双击小窗空白处可回到主界面'
      : '迷你窗：切到只有播放/切歌和一行歌词的小窗（主界面会暂时让位）';
  }
}

/* ══════════════════ 桌宠窗（v2.0.6）══════════════════

   和迷你窗的边界，代码上处处照着「同一套思路、不同的关系」写：

     · 命令名一样（prev / next / toggle）、处理落在同一套 player 调用
     · 状态推送是同一个形状（一份 payload 过去，对面自己画）
     · **但不共用 IPC 名、不共用互斥逻辑、不共用存档文件**
       —— 理由都写在 electron-main.js 那边，这里不重复。

   桌宠只有一颗播放键那么大的地方，所以 payload 比 miniPayload 瘦：
   不要歌词（那儿只有一个字的宽度）、不要 lines / idx / pending。
     多推几个字段不会炸，但每一帧都过桥，能不带就不带。 */

/** 推给桌宠的状态。没开窗一条都不发。 */
function pushPetState() {
  if (!ui.petOpen) return;
  const t = lib.get(player.currentId);
  window.anp.petState({
    hasTrack: !!t,
    title: t ? (t.title || t.fileName) : '',
    artist: t ? lib.displayArtist(t) : '',
    playing: !!player.playing,
    /* 循环档位桌宠要用：它那颗键要显示 "1"（单曲）并按档位亮灯。
       没有这一项的话桌宠永远只会显示"不循环"那一档。 */
    repeat: player.repeat || 'off',
    /* 封面单独一条，跟着 mini 那边一样的做法：换歌时才需要重画，
       混在常规推送里会让每句歌词都带着一张 dataURL 过桥。 */
    cover: ui.miniCover || ''
  });
}

/** 桌宠刚开、或它主动来问：重算封面并整体推一份。 */
async function refreshPet() {
  if (!ui.petOpen) return;
  pushPetState();
  const t = lib.get(player.currentId);
  if (t) await renderNowCover(t);   // 里面会顺手把封面推到各路小窗
  pushPetCover();
}

/** 侧栏入口按钮。和迷你窗那颗并排（同一行），语义不同：点亮 = 桌宠开着，
 *  这时候主界面**照常显示**（不是"被让位了"），所以 title 这么说。 */
function syncPetBtn() {
  const b = $('#petBtn');
  if (b) {
    b.classList.toggle('active', ui.petOpen);
    /* v2.3.0：按钮文案从「桌宠模式」缩成「桌宠」（并排后每颗只有一半宽）。
       顺带把 tooltip 里那句「只有播放键的小挂件」改掉 —— v2.2.0 起
       桌宠窗里是**宠物形象**、功能键是单击才展开的，写「只有播放键」是过时的。 */
    b.title = ui.petOpen
      ? '桌宠已开 —— 单击它展开功能键，双击收起（主界面不受影响）'
      : '桌宠：在桌面上放一只会动的小挂件，主界面照常开着';
  }
}

/* ══════════════════ 桌宠与对话 ══════════════════

   一个 Agent 实例常驻。谁都能问它，问题只有一个：问完之后
   播放器状态变了没有 —— 有的话 syncUI() 负责把界面跟上。 */

let agent = null;
/** 工具定义。从主进程拿一次就够（它不会变）。 */
let agentTools = null;
/** 工具定义拉失败了的原因，填在设置页那行提示上。 */
let agentToolsErr = '';

/** 拿到（或懒建）agent 实例。
 *  ★ v2.5.4：模块未加载时抛错 —— 调用点请用 ensureAgentAsync()。
 *    保留这个同步版本是因为它仍然是「模块已就绪」时的最快路径。 */
function ensureAgent() {
  if (!agent) {
    const { Agent } = agentApi();
    agent = new Agent({      lib,
      player,
      /* 搜到歌要真的播起来 —— 走**主界面那一份** playTracks，
         不自己调 player.setQueue：那样会漏掉 syncPlayerUI /
         renderQueue / persistQueue 三件事，
         症状是「歌在放了但界面还是上一首」。 */
      playTracks,
      syncUI: () => { syncPlayerUI(); pushPetState(); renderQueue(); },
      persona: lib.settings.agentPersona || '',
      baseURL: lib.settings.agentBaseUrl || '',
      model: lib.settings.agentModel || '',
      apiKey: lib.settings.agentKey || ''
    });
  }
  return agent;
}

/** ★ v2.5.4：异步版「拿到 agent 实例」。
    模块没加载完就 await 一下 —— 这是给 async 调用点用的正统入口。
    预热通常早就完成了，所以这条 await 几乎总是立即返回。 */
async function ensureAgentAsync() {
  if (!agentMod) await loadAgentModule();
  return ensureAgent();
}

/** 设置改了之后把新值灌进去（不必重建实例 —— 历史要留着）。 */
function syncAgentConfig() {
  /* ★ v2.5.4：模块可能还没加载。
     这里**不能**用 ensureAgent（会抛）——
     设置保存这条路径是同步的，而 agent 实例此刻多半还没建过
     （用户没开过桌宠对话）。所以：模块没到就**跳过这次同步**，
     等 ensureAgentAsync() 真正建实例时会用最新的 lib.settings 构造，
     不会漏。 */
  if (!agentMod) return null;
  const a = ensureAgent();
  a.configure({
    persona: lib.settings.agentPersona || '',
    baseURL: lib.settings.agentBaseUrl || '',
    model: lib.settings.agentModel || '',
    apiKey: lib.settings.agentKey || ''
  });
  return a;
}

/* ── 桌宠对话面板（v2.4.2）─────────────────────────────────────────

   ★ 用户 2026-10-24 原话：「不留主窗口，放桌宠里面」
     → 主窗口那个 <section id="agentChat"> 浮层**整块删掉**了。
     聊天界面（记录板 + 输入框 + 随机话题）全部搬到**桌宠对话面板窗**
     （pet-chat.html / js/pet-chat.js）。

   ★ Agent 实例**留在主窗口**：
     九个工具（放歌 / 暂停 / 切歌 / 音量 / 进度 / 循环 / 随机）全都依赖
     主窗口里的 lib / player / playTracks —— 同一个 <audio>、同一份曲库。
     搬到对话窗去就得复制一整套播放状态，两处状态迟早对不上
     （症状是「它说暂停了，歌还在放」）。
     → 对话窗是**纯 UI + RPC 客户端**：请求转过来，这里跑 Agent，再把结果送回去。

   ★ 通道是「请求-应答 + reqId 配对」：
     对话窗 → anp:agentCall → 主进程发一个 reqId
     → 这里按 op 执行 → anp:agent-call-result（带同一个 reqId）
     → 主进程 resolve → 对话窗拿到自己那一条。
     广播式的话主窗口不知道哪条回话对应哪个问题。 */

/**
 * 问一句。
 *
 * @param {string} text 用户说的话
 * @returns {Promise<{ok:boolean, reply?:string, error?:string}>}
 *
 * ⚠ 这里**不碰任何 DOM** —— 界面在桌宠对话窗那边，
 *   主窗口只负责把答案算出来（这段代码原来还会往 #agentLog 里塞气泡，
 *   那个面板已经不存在了）。
 */
/**
 * 问一句。
 *
 * @param {string} text 用户说的话
 * @param {object} [opt]
 * @param {string} [opt.model] **仅自检用**：临时把模型换成它，
 *   用来触发「403 → 自动回退」那条路径。正式对话不会传这个字段。
 * @returns {Promise<{ok:boolean, reply?:string, error?:string}>}
 *
 * ⚠ 这里**不碰任何 DOM** —— 界面在桌宠对话窗那边，
 *   主窗口只负责把答案算出来（这段代码原来还会往 #agentLog 里塞气泡，
 *   那个面板已经不存在了）。
 */
async function agentAskRpc(text, opt) {
  const q = String(text == null ? '' : text).trim();
  if (!q) return { ok: false, error: '说的是空话' };

  /* ★ v2.5.4：先确保 agent 模块到位（动态加载），再拿实例。
     顺序不能反：syncAgentConfig() 在模块没加载时返回 null，
     后面 a.ready 就会炸在「null 上读 ready」。 */
  await ensureAgentAsync();
  const a = syncAgentConfig();
  if (!a || !a.ready) {
    /* 没填 Key 是**正常分支**，不是错误 —— 对话窗自己会显示提示条
       和「去设置」按钮，这里只把状态报回去。 */
    return { ok: false, reason: 'no-key', error: '还没填 API Key' };
  }

  /* ★ 自检专用：临时换模型（用完还原）。
     必须在 syncAgentConfig() **之后** —— 否则会被它灌回设置里的那个。 */
  const oldModel = a.model;
  if (opt && opt.model) a.model = opt.model;

  const tools = await ensureAgentTools();
  if (!tools) {
    if (opt && opt.model) a.model = oldModel;
    return { ok: false, error: '拿不到工具定义：' + (agentToolsErr || '未知原因') };
  }

  let res;
  try {
    res = await a.ask(q, tools);
  } catch (e) {
    /* ask() 内部已经把已知失败包成 { ok:false } 了；
       走到这里说明是**没预料到**的异常（写错字段之类）。
       仍然要报出来 —— 静默失败会让人以为「它没理我」。 */
    if (opt && opt.model) a.model = oldModel;
    return { ok: false, error: '出错了：' + String((e && e.message) || e) };
  }
  /* 还原模型（自检临时换的那次）。
     ⚠ 正常路径下 ask() 自己可能改过 a.model（自动回退），
       那种情况**不要**还原 —— 那是产品的正确行为。 */
  if (opt && opt.model) a.model = oldModel;

  /* ★ v2.4.3：模型被自动换了 → **把新模型存回设置**。
     不存的话：下一句 syncAgentConfig() 又会把 model 灌回那个坏模型，
     于是每次聊天都要先撞一次 403 再回退 —— 白白多一次请求，
     而且设置页下拉框里还显示着那个用不了的名字。
     ⚠ 存的是**用户上次成功用过的**那个（回退目标），
       不是随便挑的 —— 所以它一定是能跑的。
     ⚠⚠ 只在**这一轮真的成功了**时才存：
       回退目标自己要是也失败（账号全都没开通），存下去就是
       把另一个坏模型写成了「当前模型」—— 下一句又得撞一次。
     ⚠⚠⚠ 自检路径（opt.model）**不写**：
       自检是在验「回退会发生」，不是真的替用户换模型 ——
       写进去等于自检跑完把用户设置改了。 */
  if (!opt && res && res.ok && res.switched && res.switchedTo) {
    try {
      lib.settings.agentModel = res.switchedTo;
      lib.save();
      /* Agent 实例里的 model 也已经是新的（ask() 里改过），
         这里再灌一次是为了让**这一轮之后**的状态一致。 */
      a.configure({ model: res.switchedTo });
    } catch (e) { console.warn('[agent] 存回退后的模型失败', e); }
  }

  if (res && res.ok && res.reply) {
    /* ★ v2.5.2：推给桌宠的不再是「它说了什么」，而是「它什么状态」。
       用户原话：「人物下方不要有说的话，改成状态……让 api 传回判断」。
       → 这里只把 **API 判的状态** 推过去；
         API 没给（空串）时**不要自己编** ——
         本地基础库在桌宠窗那一侧（它才知道 mood / 休息 / 在不在放歌），
         主窗口编一份会出现两处真源。
       ⚠ say 字段保留（不删）：那是 v2.4.3 的老约定，
         桌宠窗那边会优先用 status、没有才回落到 say。 */
    const status = String((res && res.status) || '');
    window.anp.petState(Object.assign({}, currentPetState(), { status }));
  }

  if (res && res.ok) {
    /* ★ v2.4.3：模型被自动换过 → 告诉对话窗。
       用户得知道「我选的那个模型用不了，已经换了一个」，
       否则他会以为是自己设置错了，下次又去换回去。 */
    if (res.switched) {
      const parts = String(res.switched).split(' → ');
      return {
        ok: true,
        reply: res.reply,
        /* ★ v2.5.2：状态词透传给对话窗（人物下方那块显示它）。 */
        status: res.status || '',
        switched: res.switched,
        switchedFrom: parts[0] || '',
        switchedTo: parts[1] || ''
      };
    }
    return { ok: true, reply: res.reply, status: res.status || '' };
  }

  /* 失败：把 reason 也带回去，对话窗据此给一句人话。
     ⚠ 'busy' 要单独说 —— 「它还在想上一句」和「出错了」完全不同，
       前者让用户等，后者让用户重试。 */
  const reason = (res && res.reason) || '';
  if (reason === 'busy') return { ok: false, reason, error: '它还在想上一句，等一下' };
  const out = { ok: false, reason, error: (res && res.reply) || agentApi().friendlyError(res) };
  if (res && res.switched) {
    out.switched = res.switched;
    const parts = String(res.switched).split(' → ');
    out.switchedFrom = parts[0] || '';
    out.switchedTo = parts[1] || '';
  }
  return out;
}

/** 对话历史（OpenAI 格式：user / assistant）。
 *  ★ v2.5.4：改成 async —— agent 模块是动态加载的，要等它到位。 */
async function agentHistoryRpc() {
  const a = await ensureAgentAsync();
  const arr = Array.isArray(a.history) ? a.history : [];
  return {
    ok: true,
    history: arr.map((m) => ({ role: m.role, content: m.content }))
  };
}

/** 清空对话（连存档一起清 —— 见 Agent.clearHistory）。
 *  ★ v2.5.4：改成 async，理由同 agentHistoryRpc。 */
async function agentClearRpc() {
  const a = await ensureAgentAsync();
  a.clearHistory();
  return { ok: true };
}

/** 状态：有没有 Key、当前人设是什么。 */
function agentStatusRpc() {
  const a = syncAgentConfig();
  return {
    ok: true,
    ready: a.ready,
    /* 人设只报**用户填的那份**。没填就是空串 ——
       对话窗会显示「默认人设」，而真正发给模型的是 Agent 里的出厂人设
       （buildSystemPrompt 会兜底）。 */
    persona: lib.settings.agentPersona || ''
  };
}

/**
 * 打开桌宠对话面板窗。
 *
 * ★ 这是「桌宠那颗『聊』键」和「去设置」按钮的**唯一**出口
 *   （MEMORY 铁律：开关/入口一律收口到一个函数）。
 *
 * ⚠ 没填 API Key 也**照开**：
 *   用户 2026-10-24 原话「点了没反应」——
 *   之前那颗按钮在没填 Key 时会 toast + 跳去设置页，看起来像坏了。
 *   现在改成：面板窗照开，窗里显示提示条 + 一个「去设置」按钮
 *   （用户自己拍板的方案）。窗一开就看得见「还没填 API Key」，
 *   比跳走更清楚。
 */
async function openPetChat() {
  try {
    const r = await window.anp.openPetChat();
    if (r && r.ok === false) {
      toast('桌宠对话打不开：' + (r.error || '未知原因'), 'warn', 3000);
    }
  } catch (e) {
    toast('桌宠对话打不开：' + String((e && e.message) || e), 'warn', 3000);
  }
}

/**
 * 挂上桌宠对话窗的 RPC 服务端。
 *
 * ★ 为什么在这里（主窗口）而不是对话窗自己：
 *   Agent 的九个工具要落地在主窗口的 lib / player / playTracks 上。
 *   对话窗自己跑 Agent 就得复制一整套播放状态。
 *
 * ★ 「去设置」那条也走这里：对话窗点了「去设置」，
 *   主进程会把主窗口叫到前面（迷你模式下主窗口是藏着的，
 *   不叫出来用户点了什么也没发生），再通知这里打开设置页。
 */
function bindAgentRpc() {
  if (window.anp && window.anp.onAgentAsk) {
    window.anp.onAgentAsk(async (req) => {
      const r = req || {};
      const reqId = r.reqId;
      const op = String(r.op || '');
      const payload = r.payload || {};
      let res;
      try {
        if (op === 'ask') res = await agentAskRpc(payload.text);
        /* ★ v2.5.4：history / clear 这两条改成 await ——
           它们要碰 agent 模块，而模块现在是**动态加载**的。
           这个回调本来就是 async 的，所以 await 零成本。 */
        else if (op === 'history') res = await agentHistoryRpc();
        else if (op === 'clear') res = await agentClearRpc();
        else if (op === 'status') res = agentStatusRpc();
        else res = { ok: false, error: '不认识的指令：' + op };
      } catch (e) {
        res = { ok: false, error: String((e && e.message) || e) };
      }
      /* 回话必须带着**同一个 reqId** —— 主进程按它配对。
         回错了 id，对话窗那边就是「等不到回复，发送键一直锁着」。 */
      try { window.anp.agentCallResult(reqId, res); }
      catch (e) { console.warn('[agent-rpc] 回话失败', e); }
    });
  }

  if (window.anp && window.anp.onOpenSettings) {
    window.anp.onOpenSettings(() => {
      try { toggleSettings(true); }
      catch (e) { console.warn('[agent-rpc] 打开设置失败', e); }
    });
  }

  /* ★ 挂好监听之后说一声「我能接活了」。
     主进程那边在等这一声才放行桌宠对话窗的请求 ——
     没有它的话，启动后立刻点桌宠的「聊」，第一句话会等到超时
     （消息发出去的时候主窗口还没挂监听，被丢弃了）。 */
  if (window.anp && window.anp.agentMainReady) {
    try { window.anp.agentMainReady(); }
    catch (e) { console.warn('[agent-rpc] ready 通知失败', e); }
  }
}

/* ── 工具定义（从主进程取一次）───────────────────────────────── */

async function ensureAgentTools() {
  if (agentTools || agentToolsErr) return agentTools;
  try {
    const r = await window.anp.llmTools();
    agentTools = (r && r.tools) || null;
    if (!agentTools) agentToolsErr = '拿不到工具定义';
  } catch (e) {
    agentToolsErr = String((e && e.message) || e);
  }
  return agentTools;
}

/** pushPetState 推的那份状态，原样拿回来加字段用。 */
function currentPetState() {
  const t = lib.get(player.currentId);
  return {
    hasTrack: !!t,
    title: t ? (t.title || t.fileName) : '',
    artist: t ? lib.displayArtist(t) : '',
    playing: !!player.playing,
    repeat: player.repeat || 'off',
    cover: ui.miniCover || ''
  };
}

/* ── 设置页：拉模型列表 ────────────────────────────────────────── */

async function agentLoadModels() {
  const note = $('#agentModelNote');
  const key = (lib.settings.agentKey || '').trim();
  if (!key) {
    if (note) { note.className = 'ag-model-note err'; note.textContent = '先填 API Key'; }
    return;
  }
  if (note) { note.className = 'ag-model-note'; note.textContent = '正在拉…'; }
  try {
    const r = await window.anp.llmModels({
      baseURL: lib.settings.agentBaseUrl || '',
      apiKey: key
    });
    const sel = $('#agentModelSel');
    if (!r || !r.ok) {
      if (note) { note.className = 'ag-model-note err'; note.textContent = '拉失败：' + agentApi().friendlyError(r); }
      return;
    }
    /* ★ v2.4.3：先过滤掉「一用就报错」的模型，再排序。
       · 过滤 —— 形态不对的（图像/实时/语音/向量…）和**这个账号用不了的**
         （运行时黑名单，之前撞过 403/404 的）都不该出现在下拉框里。
       · 排序 —— 自家 qwen 优先、flash 档优先（见 agent-models.js 的 rankModels）。
       ⚠ 旧代码只用「名字里有 flash/plus/max」排序，结果
         cmaas-qwen3.8-flash（一用就 403）顶着列表第一个。 */
    const prep = prepareModels(r.models, { bad: agentApi().getBadModels() });
    const keep = lib.settings.agentModel || '';
    if (sel) {
      /* ★ 用户拍板：「都是手动选，没有默认」——
         所以**不再**放那个「默认（qwen3.7-flash）」的空值项。
         留着一个空值项 = 用户不选也能存出一个空模型名。 */
      sel.innerHTML = prep.kept
        .map((m) => `<option value="${esc(m)}"${m === keep ? ' selected' : ''}>${esc(m)}</option>`)
        .join('');
      /* 用户之前选的那个已经被过滤掉了（它撞过 403）——
         那就**自动换成排第一的那个**，不能让下拉框停在空值上。
         ★ v2.5.6：自动换掉的那个**也要落盘**。
           原来只改了下拉框的样子，lib.settings.agentModel 还是那个用不了的
           ⇒ 界面上显示 A、存的是 B，下次开还是 B（又被过滤一次，来回跳）。
           两边必须一样，否则用户会以为「它自己乱改」。 */
      if (keep && prep.kept.indexOf(keep) < 0 && prep.kept.length) {
        sel.value = prep.kept[0];
        lib.settings.agentModel = prep.kept[0];
        lib.saveSettings();
      }
    }
    const droppedN = prep.dropped.length;
    if (note) {
      note.className = 'ag-model-note';
      note.textContent = droppedN
        ? `可用 ${prep.kept.length} 个（另有 ${droppedN} 个用不了的没列出来）`
        : `拉到 ${prep.kept.length} 个模型`;
    }
  } catch (e) {
    if (note) { note.className = 'ag-model-note err'; note.textContent = '出错：' + String((e && e.message) || e); }
  }
}

/* ★ v2.5.6：打开设置页时把模型列表顺手拉回来。
   用户 2026-10-27 报「软件一退出就要重新选模型」——那件事有两半：
     ① 下拉框不回填已选的那个（数据存着、界面不认）→ renderSettings 已修；
     ② 列表里一个模型都没有，用户连「上次那个还在不在」都看不出来。
   这一条补 ②：拉列表**不消耗 token**（就一个 /models 接口），
   所以打开设置页顺手拉一次是合适的。
   ★ 只在「已经配好 Key 且已经选过模型」时拉 ——
     第一次用的人（还没 Key）不该看到一个报错。 */
let agentModelsLoading = false;
/* 已经拉过的是哪把 Key 拉的 —— 换了 Key 就得重拉，
   同一把 Key 就不用每次开设置页都去问一次接口。 */
let agentModelsLoadedKey = '';
function refreshAgentModelList() {
  if (agentModelsLoading) return;
  const key = String(lib.settings.agentKey || '').trim();
  if (!key) return;
  if (!String(lib.settings.agentModel || '').trim()) return;
  if (agentModelsLoadedKey === key) return;
  agentModelsLoading = true;
  Promise.resolve(agentLoadModels())
    .catch(() => { /* agentLoadModels 自己已经处理过错误 */ })
    .finally(() => {
      agentModelsLoading = false;
      agentModelsLoadedKey = key;
    });
}

/* ══════════════════ 系统集成（v2.0.0） ══════════════════

   桌面播放器「挂着听」的那一半。四件事，分两处实现：

     · 系统媒体会话 —— 本文件 + js/mediasession.js。歌名/歌手/专辑/进度报给
       系统浮层，硬件媒体键在「本应用是当前会话」时也走这里。零副作用，永远开。

     · 键盘媒体键、任务栏缩略图三颗键 + 进度条、托盘常驻 / 关窗藏托盘 ——
       都在主进程（只有它能碰那些 API）。见 electron-main.js。

   为什么要往主进程推两份东西：
     · **配置**（那几个开关）存在 localStorage 里 —— 那是渲染进程的地盘，
       主进程读不到。所以启动推一次、改一次推一次。
     · **状态**（在放哪首、第几秒）也一样，只有渲染进程知道。

   主进程每次都会把**实际生效**的结果回一份（ui.sysSnap）。设置页那行状态
   照它写字，而不是照用户刚点的开关 —— 两者不一致时错的是开关。典型的例子：
   托盘没建起来（系统不允许 / 图标出问题）时，关窗藏托盘必须降级成直接退出，
   否则用户点一下 ✕ 就再也找不回窗口了。
   ══════════════════════════════════════════════════════ */

/** 推给主进程的播放状态。字段名和 electron-main.js 里的 sysLast 一一对应。 */
function sysStatePayload() {
  const t = lib.get(player.currentId);
  const s = player.state();
  return {
    hasTrack: !!t,
    playing: !!player.playing,
    title: t ? (t.title || t.fileName) : '',
    artist: t ? lib.displayArtist(t) : '',
    time: s.time || 0,
    duration: s.duration || 0,
    rate: s.rate || 1
  };
}

/* 上一次推过去的「指纹」。进度只精确到秒 —— timeupdate 一秒来四次，
   把 3.71 秒变成 3.96 秒这种变化推过去毫无意义（系统那根滑条看不出
   0.25 秒的差别），而每秒四次 IPC 是白烧的。 */
let sysPushKey = '';
let msMetaKey = '';

/**
 * 把状态同步给系统媒体会话。
 *
 * 元数据只在**换歌**时写一次：每秒钟重建一个 MediaMetadata 会让系统浮层
 * 反复重绘（而且那是个每帧都在动的东西，容易看见闪）。播放态和位置随便写。
 */
function mediaSessionSync(p) {
  if (!p.hasTrack) {
    if (msMetaKey) { msMetaKey = ''; msClear(); }
    return;
  }
  const t = lib.get(player.currentId);
  const key = p.title + '|' + p.artist + '|' + ((t && t.album) || '');
  if (key !== msMetaKey) {
    msMetaKey = key;
    msSetMetadata({ title: p.title, artist: p.artist, album: (t && t.album) || '' });
  }
  msSetPlaybackState(!!p.playing);
  msSetPosition({ duration: p.duration, position: p.time, rate: p.rate });
}

/** 推一次「在放什么」给主进程（托盘提示 / 缩略图按钮 / 进度条都吃它）。 */
function pushSysState(force) {
  const p = sysStatePayload();
  mediaSessionSync(p);                    // 同一份状态，两个消费者，不重复算
  if (!window.anp || !window.anp.sysPushState) return null;
  const key = [p.hasTrack, p.playing, p.title, p.artist,
    Math.floor(p.time), Math.round(p.duration), p.rate].join('|');
  if (!force && key === sysPushKey) return p;
  sysPushKey = key;
  window.anp.sysPushState(p);
  return p;
}

/**
 * 把设置里的四个开关推给主进程落地，并把**实际结果**记下来。
 * 返回主进程的快照（托盘的降级结果就在里面）。
 */
/**
 * 把「桌宠 / 聊天窗的层级」推给主进程落地。
 *
 * 设置存 localStorage（渲染进程这边），主进程读不到 ——
 * 沿用 sysConfig 那套「渲染层推、主进程落地」的路子。
 *
 * ★ 一份设置管**两个窗**：桌宠和聊天窗必须同进同退。
 *   分开设就会退回「桌宠浮在聊天窗上方、聊天窗被别的窗盖住」的老毛病，
 *   而那正是用户要修的东西。
 */
async function applyPetLayerNow(mode) {
  if (!window.anp || !window.anp.petLayer) return null;
  try {
    return await window.anp.petLayer(mode);
  } catch (_) { return null; }
}

async function applySysConfigNow() {
  if (!window.anp || !window.anp.sysConfig) return null;
  const s = lib.settings;
  try {
    ui.sysSnap = await window.anp.sysConfig({
      keys: !!s.sysKeys,
      taskbar: !!s.sysTaskbar,
      tray: !!s.sysTray,
      closeToTray: !!s.closeToTray
    });
  } catch (_) { ui.sysSnap = null; }
  updateSysStatusLine();
  /* 任务栏按钮的图标是跟着「在播还是在停」走的，配置一变要补一次状态 ——
     否则刚打开任务栏控制时会顶着一颗过期的「播放」键。 */
  pushSysState(true);
  return ui.sysSnap;
}

/**
 * 设置页那行「实际生效情况」。
 *
 * 必须说人话，而且**必须把降级说出来**：「你开了托盘常驻但托盘没建起来」
 * 这件事不写出来，用户就只会觉得「这个开关坏了」。
 */
function sysStatusText() {
  const g = ui.sysSnap;
  if (!g) return '正在读取系统设置…';
  const bits = [];
  if (g.cfg.tray) bits.push(g.trayReady ? '托盘已就绪' : '托盘没建起来（系统不允许，或图标有问题）');
  else bits.push('托盘关着');
  if (g.cfg.closeToTray) {
    bits.push(g.closeToTrayActive
      ? '关窗只会把它收起来，音乐不停'
      : '关窗仍然是直接退出 —— 托盘没就绪时不敢收，收起来你就找不回窗口了');
  } else bits.push('关窗 = 退出');
  if (g.cfg.taskbar) {
    /* buttonsError 一定要说：setThumbnailToolBar 失败**不抛异常**，
       失败的样子就是「鼠标停在任务栏图标上，缩略图里干干净净，一颗键都没有」。
       不把这句写出来，用户只会觉得「任务栏控制是坏的」。 */
    if (g.buttonsError) bits.push('任务栏按键没挂上：' + g.buttonsError);
    else if (g.buttons >= 3) bits.push(`任务栏 ${g.buttons} 颗键 + 图标上的播放进度`);
    else bits.push(`任务栏只塞进 ${g.buttons} 颗键（图标没取到就少一颗，不做假按钮）`);
  } else bits.push('任务栏没接');
  const k = g.keys;
  if (!k.on) {
    /* ⚠️ v2.0.5：这一句要**顶到前面**说。
       v2.0.4 交付后用户报「后台还是用不了快捷键」，而真因就是这个开关
       默认是关的 —— 全局键跟媒体键共用它，不打开就**根本不注册**。
       代码全对、注册测试也过（自检里 3/3），所以从代码上看不出问题；
       而界面上它只是设置页深处一行灰色小字，扫一眼根本注意不到。
       现在这里明确写出「要你开」和去哪儿开。 */
    bits.push('后台控制没接管 —— 全局键要你在上面那个开关里打开才会注册');
  } else {
    if (k.failed.length) bits.push(`媒体键接管 ${k.ok}/${k.attempted}（${k.failed.join('、')} 被别的程序占着）`);
    else bits.push(`${k.ok} 颗媒体键全接管`);
    /* 全局播放键单列：它是"我们额外给的"，撞了键就要说出来，
       不然用户按了 Ctrl+Alt+P 没反应只会以为程序坏了。 */
    const h = g.hot;
    if (h && h.on) {
      bits.push(h.failed.length
        ? `全局播放键 ${h.ok}/${h.attempted}（${h.failed.join('、')} 被别的程序占着）`
        : `全局播放键 ${h.ok} 组全接管`);
    }
  }
  return bits.join(' · ');
}

function updateSysStatusLine() {
  const el = $('#sysStatus');
  if (el) el.textContent = sysStatusText();
}

/* 系统可能派过来的动作。**这一份就是注册进去的那一份**（同一个函数对象），
   所以自检里调它等于真的走了一遍「动作名 → 播放器」这段接线。
   （系统有没有真的派发是验不到的 —— 那需要按一次物理媒体键。这条边界写在
     自检输出里，不假装验过。） */
const SYS_MEDIA_ACTIONS = {
  play: () => player.play(),
  pause: () => player.pause(),
  /* 停止 = 停住并回到开头，但**不**把当前这首歌丢掉。
     player.stop() 会连 currentId 一起清空（那是「清空播放器」），
     拿它接媒体键的「停止」会让人按一下就没歌了。 */
  stop: () => { if (player.currentId) { player.pause(); player.seek(0); } },
  previoustrack: () => player.prev(),
  nexttrack: () => player.next({ user: true }),
  seekbackward: (d) => player.seek((player.audio.currentTime || 0) - (d.seekOffset || 10)),
  seekforward: (d) => player.seek((player.audio.currentTime || 0) + (d.seekOffset || 10)),
  seekto: (d) => { if (isFinite(d.seekTime)) player.seek(Number(d.seekTime)); }
};

/* 装上动作处理。装不上（内核没有这套 API）就整个安静地缺席，
   播放器别的部分一点不受影响 —— 所以这里不判返回值，只在自检里看。 */
const MS_INSTALL = msInstallHandlers(SYS_MEDIA_ACTIONS);

/* ══════════════════ 封面 / 歌词自动补全 ══════════════════

   两条前提先记住（后面每一处判断都建立在这上面）：

   ① 网络请求一律在主进程发。页面挂在 http://127.0.0.1 上，CSP 的
      connect-src 只放行 'self'；而且网易云这套接口是**明文 http**，
      从页面发出去还会撞混合内容。所以这里只管「什么时候补、补完怎么显示」，
      真正的请求和落盘在 metadata-net.js。

   ② **默认只补缺的**。有内嵌歌词/同目录 .lrc 的不动，有封面的不动。
      自动覆盖用户已有的东西是最招人烦的那种「智能」—— 用户以为软件坏了，
      其实是我们自以为是。
   ══════════════════════════════════════════════════════════ */

/** 这首歌已经补到过什么。键是 trackKey（不是运行时 id，见 ui.fetched 注释） */
function fetchedOf(t) {
  return t ? (ui.fetched[trackKey(t)] || null) : null;
}

/** 已下载封面的可显示地址（走 anp-art://，和主题的本地文件引用同一个协议） */
function fetchedCoverUrl(t) {
  const f = fetchedOf(t);
  return f && f.cover ? window.anp.artUrl(f.cover) : '';
}

/**
 * 这首歌还缺什么。
 * 歌词：内嵌字段有内容就算有；同目录 .lrc 要读盘才知道，交给 deep 版去问。
 * 封面：内嵌有 / 用户自定义有 / 已下载有，任一成立就算有。
 */
function metaNeeds(t) {
  if (!t) return null;
  const f = fetchedOf(t);
  const src = (f && f.src) || {};
  /* manual = 用户自己给的（导的歌词 / 换的封面 / 手改的信息）。
     这些一律**不算缺** —— 自动补全不许碰，要改只有右键「重新找」那条路，
     它先 clear 掉整条记录，manual 标记随之消失。 */
  const lyric = !(t.lyrics && t.lyrics.trim()) && !(f && f.lrc) && src.lyric !== 'manual';
  const cover = !t.hasCover && !lib.coverOf(t.id) && !(f && f.cover) && src.cover !== 'manual';
  /* 歌曲信息：专辑 / 年份 / 艺人，缺一样就算缺。
     这三样是「补全歌曲全部参数」里这套接口真正给得出的 ——
     流派和音轨号它不给，就不装作能补。 */
  const tags = src.tags !== 'manual' && (
    !String(t.album || '').trim()
    || !String(t.year || '').trim()
    || !String(t.artist || t.albumArtist || '').trim());
  return { lyric, cover, tags, any: lyric || cover || tags };
}

/** 加上同目录时间轴歌词的检查，只在尝试补全前读盘。 */
async function metaNeedsDeep(t) {
  const n = metaNeeds(t);
  if (!n || !n.any) return n;
  if (n.lyric) {
    const found = await findLocalLyrics(window.anp, t);
    if (found) n.lyric = false;
  }
  /* 三个都是「或」—— 以前这里漏了 tags，「扫描全库补信息」会一首都选不中 */
  n.any = n.lyric || n.cover || n.tags;
  return n;
}

/** 失败原因说成人话。批量跑的时候不弹这些，但手动补必须要给个交代 */
function metaReasonText(reason) {
  return ({
    net: '连不上网易云（检查网络或代理）',
    nomatch: '没匹配到可信的结果，宁可不补',
    badreq: '这首歌缺少歌名，没法搜',
    nothing: '这首歌什么都不缺',
    busy: '这首歌正在补，稍等',
    error: '出了点问题'
  })[reason] || '没补上';
}

/** 把某个 id 的封面同步到页面上所有引用它的地方（专辑/艺人网格的图与占位块） */
function applyCoverToDom(id, url) {
  if (!url) return;
  trackThumbs.update(id, artOf(id) || url);
  // 补上已经渲染出来的占位
  for (const el of $$(`[data-cover-need="${id}"]`)) {
    const img = document.createElement('img');
    img.src = url; img.loading = 'lazy'; img.setAttribute('data-cover', id);
    el.replaceWith(img);
  }
  for (const el of $$(`[data-cover="${id}"]`)) if (el.tagName === 'IMG') el.src = url;
}

/**
 * 补一首歌。
 *
 * @param {object} t
 * @param {object} [opts]
 * @param {boolean} [opts.silent] 成功不弹 toast —— 批量流程里弹一屏提示是灾难
 * @param {'full'|'name'} [opts.only]
 *   'full'（默认）= 缺什么补什么（歌词 / 封面 / 歌曲信息）。
 *   'name'          = **只为了拿纯歌名**（v2.5.3）。
 *     「一键替换」要把「大哥 - 卫兰」换成「大哥」，前提是账本里已经有纯歌名，
 *     而纯歌名只有查过才有。这条路只发一次网易云搜索拿歌名 + 歌曲信息，
 *     不去下载歌词和封面 —— 替换歌名不需要那两个，又慢又费流量。
 */
async function autoMetaOne(t, { silent = false, only = 'full' } = {}) {
  if (!t) return { ok: false, reason: 'badreq' };
  if (!window.anp || !window.anp.autoFetch) return { ok: false, reason: 'error' };

  const key = trackKey(t);
  if (ui.metaBusy.has(key)) return { ok: false, reason: 'busy' };

  const need = await metaNeedsDeep(t);
  if (only === 'timed') {
    if (fetchedOf(t)?.src?.lyric === 'manual') return {ok:false,reason:'nothing'};
    Object.assign(need, {lyric:true, cover:false, tags:false, any:true});
  } else if (only === 'name') {
    /* 只要歌名 → 歌曲信息这一项必须查（纯歌名就在 match.name 里）。
       别的都不管：歌名改不改，跟有没有歌词封面没关系。 */
    need.tags = true;
    need.lyric = false;
    need.cover = false;
    need.any = true;
  } else if (!need || !need.any) {
    if (!silent) toast('这首歌封面和歌词都齐了', 'info', 2000);
    return { ok: false, reason: 'nothing' };
  }

  ui.metaBusy.add(key);
  try {
    /* 只补本地**没有**的：把现有的值一并传过去，主进程据此过滤，
       已经填了专辑的歌不会被我们改写。 */
    const have = {
      album: String(t.album || '').trim(),
      artist: String(t.artist || '').trim(),
      albumArtist: String(t.albumArtist || '').trim(),
      year: String(t.year || '').trim()
    };
    const wantTags = !!need.tags && lib.settings.autoMetaTags !== false;
    const r = await window.anp.autoFetch({
      timedOnly: only === 'timed',
      key,
      path: t.path,
      title: t.title,
      /* ★★ v2.4.8：这里发的是**真艺人**，不是 displayArtist()。
         用户报「人名+曲名 / 曲名+人名 认不出元数据」，根因就在这一行：
         displayArtist() 在没有艺人时会返回占位符「未知艺人」，而那句话是
         **给界面显示**的。把它当歌手发过去有两个后果：
           ① 关键词多一个噪声词（「樱花树下 未知艺人」）；
           ② 致命的那一半：主进程 matchOk/kugouOk 会拿它当**真艺人**去比，
              跟候选的真歌手必然对不上 → 落到「必须歌名完全一致」那一支
              → 永远为假 → 封面 / 歌词 / 歌曲信息全落空。
         实测同一个候选（樱花树下 / 张敬轩 / 252s）：artist='' 命中，
         artist='未知艺人' 全灭。 */
      artist: String(t.artist || t.albumArtist || '').trim(),
      duration: t.duration || 0,
      need: { lyric: need.lyric, cover: need.cover, tags: wantTags },
      have,
      save: only !== 'timed' && lib.settings.autoMetaSave === 'sidecar' ? 'sidecar' : 'cache'
    });

    if (!r || !r.ok) {
      if (!silent) toast(metaReasonText(r && r.reason), 'warn', 3200);
      return r || { ok: false, reason: 'error' };
    }

    /* 补回来的专辑 / 艺人 / 年份写进「手改层」。
       必须和已有的 _ov 合并：setTrackInfo 是整份覆盖，
       只传 {专辑} 会把用户先前手改的标题一起抹掉。 */
    if (r.tags && Object.keys(r.tags).length) {
      const old = lib.get(t.id);
      lib.setTrackInfo(t.id, Object.assign({}, (old && old._ov) || {}, r.tags));
    }

    const prev = ui.fetched[key] || {};
    ui.fetched[key] = {
      ...prev,
      lrc: prev.src?.lyric === 'manual' ? prev.lrc : r.lyric?.path || prev.lrc || '',
      cover: (r.cover && r.cover.path) || prev.cover || '',
      name: (r.match && r.match.name) || prev.name || '',
      id: (r.match && r.match.id) || prev.id || 0,
      at: Date.now()
    };
    refreshAfterMeta(t, { gotCover: !!(r.cover && r.cover.path) });
    if (r.tags && Object.keys(r.tags).length) renderAll();

    if (!silent) {
      const bits = [];
      if (r.lyric) bits.push('歌词');
      if (r.cover) bits.push('封面');
      if (r.tags && Object.keys(r.tags).length) bits.push('歌曲信息');
      toast(`已补上${bits.join(' + ')}${r.match && r.match.name ? '：' + r.match.name : ''}`, 'ok', 2600);
    }
    return r;
  } finally {
    ui.metaBusy.delete(key);
  }
}

/** 补完之后要让界面上看得见 —— 否则用户以为没生效，会再点一次。
 *  gotCover=true 表示这一次真的补到了一张新封面（调用方知道）。 */
function refreshAfterMeta(t, { gotCover = false } = {}) {
  const id = t.id;
  if (player.currentId === id) {
    renderNowCover(t);
    /* 补下来什么就亮什么 —— **不**看歌词栏开没开。
       迷你窗读的是同一份 ui.lyrics：面板关着（迷你模式就是这样）的时候
       如果不刷新，小窗会一直挂着这一首的老歌词。 */
    loadLyrics(t);
  }
  applyCoverToDom(id, artOf(id));

  /* 专辑 / 艺人卡片「用哪一首当封面」是渲染那一刻按账本挑的
     （见 Library._hasArt）。这一首刚拿到图，代表席位可能换成它 ——
     而它的卡片当时画的是 data-cover-need="" 的占位块，
     applyCoverToDom 按 id 找，认不出这个空键。
     只在这一屏、且确实补到了新图时才重画：批量补全时不会每首重排一次网格。 */
  if (gotCover && (ui.view === 'albums' || ui.view === 'artists')) renderMain();
  // 迷你窗的封面走 renderNowCover 那条线，那里会重新推
}

/* —— 批量：进度条 + 两路并发 + 可停止 ——
   并发 2 是刻意的：这是别人的公开接口，不是自家后端。
   一首一首慢慢来，对端不会有压力，本地也不会因为几十个并发把内存顶起来。 */
const META_BATCH_GAP_MS = 300;

function metaBarEl() { return $('#metaBar'); }

/** 只改字（筛选阶段的进度用它；那时候还算不出百分比，进度条留着不动） */
function setMetaBarText(text) {
  const el = metaBarEl();
  if (!el) return;
  el.classList.add('on');
  const txt = el.querySelector('.mb-text');
  if (txt) txt.textContent = text;
}

function showMetaBar(done, total, got, what) {
  const el = metaBarEl();
  if (!el) return;
  el.classList.add('on');
  const pct = total ? Math.round((done / total) * 100) : 0;
  const fill = el.querySelector('.mb-fill');
  const txt = el.querySelector('.mb-text');
  if (fill) fill.style.width = pct + '%';
  if (txt) txt.textContent = `正在补${what || '封面/歌词/信息'} ${done}/${total} · 已补上 ${got}`;
}

function hideMetaBar() {
  const el = metaBarEl();
  if (el) el.classList.remove('on');
}

function stopMetaBatch() {
  if (!ui.metaRunning) return;
  ui.metaRunning = false;
  hideMetaBar();
  toast('已停止补全', 'info', 2000);
}

/**
 * 批量补缺。先筛一遍「真的缺什么」，再动手 ——
 * 几百首里可能一大半都是齐的，不筛的话白跑一堆请求。
 */
async function autoMetaBatch(list, { label = '当前列表', only = '' } = {}) {
  if (ui.metaRunning) { toast('已经有一批在补了', 'info', 2000); return; }
  const all = (list || []).filter(Boolean);
  if (!all.length) { toast('没有可以补的歌', 'info', 2000); return; }

  // only='tags' → 这一批只补歌曲信息（专辑 / 艺人 / 年份），不碰封面和歌词
  const what = only === 'tags' ? '歌曲信息' : '封面/歌词/信息';
  const wanted = (n) => (only === 'tags' ? !!n.tags : !!n.any);

  ui.metaRunning = true;
  showMetaBar(0, all.length, 0, what);
  toast(`正在检查「${label}」缺什么…`, 'info', 2200);

  // 筛选阶段（只读盘，不发请求）
  const targets = [];
  let checked = 0;
  for (const t of all) {
    if (!ui.metaRunning) break;
    const n = await metaNeedsDeep(t);
    if (n && wanted(n)) targets.push(t);
    checked++;
    if (checked % 5 === 0) setMetaBarText(`正在检查「${label}」缺什么 ${checked}/${all.length}…`);
  }

  if (!ui.metaRunning) { ui.metaRunning = false; hideMetaBar(); return; }
  if (!targets.length) {
    ui.metaRunning = false;
    hideMetaBar();
    toast(`「${label}」里 ${all.length} 首都不缺${only === 'tags' ? '歌曲信息' : ''}，不用补`, 'ok', 3000);
    return;
  }

  showMetaBar(0, targets.length, 0, what);
  let cursor = 0, got = 0, missed = 0;

  const worker = async () => {
    while (ui.metaRunning) {
      const i = cursor++;
      if (i >= targets.length) return;
      const r = await autoMetaOne(targets[i], { silent: true });
      if (r && r.ok) got++; else missed++;
      showMetaBar(i + 1, targets.length, got, what);
      // 每首之间喘一口，别把人家接口当自家用
      await new Promise((res) => setTimeout(res, META_BATCH_GAP_MS));
    }
  };
  await Promise.all(Array.from({ length: 2 }, worker));

  const stopped = ui.metaRunning === false && cursor < targets.length;
  ui.metaRunning = false;
  hideMetaBar();
  // 补下来的专辑/年份会改变专辑聚类，列表必须整片重画，否则还显示「未知专辑」
  renderAll();
  toast(
    stopped
      ? `已停止：补上 ${got} 首，还有 ${targets.length - cursor} 首没轮到`
      : `补全完成：补上 ${got} 首，${missed} 首没匹配到可信结果`,
    got ? 'ok' : 'info', 4200
  );

  /* ── v2.5.0：补完一批，顺手问一句「要不要写进曲库」──
     为什么要在这里问，而不是让用户自己去设置页找：
       补全只是把数据拿到本地，**曲库里的歌名还是文件名那串**，
       用户看到的就是「补了跟没补一样」。这一问才把后半程接上。
     只在**真补到了东西**（got>0）时问 —— 一首都补不上还弹窗是骚扰。
     try/catch 包住：弹窗/备份出问题不能把「补全完成」这个结果带崩。 */
  if (got && lib.settings.autoMetaAskReplace !== false) {
    try { await runMetaReplace({ ask: true }); }
    catch (_) { /* 问不动就算了，补全本身已经完成 */ }
    refreshBackupTip();
  }
}

/** 播放到一首缺歌的歌时顺手补一下（后台，不打断播放） */
function maybeAutoMeta(id) {
  if (!lib.settings.autoMetaOnPlay) return;
  if (!window.anp || !window.anp.autoFetch) return;
  const t = lib.get(id);
  if (!t) return;
  // 不 await：这是后台的事，不能挂在切歌路径上
  autoMetaOne(t, { silent: true }).catch(() => {});
}

/** 启动时把主进程那份账本读回来，否则重启后封面全没了 */
async function loadFetched() {
  if (!window.anp || !window.anp.fetchedList) return;
  try {
    const r = await window.anp.fetchedList();
    if (r && r.ok) ui.fetched = r.items || {};
  } catch (_) { /* 读不到就当没有，不影响播放 */ }
  await loadArtistAvatars();
  /* ★ 启动打点（v2.5.4）：这一段的耗时方差很大（实测 253~715ms），
     怀疑是磁盘 IO —— 要读本地账本和头像文件。
     所以这里打一个点，好把「首屏业务」这段拆开看：
       boot:lib-load → boot:theme → boot:launcher → boot:fetched → …
     到底是哪一步在等磁盘，一眼就看出来。 */
  try { window.anp.bootMark('boot:fetched'); } catch (e) { /* noop */ }
}

/* 艺人头像同理：启动时把已缓存的那几张读进内存。
   不读的话每次进艺人页都要发一轮请求才能画出来 —— 而这些图明明就在本地。
   读失败不重试：那说明是缓存目录出了问题，发请求也补不回来。 */
async function loadArtistAvatars() {
  if (!window.anp || !window.anp.artistAvatarList) return;
  try {
    const r = await window.anp.artistAvatarList();
    if (!r || !r.ok) return;
    for (const [name, v] of Object.entries(r.items || {})) {
      if (v && v.path) artistAvatars.set(avatarKey(name), { url: artUrlOf(v.path) });
    }
  } catch (_) { /* 读不到就当没有，艺人卡退回字母块 */ }
}

/** 设置页里那块「已缓存 N 首 · X MB」 */
async function refreshMetaStats() {
  const el = $('#metaStats');
  if (!el || !window.anp || !window.anp.fetchedStats) return;
  try {
    const s = await window.anp.fetchedStats();
    if (!s || !s.ok) { el.textContent = '读不到'; return; }
    if (!s.songs) { el.textContent = '还没有补过任何一首'; return; }
    el.textContent = `已补 ${s.songs} 首 · 歌词 ${s.lrc} 份 · 封面 ${s.cover} 张 · 共 ${fmtBytes(s.bytes)}`;
  } catch (_) { el.textContent = '读不到'; }
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
}

/* ══════════════════ 「一键替换曲库信息」（v2.5.0）══════════════════

   以前补全只做一半：封面歌词落到缓存、专辑艺人年份写进手改层，
   **歌名永远是文件名那串**（「大哥 - 卫兰」），专辑页里也就一直显示整串。
   这里补上后半程：把补回来的信息正式写进曲库，歌名换成纯歌名。

   四道闸，少一道都会出事：
     ① **先确认**（askConfirm 里列出样例）—— 一次改几十首，用户有权先看见；
     ② **先备份**（备份没写成功就一个字段都不改）；
     ③ **只填空、歌名只改"看得出是整串"的**（规则在 js/meta-replace.js 里，
        判据逐条盯着）；
     ④ **能一键还原**（备份里存了改前的 _ov，还原时原样写回 / 没有就清干净）。

   ⚠ 顺序不能反：备份 → 写入。反过来就是"先斩后奏"，中途失败没法收拾。 */

/** 曲目按 trackKey 索引一份（替换/还原都要按路径找回曲目：id 里含 mtime，会变） */
function tracksByKey() {
  const m = new Map();
  for (const t of lib.all()) m.set(trackKey(t), t);
  return m;
}

/**
 * 一键替换。
 * @param {{ask?:boolean}} [opts] ask=false 时不弹确认（供判据/自检直接跑）
 * @param {boolean} [opts.fetchFirst] 先联网补全缺的歌名（默认 true）
 */
async function runMetaReplace({ ask = true, fetchFirst = true, fetchOnly = false } = {}) {
  if (!window.anp || !window.anp.metaBackupWrite) {
    toast('这版内核没有备份接口，为了安全不改', 'warn', 3600);
    return { ok: false, reason: 'no-ipc' };
  }

  /* ── v2.5.3：先把「还没查过」的歌查一遍 ──────────────────────────
     用户报「还是没有改歌曲名，依旧源文件名」。查下来规则（shouldTakeTitle）
     本身没问题，坏的是**流程**：
       纯歌名只有**联网查过**才会进账本（metadata-net 的 index.json）；
       没查过的歌，账本里连条目都没有 → buildPlan 直接跳过它。
     实测 44 首曲库只有 16 首在账本里，其余 28 首静默跳过 ——
     「大哥 - 卫兰」正在其中。用户点完一看「歌名还是源文件名」，完全合理。

     所以这里先补一次网：只查「歌名像整串」且「账本里没有纯歌名」的那些，
     查完再建计划。查不上的（匹配不到可信结果）照样跳过，但**要告诉用户**，
     不能让它静悄悄地不动。 */
  let fetchedCount = 0;
  let fetchFailed = 0;
  /* ★ v2.5.4：动态 import 兑现点。
     这一行 await 会去下载+解析 meta-replace.js（18KB）——
     只在用户真的点了「一键替换」时才发生，启动路径上不付这个代价。 */
  const MR = await metaReplace();
  if (fetchFirst) {
    const split = MR.splitForReplace(lib.all(), ui.fetched, { keyOf: trackKey });
    if (split.needFetch.length) {
      const list = split.needFetch;
      toast(`先查 ${list.length} 首的歌名…`, 'info', 2200);
      showMetaBar(0, list.length, 0, '歌名');
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        try {
          const r = await autoMetaOne(t, { silent: true, only: 'name' });
          if (r && r.ok) fetchedCount++;
          else fetchFailed++;
        } catch (_) { fetchFailed++; }
        showMetaBar(i + 1, list.length, fetchedCount, '歌名');
      }
      hideMetaBar();
    }
  }

  const { items, stats } = MR.buildPlan(lib.all(), ui.fetched, { keyOf: trackKey });

  /* ★ fetchOnly：只补全、**不替换**。
     给自检用 —— 「联网补查这一步到底走没走」要能单独验，
     而自检不该拿用户的真曲库去跑一次真替换。
     ★ 这不是「为了测试开后门」：这条路的每一步（查 → 建计划 → 备份 → 写）
       和用户点的按钮**完全一样**，只是到最后一步不写。
     ★ fetchOnly 时也**不弹窗**（弹窗是替换的一部分，
       补全这一步没有「要不要改」要问）。 */
  if (fetchOnly) {
    return {
      ok: true, fetchOnly: true, fetched: fetchedCount, failed: fetchFailed,
      skippedNoFetch: stats.skippedNoFetch, planned: items.length, scanned: stats.scanned
    };
  }

  if (!items.length) {
    const why = stats.skippedNoFetch
      ? `补全账本里还没有可用的信息（${stats.scanned} 首里 ${stats.skippedNoFetch} 首还没补过）`
      : '补回来的信息和曲库里的一样，不用替换';
    toast(why, 'info', 3600);
    return { ok: false, reason: 'nothing', fetched: fetchedCount, failed: fetchFailed };
  }

  if (ask) {
    const { head, more } = MR.planSummary(items, 4);
    const ok = await askConfirm({
      title: `替换 ${items.length} 首的曲库信息？`,
      body: `会把补回来的歌名 / 艺人 / 专辑 / 年份写进曲库`
        + (stats.title ? `，其中 ${stats.title} 首的歌名会换成纯歌名` : '')
        + '。改之前自动备份一份，随时能一键还原。',
      lines: head.concat(more ? [`…还有 ${more} 首`] : []),
      ok: '一键替换'
    });
    if (!ok) return { ok: false, reason: 'cancel' };
  }

  /* ② 备份先于写入。返回不 ok 就**中止**，一个字段都不改 ——
     "改了但没备份"是最坏的结果：用户以为能还原，其实还原不了。 */
  const bw = await window.anp.metaBackupWrite(MR.backupDoc(items, new Date().toISOString()));
  if (!bw || !bw.ok) {
    toast(`备份没写成功，已中止（一个字段都没改）：${(bw && bw.error) || '未知原因'}`, 'warn', 5600);
    return { ok: false, reason: 'backup', error: (bw && bw.error) || '' };
  }

  const byKey = tracksByKey();
  let n = 0;
  for (const it of items) {
    const t = byKey.get(it.key);
    if (!t) continue;
    /* setTrackInfo 是**整份覆盖** _ov → 必须把已有的手改值一起带上（含 genre），
       否则替换会顺手抹掉用户先前手改过的字段。mergePatch 干的就是这件事。 */
    if (lib.setTrackInfo(t.id, MR.mergePatch(it, t._ov || null))) n++;
  }
  renderAll();
  refreshMetaStats();
  // 正在播的那首可能就被改了（歌名/专辑）→ 播放条与歌词来源要跟着刷新
  const cur = lib.get(player.currentId);
  if (cur) { syncPlayerUI(); loadLyrics(cur); }
  /* 查不到的那些要**说出来** —— 静悄悄地不动，用户只会觉得「这功能没用」，
     然后再点一次（这正是 v2.5.2 之前的处境）。 */
  const missNote = stats.skippedNoFetch
    ? ` · ${stats.skippedNoFetch} 首没查到可信结果，歌名保持原样`
    : '';
  toast(`已替换 ${n} 首的曲库信息 · 备份 ${bw.name}${missNote}`, 'ok', stats.skippedNoFetch ? 5600 : 4200);
  return {
    ok: true, count: n, backup: bw.file, name: bw.name,
    fetched: fetchedCount, failed: fetchFailed, skippedNoFetch: stats.skippedNoFetch
  };
}

/**
 * 扫描发现了新歌 → 问一句「要不要把歌名整理成纯歌名」。
 *
 * ── 为什么挂在扫描后面（v2.5.4）──────────────────────────────
 *   用户原话：「打开应用，按之前的记忆来。如果手动扫描增加了新的曲目，
 *   有个弹窗出来问要不要替换歌曲信息（一键非一个一个选）」。
 *
 *   改之前这条路是**断的**，实测证据：
 *     · 账本 19 条里 16 条有纯歌名（「樱花树下」「大哥」都在里面）；
 *     · 而 `%APPDATA%/an-player/meta-backup/` **整个目录不存在**
 *       ⇒「一键替换」一次都没成功执行过。
 *   断在哪：弹窗只挂在 `autoMetaBatch()`（用户自己点「扫描全库」）后面，
 *   而默认 `autoMetaAfterScan=false`、播放时只静默补一首、不弹窗。
 *   → 用户正常用应用，那个弹窗**永远不会出现**，
 *     纯歌名就一直躺在账本里，列表显示的还是文件名那串。
 *
 * ── 为什么不先联网再问────────────────────────────────────────
 *   ① 用户要的是「一键」，等 N 首歌联网 round-trip 会把界面挂住；
 *   ② v2.5.4 起本地就能拆（localSplitTitle：拿艺人字段交叉验证方向），
 *      账本里已补过的信息照样填空 —— 不联网也能把大多数歌名改对。
 *   想更深（补封面/歌词）用设置里的「扫描全库」，那条路照旧先问再改。
 *
 * ── 三道闸────────────────────────────────────────────────────
 *   ① **有新歌才问**（added>0），而且**真有能改的才问** ——
 *      弹一个「什么都做不了」的窗是纯骚扰；
 *   ② **先备份再写**（runMetaReplace 里已经这么做了，直接复用整条路）；
 *   ③ **能取消**（默认就是问，用户点「暂不」一个字段都不动）。
 *
 * @param {number} added 这次扫描新增的曲目数
 * @param {{delay?:number}} [opts] delay>0 时等一会儿再问（启动时的静默扫描用，
 *        免得模态框抢在首屏画完之前蹦出来）
 */
async function askMetaReplaceAfterScan(added, { delay = 0 } = {}) {
  if (!added || added <= 0) return { ok: false, reason: 'no-new' };
  if (!window.anp || !window.anp.metaBackupWrite) return { ok: false, reason: 'no-ipc' };
  /* 用户在设置里关掉了「补完问一句」→ 那就谁都不问（那个开关就是这个意思） */
  if (lib.settings.autoMetaAskReplace === false) return { ok: false, reason: 'off' };

  const MR = await metaReplace();
  /* 先建一份**不写入**的计划，只为数出「有几首真能改」。
     注意这里必须用和 runMetaReplace 同一套 keyOf，否则两边的条目对不上。 */
  const { items, stats } = MR.buildPlan(lib.all(), ui.fetched, { keyOf: trackKey });
  if (!items.length) return { ok: false, reason: 'nothing', scanned: stats.scanned };

  if (delay > 0) await new Promise((r) => setTimeout(r, delay));

  const { head, more } = MR.planSummary(items, 5);
  /* stats.title 里既有账本改的也有本地拆的，分开说 ——
     用户有权知道「这 N 首是一次网络都没发就改的」。
     ★ 文案不能说「其中 N 首」—— items 是**整座曲库**里能改的条数，
       可能比本次新增的还多（曲库里早就躺着没整理的旧歌）。
       实测踩过：扫描新增 5 首，弹窗写「其中 8 首能整理」，8>5 说不通。 */
  const fromLedger = Math.max(0, stats.title - stats.local);
  const bits = [];
  if (stats.local) bits.push(`${stats.local} 首不联网就能拆成纯歌名`);
  if (fromLedger) bits.push(`${fromLedger} 首用已补全的信息`);
  const ok = await askConfirm({
    title: `要把这 ${items.length} 首的歌名换成纯歌名吗？`,
    body: `扫描到 ${added} 首新歌；曲库里共有 ${items.length} 首能整理`
      + (bits.length ? `（${bits.join('，')}）` : '')
      + '。改之前自动备份一份，随时能一键还原。',
    lines: head.concat(more ? [`…还有 ${more} 首`] : []),
    ok: '一键替换',
    cancel: '暂不'
  });
  if (!ok) return { ok: false, reason: 'cancel' };

  /* 复用一键替换的整条路（备份 → 写入 → 刷新），但 fetchFirst=false：
     这一问要的是「点完立刻看到结果」，不该让用户盯着进度条等网络。 */
  return runMetaReplace({ ask: false, fetchFirst: false });
}

/**
 * 一键还原到**最近一份**替换备份。
 * 备份目录里有多份时，还原的是最新那份（文件名带时间戳，按名排序）。
 * 「打开备份目录」给需要挑旧一份的人自己拿。
 */
async function runMetaRestore() {
  if (!window.anp || !window.anp.metaBackupList) {
    toast('这版内核没有备份接口', 'warn', 3000);
    return { ok: false, reason: 'no-ipc' };
  }
  const ls = await window.anp.metaBackupList();
  if (!ls || !ls.ok) { toast('读不到备份目录', 'warn', 3200); return { ok: false, reason: 'list' }; }
  if (!ls.items || !ls.items.length) {
    toast('还没有备份：替换之前会自动生成一份', 'info', 3600);
    return { ok: false, reason: 'empty' };
  }
  const last = ls.items[0];
  const when = last.at ? new Date(last.at) : null;
  const ok = await askConfirm({
    title: '还原到替换前？',
    body: `会把 ${last.count} 首歌曲的信息还原成这份备份里的样子`
      + (when && !isNaN(when.getTime()) ? `（备份于 ${fmtDateTime(when)}）` : '')
      + '。只改曲库里的文字，不动你的音乐文件。',
    lines: [`备份文件：${last.name}`, `备份目录里还有 ${Math.max(0, ls.items.length - 1)} 份更早的`],
    ok: '一键还原'
  });
  if (!ok) return { ok: false, reason: 'cancel' };

  const r = await window.anp.metaBackupRead(last.file);
  if (!r || !r.ok) { toast('备份读不出来', 'warn', 3600); return { ok: false, reason: 'read' }; }
  /* ★ v2.5.4：动态 import 兑现点（还原这条路也是懒的）。 */
  const MR = await metaReplace();
  const v = MR.validateBackup(r.doc);
  /* 一份不合格就整份拒绝 —— "还原了一半"是最难收拾的状态。 */
  if (!v.ok) { toast(`备份不可用：${v.error}`, 'warn', 5600); return { ok: false, reason: 'invalid' }; }

  const byKey = tracksByKey();
  let n = 0, gone = 0;
  for (const it of v.items) {
    const t = byKey.get(it.key) || byKey.get(String(it.path || '').replace(/\//g, '\\').toLowerCase());
    if (!t) { gone++; continue; }
    const patch = MR.restorePatch(it);
    /* 替换前有手改 → 把那份 _ov 原样写回；
       替换前没有手改 → clearTrackInfo 彻底回落到文件标签
       （写空串只会留一个空 _ov，看着像"还有手改"，还会挡住后续补全）。 */
    if (patch) lib.setTrackInfo(t.id, patch);
    else lib.clearTrackInfo(t.id);
    n++;
  }
  renderAll();
  refreshMetaStats();
  const cur = lib.get(player.currentId);
  if (cur) { syncPlayerUI(); loadLyrics(cur); }
  toast(`已还原 ${n} 首的信息${gone ? `（${gone} 首已不在曲库）` : ''}`, 'ok', 4200);
  return { ok: true, count: n, gone };
}

/** 设置页「还原到替换前」那一行的说明：最近一份备份什么时候、几首 */
async function refreshBackupTip() {
  const el = $('#metaBackupTip');
  if (!el || !window.anp || !window.anp.metaBackupList) return;
  try {
    const r = await window.anp.metaBackupList();
    if (!r || !r.ok) { el.textContent = '读不到备份目录'; return; }
    const k = (r.items || []).length;
    if (!k) { el.textContent = '还没有备份（替换之前会自动存一份）'; return; }
    const last = r.items[0];
    const d = last.at ? new Date(last.at) : null;
    el.textContent = `最近一份：${d && !isNaN(d.getTime()) ? fmtDateTime(d) : last.name}`
      + ` · ${last.count} 首 · 共 ${k} 份`;
  } catch (_) { el.textContent = '读不到备份目录'; }
}

/** 设置页里用：2026-10-25 18:02 */
function fmtDateTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 清掉一首歌补回来的封面/歌词（不影响曲库、不影响音乐文件本身）。
 *  quiet=true 时连 toast 都不弹 —— 「重新找」那条路要在中间静默用一次。
 *  dropCustom=true 时连「用户自己换的那张封面」一起撤 —— 不撤的话，
 *  重搜就算搜到了也填不进来（metaNeeds 会认为「已经有封面了」），
 *  用户点了「重新找」却什么都没变，比不给他这个按钮更让人困惑。 */
async function clearMetaOf(t, { quiet = false, dropCustom = false } = {}) {
  if (!t || !window.anp || !window.anp.fetchedClear) return false;
  const key = trackKey(t);
  if (!fetchedOf(t) && !(dropCustom && lib.coverOf(t.id))) {
    if (!quiet) toast('这首歌没有补过东西', 'info', 2000);
    return false;
  }
  if (dropCustom && lib.coverOf(t.id)) lib.removeCover(t.id);
  const r = await window.anp.fetchedClear(key).catch(() => null);
  if (!r || !r.ok) { if (!quiet) toast('清不掉，可能文件被占用了', 'warn', 2600); return false; }
  delete ui.fetched[key];
  // 封面没了要立刻反映出来，否则界面上还挂着那张图，用户以为没清掉
  if (player.currentId === t.id) {
    renderNowCover(t);
    // 同上：清掉之后 ui.lyrics 也得跟着变，迷你窗才不会再显示已经被清掉的那份
    loadLyrics(t);
  }
  renderAll();
  if (!quiet) toast('已清掉这首补回来的内容', 'ok', 2200);
  return true;
}

function updateVolIcon() {
  const v = player.muted ? 0 : player.volume;
  const ico = $('#volIco');
  const btn = $('#muteBtn');
  btn.classList.toggle('on', player.muted || v === 0);
  if (v === 0 || player.muted) {
    ico.innerHTML = '<path d="M11 5L6 9H3v6h3l5 4z"/><path d="M17 9l4 6M21 9l-4 6"/>';
  } else if (v < 0.45) {
    ico.innerHTML = '<path d="M11 5L6 9H3v6h3l5 4z"/><path d="M15.5 9.5a3.5 3.5 0 0 1 0 5"/>';
  } else {
    ico.innerHTML = '<path d="M11 5L6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>';
  }
}

function setSliderRatio(sel, fillSel, knobSel, ratio) {
  const r = Math.max(0, Math.min(1, ratio || 0));
  const pct = (r * 100).toFixed(3) + '%';
  $(fillSel).style.width = pct;
  $(knobSel).style.left = pct;
}

/* ══════════════════ 播放动作 ══════════════════ */

function playTracks(tracks, startIndex = 0, { shuffle = false, force = false, ordered = false } = {}) {
  const ids = tracks.map((t) => t.id);
  if (!ids.length) return;
  const prevShuffle = player.shuffle;
  if (shuffle) player.setShuffle(true);
  const i0 = Math.max(0, Math.min(ids.length - 1, startIndex));

  /* 播放保护：点的正是正在播的那首 → 只换队列，音频一动不动。
     走 setQueue 会重新赋一次 audio.src，那就是从 0 秒开始，还会卡一下；
     在列表里点一下自己正在听的歌就断掉重来，是最招人烦的一种误操作。
     暂停着的话顺手续播 —— 点当前这首多半就是想让它继续。

     force = 真正的「从头来一遍」（点「播放全部」这类明确指令），
     这时即便第一首正好是正在播的，也照常重载。 */
  if (!force && ids[i0] && ids[i0] === player.currentId) {
    player.replaceOrder(ids, i0, ordered);
    if (!player.playing) player.play();
  } else {
    player.setQueue(ids, startIndex, true, ordered);
  }

  if (!shuffle && prevShuffle !== player.shuffle) { /* 保留用户设置 */ }
  syncPlayerUI();
  renderQueue();
  persistQueue();
}

function contextTracks() { return currentTracks(); }

// Media keys, the mini-player and the main play button use the same first song.
function togglePlayback() {
  if (player.currentId) player.toggle();
  else if (ui.view === 'desk' && !q1()) desk.start();
  else if (ui.view === 'atlas' && !q1()) atlas.start();
  else if (ui.view === 'bookmarks') desk.playFirst();
  else if (lib.size) playAll();
}

/* 起播用的一律是「你正在看的这个列表」——所见即所播。
   以前不是这样：只要「当前播放组」不是「全部音乐」，
   「播放全部 / 随机播放」就会改从那一组取曲。后果是在「全部音乐」
   里点「播放全部」，实际只播了某个组的十几首，看着就像坏了。
   那个开关连同取曲那层已经整个删掉，「当前播放组」现在只剩标记作用。 */

function playAll() {
  const list = sortCurrent(currentTracks());
  if (!list.length) {
    // 别静默失败 —— 空列表是最常见的「点了没反应」来源
    toast('这里没有可播放的曲目', 'warn', 2600);
    return;
  }
  // 「播放全部」是明确要从头来的指令，force 掉上面那条保护
  playTracks(list, 0, { force: true });
  toast(`播放 ${list.length} 首`, 'ok', 1400);
}

function shuffleAll() {
  const list = currentTracks();
  if (!list.length) { toast('这里没有可播放的曲目', 'warn', 2200); return; }
  player.setShuffle(true);
  player.setQueue(list.map((t) => t.id), Math.floor(Math.random() * list.length), true);
  syncPlayerUI(); renderQueue(); persistQueue();
  toast('已开启随机播放', 'ok', 1400);
}

function queueAll({ next = false } = {}) {
  const list = sortCurrent(contextTracks());
  if (!list.length) return;
  const n = player.addToQueue(list.map((t) => t.id), { next });
  changeQueueTab('queue'); persistQueue();
  toast(n ? `已加入 ${n} 首到队列` : '这些歌已经在队列里了', n ? 'ok' : 'info', 1600);
  if (!document.body.classList.contains('queue-open')) toggleQueue(true);
}

/* ══════════════════ 队列持久化 ══════════════════ */

const LS_QUEUE = 'anplayer.queue.v1';
const LS_POSITION = 'anplayer.position.v1';
let lastPositionSave = 0;
let queueRestored = false;

/* 「启动时接上上次没播完的」是否开启。整份代码只认这一个判断 ——
   设置页那个下拉、持久化、恢复三处都走它，避免各写各的读法。 */
const resumeOnStart = () => lib.settings.startupMode !== 'empty';

// Save only a tiny position checkpoint as audio advances. A queue can contain
// tens of thousands of IDs; serialize it on changes and on a clean exit.
function savePosition() {
  if (!resumeOnStart() || !player.mediaReady) return;
  lastPositionSave = Date.now();
  try {
    localStorage.setItem(LS_POSITION, JSON.stringify({
      id: player.currentId, pos: player.audio.ended ? 0 : player.audio.currentTime || 0
    }));
  } catch (_) { /* keep playing even when storage is full */ }
}

function saveQueueNow() {
  if (!resumeOnStart()) return;
  if (!queueRestored) return;
  try {
    const pos = player.mediaReady && !player.audio.ended ? player.audio.currentTime || 0 : 0;
    localStorage.setItem(LS_QUEUE, JSON.stringify({
      order: player.order, currentId: player.currentId, currentKey: trackKey(lib.get(player.currentId)), pos
    }));
    localStorage.removeItem(LS_POSITION);
    lastPositionSave = Date.now();
  } catch (_) { /* noop */ }
}
const persistQueue = debounce(saveQueueNow, 600);

function restoreQueue() {
  queueRestored = true;
  if (!resumeOnStart()) return;
  try {
    const raw = localStorage.getItem(LS_QUEUE);
    if (!raw) return;
    const d = JSON.parse(raw);
    if (!d || !Array.isArray(d.order)) return;
    try {
      const last = JSON.parse(localStorage.getItem(LS_POSITION));
      if (last && last.id === d.currentId && Number.isFinite(last.pos)) d.pos = last.pos;
    } catch (_) { /* old queue files have no separate checkpoint */ }
    if (d.currentId && !lib.get(d.currentId) && d.currentKey) {
      const found = lib.all().find(t => trackKey(t) === d.currentKey);
      if (found) {
        d.order = d.order.map(id => id === d.currentId ? found.id : id);
        d.currentId = found.id;
      }
    }
    const order = d.order.filter((id) => lib.tracks.has(id));
    if (!order.length) return;
    player.order = order;
    const idx = d.currentId ? order.indexOf(d.currentId) : 0;
    player.cursor = idx >= 0 ? idx : 0;
    player.currentId = order[player.cursor];
    const restoredId = player.currentId;
    player.audio.src = window.anp.artUrl(lib.get(player.currentId).path);
    player.audio.load();
    if (Number.isFinite(d.pos) && d.pos > 0 && d.currentId === restoredId) {
      const seekOnce = () => {
        if (player.currentId === restoredId && !player.audio.seeking && !player.segment &&
            !player.audio.currentTime && d.pos < player.audio.duration - .05) {
          try { player.audio.currentTime = d.pos; } catch (_) {}
        }
        player.audio.removeEventListener('loadedmetadata', seekOnce);
      };
      player.audio.addEventListener('loadedmetadata', seekOnce);
    }
    /* ★ 把「在放什么」也画到界面上。
       这一段走的是**绕过换歌事件**的路（直接改 player.currentId，不触发
       player.on('track')），所以界面那一侧压根不知道有人已经就位了：
       点播放键确实会接着放，但顶部、播放条、封面、歌词全是空的 ——
       用户看到的是「有声音、没信息」。三件事各自补上：
         · syncPlayerUI —— 标题 / 歌手 / 封面 / 进度条
         · markPlayingRow —— 列表里那一行的高亮
         · loadLyrics —— 歌词（迷你窗也读这一份） */
    syncPlayerUI();
    markPlayingRow(player.currentId);
    loadLyrics(lib.get(player.currentId));
    desk.syncTrack();
    renderQueue();
    persistHint();
  } catch (_) { /* noop */ }
}

let _hintShown = false;
function persistHint() {
  if (_hintShown) return;
  _hintShown = true;
  const p = player.currentId;
  if (!p) return;
  const t = lib.get(p);
  if (t) toast('已恢复上次的播放队列，点播放继续', 'info', 2600, {
    label: '直接播放',
    fn: () => player.play()
  });
}

/* ══════════════════ 歌词 ══════════════════ */

/* ── 「换前 / 换后」的选择（v2.5.0）──
   一首歌可能同时有两份歌词：文件里带来的（内嵌 / 同目录 .lrc）= **换前**，
   联网补回来的 = **换后**。以前是固定顺序（有内嵌就不看补回来的），
   右上角只是个说明标签。现在两份都在时那个标签变成可点的切换器。

   选择**存在 localStorage、和曲库分开**（键 anplayer.lyricsrc.v1）：
     · 它不是曲目信息，塞进 _ov 会让「编辑歌曲信息」里多出莫名其妙的字段；
     · 清空曲库重扫时它不该丢 —— 那是用户的偏好，不是文件属性。
   没切过的歌走 lyric-src.js 里的默认（换前优先，与旧行为一致）。 */
const LS_LYRIC_SRC = 'anplayer.lyricsrc.v1';
let lyricSrcPref = (() => {
  try { return JSON.parse(localStorage.getItem(LS_LYRIC_SRC) || '{}') || {}; } catch (_) { return {}; }
})();
function saveLyricSrcPref() {
  try { localStorage.setItem(LS_LYRIC_SRC, JSON.stringify(lyricSrcPref)); } catch (_) { /* 存不下就只影响下次 */ }
}

/** 右上角那块：两份都有 → 两颗 chip；只有一份 → 还是原来那种说明标签 */
function renderLyricSrc(el, info) {
  if (!el) return;
  el.textContent = '';
  el.classList.remove('has-chips');
  ui.lyricAvail = null;
  if (!info || (!info.hasOrig && !info.hasNet)) return;

  ui.lyricAvail = { key: info.key || '', hasOrig: !!info.hasOrig, hasNet: !!info.hasNet, active: info.active || '' };
  const chips = chipsFor({ hasOrig: info.hasOrig, hasNet: info.hasNet, active: info.active });
  if (!chips.length) return;

  if (chips.length === 1) {
    /* 只有一份：沿用原来的说法（"内嵌时间轴"/"同目录 .lrc"/"补回来的歌词"），
       信息更具体；而且这一颗**不可点** —— 点了也没有另一份可换，
       做成按钮只会让人以为坏了。 */
    const one = chips[0].src === SRC_ORIG ? info.orig : info.net;
    el.textContent = (one && one.label) || '';
    return;
  }

  el.classList.add('has-chips');
  for (const c of chips) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ly-src-chip' + (c.on ? ' on' : '');
    b.setAttribute('data-action', 'lyric-src');
    b.setAttribute('data-arg', c.src);
    b.setAttribute('aria-pressed', c.on ? 'true' : 'false');
    const detail = c.src === SRC_ORIG
      ? ((info.orig && info.orig.label) || '文件里带的')
      : ((info.net && info.net.label) || '补回来的歌词');
    b.title = c.src === SRC_ORIG ? `换前：${detail}` : `换后：${detail}`;
    b.textContent = c.label;
    el.appendChild(b);
  }
}

let lyricStage = null;
const timedLyricAttempts = new Set();
function ensureWordLyrics(t) {
  if (!lib.settings.autoMetaOnPlay) return;
  if (!t || !lib.settings.lyricWordHighlight || ui.lyrics.some(line=>lyricHighlightStarts(line).length)) return;
  const key=trackKey(t);
  if(timedLyricAttempts.has(key) || fetchedOf(t)?.src?.lyric==='manual')return;
  timedLyricAttempts.add(key);
  autoMetaOne(t,{silent:true,only:'timed'}).catch(()=>{});
}
let scrollingHighlight = null;
let scrollingHighlightFrame = 0;
const lyricMotionPreference=matchMedia('(prefers-reduced-motion: reduce)');
lyricMotionPreference.addEventListener('change', () => {
  syncScrollingHighlight();
  syncStageMotionHint();
});

function syncStageMotionHint() {
  const hint = $('#lyStageMotionHint');
  const instant = Number(lib.settings.lyricAppearanceMs ?? 800) === 0;
  const reduced = lyricMotionPreference.matches;
  const message = reduced ? '系统已开启减少动态效果。'
    : instant ? '入场时长为零，整句立即显示。'
    : '切换时自动预览当前句。';
  if (hint.textContent !== message) hint.textContent = message;
  $('[data-action="stage-motion-replay"]').disabled = reduced || instant;
}

// Use the media clock for the opt-in whole-line effect, including a paused
// seek within one line. Never synthesize word timestamps from the text.
function syncLineFill() {
  if (document.documentElement.dataset.lyfx !== 'karaoke' || ui.lyricIndex < 0 ||
      lib.settings.lyricLayout === 'stage' || !$('#lyrics').classList.contains('open')) return;
  const idx = ui.lyricIndex, line = ui.lyrics[idx];
  const el = line && $(`#lyScroll [data-lyric="${idx}"]`);
  if (!el || el.classList.contains('ly-word-timed')) return;
  const duration = lyricLineDuration(line, ui.lyrics[idx+1], player.audio.duration);
  const paint = () => {
    const fraction = Math.min(1,Math.max(0,(player.audio.currentTime - line.t) / duration));
    el.style.setProperty('--ly-k',fraction.toFixed(4));
    if (fraction < 1 && player.playing && !document.hidden && !lyricMotionPreference.matches) {
      scrollingHighlightFrame = requestAnimationFrame(paint);
    }
  };
  paint();
}

function syncScrollingHighlight() {
  cancelAnimationFrame(scrollingHighlightFrame);
  scrollingHighlightFrame = 0;
  const line = lib.settings.lyricWordHighlight && lyricLayout(lib.settings.lyricLayout) !== 'stage' &&
    $('#lyrics').classList.contains('open') ? ui.lyrics[ui.lyricIndex] : null;
  const element = line ? $(`#lyScroll [data-lyric="${ui.lyricIndex}"]`) : null;
  if (scrollingHighlight && (scrollingHighlight.line !== line || scrollingHighlight.element !== element)) {
    scrollingHighlight.element.classList.remove('ly-word-timed');
    scrollingHighlight.primary.textContent = scrollingHighlight.line.text;
    scrollingHighlight = null;
  }
  if (!element) return syncLineFill();
  const primary = element.querySelector('.ly-ttml-primary') || element;
  const fontKey=getComputedStyle(primary).font;
  if (!scrollingHighlight || scrollingHighlight.fontKey!==fontKey || scrollingHighlight.appearanceMs !== lib.settings.lyricAppearanceMs || !Object.is(scrollingHighlight.duration,player.audio.duration)) {
    const starts = lyricHighlightStarts(line);
    if (!starts.length) return syncLineFill();
    const plan=createCuePlan(line,ui.lyrics[ui.lyricIndex+1],player.audio.duration,lib.settings.lyricAppearanceMs??800,true);
    if(plan.atomic){
      element.classList.remove('ly-word-timed');primary.textContent=line.text;scrollingHighlight=null;return;
    }
    const glyphs = lyricGlyphs(line.text).map(text => {
      const glyph = document.createElement('span');
      glyph.textContent = text;
      glyph.style.opacity='1';glyph.style.transform='none';
      return glyph;
    });
    primary.replaceChildren(...glyphs);
    element.classList.add('ly-word-timed');
    const widths=glyphs.map(glyph=>Math.max(.01,glyph.getBoundingClientRect().width));
    scrollingHighlight = { line, element, primary, starts, glyphs, widths,plan,fontKey, duration:player.audio.duration,appearanceMs:lib.settings.lyricAppearanceMs };
  }
  const elapsed = player.audio.currentTime - line.t;
  const { glyphs, plan, widths } = scrollingHighlight;
  const fills=lyricSweepFills(plan,elapsed,widths);
  glyphs.forEach((glyph, i) => {
    glyph.classList.toggle('ly-word-lit', fills[i]>=1);
    const scan=`${(fills[i]*100).toFixed(3)}%`;
    if(glyph.style.getPropertyValue('--ly-scan')!==scan)glyph.style.setProperty('--ly-scan',scan);
  });
  if (player.playing) scrollingHighlightFrame = requestAnimationFrame(syncScrollingHighlight);
}
let lyricShiftBase = null, lyricShiftSteps = 0;
function syncLyricRepairControls() {
  const repair = $('#lyRepair');
  if (repair.hidden) return;
  const track = lib.get(player.currentId);
  const canShift = !!track && ui.lyricTrackId === track.id && ui.lyrics.length > 0;
  const hasSaved = !!track && !!repairedLyric(trackKey(track));
  for (const button of repair.querySelectorAll('[data-action="lyric-shift"]')) button.disabled = !canShift;
  repair.querySelector('[data-action="lyric-shift-apply"]').disabled = !canShift || !lyricShiftSteps;
  repair.querySelector('[data-action="lyric-shift-cancel"]').disabled = !lyricShiftBase;
  repair.querySelector('[data-action="lyric-shift-restore"]').disabled = !hasSaved;
}
function resetLyricShift() {
  lyricShiftBase = null;
  lyricShiftSteps = 0;
  $('#lyShiftValue').textContent = '0.0 秒';
}
function previewLyricShift(steps){
  if(!ui.lyrics.length||ui.lyricTrackId!==player.currentId){toast('当前歌曲没有可调整的歌词时间轴','info');return;}
  if(!lyricShiftBase)lyricShiftBase=ui.lyrics;
  lyricShiftSteps=Math.max(-6000,Math.min(6000,lyricShiftSteps+steps));
  ui.lyrics=lyricShiftSteps ? shiftTimedLyrics(lyricShiftBase,lyricShiftSteps*.2) : lyricShiftBase;
  if (lyricShiftSteps) $('#lyShiftValue').textContent=(lyricShiftSteps>0?'+':'')+(lyricShiftSteps*.2).toFixed(1)+' 秒（预览）';
  else resetLyricShift();
  renderLyricLines($('#lyScroll'));
}
function syncLyricStage() {
  const panel = $('#lyrics');
  const layout = lyricLayout(lib.settings.lyricLayout);
  const stageMode = layout === 'stage';
  const enabled = stageMode && ui.lyrics.length > 0 && panel.classList.contains('open');
  if (!lyricStage) lyricStage = new LyricStage($('#lyStage'), player.audio);
  panel.classList.toggle('stage-mode', !!enabled);
  panel.dataset.lyLayout = layout;
  immersive.sync();
  for (const button of $$('#lySkins [data-action="lyric-layout"]')) {
    button.setAttribute('aria-pressed', String(button.dataset.arg === layout));
  }
  $('#lyStage').dataset.appearanceMs = String(lib.settings.lyricAppearanceMs ?? 800);
  $('#lyStage').dataset.wordHighlight = '0';
  $('#lyStage').dataset.stageStyle=lib.settings.lyricStageStyle||'inherit';
  $('#lyStage').dataset.stageMotion=lib.settings.lyricStageMotion||'none';
  $('#lyStage').dataset.stageGame=lib.settings.lyricStageGame?'1':'0';
  syncStageMotionHint();
  $('#lyOptionsMode').textContent = stageMode ? '舞台' : layout === 'immersive' ? '沉浸' : '滚动';
  const gamePreset = $('[data-action="stage-game-preset"]');
  const presetActive = lib.settings.lyricStageGame && lib.settings.lyricStageMotion === 'random' && lib.settings.lyricStageStyle === 'duotone';
  gamePreset.classList.toggle('on', Boolean(presetActive));
  gamePreset.textContent = presetActive ? '音游预设已应用' : '一键启用音游风格';
  panel.dataset.showCues = lib.settings.lyricShowCues === false ? '0' : '1';
  panel.dataset.showTitle = lib.settings.lyricShowTitle === false ? '0' : '1';
  lyricStage.update(ui.lyrics, ui.lyricIndex, !!enabled);
  syncLyricWordHint();
  syncScrollingHighlight();
}

async function loadLyrics(t) {
  resetLyricShift();
  const token = ++loadLyrics._token;
  if (ui.lyricTrackId !== t?.id && $('#lyFindInput')) closeAsk(null);
  ui.lyricTrackId = t?.id;
  ui.lyrics = [];
  ui.plainLyrics = [];
  renderLyricFind();
  ui.lyricIndex = -1;
  syncLyricRepairControls();
  syncLyricStage();
  // 换歌了：上一首攒下的「正在自己翻」状态不该带过来
  clearLyricHold();
  /* 换歌了：迷你窗上那行还是上一首的歌词，立刻让它下架。
     新歌词解析完由 syncLyric 顶上 —— 中间这一小段它会退回显示艺人名，
     比挂着上一首的最后一句强得多。 */
  pushMiniLine();
  const box = $('#lyScroll');
  const src = $('#lySrc');
  if (t && !box.querySelector('.ly-loading')) {
    box.innerHTML = '<div class="ly-loading" role="status">正在读取歌词…</div>';
  }
  if (!t) {
    renderLyricSrc(src, null);
    box.innerHTML = `<div class="ly-empty"><b>没有正在播放的歌</b></div>`;
    return;
  }

  const corrected=repairedLyric(trackKey(t));
  if(corrected){
    renderLyricSrc(src,null);ui.lyrics=Array.isArray(corrected) ? corrected : parseTimedLyrics(corrected);src.textContent='手动校时 · 已保存';
    renderLyricLines(box);syncLyricStage();return;
  }
  /* ① 换前之一：内嵌标签里的歌词 */
  let orig = null;
  if (t.lyrics && t.lyrics.trim()) {
    const parsed = parseTimedLyrics(t.lyrics);
    orig = parsed.length
      ? { kind: 'lrc', lines: parsed, label: '内嵌时间轴' }
      : { kind: 'text', text: t.lyrics, label: '内嵌文本' };
  }

  const key = trackKey(t);
  const fc = fetchedOf(t);
  const preview = !fc?.lrc ? orig : null;
  function showLyrics(use) {
    ui.lyrics = use.lines || [];
    ui.plainLyrics = use.kind === 'text' ? String(use.text).split(/\r?\n/).filter(x => x.trim()) : [];
    if (use.kind === 'lrc') renderLyricLines(box);
    else {
      box.innerHTML = ui.plainLyrics.map(x => `<div class="ly-line plain">${esc(x)}</div>`).join('');
      renderLyricFind();
    }
  }
  if (preview) {
    renderLyricSrc(src, { key, hasOrig: true, hasNet: false, active: SRC_ORIG, orig });
    showLyrics(preview);
  }

  /* 同目录 TTML 可补充普通内嵌歌词；没有内嵌时同时查找 LRC。 */
  if (!orig?.lines?.some(line => line.format === 'ttml' || lyricHighlightStarts(line).length)) {
    if (!preview) src.textContent = '查找中…';
    const found = await findLocalLyrics(window.anp, t, { ttmlOnly: !!orig });
    if (token !== loadLyrics._token) return;
    if (player.currentId !== t.id) return;
    if (found) {
      const format = found.lines[0].format === 'ttml' ? 'TTML' : 'LRC';
      orig = { kind: 'lrc', lines: found.lines, label: '同目录 ' + format };
    }
  }

  /* ③ 换后：联网补回来的那份（默认存在应用数据目录，也可以写进歌曲旁边）。
     以前这里是「内嵌没有才轮到它」，现在**两份都要读** ——
     否则右上角根本没法给用户切。多读一个本地文件，代价可以忽略。 */
  let net = null;
  if (fc && fc.lrc) {
    const text = await window.anp.readTextFile(fc.lrc).catch(() => null);
    if (token !== loadLyrics._token) return;
    if (player.currentId !== t.id) return;
    const parsed = parseTimedLyrics(text, fc.lrc);
    if (parsed.length) {
      net = {
        kind: 'lrc',
        lines: parsed,
        /* 来源要如实写。这份可能是你自己导入的 —— 标成「网易云歌词」
           等于告诉用户「这是搜来的，随时会被换掉」，而它其实不会被换。 */
        label: fc.src?.lyric === 'manual'
          ? (parsed[0].format === 'ttml' ? '手动指定 · TTML' : '手动指定') : '补回来的歌词'
      };
    }
  }

  const richer = net?.lines?.some(line=>lyricHighlightStarts(line).length) && !orig?.lines?.some(line=>lyricHighlightStarts(line).length);
  const active = pickSource({ hasOrig: !!orig, hasNet: !!net,
    pref: lyricSrcPref[key] || (richer || fc?.src?.lyric === 'manual' ? SRC_NET : '') });
  renderLyricSrc(src, { key, hasOrig: !!orig, hasNet: !!net, active, orig, net });

  if (!active) {
    ensureWordLyrics(t);
    // 4) 没有
    src.textContent = '未找到';
    box.innerHTML = `<div class="ly-empty">
    <b>这首歌还没有歌词</b>
    <span>把同名 <code>.lrc</code> 或 <code>.ttml</code> 放在歌曲旁边，也可以手动导入</span>
    <span style="margin-top:6px">设置 → 封面与歌词，可以让它自己上网找一份</span>
  </div>`;
    return;
  }

  const use = active === SRC_NET ? net : orig;
  if (use !== preview) showLyrics(use);
  if (use.kind === 'lrc') ensureWordLyrics(t);
}
loadLyrics._token = 0;

/* ── 自主浏览歌词的「免打扰」窗口 ──
   用户自己在歌词面板里翻的时候，播放位置照常前进、当前句照常换色，
   但**不**把页面拽回当前句 —— 否则刚滚到第 20 行想看看后面唱什么，
   下一秒就被拉回去了，等于没法浏览。
   规则：最后一次手动操作之后的 LYRIC_HOLD_MS 内不自动定位；
   静默满 3 秒才恢复跟随，并把这段冷却里错过的那一句补居中一次。 */
const LYRIC_HOLD_MS = 3000;
let lyricHoldUntil = 0;
let lyricHoldTimer = 0;
let lyricMissedScroll = false;

function lyricBrowsing() { return Date.now() < lyricHoldUntil; }

function setLyricResume(on) {
  const b = $('#lyResume');
  if (b) b.classList.toggle('show', !!on);
}

/** 用户在歌词区里动了手（滚轮 / 触摸 / 拖滚动条 / 方向键）→ 续 3 秒免打扰。
    连续翻动时每次都把计时器往后推，不会翻到一半突然被拽走。 */
function markLyricBrowsing() {
  lyricHoldUntil = Date.now() + LYRIC_HOLD_MS;
  const lp = document.getElementById('lyrics');
  if (lp) lp.classList.add('ly-browsing');
  setLyricResume(true);
  clearTimeout(lyricHoldTimer);
  lyricHoldTimer = setTimeout(() => {
    lyricHoldTimer = 0;
    lyricHoldUntil = 0;
    setLyricResume(false);
    // 冷却期间换过句 → 现在补一次定位，让画面重新对上正在唱的那句
    if (lyricMissedScroll) { lyricMissedScroll = false; centerLyric(ui.lyricIndex, 'smooth'); }
  }, LYRIC_HOLD_MS);
}

/** 换歌 / 重画歌词 / 用户主动点「回到当前句」：免打扰立刻作废 */
function clearLyricHold() {
  clearTimeout(lyricHoldTimer);
  lyricHoldTimer = 0;
  lyricHoldUntil = 0;
  lyricMissedScroll = false;
  const lp = document.getElementById('lyrics');
  if (lp) lp.classList.remove('ly-browsing');
  setLyricResume(false);
}

/** 把第 idx 行滚到正中。idx < 0 → 滚到第 0 行（歌曲未开始时的预览位）。 */
function centerLyric(idx, behavior) {
  const box = $('#lyScroll');
  if (!box || $('#lyrics').classList.contains('stage-mode')) return;
  const el = idx >= 0
    ? box.querySelector(`.ly-line[data-lyric="${idx}"]`)
    : box.querySelector('.ly-line[data-lyric="0"]');
  if (!el) return;
  const target = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
  /* ★ 句间隔 < 600ms → 用 'auto' 不用 'smooth'（Phase 2 §2.2）——
     smooth 在快速切句（副歌）时会排队追赶，产生"漂移感"。 */
  let bh = behavior || 'smooth';
  if (!behavior && idx >= 1 && ui.lyrics[idx] && ui.lyrics[idx - 1]) {
    const gap = ui.lyrics[idx].t - ui.lyrics[idx - 1].t;
    if (gap < 0.6) bh = 'auto';
  }
  if (lyricMotionPreference.matches || bh === 'auto') bh = 'instant';
  box.scrollTo({ top: Math.max(0, target), behavior: bh });
}

function renderLyricLines(box) {
  const voices = new Set(ui.lyrics.map(line => line.agent).filter(Boolean));
  const lead = voices.values().next().value;
  box.innerHTML = ui.lyrics.map((line, i) => {
    if (line.format !== 'ttml') return `<div class="ly-line" data-lyric="${i}">${esc(line.text)}</div>`;
    const voice = voices.size > 1 && line.agent ? (line.agent === lead ? 'lead' : 'alternate') : '';
    const extras = [
      ...line.romanizations.map(text => ['roman', text]),
      ...line.translations.map(text => ['translation', text]),
      ...line.background.map(text => ['background', text])
    ].map(([role, text]) => `<div class="ly-ttml-aux ${role}">${esc(text)}</div>`).join('');
    return `<div class="ly-line" data-lyric="${i}" data-voice="${voice}">
      <div class="ly-ttml-primary">${esc(line.text)}</div>${extras}</div>`;
  }).join('');
  // 整段歌词换过了（换歌 / 重新解析）：上一首攒下的免打扰不该带到新歌词上
  clearLyricHold();
  /* ★ v2.5.7：把索引**强制失效**一次，逼 syncLyric() 重刷整列状态。
     为什么要这一步：syncLyric() 有一处早退（行号没变就不重画），
     而手动导入 .lrc 那条路径（下面 search-lyric 分支）**没有**先重置
     ui.lyricIndex —— 新旧歌词的 idx 撞上时，整列歌词会一个状态类都没有
     （连「正在唱」的高亮都没了）。
     loadLyrics() 开头已经重置过一次，这里再重置是为了**所有**入口统一 ——
     以后新增一条重建歌词的路径，不必记得再补一行。 */
  ui.lyricIndex = -1;
  syncLyricStage();
  // 重画后立刻同步一次：如果歌还没开始，第一行要进入 preview（居中、大号、muted 色）
  syncLyric(true);
  syncLyricRepairControls();
  renderLyricFind();
}

function syncLyric(jump = false) {
  if (!ui.lyrics.length) return;
  const t = player.audio.currentTime;
  const idx = findLyricIndex(ui.lyrics, t);
  const box = $('#lyScroll');
  const line0 = box && box.querySelector('.ly-line[data-lyric="0"]');
  const previewSet = !!(line0 && line0.classList.contains('preview'));
  // idx 没变，且 preview 已经上过 → 不用重画
  if (idx === ui.lyricIndex && (idx !== -1 || previewSet)) {
    syncScrollingHighlight();
    return;
  }
  ui.lyricIndex = idx;
  syncLyricStage();
  // 迷你窗只要这一行，推整包状态太浪费（它一秒会跳好几句）
  pushMiniLine(jump);
  const lines = $$('.ly-line', box);
  /* ★ v2.5.7：歌词展示状态机。
     判定用的是 **DOM 下标 i 与 idx 的比较** —— renderLyricLines() 保证
     DOM 顺序 === 歌词顺序，所以下标就是行号。

     四种状态互斥，每一行**恰好**带一个：
       .active  正在唱（唯一）
       .past    已唱过（i < idx）
       .ahead   未唱到（i > idx）
       .preview 歌还没开始（idx === -1 时的第 0 行）

     ⚠ idx === -1（歌还没开始）时：**没有** .past（还没开始唱，哪来的
       「已唱过」），第 0 行是 .preview，其余都是 .ahead。
       这一支必须单独写 —— 若照抄 .ahead 的 i > idx，idx === -1 时
       i=0 会被算成「未唱到」，和 .preview 撞在一起。

     ⚠ 状态类只在这一个循环里 toggle：**纯文本歌词**（.plain）那批行
       拿不到状态类 —— 它们没有 data-lyric，且纯文本模式下 ui.lyrics 为空，
       syncLyric() 早就早退了（见上面第 4201 行）。

     ⚠ 播放 / 暂停**不走**这个循环：行号没变时 syncLyric() 直接早退，
       状态类自然保持。所以暂停态交给 body.is-playing 让 CSS 消费。 */
  lines.forEach((el, i) => {
    el.classList.toggle('active', idx >= 0 && i === idx);
    el.classList.toggle('preview', idx === -1 && i === 0);
    el.classList.toggle('past', idx >= 0 && i < idx);
    /* ⚠ 「未唱到」这一支在 idx === -1 时**必须**单独写：
       若照抄 i > idx，歌还没开始时第 0 行会同时命中 preview 和 ahead
       （0 > -1 成立），两套样式打架 —— 规格里写的是
       「idx === -1：第 0 行 preview，其余行 ahead」。 */
    el.classList.toggle('ahead', idx >= 0 ? i > idx : i > 0);
  });
  // 背景皮肤只读取歌词文本，填色进度由音频时间决定。
  const bgHost = document.getElementById('lyBg');
  if (bgHost) {
    bgHost.dataset.ly = (idx >= 0 && ui.lyrics[idx] && ui.lyrics[idx].text) ? ui.lyrics[idx].text : '';
  }
  /* 正在自己翻 → 只换高亮，不动滚动位置；
     记一笔 missed，等他停手满 3 秒由 markLyricBrowsing 的计时器补定位。
     高亮照常走是为了让「现在唱到哪句」仍然看得见，跟不跟随是两回事。 */
  syncScrollingHighlight();
  if (lyricBrowsing()) { lyricMissedScroll = true; return; }
  if (idx >= 0) centerLyric(idx, jump ? 'auto' : undefined);
  // 歌曲未开始：把第一行预览居中，字号与 active 一致，颜色用未播的 muted 色
  else if (line0) centerLyric(-1, 'auto');
}

function seekLyric(i) {
  const l = ui.lyrics[i];
  if (l && l.t != null) player.seek(l.t);
}

/* 监听「用户自己翻歌词」：滚轮、触摸拖动、按住滚动条、键盘翻页都算。
   点某一行跳转不走这里 —— seekLyric 会 seek，随后 syncLyric 正常把那句居中，
   那正是用户想要的，不该被免打扰挡住。 */
function bindLyricBrowsing() {
  const box = $('#lyScroll');
  if (!box) return;
  const nav = (e) => {
    const k = e.key;
    if (k === 'ArrowUp' || k === 'ArrowDown' || k === 'PageUp' || k === 'PageDown'
      || k === 'Home' || k === 'End') markLyricBrowsing();
  };
  box.addEventListener('wheel', markLyricBrowsing, { passive: true });
  box.addEventListener('touchstart', markLyricBrowsing, { passive: true });
  box.addEventListener('touchmove', markLyricBrowsing, { passive: true });
  box.addEventListener('mousedown', (e) => {
    // 点歌词行 = 要跳到那里，不算「浏览」，让它正常居中
    if (e.target.closest('.ly-line[data-lyric]')) return;
    markLyricBrowsing();
  });
  box.addEventListener('keydown', nav);
}

/* ══════════════════ 设置面板 ══════════════════ */

/* 字号滑杆右侧的读数。两个量纲：界面字号和小窗歌词是**倍率**，
   主界面歌词是**像素** —— 混在一起显示会让人以为它们是一回事。 */
function fontReadout(k, v) {
  if (k === 'fontLyricMain') return Math.round(Number(v)) + ' px';
  return '×' + Number(v).toFixed(2);
}

/* 动态背景的下拉。选项**从注册表读**，不是写死一份列表 ——
   第三方 registerLyricBackground 登记进来的背景会自己出现在这里，
   这就是「插入接口」的落点。加新背景不用改设置页。 */
function lyricBgOptions(cur) {
  const ids = lyricBackgroundIds();
  if (!ids.length) return '<option value="">（没有可用背景）</option>';
  const sel = String(cur || '');
  /* v2.5.1：「关」是**新加**的一项，排最前。
     为什么要加：以前没有关掉动态背景的路 ——
     `startLyricBackground` 收到空 id 会回退到第一套，
     所以「设置里选什么都不可能没有背景」。
     现在面板里那颗切换器有关，设置页这里必须跟着有，
     否则用户在面板里点了「关」、再打开设置页会看到「极光」被选中（假状态）。 */
  const head = `<option value="${SKIN_OFF}"${isOffSelected(sel) ? ' selected' : ''}>关（不显示动态背景）</option>`;
  return head + ids.map((id) => {
    const on = sel === id || (!sel && id === 'geometry');
    return `<option value="${esc(id)}"${on ? ' selected' : ''}>${esc(lyricBackgroundLabel(id))}</option>`;
  }).join('');
}

/* 歌词字体的下拉。分三段：跟随主题 / 系统字体 / 当前自选文件。 */
const LYRIC_FONT_CHOICES = [
  ['Microsoft YaHei UI', '微软雅黑'],
  ['Microsoft YaHei', '微软雅黑（旧）'],
  ['SimSun', '宋体'],
  ['NSimSun', '新宋体'],
  ['SimHei', '黑体'],
  ['KaiTi', '楷体'],
  ['FangSong', '仿宋'],
  ['DengXian', '等线'],
  ['Source Han Serif SC', '思源宋体（装了才有）'],
  ['Source Han Sans SC', '思源黑体（装了才有）'],
  ['Noto Serif CJK SC', 'Noto 宋体（装了才有）'],
  ['Noto Sans CJK SC', 'Noto 黑体（装了才有）']
];

function lyricFontOptions(cur) {
  const sel = String(cur || '');
  const parts = [`<option value=""${sel ? '' : ' selected'}>跟随主题</option>`];
  for (const [fam, label] of LYRIC_FONT_CHOICES) {
    parts.push(`<option value="${esc(fam)}"${sel === fam ? ' selected' : ''}>${esc(label)}</option>`);
  }
  /* 自选的是**文件路径**，不在上面的表里 —— 得单独加一条，
     否则用户选完文件，下次开设置页会发现自己那份不见了。 */
  if (sel && !LYRIC_FONT_CHOICES.some(([f]) => f === sel)) {
    parts.push(`<option value="${esc(sel)}" selected>自选：${esc(fileBaseName(sel))}</option>`);
  }
  return parts.join('');
}

/* v2.5.8：歌词文字风格的下拉。空值 = 标准（现状），四个选项和
   appearance.js 的 LYRIC_FX_KEYS 一一对应 —— 那边是归一化的唯一真源，
   这里只是画选项，改清单要两边一起动（静态闸会核对）。 */
const LYRIC_FX_CHOICES = [
  ['', '标准'],
  ['neon', '霓虹（多层发光）'],
  ['karaoke', '卡拉OK（随播放填充）'],
  ['outline', '描边（空心袋文字）'],
  ['shadow', '影分身（多层错位投影）'],
  ['marker', '荧光笔（高亮衬底）']
];

function lyricFxOptions(cur) {
  const sel = String(cur || '');
  return LYRIC_FX_CHOICES.map(([v, label]) =>
    `<option value="${esc(v)}"${(sel || '') === v ? ' selected' : ''}>${esc(label)}</option>`
  ).join('');
}

function fileBaseName(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i >= 0 ? s.slice(i + 1) : s;
}

/* ══════════════ 图形均衡器 ══════════════ */

/* 频点标签和滑杆都从 EQ_BANDS 读，不在这里另抄一份。
   两份数据一旦对不上，界面上会出现一个「有刻度但调不了」的档 ——
   而 EQ 的档位将来多半还要跟着 EQ_RANGE 一起动。 */
function eqPresetOptions(cur) {
  const sel = String(cur || '');
  const user = normalizeEqCustom(lib.settings.eqCustom).list;
  return EQ_PRESETS.map((p) =>
    `<option value="${esc(p.id)}"${sel === p.id ? ' selected' : ''}>${esc(p.label)}</option>`
  ).join('') + (
    /* v2.3.0：用户自己存的那几档接在内置的后面。
       组标签只在真的有用户档时才出现 —— 给一个空组写「我的」很难看。 */
    user.length
      ? `<optgroup label="我存的">` + user.map((p) =>
          `<option value="${esc(p.id)}"${sel === p.id ? ' selected' : ''}>${esc(p.label)}</option>`
        ).join('') + `</optgroup>`
      : ''
  );
}

/* 十根竖着的滑杆 + 一条 0dB 的中线。
   值用 data-eq-band 索引回 EQ_BANDS —— 不把频率写进 DOM，
   免得以后改频点而忘了改已经存下来的那份界面。 */
function eqSliders(gains) {
  const g = normalizeEq(gains);
  const cols = EQ_BANDS.map((b, i) => `<div class="eq-col">
      <span class="eq-val" data-eq-val="${i}">${g[i] > 0 ? '+' : ''}${g[i]}</span>
      <input class="eq-range" type="range" min="-${EQ_RANGE}" max="${EQ_RANGE}"
             value="${g[i]}" data-eq-band="${i}" step="0.1"
             aria-label="${esc(b.label)} Hz">
      <span class="eq-hz">${esc(b.label)}</span>
    </div>`).join('');
  return `<div class="eq-wrap">
      <div class="eq-zero" aria-hidden="true"></div>
      <div class="eq-cols">${cols}</div>
    </div>`;
}

/* 界面上那句「实际生效情况」。**必须有** ——
   建不出 Web Audio 链时 EQ 是不生效的，而用户看到的是
   「滑杆能拖、听不出区别」，那种沉默的失败最难查。
   跟系统集成那一组「托盘没建起来」的道理一样：不假装成功。 */
function eqStatusLine() {
  const g = audioGraphInfo();
  if (g.wired) return `<span class="eq-ok">已生效 · 十段 ${g.state === 'running' ? '运行中' : g.state}</span>`;
  return `<span class="eq-bad">没生效：${esc(g.error || '音频链没建起来')}</span>`;
}

/* 播放条那颗均衡器图标：把十段增益画成框里的一条折线。
   viewBox 是 24×16（2:1），框内可画区 x 3~21 / y 0dB 那条中线在 y=8。
   ★ 为什么画折线而不是十根竖条：
     十段平分 18px → 每段只有 1.8px，在 15px 高的框里根本分辨不出来，
     出来是一团糊。折线一个点一段，形状还能真读出来，
     而且元素数从 10 降到 1（每次 EQ 变化只重画一次）。 */
/* 把当前十段增益画成播放条上那个**三推子**图标（低/中/高）。
   ★ v2.3.1：从「外框 + 一条 polyline」改成参考图那种经典三推子。
     原来的 polyline 是为了显示十段的形状，但图标只有 18px 宽 ——
     十段每段不到 2px，在 15px 高的框里画出来是**一坨糊**，
     静态检查也看不出问题，只有截图才看得出来。改成三根线就清楚了：
       低 = 0~3 段（60/120Hz 附近）· 中 = 3~7 段 · 高 = 7~10 段
     聚合用**带符号的平均**而不是绝对值平均 —— 绝对值平均会让
     「全段提升」和「全段衰减」都变成满格，等于丢掉了区别。
   ★ 元素数从 10 降到 6（3 line + 3 rect），缩到 18px 还认得出；
     而且每一根都独立可验（「三根线都在」比「polyline 有 10 个点」好断言）。 */
const EQ_ICO_BANDS = [[0, 3], [3, 7], [7, 10]];   // 低 / 中 / 高
const EQ_ICO_X = [4.6, 12, 19.4];                   // 三根线的 x（viewBox 24 宽）
const EQ_ICO_TOP = 1.4;                             // 竖线顶端
const EQ_ICO_BOT = 14.6;                            // 竖线底端

function paintEqIcon(gains) {
  const g = normalizeEq(gains);
  const box = document.getElementById('eqIcoBars');
  if (!box) return;
  const parts = [];
  EQ_ICO_BANDS.forEach((band, i) => {
    let sum = 0, n = 0;
    for (let k = band[0]; k < Math.min(band[1], g.length); k++) { sum += g[k]; n++; }
    const avg = n ? sum / n : 0;
    /* 夹一下：万一 EQ_RANGE 以后调大了，滑块不会滑出竖线 */
    const t = Math.max(-1, Math.min(1, avg / EQ_RANGE));
    const x = EQ_ICO_X[i];
    const y = (EQ_ICO_TOP + EQ_ICO_BOT) / 2 - t * ((EQ_ICO_BOT - EQ_ICO_TOP) / 2);
    parts.push('<line x1="' + x + '" y1="' + EQ_ICO_TOP + '" x2="' + x + '" y2="' + EQ_ICO_BOT + '"/>');
    parts.push('<rect x="' + (x - 1.9) + '" y="' + (y - 1.5) + '" width="3.8" height="3" rx="0.8"/>');
  });
  box.innerHTML = parts.join('');
}

/* 点均衡器图标 → 向上弹预设列表。
   ★ 用现成的 openMenu：它已经处理了「出屏就往上/往左挪」
     （`if (py + r.height > wh - 8) py = …`），而这个菜单是**向上长**的，
     正好符合「点下面那颗、列表往上展开」。
   菜单项 = 内置六档 + 我存的那几档（optgroup 在 <select> 里能用，
   这里换成一条分隔线，因为 .menu 没有 optgroup 样式）。 */
function openEqPicker(anchor) {
  const cur = String(lib.settings.eqPreset || '');
  const user = normalizeEqCustom(lib.settings.eqCustom).list;
  const items = EQ_PRESETS.map((p) => ({
    text: p.label,
    checked: cur === p.id,
    fn: () => { applyEqGains(p.gains, p.id); },
  }));
  if (user.length) {
    items.push({ sep: true });
    items.push({ label: '我存的' });
    for (const u of user) {
      items.push({
        text: u.label,
        checked: cur === u.id,
        fn: () => { applyEqGains(u.gains, u.id); },
      });
    }
  }
  items.push({ sep: true });
  items.push({
    text: '去设置里调十根滑杆…',
    /* 用 toggleSettings(true) 而不是「不存在的 openSettings」——
       真函数叫 toggleSettings，force=true 才是「打开」；
       不传 force 是取反，万一设置页已经开着就会立刻把它关掉。 */
    fn: () => {
      gotoView('library'); toggleSettings(true); applySetTab('play');
      requestAnimationFrame(() => {
        const group = document.getElementById('eqSettings');
        group?.scrollIntoView({ block: 'start', behavior: 'instant' });
        group?.querySelector('select')?.focus({ preventScroll: true });
      });
    },
  });

  const r = anchor.getBoundingClientRect();
  /* 锚点在播放条右下角 → 菜单往它左上方长。
     减掉一点偏移让菜单的右边缘大致和图标右边缘齐（openMenu 只防出屏，
     不负责对齐，这个偏移是给它一个起点）。 */
  openMenu(r.right - 12, r.top - 6, items, anchor);
  const b = document.getElementById('eqPickBtn');
  if (b) { b.classList.add('on'); b.setAttribute('aria-expanded', 'true'); }
  /* 收起时的高亮由 closeMenu 统一清 —— 不在本函数里另写一份，
     免得两条路（这里 / closeMenu）哪天走岔了。 */
}

/* 切预设 / 拖滑杆之后，把新的增益写回设置 + 音频链。
   两处都要写：只写设置不写链 → 界面上数字变了声音没变；
   只写链不写设置 → 关掉重开就没了。

   live —— 拖动过程中传 true：**只**写链和滑杆读数，不落盘。
   一根滑杆拖一次能触发上百次 input，每次都 JSON.stringify 一遍
   设置对象写进 localStorage 是白花开销。真落盘放在松手那一下
   （EQ 滑杆的 change 事件）。预设切换不在拖动里，直接落盘。 */
function applyEqGains(gains, presetId, live) {
  if (lib.settings.eqPreset === 'custom' && !lib.settings.eqManualGains) {
    lib.settings.eqManualGains = normalizeEq(lib.settings.eqGains);
  }
  const g = normalizeEq(gains);
  lib.settings.eqGains = g;
  if (presetId != null) lib.settings.eqPreset = String(presetId || '');
  if (presetId === 'custom') lib.settings.eqManualGains = g.slice();
  ensureAudioChain(player.audio);
  const ok = applyEq(g);
  if (!live) lib.saveSettings();
  updateEqUi(g, ok);
  return ok;
}

/* 把新的增益回填到界面上（滑杆位置 + 读数 + 预设下拉）。
   值只有一处真源（normalizeEq 的结果），不回填就会出现
   「预设选了但滑杆还停在旧位置」这种自相矛盾的画面。 */
function updateEqUi(gains, chainOk) {
  const g = normalizeEq(gains);
  document.querySelectorAll('[data-eq-band]').forEach((el) => {
    const i = Number(el.dataset.eqBand);
    if (!Number.isFinite(i)) return;
    el.value = String(g[i]);
    const v = document.querySelector(`[data-eq-val="${i}"]`);
    if (v) v.textContent = (g[i] > 0 ? '+' : '') + g[i];
  });
  const sel = document.querySelector('[data-set="eqPreset"]');
  if (sel && lib.settings.eqPreset) sel.value = String(lib.settings.eqPreset);
  const del = document.querySelector('[data-action="eq-del-user"]');
  if (del) del.hidden = !String(lib.settings.eqPreset || '').startsWith(EQ_USER_PREFIX);
  /* v2.3.0：播放条那颗均衡器图标里画的竖条 = 当前十段的形状。
     挂在这里是因为这是「EQ 变了就一定会被调到」的唯一入口 ——
     预设切换、拖滑杆、回到平直、启动时恢复，全都走 updateEqUi。 */
  paintEqIcon(g);
  const st = document.getElementById('eqStatus');
  if (st) {
    const info = audioGraphInfo();
    st.innerHTML = chainOk === false
      ? `<span class="eq-bad">没生效：${esc(info.error || '音频链没建起来')}</span>`
      : (info.wired
        ? `<span class="eq-ok">已生效 · 十段 ${info.state === 'running' ? '运行中' : info.state}</span>`
        : `<span class="eq-bad">没生效：${esc(info.error || '音频链没建起来')}</span>`);
  }
}

/* 启动时把 EQ 接到链上。EQ 是常开的（不像动态背景要等面板打开），
   所以在播放器初始化之后立刻做 —— 早做早生效，
   也免得用户第一次拖滑杆时才发现链是刚建的。 */
function initEq() {
  const g = normalizeEq(lib.settings.eqGains);
  lib.settings.eqGains = g;
  ensureAudioChain(player.audio);
  applyEq(g);
  resumeAudioChain();
  /* 播放条上那颗均衡器图标（v2.3.0）：启动时**必须**在这里画一次。
     updateEqUi 只在「EQ 变了」时被调，而启动是 applyEq 直写的链、
     根本不经过它 —— 只挂 updateEqUi 的话，冷启动图标是空的，
     要等用户碰一次 EQ 才出现。paintEqIcon 内部对缺元素直接 return，
     所以就算这个按钮将来被移除也不会在这里抛。 */
  paintEqIcon(g);
}

/* 一条字号设置。三个滑杆长得一模一样，只有量纲和文字不同。
   k 是设置键（data-set），rk 是它在 FONT_RANGES 里的量纲名。 */
function fontRow(k, rk, label, hint) {
  const r = FONT_RANGES[rk];
  const cur = fontNow()[rk];
  return `<div class="set-row">
    <div class="set-label"><b>${label}</b><span class="set-tip-src">${hint}</span></div>
    <div class="set-ctl set-range">
      <input type="range" min="${r[0]}" max="${r[1]}" step="${r[2]}" value="${cur}"
             data-set="${k}" aria-label="${label}">
      <em data-range-n="${k}">${fontReadout(k, cur)}</em>
    </div>
  </div>`;
}

/** 当前生效的字号（已规范过；storage 被手改也能读） */
function fontNow() { return normalizeFont(lib.settings.font); }

/* ── 主题卡片 ──
   用主题自己的颜色画一小块缩略色板，让人不用挨个点也能看出大概。
   注意：这里的颜色必须走内联 style，不能走 CSS 变量 ——
   否则所有卡片都会显示成「当前主题」的颜色。 */
function themeCard(t) {  const on = themes.currentId === t.id;
  const rt = themes.resolvedTokens(t);
  const sw = ['--bg', '--panel', '--accent', '--text-2'].map((k) =>
    `<i style="background:${rt[k]}"></i>`).join('');
  // 带了自定义 UI 图的主题在卡片上标一下 —— 否则用户只能靠「打开看看」才知道
  const imgN = Object.keys(themes.resolvedImages(t)).length;
  return `
    <div class="theme-card-wrap">
      <button class="theme-card ${on ? 'on' : ''}" data-arg="${esc(t.id)}"
              title="${esc(t.name)}${t.desc ? ' · ' + esc(t.desc) : ''}${imgN ? ' · 含 ' + imgN + ' 张自定义图' : ''}">
        <span class="tc-swatch" style="background:${rt['--panel']};border-color:${rt['--line']}">${sw}</span>
        <span class="tc-name">${esc(t.name)}</span>
        <span class="tc-tag">${t.builtin ? (t.mode === 'dark' ? '暗色' : '浅色') : '自建'}${imgN ? `<span class="tc-img" title="含 ${imgN} 张自定义 UI 图">图 ${imgN}</span>` : ''}</span>
        ${on ? `<span class="tc-on">${I.check}</span>` : ''}
      </button>
      <button class="tc-more" data-tc-more="${esc(t.id)}" title="主题操作">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg>
      </button>
    </div>`;
}

/* ══════════════ 主题 ══════════════

   v1.9.0 起，配色编辑（哪一块、哪种明暗、某个令牌是什么色、小窗方块放什么图）
   全部搬到了**主题工坊**（theme-studio.html）。设置页只负责：

     · 选一套主题（下面那个网格）
     · 导入 / 导出主题包
     · 点进工坊去改

   为什么搬走：同一件事有两个入口，改出来的结果却各写各的（设置页写的是
   「当前主题 × 当前明暗」，工坊写的是「明暗 × 界面」的稀疏差异），
   用户会在设置页改完发现工坊里没变 —— 一个功能两个真相源，迟早对不上。
   工坊里那张实时预览本来就是为这件事做的，让它独占这个职责。 */

function renderSettings() {
  const s = lib.settings;
  const env = app._env || {};
  const ver = env.versions || {};
  const subs = lib.subfolders();
  /* ★ v2.5.6：已经选好的模型（存着的那个）。
     下面画模型下拉时要把它回填进去 —— 数据存着、界面不认，
     是用户报「软件一退出就要重新选模型」的根因。 */
  const savedModel = String(s.agentModel || '').trim();
  /* 折叠状态放在 ui 上，重画之后还在。点折叠头的处理是
     「按当前 DOM 状态取反」，所以默认值给哪个都不会点反。 */
  const foldOpen = (k, dflt) => (ui.foldedSets && k in ui.foldedSets) ? !ui.foldedSets[k] : dflt;
  const fontOpen = foldOpen('font', true);

  const body = $('#setBody');
  body.innerHTML = `
    <div class="set-group" data-cat="basic">
      <h3>音乐目录</h3>
      <div class="set-card">
        ${lib.folders.length ? lib.folders.map((f) => `
          <div class="folder-item">
            <span class="f-ico">${I.dir}</span>
            <span class="f-path" title="${esc(f)}">${esc(f)}</span>
            <span class="f-n">${lib.countIn(f)} 首</span>
            <button class="icon-btn" data-act="open-dir" data-arg="${esc(f)}" title="在资源管理器中打开">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4l-8 8"/><path d="M18 14v4a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18V7a1.5 1.5 0 0 1 1.5-1.5H10"/></svg>
            </button>
            <button class="icon-btn" data-act="rm-dir" data-arg="${esc(f)}" title="移除这个目录">
              ${I.trash}
            </button>
          </div>`).join('')
        : `<div class="folder-item"><span class="f-path" style="color:var(--text-3)">还没有添加任何目录</span></div>`}
        <div class="folder-item">
          <span class="f-path"></span>
          <button class="btn primary" data-action="add-folder">${I.plus} 添加目录</button>
          <button class="btn" data-action="scan" title="重新扫描所有已添加目录 (Ctrl+R)">${I.refresh} 重新扫描</button>
        </div>
      </div>
    </div>

    <div class="set-group" data-cat="play">
      <h3>播放</h3>
      <div class="set-card">
        <div class="set-row">
          <div class="set-label"><b>切歌时淡入淡出</b><span class="set-tip-src">让上一首渐弱、下一首渐强，衔接更自然</span></div>
          <div class="set-ctl">
            <select class="input-sel" data-set="fadeMs">
              <option value="0" ${s.fadeMs === 0 ? 'selected' : ''}>关闭</option>
              <option value="60" ${s.fadeMs === 60 ? 'selected' : ''}>0.06 秒</option>
              <option value="120" ${s.fadeMs === 120 ? 'selected' : ''}>0.12 秒</option>
              <option value="250" ${s.fadeMs === 250 ? 'selected' : ''}>0.25 秒</option>
              <option value="500" ${s.fadeMs === 500 ? 'selected' : ''}>0.5 秒</option>
              <option value="900" ${s.fadeMs === 900 ? 'selected' : ''}>0.9 秒</option>
            </select>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>音量增益</b><span class="set-tip-src">补偿不同来源的响度差异（+6 dB ≈ 两倍音量）</span></div>
          <div class="set-ctl">
            <div class="seg">
              ${[-6, -3, 0, 3, 6].map((v) => `<button data-act="gain" data-arg="${v}" class="${s.gainDb === v ? 'active' : ''}">${v > 0 ? '+' : ''}${v}</button>`).join('')}
            </div>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>播放速度</b><span class="set-tip-src">适合听播客或练歌</span></div>
          <div class="set-ctl">
            <div class="seg">
              ${[0.75, 1, 1.25, 1.5].map((v) => `<button data-act="rate" data-arg="${v}" class="${ui.playerRate === v ? 'active' : ''}">${v}×</button>`).join('')}
            </div>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>界面模式</b><span class="set-tip-src">简洁模式把封面和歌曲列表并排显示。按 Ctrl+Shift+M 随时切换，音乐继续播放。</span></div>
          <div class="set-ctl"><select class="input-sel" data-set="simpleMode" aria-label="界面模式">
            <option value="full" ${!s.simpleMode ? 'selected' : ''}>完整模式</option>
            <option value="simple" ${s.simpleMode ? 'selected' : ''}>简洁模式</option>
          </select></div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>启动页</b><span class="set-tip-src">完整模式打开时显示的页面。简洁模式从歌曲列表开始。</span></div>
          <div class="set-ctl"><select class="input-sel" data-set="startPage">
            <option value="library" ${s.startPage !== 'desk' ? 'selected' : ''}>全部音乐</option>
            <option value="desk" ${s.startPage === 'desk' ? 'selected' : ''}>唱片台</option>
          </select></div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>启动时的播放器</b><span class="set-tip-src">接着上次没播完的那首往下听，还是每次都从空列表开始</span></div>
          <div class="set-ctl">
            <select class="input-sel" data-set="startupMode">
              <option value="resume" ${s.startupMode !== 'empty' ? 'selected' : ''}>续播上次没播完的</option>
              <option value="empty" ${s.startupMode === 'empty' ? 'selected' : ''}>空列表</option>
            </select>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>启动时自动扫描</b><span class="set-tip-src">打开软件后自动检查目录里有没有新歌</span></div>
          <div class="set-ctl"><div class="switch ${s.scanOnStart ? 'on' : ''}" data-set="scanOnStart"></div></div>
        </div>
      </div>
    </div>

    <div class="set-group" data-cat="system">
      <h3>系统集成</h3>
      <div class="set-card">
        <div class="set-row">
          <div class="set-label">
            <b>任务栏控制</b>
            <span class="set-tip-src">鼠标停在任务栏图标上会弹出「上一首 / 播放 / 下一首」，图标本身还会显示播放进度</span>
          </div>
          <div class="set-ctl"><div class="switch ${s.sysTaskbar ? 'on' : ''}" data-set="sysTaskbar"></div></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>托盘常驻</b>
            <span class="set-tip-src">右下角托盘里放一个图标，右键可以控制播放、显示界面、退出</span>
          </div>
          <div class="set-ctl"><div class="switch ${s.sysTray ? 'on' : ''}" data-set="sysTray"></div></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>关窗时收到托盘</b>
            <span class="set-tip-src">点窗口右上角的 ✕ 只是把它收起来，音乐不停；要退出从托盘右键走</span>
          </div>
          <div class="set-ctl"><div class="switch ${s.closeToTray ? 'on' : ''}" data-set="closeToTray"></div></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>后台播放快捷键</b>
            <span class="set-tip-src">启用媒体键，以及 Ctrl+Alt+P 播放/暂停、Ctrl+Alt+← 上一首、Ctrl+Alt+→ 下一首。可能与其他软件的快捷键冲突。</span>
          </div>
          <div class="set-ctl"><div class="switch ${s.sysKeys ? 'on' : ''}" data-set="sysKeys"></div></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>后台快捷键</b>
            <span class="set-tip-src">空格和方向键仅在播放器处于前台时生效。后台控制可使用全局快捷键、托盘菜单或任务栏按钮。</span>
          </div>
          <div class="set-ctl"></div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>实际生效情况</b><span id="sysStatus">${esc(sysStatusText())}</span></div>
          <div class="set-ctl"></div>
        </div>
      </div>
    </div>

    <div class="set-group" data-cat="play">
      <h3>播放组</h3>
      <div class="set-card">
        <div class="set-row">
          <div class="set-label"><b>当前播放组</b><span class="set-tip-src">点侧栏的组会切过来，顶栏那颗标签显示的也是它</span></div>
          <div class="set-ctl"><button class="btn" data-action="pick-scope">${esc(lib.activeGroupName())}</button></div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>我的播放组</b><span class="set-tip-src">${lib.playlists.filter((p) => !p.builtin).length} 个 · 重命名和删除在侧栏每行右侧的「⋯」里</span></div>
          <div class="set-ctl"><button class="btn" data-action="new-playlist">新建</button></div>
        </div>
      </div>
    </div>

    <div class="set-group" data-cat="ui">
      <h3>主题</h3>
      <div class="set-card">
        <div class="theme-grid">
          ${themes.all().map((t) => themeCard(t)).join('')}
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>改配色</b>
            <span class="set-tip-src">打开主题工坊，调整主界面和小窗的配色、图片与明暗。</span>
          </div>
          <div class="set-ctl">
            <button class="btn primary" data-action="open-theme-studio">${I.edit} 打开主题工坊</button>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>导入主题包</b>
            <span class="set-tip-src">.json 文件，也能直接把主题文件拖进窗口</span>
          </div>
          <div class="set-ctl">
            <button class="btn" data-action="import-theme">导入</button>
          </div>
        </div>
      </div>
    </div>

    <div class="set-group" data-cat="ui">
      <button class="set-fold ${fontOpen ? '' : 'closed'}" data-fold-set="font"
              title="${fontOpen ? '收起' : '展开'}" aria-expanded="${fontOpen}">
        <svg class="car" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>
        <h3>字号</h3>
        <span class="set-fold-hint">界面 · 主界面歌词 · 小窗歌词</span>
      </button>
      <div class="set-card ${fontOpen ? '' : 'hidden'}" data-fold-body="font">
        ${fontRow('fontUi', 'ui', '界面字号', '整个播放器界面的字号；迷你窗里的歌名和歌手也跟着这一档走')}
        ${fontRow('fontLyricMain', 'lyricMain', '主界面歌词字号', '歌词面板里那一句的大小，正在唱的那句和上下句按比例跟着变')}
        ${fontRow('fontLyricMini', 'lyricMini', '迷你窗歌词字号', '小窗歌词本来就跟着窗口大小变，这里是在那之上再放大 / 收小一档')}
      </div>
    </div>

    <div class="set-group" data-cat="play" id="eqSettings">
      <h3>调音</h3>
      <div class="set-card">
        <div class="set-row">
          <div class="set-label">
            <b>预设</b>
            <span class="set-tip-src">选择均衡器预设，也可以用下方滑杆自定义。</span>
          </div>
          <div class="set-ctl">
            <select class="input-sel" data-set="eqPreset">
              ${eqPresetOptions(s.eqPreset)}
              <option value="custom"${!s.eqPreset || s.eqPreset === 'custom' ? ' selected' : ''}>自定义</option>
            </select>
            <button class="btn" data-action="eq-save">存成我的</button>
            <button class="btn" data-action="eq-del-user" ${s.eqPreset && s.eqPreset.startsWith(EQ_USER_PREFIX) ? '' : 'hidden'}>删掉这一档</button>
            <button class="btn" data-action="eq-reset">回到平直</button>
          </div>
        </div>
        <div class="set-row set-row-eq">
          <div class="set-label">
            <b>十段均衡</b>
            <span class="set-tip-src">调整不同频段的音量，改动立即生效。0 dB 为原始音量。</span>
          </div>
        </div>
        <div class="set-row set-row-eq">
          <div class="set-ctl set-ctl-wide">
            ${eqSliders(s.eqGains)}
          </div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>实际生效情况</b>
            <span id="eqStatus">${eqStatusLine()}</span>
          </div>
        </div>
      </div>
    </div>

    <div class="set-group" data-cat="ui">
      <h3>封面与歌词</h3>
      <div class="set-card">
        <div class="set-row">
          <div class="set-label"><b>逐字变色</b><span>仅滚动歌词使用真实逐字时间轴扫描变色，舞台保持指定出现速度。</span></div>
          <div class="set-ctl"><button type="button" class="switch${s.lyricWordHighlight ? ' on' : ''}" data-set="lyricWordHighlight" role="switch" aria-label="逐字变色" aria-checked="${!!s.lyricWordHighlight}"></button></div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>歌词出现速度</b><span>舞台歌词从左向右显现的时间，设为 0 可立即显示整句。</span></div>
          <div class="set-ctl set-range"><input type="range" min="0" max="2400" step="50" data-set="lyricAppearanceMs" value="${s.lyricAppearanceMs ?? 800}" aria-label="歌词出现速度"><em data-appearance-value>${appearanceLabel(s.lyricAppearanceMs ?? 800)}</em></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>自动补全歌词、封面和艺人头像</b>
            <span class="set-tip-src">开启后，播放和浏览艺人时会向网易云音乐发送歌名、艺人等搜索信息。关闭后仍可手动搜索。</span>
          </div>
          <div class="set-ctl"><div class="switch ${s.autoMetaOnPlay ? 'on' : ''}" data-set="autoMetaOnPlay"></div></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>扫描完成后批量补齐</b>
            <span class="set-tip-src">一次把整个曲库缺的都补上。歌多的话会跑一会儿，随时可停</span>
          </div>
          <div class="set-ctl"><div class="switch ${s.autoMetaAfterScan ? 'on' : ''}" data-set="autoMetaAfterScan"></div></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>歌词存哪</b>
            <span class="set-tip-src">默认存在应用数据目录，不碰你的音乐文件夹</span>
          </div>
          <div class="set-ctl">
            <select class="input-sel" data-set="autoMetaSave">
              <option value="cache" ${s.autoMetaSave !== 'sidecar' ? 'selected' : ''}>应用数据目录</option>
              <option value="sidecar" ${s.autoMetaSave === 'sidecar' ? 'selected' : ''}>歌曲旁边的 .lrc</option>
            </select>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>歌词面板的动态背景</b>
            <span class="set-tip-src">选择歌词背景。粒子字幕配合舞台模式显示动态文字；收起歌词面板后停止动画。</span>
          </div>
          <div class="set-ctl">
            <select class="input-sel" data-set="lyricBg">
              ${lyricBgOptions(s.lyricBg)}
            </select>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>歌词排版</b><span class="set-tip-src">舞台按句呈现，滚动逐行跟随。沉浸模式将封面、实时频谱和歌词放在一起（Ctrl+I）。</span>
          </div>
          <div class="set-ctl"><select class="input-sel" data-set="lyricLayout"><option value="stage"${lyricLayout(s.lyricLayout) === 'stage' ? ' selected' : ''}>舞台 · 自由构图</option><option value="scroll"${s.lyricLayout === 'scroll' ? ' selected' : ''}>滚动 · 逐行跟随</option><option value="immersive"${s.lyricLayout === 'immersive' ? ' selected' : ''}>沉浸 · 封面与频谱</option></select></div>
        </div>
        <div class="set-row"><div class="set-label">
            <b>歌词字体</b>
            <span class="set-tip-src">「跟随主题」用主题自带的字体；也可以挑系统里装好的字体，
            或自己指定一个字体文件（.ttf / .otf）</span>
          </div>
          <div class="set-ctl">
            <select class="input-sel" data-set="lyricFont">
              ${lyricFontOptions(s.lyricFont)}
            </select>
            <button class="btn" data-action="lyric-font-pick">选文件…</button>
            <button class="btn" data-action="lyric-font-clear">跟随主题</button>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>歌词文字风格</b>
            <span class="set-tip-src">选择标准、霓虹、卡拉 OK 或描边等文字效果。</span>
          </div>
          <div class="set-ctl">
            <select class="input-sel" data-set="lyricFx">
              ${lyricFxOptions(s.lyricFx)}
            </select>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>补全缺失的歌曲信息</b>
            <span class="set-tip-src">补全空缺的专辑、艺人和年份，不覆盖已有内容。</span>
          </div>
          <div class="set-ctl"><div class="switch ${s.autoMetaTags !== false ? 'on' : ''}" data-set="autoMetaTags"></div></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>补全当前列表缺失的</b>
            <span class="set-tip-src">手动跑一次。只动缺的，已经有歌词/封面的不碰</span>
          </div>
          <div class="set-ctl"><button class="btn primary" data-action="auto-meta-run">开始补全</button></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>扫描并补全歌曲信息</b>
            <span class="set-tip-src">扫描曲库，补齐缺失的专辑、艺人和年份，不修改封面和歌词。</span>
          </div>
          <div class="set-ctl"><button class="btn" data-action="auto-meta-tags">扫描全库</button></div>
        </div>
        <!-- ── v2.5.0：把补回来的信息写进曲库（含「歌名换成纯歌名」）──
             补全只是把数据拿回来，**改曲库**是另一件事：
             所以这里单独一块，并且写之前一定先确认 + 先备份。 -->
        <div class="set-row">
          <div class="set-label">
            <b>一键替换曲库信息</b>
            <span class="set-tip-src">把补回来的歌名 / 艺人 / 专辑 / 年份正式写进曲库，
            歌名从「大哥 - 卫兰」换成纯歌名「大哥」。
            改之前会先让你确认、再自动备份一份</span>
          </div>
          <div class="set-ctl"><button class="btn primary" data-action="meta-replace">一键替换</button></div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>还原到替换前</b>
            <span id="metaBackupTip">读一下备份目录…</span>
          </div>
          <div class="set-ctl">
            <button class="btn" data-action="meta-restore">一键还原</button>
            <button class="btn" data-action="open-backup-dir">打开备份目录</button>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>补全完成后询问是否替换</b>
            <span class="set-tip-src">补全结束后，询问是否将结果写入曲库。关闭后可手动使用“一键替换”。</span>
          </div>
          <div class="set-ctl"><div class="switch ${s.autoMetaAskReplace !== false ? 'on' : ''}" data-set="autoMetaAskReplace"></div></div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>已补全的内容</b><span id="metaStats">统计中…</span></div>
          <div class="set-ctl">
            <button class="btn" data-action="open-meta-dir">打开目录</button>
            <button class="btn" data-action="auto-meta-clear">清空</button>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label">
            <b>关于来源</b>
            <span class="set-tip-src">歌词、封面和歌曲信息来自网易云音乐。无法确认匹配时不自动补全，歌词暂不包含翻译。</span>
          </div>
        </div>
      </div>
    </div>

    <div class="set-group" data-cat="basic">
      <h3>快捷操作</h3>
      <div class="set-card">
        <div class="set-row"><div class="set-label"><b>导入 M3U 播放列表</b><span class="set-tip-src">把外部播放列表按文件路径匹配进曲库</span></div>
          <div class="set-ctl"><button class="btn" data-action="import-m3u">导入</button></div></div>
        <div class="set-row"><div class="set-label"><b>导出当前列表为 M3U</b><span class="set-tip-src">导出「${esc(currentViewName())}」</span></div>
          <div class="set-ctl"><button class="btn" data-action="export-m3u">导出</button></div></div>
        <div class="set-row"><div class="set-label"><b>清空播放统计</b><span class="set-tip-src">重置播放次数与最近播放记录</span></div>
          <div class="set-ctl"><button class="btn" data-action="clear-stats">清空</button></div></div>
      </div>
    </div>

    <div class="set-group" data-cat="system">
      <h3>曲库信息</h3>
      <div class="set-card">
        <div class="set-row"><div class="set-label"><b>曲目总数</b></div><div class="set-ctl" style="color:var(--text-2);font-variant-numeric:tabular-nums">${lib.size} 首</div></div>
        <div class="set-row"><div class="set-label"><b>总时长</b></div><div class="set-ctl" style="color:var(--text-2)">${fmtLongTime(lib.all().reduce((a, x) => a + (x.duration || 0), 0))}</div></div>
        <div class="set-row"><div class="set-label"><b>目录位置</b></div><div class="set-ctl" style="color:var(--text-2)">${subs.length} 个</div></div>
        <div class="set-row"><div class="set-label"><b>数据存放</b><span id="setDataDir" style="word-break:break-all">${esc(lib.settings._dir || '')}</span></div>
          <div class="set-ctl"><button class="btn" data-action="open-data-dir">打开</button></div></div>
        <div class="set-row"><div class="set-label"><b>启动器配置</b><span id="setLauncherCfg" style="word-break:break-all">${app._launcherDir ? esc(app._launcherDir) : '未找到「启动器」文件夹，使用内置默认值'}</span></div>
          <div class="set-ctl">${app._launcherDir ? '<button class="btn" data-action="open-launcher-dir">打开</button>' : ''}</div></div>
      </div>
    </div>

    <div class="set-group" data-cat="about">
      <h3>键盘快捷键</h3>
      <div class="set-card">
        ${[
      ['播放 / 暂停', '空格'],
      ['上一首 / 下一首', '← / →'],
      ['快退 / 快进 5 秒', 'Shift + ← / →'],
      ['音量', '↑ / ↓'],
      ['静音', 'M'],
      ['喜欢当前歌曲', 'L'],
      ['随机 / 循环', 'S / R'],
      ['歌词页', 'Ctrl + L'],
      ['播放队列', 'Ctrl + Q'],
      ['全屏播放', 'F'],
      ['搜索当前页面', 'Ctrl + F'],
      ['全局查找', 'Ctrl + K'],
      ['收起 / 展开侧栏', 'Ctrl + B'],
      ['添加声音书签', 'Ctrl + D'],
      ['定位当前歌曲', 'Ctrl + J'],
      ['标记片段起点 / 终点', '[ / ]'],
      ['清除片段循环', '\\'],
      ['重新扫描', 'Ctrl + R'],
      ['关闭浮层', 'Esc']
    ].map(([k, v]) => `<div class="set-row"><div class="set-label"><b>${k}</b></div><div class="set-ctl">${v.split(' / ').map((x) => `<span class="kbd">${esc(x)}</span>`).join(' ')}</div></div>`).join('')}
      </div>
    </div>

    <div class="set-group" data-cat="pet">
      <h3>桌宠与对话</h3>
      <div class="set-card">
        <!-- v2.5.3：桌宠 / 聊天窗的窗口层级。
             ★ 一份设置管**两个窗** —— 用户原话：
               「将它们默认一起置于底层，也可在设置更改顶层」。
             默认「跟随系统」= **不置顶**（别的窗口能盖住它们），
             这正是「一起置于底层」的体感。
             ⚠ 严格意义的「真置底」在 Electron 里没有原生实现
               （只有 moveTop，没有 moveBottom），
               所以「置底」档要走一次 PowerShell + Win32 调用。 -->
        <div class="set-row">
          <div class="set-label">
            <b>桌宠窗口层级</b>
            <span class="set-tip-src">同时设置桌宠和对话窗的显示层级：正常显示、始终置顶或置于其他窗口下方。</span>
          </div>
          <div class="set-ctl set-ctl-wide">
            <select class="input-sel" data-set="petLayer" id="petLayerSel">
              <option value="normal" ${s.petLayer !== 'top' && s.petLayer !== 'bottom' ? 'selected' : ''}>跟随系统（不置顶）</option>
              <option value="top" ${s.petLayer === 'top' ? 'selected' : ''}>一直置顶</option>
              <option value="bottom" ${s.petLayer === 'bottom' ? 'selected' : ''}>压到最底层</option>
            </select>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>API Key</b><span class="set-tip-src">模型服务的访问密钥。保存在本机，仅用于向你配置的模型服务发送请求。</span></div>
          <div class="set-ctl set-ctl-wide ag-key-row">
            <input type="password" class="input-sel" id="agentKeyInput" data-set="agentKey"
                   placeholder="sk-ws-…" autocomplete="off" spellcheck="false" value="${esc(s.agentKey || '')}">
            <button class="btn" data-action="agent-load-models" title="获取此密钥可用的模型列表">获取模型</button>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>模型</b><span class="set-tip-src">先获取可用模型列表，再选择聊天模型。列表查询不消耗聊天 token。</span></div>
          <div class="set-ctl set-ctl-wide">
            <select class="input-sel" data-set="agentModel" id="agentModelSel">
              <!-- ★ v2.4.3：不再有「默认（qwen3.7-flash）」这一项。
                   用户拍板「都是手动选，没有默认」——
                   留着一个空值项，用户不点也能存出一个空模型名。 -->
              <option value=""${savedModel ? '' : ' selected'}>还没选模型</option>
              <!-- ★ v2.5.6：把**已经选好的那个**画成已选项。
                   原来这里永远只画「还没选模型」一个占位项，
                   而 lib.settings.agentModel 是**存着的**
                   （下拉框的 change 处理器会落盘，见 setSetting）。
                   ⇒ 重开软件时设置页显示「还没选模型」，
                     用户以为没存上，于是又选一遍 ——
                     每开一次软件就要重选一次（用户 2026-10-27 报的）。
                   数据在、界面不认，这就是那条报障的正主。 -->
              ${savedModel ? `<option value="${esc(savedModel)}" selected>${esc(savedModel)}</option>` : ''}
            </select>
          </div>
          <div class="ag-model-note" id="agentModelNote"></div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>人设</b><span class="set-tip-src">设置桌宠的身份、性格和说话方式。留空使用默认人设。</span></div>
          <div class="set-ctl set-ctl-wide" style="flex-direction:column;align-items:stretch;gap:6px">
            <textarea class="ag-persona" id="agentPersona" data-set="agentPersona"
                      placeholder="告诉橙啵你喜欢怎样的聊天方式，留空使用默认人设。">${esc(s.agentPersona || '')}</textarea>
            <div class="ag-model-note" id="agentPersonaNote"></div>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>记忆</b><span class="set-tip-src">保留最近 40 条对话，聊天时发送给模型。清空对话不会删除长期音乐偏好和歌曲标签。</span></div>
          <div class="set-ctl set-ctl-wide">
            <button class="btn" data-action="agent-clear-memory" title="把桌宠记住的对话全部忘掉">忘掉这些对话</button>
          </div>
        </div>
        <div class="set-row">
          <div class="set-label"><b>接口地址</b><span class="set-tip-src">填写模型服务的 OpenAI 兼容接口地址。使用默认服务时无需修改。</span></div>
          <div class="set-ctl set-ctl-wide ag-key-row">
            <input type="text" class="input-sel" id="agentBaseUrlInput" data-set="agentBaseUrl"
                   placeholder="https://dashscope.aliyuncs.com/compatible-mode/v1"
                   autocomplete="off" spellcheck="false" value="${esc(s.agentBaseUrl || '')}">
          </div>
        </div>
      </div>
    </div>

    <div class="set-group" data-cat="about">
      <h3>关于</h3>
      <div class="set-card">
        <div class="set-row"><div class="about-box">
          <b>NekomiMusicPlayer</b> <span class="about-version">v${esc(ver.app || '—')}</span><br>
          Windows 本地音乐播放器 · 曲库和设置保存在本机。<br>舞台歌词使用 JIZURA 动画模块 · © 2026 hakoniwa · MIT License<br>
          <code>Electron ${esc(ver.electron || '')}</code>
          <code>Chromium ${esc(ver.chrome || '')}</code>
          <code>Node ${esc(ver.node || '')}</code>
        </div></div>
      </div>
    </div>
  `;

  /* 「已补多少」要先问主进程（数文件），同步渲染不出来，渲染完再回填 */
  refreshMetaStats();
  /* v2.5.0：「最近一份备份是什么时候、几首」同理 —— 也要读盘才知道 */
  refreshBackupTip();
  /* v2.5.3：画完再套上分类（默认分类 = ui.setTab） */
  renderSetTabs();
  applySetTab(ui.setTab, true);
}

/* ══════════════ 设置页分类（v2.5.3）══════════════

   用户原话：「设置太乱了，归类」。
   13 个组平铺一屏要滚很久 —— 现在收成 6 个二级分类。

   ★ 关键取舍：**所有组始终都留在 DOM 里**，非当前分类的只是被 .hidden 藏起来。
     为什么不能「只渲染当前分类的」：
       settingsProbe() 用 querySelectorAll 数控件个数，
       electron-main.js 的自检钉死了 fontRows===3 / eqSliders===10 /
       sysStatus===1 …… 少画一个控件，那道闸直接红。
       —— 「省掉几行 DOM」不值得把自检改到失去意义。

   ★ 为什么分类条放在 .set-body 外面：
     放里面就得靠 sticky，而 sticky 盖在内容上时第一组正好被压在下面
     （滚到顶就露头，越滚越明显）。放在外面它永远在顶部，
     且不占内容的滚动空间。 */

/** 当前分类 id（ui.setTab 失效时回落到 basic） */
function setCurCat() {
  return SET_CATS.some((c) => c.id === ui.setTab) ? ui.setTab : 'basic';
}

/** 画分类条（只在分类表变了时才需要重画，切换分类本身不重画） */
function renderSetTabs() {
  const row = $('#setTabs');
  if (!row) return;
  const cur = setCurCat();
  row.innerHTML = SET_CATS.map((c) =>
    `<button class="set-tab${c.id === cur ? ' on' : ''}" data-set-tab="${c.id}"
             role="tab" aria-selected="${c.id === cur}">${c.name}</button>`).join('');
}

/**
 * 切到某个分类。
 * @param {string} cat  分类 id
 * @param {boolean} silent 不滚动（首次套用时用）
 * 只改 class，不重画 —— 重画会把滚动位置和用户正在填的输入框冲掉。
 */
function applySetTab(cat, silent) {
  if (!SET_CATS.some((c) => c.id === cat)) cat = 'basic';
  ui.setTab = cat;
  const body = $('#setBody');
  if (body) {
    if(!silent)body.scrollTop=0;
    for (const g of body.querySelectorAll('.set-group')) {
      const on = g.getAttribute('data-cat') === cat;
      g.classList.toggle('hidden', !on);
    }
  }
  const row = $('#setTabs');
  if (row) {
    for (const b of row.querySelectorAll('.set-tab')) {
      const on = b.getAttribute('data-set-tab') === cat;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex=on?0:-1;
      if(on&&!silent)b.scrollIntoView({block:'nearest',inline:'nearest'});
    }
  }
  /* 换分类时把悬停的气泡收掉 —— 否则它会停在上一个分类的位置 */
  hideSetTip();
}

/* ══════════════ 设置项说明气泡（v2.5.3）══════════════

   用户原话：「设置的具体说明内容改成鼠标悬停显示，正常情况下只有设置名称」。

   说明文字没有删，它躲在 .set-tip-src 里（CSS display:none），
   鼠标停在设置名上时把它的 innerHTML 搬进气泡。

   ★ 为什么不走 data-tip 属性 + content: attr(data-tip)：
     ① 说明里有 <b> / <br>（富文本），attr() 只能出纯文本，标签变字面量；
     ② 更要紧的是**安全**：说明里嵌了用户数据（${esc(currentViewName())}）。
        走属性的话浏览器会先把 &lt; 解码回 <，再塞进 innerHTML
        就变成了真标签 —— 用户曲库名里一个 < 就能注入。
        走 DOM 的 span.innerHTML 则始终是「已转义的文本」，安全。 */

let setTipEl = null;
/** 气泡当前挂着的源元素（离开时用它判断是不是还在同一个说明上） */
let setTipSrc = null;

/**
 * 取气泡容器（懒取）。
 * ★ 为什么挂到 body 而不是 #settings 里：
 *   #settings 上有 transform: translateY(100%)（收起动画），
 *   而 transform 会给后代创建 containing block ——
 *   那样 position:fixed 就变成「相对 #settings 定位」，
 *   坐标得换成两套（视口 ↔ 面板），一换就错。
 *   挂到 body 上就是干净的视口坐标，一套算完事。
 */
function setTipBox() {
  if (!setTipEl) {
    setTipEl = document.getElementById('setTip');
    /* index.html 里它写在 #settings 内 —— 挪到 body 下，
       免得被 #settings 的 transform 换成面板坐标系。 */
    if (setTipEl && setTipEl.parentElement !== document.body) {
      document.body.appendChild(setTipEl);
    }
  }
  return setTipEl;
}

function hideSetTip() {
  const tip = setTipBox();
  if (tip) tip.classList.remove('on');
  setTipSrc = null;
}

/**
 * 显示气泡。
 * @param {HTMLElement} src 说明所在的 span（.set-tip-src）
 */
function showSetTip(src) {
  const tip = setTipBox();
  if (!tip || !src) return;
  /* innerHTML 搬的是「已转义的文本」，用户数据里的 < 仍是 <，安全 */
  tip.innerHTML = src.innerHTML;
  tip.classList.add('on');
  setTipSrc = src;
  placeSetTip(src);
}

/** 把气泡摆到源元素的下方（不够空间就翻到上面）
 *
 * ★ 锚点必须用 **label**（.set-label），不能用 src 本身：
 *   src 是 .set-tip-src，被 CSS 藏起来了（display:none）
 *   ⇒ 隐藏元素的 getBoundingClientRect() 全是 0
 *   ⇒ 气泡会被摆到视口左上角（0,0），跟设置名八竿子打不着。
 *   这是 v2.5.3 实测踩到的坑：第一次写拿 src 量，量出来 (0,0,0,0)。 */
function placeSetTip(src) {
  const tip = setTipBox();
  if (!tip) return;
  /* 先归位再量 —— 否则量到的是上一次摆好的位置 */
  tip.style.left = '0px';
  tip.style.top = '0px';
  const anchor = (src.closest && src.closest('.set-label')) || src;
  /* 贴着**设置名**（<b>）摆，不是贴着 label 底边 ——
     label 里还有说明文字，底边可能离名字很远。 */
  const nameEl = anchor.querySelector ? anchor.querySelector('b') : null;
  const r = (nameEl || anchor).getBoundingClientRect();
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let x = r.left;
  if (x + tw > vw - 8) x = Math.max(8, vw - tw - 8);
  let y = r.bottom + 8;
  if (y + th > vh - 8) y = Math.max(8, r.top - th - 8);
  tip.style.left = x + 'px';
  tip.style.top = y + 'px';
}

/**
 * 事件的落点是不是「设置名」那块文字？
 *
 * ★ v2.5.6：热区从**整行**收窄到**设置名本身**。
 *   用户 2026-10-27 原话：「设置详细信息后面没文字的地方鼠标悬停也有
 *   详细信息的展示，改成只有放文字上面才显示」。
 *   —— .set-label 是个撑满一行的格子，设置名（<b>）只占左边一小段，
 *     行尾那一片空白（包括「导入」「导出」「清空」那些按钮左边）
 *     也算「悬停在这一项上」⇒ 用户明明没指着名字，提示却弹了出来。
 *   → 命中条件改成「落点在 .set-label > b 里面」：
 *     b 才是设置名，空白处不在 b 里。
 *
 *   ★ 用 closest('.set-label > b') 而不是 closest('.set-label')：
 *     前者返回**那个 b**，后面能拿它做「是不是还在同一个名字上」的判断；
 *     后者返回整行容器，分不清用户指着名字还是指着空白。
 */
function setTipNameEl(target) {
  return (target && target.closest) ? target.closest('.set-label > b') : null;
}

/**
 * 说明气泡的事件绑定（只绑一次）。
 * 用 mouseover 而不是 mouseenter —— mouseenter 不冒泡，
 * 委托到 document 上就收不到。
 */
let setTipBound = false;
function bindSetTip() {
  if (setTipBound) return;
  setTipBound = true;
  document.addEventListener('mouseover', (e) => {
    /* ★ v2.5.6：只有落点在**设置名**上才弹（整行空白不算）。 */
    const nameEl = setTipNameEl(e.target);
    if (!nameEl) { hideSetTip(); return; }
    const label = nameEl.closest('.set-label');
    const src = label && label.querySelector(':scope > span.set-tip-src');
    if (!src) { hideSetTip(); return; }
    /* ★ 快路径必须**同时**满足「同一个源」和「气泡真的开着」。
       只比 src 的话：只要有别的路径把 .on 摘了（还没同步清 setTipSrc），
       后面再悬停到同一条说明就永远弹不出来 ——
       表现是「第一次有提示，之后就没了」。
       hideSetTip() 两个一起清是对的，但不该只靠那一个地方守着。 */
    const tip = setTipBox();
    if (src === setTipSrc && tip && tip.classList.contains('on')) { placeSetTip(src); return; }
    showSetTip(src);
  });
  document.addEventListener('mouseout', (e) => {
    const nameEl = setTipNameEl(e.target);
    if (!nameEl) return;
    const label = nameEl.closest('.set-label');
    const src = label && label.querySelector(':scope > span.set-tip-src');
    if (!src || src !== setTipSrc) return;
    /* 移到设置名内部（b 的子节点）不算离开 */
    const to = e.relatedTarget;
    if (to && (nameEl.contains(to) || setTipNameEl(to) === nameEl)) return;
    hideSetTip();
  });
  /* 窗口尺寸变了要重新摆 —— 不然气泡会停在旧坐标 */
  window.addEventListener('resize', () => {
    if (setTipSrc) placeSetTip(setTipSrc);
  });
}

function currentViewName() {
  if (ui.view === 'atlas') return '音乐星图';
  if (ui.view === 'bookmarks') return '声音书签';
  if (ui.view === 'desk') return '唱片台';
  if (ui.view === 'mix') return '随心听';
  const p = lib.playlists.find((x) => x.id === ui.viewArg);
  if (ui.view === 'playlist' && p) return p.name;
  if (ui.view === 'liked') return '我喜欢的';
  if (ui.view === 'recent') return '最近播放';
  if (ui.view === 'most') return '最多播放';
  return '全部音乐';
}

/* ══════════════════ 浮层 ══════════════════ */

/* v2.3.2：真全屏的三个状态。
   ⚠️ 这一段必须**声明在 toggleLyrics 之前** —— 下面 toggleLyrics 里
   会用 isFsMode()，而 function 声明会提升、`let/const` 不会。
   写在下面会撞 TDZ，报「Cannot access 'isFsMode' before initialization」，
   而报错完全指不出一行之差。 */
let fsBarTimer = 0;
/* 最后一次已知的鼠标 y（视口坐标）。
   ★ 收回的定时器到点时**要重新问一次「鼠标现在在不在下面」**，
     而那一刻通常没有新的 mousemove 可问（鼠标停着不动）——
     所以必须把最后位置记下来。没有它就只剩两种坏结果：
     要么不看位置硬收（用户明明指着下边，ui 还是被收走），
     要么永远不收（鼠标往上走了条还挂着）。 */
let lastFsY = null;
/* setFullscreen(false) → toggleLyrics(false) → setFullscreen(false) 的递归挡板 */
let fsExiting = false;
let fsTransition = false;
let fsStateVersion = 0;
/* 屏幕最下方多少像素算「鼠标在下边」。
   为什么不用 hover 事件：真全屏下光标常常**停在屏幕最底缘不动**，
   那种情况下一个 mousemove 都不会有，hover 状态可能压根建立不起来，
   而用户要的恰恰是「保持在下边就别收」。靠坐标判定才成立。 */
const FS_HOTZONE = 6;
/* 鼠标离开下边后等多久才收回。给 0.28s 的上滑动画 + 拖滑杆留余量。 */
const FS_LINGER = 700;
/* 非全屏时 #fsBtn 的 title。抽成常量是因为 syncFsExitAffordance 要在
   「退出全屏」和它之间来回切，写两遍字面量的话迟早会有一边漏改，
   而漏改的那边症状是「进全屏标题对、退全屏标题不对」——
   看起来像同步逻辑坏了，其实是两份字面量对不上（MEMORY：同一个开关只出现在一个地方）。 */
const FS_BTN_TITLE = '全屏歌词 (F) · 鼠标移入下方控制栏区域展开';

function isFsMode() { return document.body.classList.contains('fs-lyrics'); }

function toggleImmersive() {
  const open = $('#lyrics').classList.contains('open');
  const previous = lib.settings.previousLyricLayout === 'scroll' ? 'scroll' : 'stage';
  const layout = open && lib.settings.lyricLayout === 'immersive' ? previous : 'immersive';
  if (lib.settings.lyricLayout !== layout) applySetting('lyricLayout', layout);
  if (!open) toggleLyrics(true);
}

function toggleLyrics(force) {
  const el = $('#lyrics');
  const open = force == null ? !el.classList.contains('open') : !!force;
  // 歌词和设置都是盖在主区上的浮层，同时开着只会互相遮，开一个就收另一个
  if (open && $('#settings').classList.contains('open')) toggleSettings(false);
  /* 关歌词时连带退出真全屏 —— 但**必须走 setFullscreen**，不能只摘 class。
     v2.3.1 那行 `document.body.classList.remove('fs-lyrics')` 在「真全屏」下
     是半个修复：class 摘了，可窗口还留在**系统全屏**里（任务栏被盖住、
     连 Esc 都退不出），用户看到的是「全屏里只剩个空壳，什么都点不了」。
     ⚠️ setFullscreen(false) 内部会再调一次 toggleLyrics(false) → 递归。
     用 fsExiting 挡一层；不要改成「看歌词是不是已经关了」来挡 ——
     那种挡法在「正在开、又被别处关」这种交错顺序下会漏。 */
  if (!open && isFsMode() && !fsExiting) {
    fsExiting = true;
    try { setFullscreen(false); } finally { fsExiting = false; }
  }
  el.classList.toggle('open', open);
  el.classList.toggle('hidden', false);
  simpleMode.syncLayout();
  syncLyricStage();
  if (open) {
    const track = lib.get(player.currentId);
    if (track && ui.lyricTrackId === track.id && ui.lyrics.length && $('#lyScroll [data-lyric]')) {
      clearLyricHold();
      syncLyric(true);
      centerLyric(ui.lyricIndex, 'auto');
    } else {
      loadLyrics(track);
    }
    $('[data-action="toggle-lyrics"]').classList.add('on');
    /* 动态背景：开面板才起，起身就停。
       停是有意义的 —— 背景每帧跑一次 rAF，歌词面板一关就没理由继续烧 CPU。 */
    startLyricBg();
    /* v2.5.1：皮肤切换器按「刚起来的这一套」点亮 */
    renderLyricSkins();
  } else {
    $('[data-action="toggle-lyrics"]').classList.remove('on');
    stopLyricBg();
    /* v2.5.1：面板收了，浮层必须跟着收 ——
       否则下次开面板它会自己冒出来，看着像界面抽风。 */
    closeLyricSkins();toggleLyricOptions(false);
  }
  return open;
}

/* 歌词面板的动态背景。频谱链归 audio-graph.js（这条链整条只有一条，
   EQ 也要用），这里只负责拿到挂载点、把用户选的那一套传进去。
   包一层 try 是因为「背景炸了」绝不能连带歌词打不开。
   ★ 返回真正生效的背景 id：`_startLyricBg` 会把「你要的那套不存在」
     悄悄换成第一个可用的，返回值是**实际生效**的那一套。
     不往外传的话，界面上没法告诉用户"你要的极光没了，换成律动了"。 */
function startLyricBg(forceId) {
  try {
    if (!forceId && lib.settings.lyricLayout === 'immersive') {
      stopLyricBg();
      applyScenePalette($('#lyrics'), '');
      applyScenePalette($('#nowbar'), '');
      return '';
    }
    const host = $('#lyBg');
    if (!host) return '';
    /* ★ forceId：真机自检要**分别**验 CSS 皮肤和 canvas 皮肤。
       没有它的话，自检只能验「当前设置里选的那一套」——
       而用户选了 canvas 皮肤时，「伪元素上有渐变」那条判据就必然红
       （canvas 皮肤本来就没有伪元素）。
       症状是「用户一换皮肤，播放器自检就报红」——
       判据的隐含假设被用户数据破了（MEMORY 失效模式第 19 条）。 */
    const raw = (forceId != null && forceId !== '')
      ? forceId
      : ((lib.settings && lib.settings.lyricBg) || 'geometry');
    const want = normalizeSkin(raw);
    /* v2.5.1：「关」必须在这里就截住。
       `_startLyricBg` 对空/不认识的 id 会**回退到第一套**，
       所以「关」不能靠"传个空 id 进去"实现 —— 那只会换来极光。 */
    applyScenePalette($('#lyrics'),want,lib.settings.lyricScenePalettes?.[want]);
    applyScenePalette($('#nowbar'),want,lib.settings.lyricScenePalettes?.[want]);
    if (lyricStage) lyricStage.refresh();
    if (want === SKIN_OFF) { stopLyricBg(); return ''; }
    return _startLyricBg(host, player.audio, want) || '';
  } catch (e) { /* 背景坏掉不该影响歌词可用 */ return ''; }
}
function stopLyricBg() {
  try { _stopLyricBg(); } catch (e) { /* noop */ }
}

/* ══════════════════ 歌词皮肤切换器（v2.5.1）══════════════════

   面板标题行那颗调色盘 → 弹一排 chip：「关 / 极光 / 律动 / 频谱 / 漂浮」。
   点哪颗立刻换，并且和设置页那个下拉**双向同步**。

   三条决定（每条都有具体理由）：

   ① **高亮看「实际在跑的那一套」，不看设置里存的值。**
      `startLyricBackground` 对不认识的 id 会悄悄回退到第一套，
      于是设置里可能写着「漂浮」而其实在跑「极光」。拿设置点亮，
      用户会对着两颗 chip 反复点、不知道自己在看哪套。
   ② **用浮层，不把五颗 chip 直接排在标题行。**
      标题行只有 48px 高，面板本身也就 400 上下宽：
      「歌词」标题 + 换前/换后 chip + 两颗图标已经占满。
      再塞五颗进去必然挤成一团（v2.3.2 那类"挤在一起"的截图就是这么来的）。
   ③ **面板一收就收回浮层。** 面板关掉时浮层若还 `open`，
      下次开面板它自己又冒出来，看着像界面抽风。 */

/** 此刻「该点亮哪一颗」。
 *  面板开着 → 问背景层真的在跑哪一套（唯一可信的来源）；
 *  面板关着 → 预测：按设置算它**下一打开会起哪一套**
 *    （空设置 = 跟随第一套；设置里那套已经不存在 = 回退到第一套，
 *      和 startLyricBackground 的回退规则一致）。
 *  ★ 不能一律问 currentLyricBackground()：面板关着时它是空串，
 *    于是启动那一下会显示「关」被选中，而用户设置里明明选着极光。 */
function effectiveSkinId() {
  if ($('#lyrics').classList.contains('open')) return currentLyricBackground() || '';
  const ids = lyricBackgroundIds();
  const cur = normalizeSkin(lib.settings && lib.settings.lyricBg);
  if (cur === SKIN_OFF) return '';
  if (cur && ids.includes(cur)) return cur;
  return ids.includes('geometry') ? 'geometry' : (ids[0] || '');
}

/** 重画那一排 chip；返回这排 chip 的数据（自检要读数） */
function renderLyricSkins() {
  const box = $('#lySkins');
  if (!box) return [];
  const ids = lyricBackgroundIds();
  const labels = {};
  for (const id of ids) labels[id] = lyricBackgroundLabel(id);
  const chips = skinChips({ ids, labels, active: effectiveSkinId() });
  const card = c => `<button type="button" class="ly-skin-chip${c.on ? ' on' : ''}" aria-pressed="${c.on}" data-action="lyric-skin" data-arg="${esc(c.id)}" title="${esc(c.label)}"><i class="skin-swatch" data-skin="${esc(c.id)}" aria-hidden="true"></i><span>${c.id === SKIN_OFF ? '跟随主题' : esc(c.label)}</span></button>`;
  const modern = ['particles', 'geometry', 'silk', 'orbital', 'paper', SKIN_OFF];
  const sceneId=effectiveSkinId(), palette=scenePalette(sceneId,lib.settings.lyricScenePalettes?.[sceneId]);
  const layout = lyricLayout(lib.settings.lyricLayout);
  const legacy = chips.filter(c => !modern.includes(c.id));
  box.innerHTML = `
    <h3 class="ly-popover-title">歌词背景</h3>
    <div class="ly-option-row">
      <span>歌词排版</span>
      <div class="ly-segmented" role="group" aria-label="歌词排版">
        <button data-action="lyric-layout" data-arg="stage" aria-pressed="${layout === 'stage'}">舞台</button>
        <button data-action="lyric-layout" data-arg="scroll" aria-pressed="${layout === 'scroll'}">滚动</button>
        <button data-action="lyric-layout" data-arg="immersive" aria-pressed="${layout === 'immersive'}">沉浸</button>
      </div>
    </div>
    <div class="ly-option-group">
      <h4 class="skin-heading">氛围背景</h4>
      <div class="skin-grid">${modern.map(id => chips.find(chip => chip.id === id)).filter(Boolean).map(card).join('')}</div>
      <details class="skin-legacy"${legacy.some(c => c.on) ? ' open' : ''}>
        <summary>更多经典背景</summary>
        <div class="skin-grid">${legacy.map(card).join('')}</div>
      </details>
    </div>`;
  if (layout === 'immersive') {
    const preset = lib.settings.immersiveTone || 'cover';
    box.querySelector('.ly-option-group').innerHTML = `<h4 class="skin-heading">沉浸配色</h4>
      <div class="im-tones">${Object.entries(IMMERSIVE_TONES).map(([id,name]) => `<button type="button" data-action="im-tone" data-arg="${id}" aria-pressed="${id === preset}"><i></i>${name}</button>`).join('')}</div>
      <p class="ly-option-note">封面下的实时频谱可以拖动。切换排版后恢复原来的歌词背景。</p>`;
    return chips;
  }
  if(palette)box.insertAdjacentHTML('beforeend',`<div class="ly-option-group scene-palette"><h4 class="skin-heading">${esc(labels[sceneId])} · 配色</h4>
    <div class="scene-presets">${[['dusk','暮色'],['forest','青森'],['sand','暖沙'],['default','默认']].map(([key,label])=>`<button type="button" data-action="scene-preset" data-arg="${key}">${label}</button>`).join('')}</div>
    <div class="scene-colors">${[['bg','底色'],['primary','主色'],['secondary','点缀'],['text','歌词']].map(([key,label])=>`<label>${label}<input type="color" data-scene-color="${key}" value="${palette[key]}" aria-label="${label}颜色"></label>`).join('')}</div>
    <p class="ly-option-note">仅修改当前背景，自动保存。</p></div>`);
  syncSceneSwatches();
  return chips;
}

function syncSceneSwatches() {
  for(const swatch of $$('#lySkins .skin-swatch')) {
    const id=swatch.dataset.skin, saved=lib.settings.lyricScenePalettes?.[id];
    if(!saved||!SCENE_PALETTES[id]) {swatch.removeAttribute('style');continue;}
    const p=scenePalette(id,saved);
    const previews={
      geometry:`repeating-radial-gradient(circle at 110% 0,transparent 0 10px,${p.secondary}99 11px 12px,transparent 13px 20px),conic-gradient(from 25deg at 2% 88%,${p.primary} 0 17%,transparent 18%),${p.bg}`,
      silk:`linear-gradient(155deg,${p.bg} 12%,${p.primary} 28%,${p.bg} 50%,${p.secondary} 73%,${p.bg} 90%)`,
      orbital:`radial-gradient(circle at 76% 28%,${p.primary} 0 7px,transparent 8px),repeating-radial-gradient(ellipse at 85% 12%,transparent 0 13px,${p.secondary}99 14px 15px,transparent 16px 24px),${p.bg}`,
      paper:`radial-gradient(circle at 78% 28%,${p.primary} 0 7px,transparent 8px),linear-gradient(160deg,transparent 58%,${p.secondary} 59% 70%,${p.primary} 71% 80%,${p.secondary}99 81%),${p.bg}`,
      particles:`radial-gradient(ellipse at 90% 0,${p.primary}66,transparent 65%),radial-gradient(ellipse at 0 90%,${p.secondary}66,transparent 65%),${p.bg}`
    };
    swatch.style.background=previews[id];
    swatch.style.setProperty('--swatch-text',p.text);
  }
  const id=effectiveSkinId(),saved=lib.settings.lyricScenePalettes?.[id];
  for(const button of $$('#lySkins [data-action="scene-preset"]')) {
    const preset=PALETTE_PRESETS[button.dataset.arg];
    const selected=preset?!!saved&&Object.keys(preset).every(k=>preset[k].toLowerCase()===saved[k]?.toLowerCase()):!saved;
    button.setAttribute('aria-pressed',String(selected));
  }
}

function saveScenePalette(palette,live=false) {
  const id=effectiveSkinId();
  if(!SCENE_PALETTES[id])return;
  const palettes={...lib.settings.lyricScenePalettes};
  if(palette)palettes[id]=scenePalette(id,palette);else delete palettes[id];
  lib.settings.lyricScenePalettes=palettes;
  applyScenePalette($('#lyrics'),id,palettes[id]);
  applyScenePalette($('#nowbar'),id,palettes[id]);
  syncSceneSwatches();
  if(lyricStage)lyricStage.refresh();
  if(!live)lib.saveSettings();
}

/** 开 / 收那颗浮层。force 不传 = 反过来 */
function toggleLyricSkins(force) {
  const box = $('#lySkins');
  const btn = $('[data-action="lyric-skin-menu"]');
  if (!box) return false;
  const open = force == null ? !box.classList.contains('open') : !!force;
  if (open) { toggleLyricOptions(false); renderLyricSkins(); }
  box.classList.toggle('open', open);
  if (btn) {
    btn.classList.toggle('on', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  return open;
}
function closeLyricSkins() { return toggleLyricSkins(false); }
function appearanceLabel(ms) {
  return Number(ms) === 0 ? '整句立即' : (Number(ms) / 1000).toFixed(2) + ' 秒';
}
function syncLyricWordHint() {
  const hint = $('#lyWordHint');
  const usable=ui.lyrics.some(line => lyricHighlightStarts(line).length);
  for(const range of $$('[data-set="lyricAppearanceMs"]'))range.disabled=false;
  const stage=lyricLayout(lib.settings.lyricLayout)==='stage';
  const toggle=$('#lyOptions [data-set="lyricWordHighlight"]');
  toggle.disabled=stage;
  toggle.setAttribute('aria-checked',String(!stage&&!!lib.settings.lyricWordHighlight));
  toggle.classList.toggle('on',!stage&&!!lib.settings.lyricWordHighlight);
  hint.textContent = stage ? '用于滚动和沉浸排版，舞台按指定速度出现' : usable
    ? '本曲有逐字时间轴'
    : '本曲无有效逐字时间轴，不进行变色扫描';
}
function toggleLyricOptions(force) {
  const box = $('#lyOptions'), button = $('[data-action="lyric-options"]');
  const wasOpen = box.classList.contains('open');
  const open = force ?? !wasOpen;
  if (open) {
    closeLyricSkins();
    for(const select of box.querySelectorAll('select[data-stage-select]'))select.value=lib.settings[select.dataset.set]||select.dataset.default;
    for(const key of ['lyricShowCues','lyricShowTitle','lyricStageGame']){
      const control=box.querySelector(`[data-set="${key}"]`);
      control.classList.toggle('on',(key==='lyricStageGame'?!!lib.settings[key]:lib.settings[key]!==false));
      control.setAttribute('aria-checked',String(key==='lyricStageGame'?!!lib.settings[key]:lib.settings[key]!==false));
    }
    const ms = lib.settings.lyricAppearanceMs ?? 800;
    box.querySelector('[data-set="lyricAppearanceMs"]').value = ms;
    box.querySelector('[data-appearance-value]').textContent = appearanceLabel(ms);
    const highlight = box.querySelector('[data-set="lyricWordHighlight"]');
    highlight.classList.toggle('on', !!lib.settings.lyricWordHighlight);
    highlight.setAttribute('aria-checked', String(!!lib.settings.lyricWordHighlight));
    syncLyricWordHint();
  }
  box.classList.toggle('open', open);
  if (open && !wasOpen) box.scrollTop = 0;
  button.classList.toggle('on', open);
  button.setAttribute('aria-expanded', String(open));
  return open;
}

/** 设置页那个下拉跟着面板里的选择走（不然两处会显示两个状态） */
function syncLyricBgSelect() {
  const sel = $('#setBody') && $('#setBody').querySelector('[data-set="lyricBg"]');
  if (!sel) return;
  const cur = normalizeSkin(lib.settings && lib.settings.lyricBg);
  sel.value = cur === SKIN_OFF ? SKIN_OFF : (cur || (lyricBackgroundIds()[0] || ''));
}

/**
 * 换一套皮肤（面板里点 chip 走这里，设置页下拉走的是同一段收尾）。
 * @param {string} raw chip 的 data-arg
 * @returns {string} 换完**实际在跑**的 id（'' = 关掉了）
 */
function applyLyricSkin(raw) {
  const id = normalizeSkin(raw);
  lib.settings.lyricBg = id;
  lib.saveSettings();
  if ($('#lyrics').classList.contains('open')) {
    if (id === SKIN_OFF) stopLyricBg();
    else startLyricBg(id);
  }
  renderLyricSkins();
  syncLyricBgSelect();
  return currentLyricBackground() || '';
}

/* 歌词字体改了要立刻生效。真正写 CSS 变量和注册 @font-face 的活
   在 appearance.js（那边是主窗口和迷你窗共同的依赖），
   这里只负责触发一次重新套用 —— 不自己写变量，两边就不会走偏。 */
function applyLyricFontNow() {
  try { applyAppearanceNow(); } catch (e) { /* noop */ }
}
function toggleSettings(force) {
  const el = $('#settings');
  const open = force == null ? !el.classList.contains('open') : !!force;
  // 与歌词栏互斥（见 toggleLyrics 里的同一句）
  if (open && $('#lyrics').classList.contains('open')) toggleLyrics(false);
  if (open) {
    renderSettings();
    el.classList.remove('hidden');
    el.classList.add('open');
    /* ★ v2.5.6：设置页一打开就把模型列表拉回来（见 refreshAgentModelList）。 */
    refreshAgentModelList();
  }
  else { el.classList.remove('open'); hideSetTip(); }
  // 侧栏「设置」按钮跟着亮/灭，让「当前在设置里」这个状态可见
  const btn = $('#settingsBtn');
  if (btn) btn.classList.toggle('active', open);
  simpleMode.syncLayout();
  return open;
}
function toggleQueue(force) {
  const open = force == null ? !document.body.classList.contains('queue-open') : !!force;
  document.body.classList.toggle('queue-open', open);
  simpleMode.syncLayout();
  const queue = $('#queue');
  if (!open && queue.contains(document.activeElement)) $('#qToggleBtn').focus({ preventScroll: true });
  queue.inert = !open;
  /* v2.3.0：顶栏那颗是唯一的「打开」入口，面板内那颗只负责收回。
     两颗的文案/高亮必须跟着状态走 —— 收回后顶栏还写着「播放队列」，
     用户会以为它是「当前状态」而不是「点一下会打开」；
     .active 同理，不亮就看不出队列正开着。
     收口在这个函数里：两条路（顶栏点 / 面板里点收回）都经过它，
     放调用点的话漏一条就留下一个不同步的按钮。 */
  const btn = document.getElementById('qToggleBtn');
  if (btn) {
    btn.classList.toggle('active', open);
    btn.title = open ? '收回队列 (Ctrl+Q)' : '播放队列 (Ctrl+Q)';
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? '收回队列' : '播放队列');
  }
  // 面板收起时 #qBody 是量不到高度的，展开后得按真实高度补一遍窗口，
  // 否则会看到一段没画出来的空白。
  if (open) requestAnimationFrame(() => vlPaint(VL.queue));
  return open;
}
/* ══════════════════ 真全屏（v2.3.2）══════════════════

   用户要求：「全屏模式做成真全屏，鼠标放屏幕最下方时才有歌曲播放功能键
   那个 ui 从最底部慢慢向上展开，并且如果鼠标保持在下边，ui 就不自动收回」。

   ★ 三个「必须分开」的概念，别混成一个开关：
     ① 窗口是不是真全屏   → 问主进程（winSetFull / isFullScreen）
     ② 全屏视图布局（隐藏侧栏/顶栏、播放条收起） → body.fs-lyrics
     ③ 播放条此刻要不要露出来 → body.fs-bar-up
     以前只有 ②（那是个「假全屏」，只是把侧栏和顶栏变透明，窗口本身
     还是有边框、还压在任务栏上面）。现在 ① 是真的，②③ 挂在 ① 上面。

   ★ 为什么 ② 要跟着 ① 而不是自己 toggle：
     用户按 F11、Win+↓、Esc 都能改全屏状态，那些途径不经过我们的按钮。
     如果只在点击时切 class，就会出现「窗口已经全屏了但侧栏还在」
     或者「窗口退了全屏但 class 还挂着、侧栏永久隐身」——
     后者正是老代码在 closeTopLayer 里手工摘 class 想躲开的那种鬼状态。 */

/** 播放条露出来 / 收回去。唯一的收口 —— 别处不许直接切 fs-bar-up。
    ⚠️ 这两行定时器的处理必须**成对**：清掉定时器就一定要把句柄归零。
       `if (fsBarTimer) return`（别重启计时）依赖的是「有句柄 = 正在收的流程里」，
       而 `clearTimeout` 只停掉定时器、**不清句柄** —— 于是「升起来」之后
       句柄还留着，之后每一次 `setFsBar(false)` 都被这句挡掉，
       播放条再也落不回去（自检实测：条卡在 up=true，收不掉了）。
       归零收在这个函数里，而不是散在每个调用点 —— 调用点必然会漏一处。 */
function setFsBar(up) {
  if (isFsMode() && (!player.playing || $('#nowbar .slider.dragging'))) up = true;
  if (up) {
    if (fsBarTimer) { clearTimeout(fsBarTimer); fsBarTimer = 0; }
  } else if (fsBarTimer) return;         /* 已经在收的流程里了，别重启计时 */
  const body = document.body;
  if (up === body.classList.contains('fs-bar-up')) return;  /* 状态没变，别碰 DOM */
  body.classList.toggle('fs-bar-up', up);
  /* 收起时顺手关掉从播放条弹出的浮层：菜单/均衡器列表是
     position:fixed 挂在屏幕上的，播放条藏了它们还悬在半空，
     看起来像「有个菜单关不掉」。 */
  if (!up && typeof closeMenu === 'function') closeMenu();
}

function fsBarShouldShow(clientY) {
  if ($('#nowbar .slider.dragging')) return true;
  if ($('#menu').classList.contains('open')) return true;
  const bar = $('#nowbar');
  const height = bar ? Math.max(bar.offsetHeight, bar.getBoundingClientRect().height) : 0;
  // offsetHeight is the untransformed size, even when the bar is below the screen.
  const revealHeight = Math.max(FS_HOTZONE, height);
  return Number.isFinite(clientY) && clientY >= window.innerHeight - revealHeight && clientY <= window.innerHeight;
}

function bindFsBar() {
  /* 鼠标往上走之后**别立刻收**，安排一次延迟收回。
     —— 这里原来错在：mousemove 里直接 applyFsBar()，而 applyFsBar 是
        「该显示就显示、该收就收」的双向判断 → 鼠标一离开下边，条**当场**
        消失，用户说的「慢慢向上展开」刚起步就被打回去。
        正确的不对称是：**进下边立刻升，离开下边延迟落**。
        延迟的量 = 播放条自己滑上来的 0.28s + 拖滑杆的余量（FS_LINGER）。 */
  const scheduleHide = () => {
    if (fsBarTimer) return;              /* 已经在排了，别重启计时 */
    fsBarTimer = setTimeout(() => {
      fsBarTimer = 0;
      /* ★ 收回前必须再问一次「鼠标现在在不在下面」。
         只靠「刚才那次 mousemove 说不该显示」是不够的：
         定时器到点时用户可能已经把鼠标移回下边了（或者
         干脆没动过 —— 停在底边时根本不会有新事件），
         那时候还收就是「用户明明把鼠标放在下边，ui 却被收走了」，
         正是用户点名要避免的行为。
         判据用最后一次已知的光标位置，存自 mousemove；没有就保持。 */
      if (lastFsY != null && fsBarShouldShow(lastFsY)) return;
      setFsBar(false);
    }, FS_LINGER);
  };

  window.addEventListener('mousemove', (e) => {
    if (!isFsMode()) return;
    lastFsY = e.clientY;
    if (fsBarShouldShow(e.clientY)) {
      /* 回到底边/条上 → 立刻升，并把待办的收回取消掉。
         ★ 这里**必须**自己把 fsBarTimer 归零，不能只 clearTimeout ——
           clearTimeout 只停掉那个定时器，句柄还留在变量里。而
           scheduleHide/setFsBar 里都用 `if (fsBarTimer) return` 判断
           「是不是已经在收的流程里」，句柄没归零就会永远被当成
           「已经在收」→ 播放条再也落不回去（自检实测：条卡在 up=true）。
           这是个只靠肉眼极难发现的坑：clearTimeout 明明成功了。 */
      clearTimeout(fsBarTimer);
      fsBarTimer = 0;
      setFsBar(true);
    } else {
      scheduleHide();
    }
  }, { capture: true });
  /* 鼠标直接从窗口里被拽出去（切到别的程序、拉到第二块屏）——
     收着比较干净，否则回来时那条还挂着。这里是立刻收，不排延迟：
     窗口都没有了，「等一会儿」没有意义。 */
  document.addEventListener('mouseleave', () => {
    if (!isFsMode()) return;
    clearTimeout(fsBarTimer);
    fsBarTimer = 0;
    setFsBar(false);
  });
  /* 拖进度条/音量时 y 会乱窜（尤其拖到条外面），这时候别收，
     松手后按新位置重算。dragging 标记是 setupSlider 自己加的。 */
  const afterDrag = (e) => {
    if (!isFsMode()) return;
    if ($('#seekSlider').classList.contains('dragging') ||
        $('#volSlider').classList.contains('dragging')) return;
    lastFsY = e.clientY;
    if (fsBarShouldShow(e.clientY)) {
      clearTimeout(fsBarTimer);
      fsBarTimer = 0;
      setFsBar(true);
    } else {
      scheduleHide();
    }
  };
  window.addEventListener('mouseup', afterDrag);
  window.addEventListener('pointerup', afterDrag);
  window.addEventListener('resize', () => {
    if (!isFsMode()) return;
    clearTimeout(fsBarTimer);
    fsBarTimer = 0;
    setFsBar(false);
  });
}

/** 全屏布局的自愈守卫（v2.3.2）。
    单独抽成函数、且**不进全屏也要挂** —— 原来那段守卫写在 bindFsBar 的
    resize 里，而它第一行就是 `if (!isFsMode()) return;`：
    也就是说「窗口已经不是全屏、但 class 还挂着」这个状态里，
    守卫恰好**不会运行**（因为 class 还挂着就会进，可它要修的就是这个状态…）
    —— 更糟的是：class 掉了之后这个监听器又变成空转，两头都不管。
    → 所以必须独立：任何时候 resize 都回头问一次主进程。 */
function bindFsSelfHeal() {
  if (!window.anp || !window.anp.winIsFull) return;   /* 非 Electron 环境 */
  const check = () => {
    if (fsTransition) return;
    const version = fsStateVersion;
    Promise.resolve(window.anp.winIsFull()).then((real) => {
      if (fsTransition || version !== fsStateVersion || real) return;                    /* 真是全屏 → 布局该保持全屏态 */
      if (!isFsMode()) return;             /* 已经干净 → 什么都不用做 */
      document.body.classList.remove('fs-lyrics');
      toggleLyrics(false);
      setFsBar(false);
      document.body.classList.remove('fs-bar-up');
      /* v2.3.3：title/aria 由 bindFsExitAffordance 的 MutationObserver 统一跟，
         这里不手动调（见那条函数的注释：调用点有四条，漏一条就露馅）。 */
    }).catch(() => { /* 问不到（窗口已销毁 / 非 Electron）就保持原状，绝不猜 */ });
  };
  window.addEventListener('resize', check);
  /* 启动时也查一次：应用可能是在「上次残留的状态」下被恢复的。 */
  check();
}

/** 切真全屏。on 为目标态。 */
let fsBarHome = null;
function applyFullscreenLayout(on) {
  // A windowed-state notification at startup must not close ordinary lyrics.
  if (!on && !isFsMode() && !fsBarHome) return;
  document.body.classList.toggle('fs-lyrics', !!on);
  const bar=$('#nowbar');
  if(on && bar && bar.parentNode!==document.body){
    fsBarHome=document.createComment('nowbar-home');bar.before(fsBarHome);document.body.appendChild(bar);
  }else if(!on && fsBarHome){fsBarHome.replaceWith(bar);fsBarHome=null;}
  clearTimeout(fsBarTimer); fsBarTimer=0;
  setFsBar(!!on && !player.playing);
  if ($('#lyrics').classList.contains('open') !== !!on) toggleLyrics(!!on);
  if (!on) {
    $('#lyrics').classList.remove('open');
    $('#lyrics').classList.add('hidden');
    syncLyricStage();
  }
}

async function setFullscreen(on) {
  if (fsTransition) return;
  fsTransition=true;fsStateVersion++;
  // Clear the fullscreen layout before restoring the native window size.
  if (!on) applyFullscreenLayout(false);
  try {
    const actual=window.anp?.winSetFull ? await window.anp.winSetFull(!!on) : !!on;
    applyFullscreenLayout(!!actual);
  } catch(err) {
    console.warn('[fullscreen]',err);
    if(window.anp?.winIsFull)applyFullscreenLayout(!!(await window.anp.winIsFull().catch(()=>false)));
  } finally { fsTransition=false; }
}

async function toggleFullscreenLyrics() {
  if(fsTransition)return;
  const actual=window.anp?.winIsFull ? await window.anp.winIsFull() : isFsMode();
  return setFullscreen(!actual);
}

/**
 * 全屏下，播放条右侧那颗全屏键（#fsBtn）要改成「退出全屏」。
 * ★ 为什么用 MutationObserver 盯着 class，而不是在各个调用点手动调：
 *   fs-lyrics 这个 class 有**至少四条**改法（onFsState 进/退、自愈守卫、
 *   toggleLyrics 里的 setFullscreen 递归、以及 F11/Win+↓ 这类主进程推过来的路径），
 *   在调用点各调一次，漏一条就出现「图标已退出、悬停仍写进入全屏」——
 *   而且漏的那条只在特定操作顺序下才露出来，静态检查完全看不见。
 *   → 盯「class 本身」这一个信号，任何路径都跑不掉。
 *   这也正是 MEMORY 那句「同一个开关只出现在一个地方」的落地做法。
 */
function syncFsExitAffordance() {
  const btn = $('#fsBtn');
  if (!btn) return;
  const on = isFsMode();
  const want = on ? '退出全屏 (F / Esc)' : FS_BTN_TITLE;
  if (btn.title === want) return;            /* 没变就别写，省一次无谓的属性变更 */
  btn.title = want;
  btn.setAttribute('aria-label', on ? '退出全屏' : '全屏播放');
}
function bindFsExitAffordance() {
  const btn = $('#fsBtn');
  if (!btn) return;
  const mo = new MutationObserver(syncFsExitAffordance);
  mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  syncFsExitAffordance();
}
/* 给探针一个出口（探针的 executeJavaScript 在页面上下文里，拿不到模块内的函数）。
   ⚠️ 只暴露这一个纯函数，别把它当「什么都能干的全局出口」。 */
window.anpSyncFsExit = syncFsExitAffordance;
function closeTopLayer() {
  // 输入弹窗压在编辑弹窗上面，Esc 要先关它
  if ($('#ask') && $('#ask').classList.contains('open')) { closeAsk(null); return true; }
  if ($('#tinfo') && $('#tinfo').classList.contains('open')) { closeTrackEditor(); return true; }
  if ($('#settings').classList.contains('open')) { toggleSettings(false); return true; }
  /* v2.5.1：歌词皮肤浮层压在歌词面板**上面**，Esc 要先收它 ——
     不然按一下 Esc 会把整个歌词面板关掉，用户只是想收起那个小浮层。 */
  if ($('#lySkins').classList.contains('open')) {
    closeLyricSkins();
    $('[data-action="lyric-skin-menu"]').focus();
    return true;
  }
  if ($('#lyOptions').classList.contains('open')) {
    toggleLyricOptions(false);
    $('[data-action="lyric-options"]').focus();
    return true;
  }
  /* v2.4.2：桌宠对话**不再是主窗口的浮层**了 —— 它是一扇独立的窗。
     所以这里**不用**再管它：Esc 在那扇窗里由 js/pet-chat.js 自己接。 */
  if (isFsMode()) { toggleFullscreenLyrics(); return true; }
  if ($('#lyrics').classList.contains('open')) { toggleLyrics(false); return true; }
  if (document.body.classList.contains('queue-open')) { toggleQueue(false); return true; }
  if ($('#menu').classList.contains('open')) { closeMenu(); return true; }
  return false;
}

/* ══════════════════ 菜单 ══════════════════ */

/**
 * 弹出一个浮层菜单。
 * @param {number} x @param {number} y  屏幕坐标（会做贴边修正）
 * @param {Array}  items                菜单项
 * @param {Element} [anchor]            触发这个菜单的按钮。记下来才能支持
 *                                      「再点一次同一个按钮 → 收起」，不然
 *                                      再点只会把同一个菜单原地重开一次，
 *                                      看上去就是「点不掉」。
 */
function openMenu(x, y, items, anchor = null, { aboveAnchor = false } = {}) {
  const m = $('#menu');
  if(m.parentNode!==document.body)document.body.appendChild(m);
  if(isFsMode()){clearTimeout(fsBarTimer);fsBarTimer=0;setFsBar(true);}
  m.innerHTML = items.map((it, i) => {
    if (it.sep) return '<div class="menu-sep"></div>';
    if (it.label) return `<div class="menu-sub">${esc(it.label)}</div>`;
    return `<button class="menu-item ${it.danger ? 'danger' : ''} ${it.checked ? 'checked' : ''}" data-mi="${i}">
      ${it.icon || ''}
      <span>${esc(it.text)}</span>
      ${it.checked ? `<span class="menu-check">${I.check}</span>` : ''}
      ${it.key ? `<span class="mi-key">${esc(it.key)}</span>` : ''}
    </button>`;
  }).join('');
  m.classList.add('open');
  // 记住是谁把我弹出来的（节点可能因为重渲染而失效，所以要判 isConnected）
  m._anchor = anchor && anchor.isConnected ? anchor : null;

  // 定位（避免出屏）
  // The entrance animation transforms the menu, so position from its layout size.
  const aboveBar = isFsMode() && anchor?.closest('#nowbar');
  m.toggleAttribute('data-playback-menu', !!aboveBar);
  if (aboveBar) {
    const scene = effectiveSkinId();
    applyScenePalette(m, scene, lib.settings.lyricScenePalettes?.[scene]);
  }
  const barTop = aboveBar ? Math.min(aboveBar.getBoundingClientRect().top,window.innerHeight-Math.max(aboveBar.offsetHeight,aboveBar.getBoundingClientRect().height)) : 0;
  m.style.maxHeight = aboveBar ? Math.max(48, Math.min(barTop - 16, window.innerHeight * .58, 460))+'px' : '';
  const width = m.offsetWidth, height = m.offsetHeight;
  const ww = window.innerWidth, wh = window.innerHeight;
  const px = Math.max(8, Math.min(x, ww - width - 8));
  const menuY = aboveBar ? barTop - height - 8 : aboveAnchor ? y - height - 6 : y;
  const py = Math.max(8, Math.min(menuY, wh - height - 8));
  m.style.left = px + 'px';
  m.style.top = py + 'px';
  if (m._anchor?.matches(':focus-visible')) {
    const active = m.querySelector('.menu-item.checked') || m.querySelector('.menu-item');
    active?.focus({ preventScroll: true });
    active?.scrollIntoView({ block: 'nearest' });
  }

  // 绑定
  $$('[data-mi]', m).forEach((btn) => {
    btn.addEventListener('click', (event) => {
      const it = items[parseInt(btn.getAttribute('data-mi'), 10)];
      closeMenu(event.detail === 0);
      if (it && it.fn) it.fn();
    });
  });
  return m;
}

function closeMenu(restoreFocus = false) {
  const m = $('#menu');
  const anchor = m._anchor;
  m.classList.remove('open');
  m.removeAttribute('data-playback-menu');
  m._anchor = null;
  if (restoreFocus === true && anchor?.isConnected) anchor.focus({ preventScroll: true });
  for (const r of $$('#view .row.menu-open')) r.classList.remove('menu-open');
  /* v2.3.0：均衡器那颗按钮的高亮是「菜单开着」的指示。
     ★ 收口放在 closeMenu 里而不是各个调用点 ——
       点外面 / Esc / 选中一项 / 关设置… 四条路都经过这里，
       放调用点的话漏一条就留下一个「菜单没了但按钮还亮着」的假状态。 */
  const eq = document.getElementById('eqPickBtn');
  if (eq) { eq.classList.remove('on'); eq.setAttribute('aria-expanded', 'false'); }
  $('#sleepBtn').setAttribute('aria-expanded', 'false');
  $('#segmentBtn').setAttribute('aria-expanded', 'false');
}

function segmentLabel(time) {
  const tenths = Math.floor(time * 10);
  return fmtTime(tenths / 10) + '.' + (tenths % 10);
}

function updateSegmentUI() {
  const btn = $('#segmentBtn'), line = $('#seekSegment');
  const range = player.segment;
  const duration = player.audio.duration;
  btn.disabled = !player.currentId || !Number.isFinite(duration) || duration < .5;
  btn.dataset.mark = !range ? '' : range.end == null ? 'a' : 'ab';
  line.hidden = btn.disabled || !range;
  let title = 'A–B 片段循环（[ 标起点，] 标终点）';
  if (!line.hidden) {
    line.style.left = range.start * 100 / duration + '%';
    line.style.width = ((range.end ?? range.start) - range.start) * 100 / duration + '%';
    line.classList.toggle('complete', range.end != null);
    title = range.end == null ? '起点 ' + segmentLabel(range.start) + ' · 按 ] 标记终点'
      : '循环 ' + segmentLabel(range.start) + ' – ' + segmentLabel(range.end);
  }
  btn.title = title;
  btn.setAttribute('aria-label', title);
}

let dismissSegmentHint = null;
function setLoopPoints(start, end = null) {
  dismissSegmentHint?.();
  const stopAfterTrack = player.sleepMode === 'track';
  if (!player.setSegment(start, end)) {
    toast(end == null ? '请在曲目结束前至少 0.5 秒标记起点' : '终点需比起点晚至少 0.5 秒', 'warn', 2200);
    return;
  }
  const hint = end == null ? `已标记 A · ${segmentLabel(start)}，按 ] 设置终点`
    : `循环 ${segmentLabel(start)} – ${segmentLabel(end)}` + (stopAfterTrack ? ' · 已取消播完这首停止' : '');
  dismissSegmentHint = toast(hint, 'ok', 2000, { label: end == null ? '撤销' : '取消循环', fn: () => player.clearSegment() });
}

function openSegmentMenu(anchor, position = player.audio.currentTime) {
  const id = player.currentId, range = player.segment;
  if (!player.mediaReady) return;
  const when = segmentLabel(position);
  const items = [{ label: range?.end != null ? '正在循环 ' + segmentLabel(range.start) + ' – ' + segmentLabel(range.end) : 'A–B 片段循环' }];
  const set = (a, b) => { if (id === player.currentId) setLoopPoints(a, b); };
  items.push({ text: '设置起点 A · ' + when, key: '[', fn: () => set(position) });
  if (range) items.push({ text: '设置终点 B · ' + when, key: ']', fn: () => set(range.start, position) });
  const line = desk.lineAt(position);
  if (line?.end != null) items.push({ text: '循环这一句歌词', icon: I.music, fn: () => set(line.start, line.end) });
  if (range) items.push({ sep: true }, { text: '清除循环点', key: '\\', fn: () => player.clearSegment() });
  const save = cue => { if (id === player.currentId) desk.save(cue); };
  items.push({ sep: true });
  if (range?.end != null) items.push({ text: '收藏当前循环片段', icon: desk.bookmarkIcon, key: 'Ctrl+D', fn: () => save(range) });
  if (line) items.push({ text: '收藏这句歌词', icon: I.music, fn: () => save(line) });
  items.push({ text: '记下时间点 · ' + when, icon: desk.bookmarkIcon, key: range?.end == null ? 'Ctrl+D' : '', fn: () => save({ start: position }) });
  const count = desk.markCount();
  if (count) items.push({ text: '查看本曲书签 · ' + count, icon: I.list, fn: () => { if (id === player.currentId) desk.openCurrent(); } });
  const rect = anchor.getBoundingClientRect();
  openMenu(rect.left, rect.top, items, anchor, { aboveAnchor: true });
  $('#segmentBtn').setAttribute('aria-expanded', 'true');
}

function updateSleepButton() {
  const button = $('#sleepBtn');
  const mode = player.sleepMode;
  button.classList.toggle('on', !!mode);
  button.title = mode === 'track' ? '睡眠定时 · 播完这首停止' : mode ? '睡眠定时 · ' + mode + ' 分钟' : '睡眠定时';
}

function openSleepMenu(anchor) {
  const mode = player.sleepMode;
  const label = mode === 'track' ? '播完这首停止'
    : mode ? '还剩 ' + fmtTime(Math.ceil(Math.max(0, player.sleepDeadline - Date.now()) / 1000)) : '睡眠定时';
  const choices = [15, 30, 60].map((minutes) => ({
    text: minutes + ' 分钟后暂停', icon: I.clock, checked: mode === minutes,
    fn: () => player.setSleepTimer(minutes)
  }));
  if (player.currentId && !player.audio.ended) {
    choices.push({ text: '播完这首停止', icon: I.clock, checked: mode === 'track',
      fn: () => player.setSleepTimer('track') });
  }
  if (mode) choices.push({ sep: true }, { text: '取消定时', icon: I.x, fn: () => player.setSleepTimer(0) });
  const r = anchor.getBoundingClientRect();
  openMenu(r.left, r.top, [{ label }, ...choices], anchor, { aboveAnchor: true });
  anchor.setAttribute('aria-expanded', 'true');
}

function queueNextTrack(id) {
  if (!lib.get(id)) return;
  if (!player.queueNext(id)) {
    toast('这首歌正在播放', 'info', 1500);
    return;
  }
  renderQueue();
  persistQueue();
  toast(player.currentId ? '已移到当前歌曲之后' : '已放到队列开头', 'ok', 1500);
}

function trackMenu(id, x, y, anchor) {
  const t = lib.get(id);
  if (!t) return;
  const liked = lib.isLiked(id);
  const inQueue = player.order.includes(id);

  const items = [
    { text: '立即播放', icon: I.play, fn: () => player.playId(id) },
    { text: '下一首播放', icon: I.list, fn: () => queueNextTrack(id) },
    { text: '从这首歌探索星图', icon: atlas.icon, fn: () => atlas.pick(id) },
    { text: inQueue ? '已在队列中' : '加入队列', icon: I.plus, fn: () => { player.addToQueue([id]); renderQueue(); persistQueue(); } },
    { sep: true },
    { text: liked ? '取消喜欢' : '喜欢', icon: liked ? I.heartFill : I.heart, key: 'L', fn: () => { lib.toggleLike(id); renderAll(); syncPlayerUI(); } },
    { label: '加入播放组' },
    ...lib.playlists.filter((p) => !p.builtin && !p.rules).map((p) => ({
      text: p.name, icon: I.list, checked: p.trackIds.includes(id),
      fn: () => {
        if (p.trackIds.includes(id)) { lib.removeFromPlaylist(p.id, [id]); toast('已从「' + p.name + '」移除', 'info', 1600); }
        else { lib.addToPlaylist(p.id, [id]); toast('已加入「' + p.name + '」', 'ok', 1600); }
        renderAll();
      }
    })),
    { text: '新建播放组…', icon: I.plus, fn: () => { const p = lib.createPlaylist(lib.nextGroupName()); lib.addToPlaylist(p.id, [id]); renderNav(); toast('已创建「' + p.name + '」', 'ok'); } },
    { sep: true },
    { text: '编辑歌曲信息…', icon: I.edit, fn: () => showTrackInfo(id) },
    { text: '找封面 / 歌词（网易云）', icon: I.refresh, fn: () => { autoMetaOne(t); } },
    // 「重新找」= 先把上次补的清掉再搜一遍。不这么做的话，用户拿到一个
    // 配错的封面之后没有任何办法纠正 —— 只能去翻应用数据目录删文件。
    { text: '重新找封面 / 歌词', icon: I.refresh, fn: async () => { await clearMetaOf(t, { quiet: true, dropCustom: true }); autoMetaOne(t); } },
    { text: '清掉这首歌补回来的内容', icon: I.trash, fn: () => clearMetaOf(t) },
    { text: '在资源管理器中显示', icon: I.dir, fn: () => window.anp.revealInExplorer(t.path) },
    { sep: true },
    { text: '从曲库移除', icon: I.trash, danger: true, fn: () => removeTrack(id) }
  ];
  openMenu(x, y, items, anchor);
}

/* ══════════════════ 编辑歌曲信息（逐首歌的封面在这里换） ══════════════
   以前「封面底板」是主题里的一个槽位 —— 全库只能一张。
   现在它是每首歌自己的：右键 → 编辑歌曲信息 → 换封面。
   文字标签（标题/艺人/…）也在这里改，改过的存在 track._ov 里，
   重新扫描不会把它们冲掉（见 library.setTrackInfo / scan 里的路径回填）。 */

const COVER_SIDE = 640;              // 换进来的图最长边压到这个尺寸，省 localStorage
const COVER_MAX_CHARS = 420000;      // 单张封面字符上限（≈315KB）
const COVER_GIF_KEEP = 700 * 1024;   // 动图在这个体积以内原样存，保住动画

let tiState = null;                  // { id, cover, origCover }

const OV_LABEL = {
  title: '标题', artist: '艺人', album: '专辑',
  albumArtist: '专辑艺人', genre: '流派', year: '年份'
};

async function blobToDataUrl(blob) {
  return await new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result || ''));
    fr.onerror = () => rej(new Error('读取失败'));
    fr.readAsDataURL(blob);
  });
}

function loadImg(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('这张图打不开'));
    img.src = src;
  });
}

/** 把本地图片读成 dataURL：动图小的话原样保留，其余压到最长边 640 */
async function coverDataUrlFrom(absPath) {
  const res = await fetch(window.anp.artUrl(absPath));
  if (!res.ok) throw new Error('读不到这个文件');
  const blob = await res.blob();
  if (!blob || !blob.size) throw new Error('这个文件是空的');
  const isGif = /\.gif$/i.test(absPath) || blob.type === 'image/gif';
  if (isGif && blob.size <= COVER_GIF_KEEP) return { url: await blobToDataUrl(blob), gif: true };

  const objUrl = URL.createObjectURL(blob);
  try {
    const img = await loadImg(objUrl);
    const w = img.naturalWidth || 1, h = img.naturalHeight || 1;
    const scale = Math.min(1, COVER_SIDE / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    let url = '';
    try { url = c.toDataURL('image/webp', 0.86); } catch (_) { url = ''; }
    if (!url || url.indexOf('data:image/webp') !== 0) url = c.toDataURL('image/jpeg', 0.88);
    return { url, gif: isGif };
  } finally { URL.revokeObjectURL(objUrl); }
}

function openTrackEditor(id) {
  const t = lib.get(id);
  if (!t) return;
  const tags = manualTrackTags(t).join('，');
  tiState = { id, cover: lib.coverOf(id), origCover: lib.coverOf(id), tags, origTags: tags };
  renderTrackEditor();
  const box = $('#tinfo');
  box.classList.add('open');
  const first = box.querySelector('input[data-f="title"]');
  if (first) { first.focus(); first.select(); }
}

function closeTrackEditor() {
  tiState = null;
  const box = $('#tinfo');
  box.classList.remove('open');
  box.innerHTML = '';
}

function tiArtHtml(t) {
  const custom = tiState ? tiState.cover : lib.coverOf(t.id);
  const url = coverSrc(custom) || artOf(t.id);
  if (url) return `<img src="${esc(url)}" alt="">`;
  return `<div class="ph" style="background:${colorOf(lib.displayArtist(t))}">${esc(avatarText(lib.displayArtist(t)))}</div>`;
}

function renderTrackEditor() {
  if (!tiState) return;
  const t = lib.get(tiState.id);
  if (!t) { closeTrackEditor(); return; }
  const box = $('#tinfo');
  const custom = tiState.cover;
  const edited = lib.hasOverride(t.id);

  const fields = OV_FIELDS.map((k) => `
    <label class="ti-field">
      <span>${OV_LABEL[k] || k}</span>
      <input type="text" data-f="${k}" value="${esc(t[k] == null ? '' : String(t[k]))}"
             ${k === 'year' ? 'inputmode="numeric" maxlength="8"' : ''}
             placeholder="${esc(t._src && t._src[k] ? String(t._src[k]) : '')}">
    </label>`).join('');

  const readRows = [
    ['时长', t.duration ? fmtTime(t.duration) : '未知'],
    ['编码', [t.codec, t.lossless ? '无损' : ''].filter(Boolean).join(' · ')],
    ['码率', t.bitrate ? t.bitrate + ' kbps' : ''],
    ['采样率', t.sampleRate ? (t.sampleRate / 1000).toFixed(1) + ' kHz' : ''],
    ['声道', t.channels === 1 ? '单声道' : (t.channels === 2 ? '立体声' : (t.channels ? t.channels + ' 声道' : ''))],
    ['大小', fmtSize(t.size)],
    ['播放次数', lib.playCount(t.id) ? lib.playCount(t.id) + ' 次' : '未播放'],
    ['内嵌封面', t.hasCover ? (t.coverExt.toUpperCase() + ' · ' + fmtSize(t.coverSize)) : '无']
  ].filter(([, v]) => v)
   .map(([k, v]) => `<div class="ti-row"><span>${k}</span><b>${esc(v)}</b></div>`).join('');

  box.innerHTML = `
    <div class="ti-back" data-ti="close"></div>
    <div class="ti-card" role="dialog" aria-label="编辑歌曲信息">
      <div class="ti-head">
        <div class="ti-h-title">${I.edit} 编辑歌曲信息</div>
        <button class="ti-x" data-ti="close" title="关闭 (Esc)">${I.x || '✕'}</button>
      </div>
      <div class="ti-body">
        <div class="ti-left">
          <div class="ti-art" data-ti="pick" title="点一下换封面">${tiArtHtml(t)}</div>
          <div class="ti-art-acts">
            <button class="btn small" data-ti="pick">${I.grid} 更换封面</button>
            <button class="btn small ghost" data-ti="drop" ${custom ? '' : 'disabled'}>移除</button>
          </div>
          <div class="ti-note">${custom
            ? '已换过封面，点「保存」存进缓存目录'
            : '不换就用文件自带的封面'}</div>
        </div>
        <div class="ti-right">
          <div class="ti-grid">${fields}</div>
          <label class="ti-field ti-tags">
            <span>本地歌曲标签</span>
            <input type="text" data-ti-tags value="${esc(tiState.tags)}" maxlength="320"
                   placeholder="例如 粤语、通勤、现场版" aria-describedby="tiTagsHint">
            <small class="ti-note" id="tiTagsHint">用逗号分隔。曲库搜索和桌宠都能使用。</small>
          </label>
          <div class="ti-sub">文件信息</div>
          <div class="ti-rows">${readRows}</div>
          <div class="ti-path">
            <span title="${esc(t.path)}">${esc(t.path)}</span>
            <button class="btn small ghost" data-ti="copy">复制</button>
          </div>
        </div>
      </div>
      <div class="ti-foot">
        <button class="btn small ghost" data-ti="restore" ${(edited || custom) ? '' : 'disabled'}>恢复原始</button>
        <span class="ti-sp"></span>
        <button class="btn small" data-ti="close">取消</button>
        <button class="btn small primary" data-ti="save">保存</button>
      </div>
    </div>`;
}

async function tiPickCover() {
  if (!tiState) return;
  const r = await window.anp.pickFiles([
    { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] },
    { name: '全部文件', extensions: ['*'] }
  ]);
  if (!r || !r.ok || !r.files || !r.files.length) return;
  const p = r.files[0];
  try {
    /* 先在内存里压好（最长边 640，动图小的话原样保留）——
       别把一张十几 MB 的原图直接丢进 cache，显示时也只有指甲盖大。
       存盘是「保存」那一步的事：以前这里就把 base64 塞进 localStorage，
       几张就撑爆配额，写失败还静默回滚，用户以为存了其实没存（重开就掉）。 */
    const { url, gif } = await coverDataUrlFrom(p);
    if (!url || url.indexOf('data:image') !== 0) { toast('这张图读不出来，换一张试试', 'warn', 2600); return; }
    if (url.length > COVER_MAX_CHARS) {
      toast('这张图压完还有 ' + fmtSize(Math.round(url.length * 0.75)) + '，太大了，换一张小一点的', 'warn', 3200);
      return;
    }
    tiState.cover = url;
    renderTrackEditor();
    toast(gif ? '封面已换（动图原样保留）' : '封面已换，点「保存」生效', 'ok', 1800);
  } catch (e) {
    toast('换封面失败：' + (e && e.message || e), 'warn', 3000);
  }
}

async function tiSave() {
  if (!tiState) return;
  const box = $('#tinfo');
  const id = tiState.id;
  const t = lib.get(id);
  if (!t) { closeTrackEditor(); return; }
  const tags = box.querySelector('[data-ti-tags]').value;
  if (tags !== tiState.origTags) {
    const result = saveManualTrackTags(t, tags);
    if (!result.ok) { toast(result.msg, 'warn'); return; }
    tiState.origTags = tags;
  }
  const patch = {};
  for (const k of OV_FIELDS) {
    const el = box.querySelector(`input[data-f="${k}"]`);
    if (el) patch[k] = el.value;
  }
  lib.setTrackInfo(id, patch);

  if (tiState.cover !== tiState.origCover) {
    if (tiState.cover) {
      /* 存进 cache 目录，localStorage 里只留一个路径。
         同时标成 manual —— 以后自动补全见到它会绕开，
         不这么做的话用户自己换的封面会在下次播放时被联网搜回来的顶掉。 */
      const r = await window.anp.mediaSave({
        key: trackKey(t), coverPath: tiState.cover
      }).catch(() => null);
      if (r && r.ok && r.cover) {
        lib.setCover(id, r.cover);
        const f = ui.fetched[trackKey(t)] || {};
        ui.fetched[trackKey(t)] = Object.assign({}, f, {
          cover: r.cover, src: Object.assign({}, f.src, { cover: 'manual' })
        });
      } else {
        toast('封面没存下：' + ((r && r.error) || '写不进缓存目录'), 'warn', 3600);
      }
    } else {
      lib.removeCover(id);
    }
  }

  /* 手改过的歌曲信息同样标成 manual：自动补全不许再改写用户校正过的专辑名 */
  if (Object.keys(patch).length && window.anp && window.anp.mediaSave) {
    const filled = {};
    for (const k of OV_FIELDS) if (String(patch[k] || '').trim()) filled[k] = String(patch[k]).trim();
    if (Object.keys(filled).length) {
      const r = await window.anp.mediaSave({ key: trackKey(t), tags: filled }).catch(() => null);
      if (r && r.ok) {
        const f = ui.fetched[trackKey(t)] || {};
        ui.fetched[trackKey(t)] = Object.assign({}, f, {
          tags: filled, src: Object.assign({}, f.src, { tags: 'manual' })
        });
      }
    }
  }

  closeTrackEditor();
  renderAll();
  toast('已保存', 'ok', 1500);
}

/* ── 输入弹窗（替代 window.prompt）──
   Electron 的 window.prompt 是阻塞式系统弹窗：窗口不在前台、被别的窗口
   压住、或焦点被别的进程抢走时，它会被直接跳过、立刻返回 null，
   用户看到的就是「点了完全没反应」。这里自己做一个同款输入框，
   返回 Promise<string|null>（null = 取消），行为全在我们手里。 */
let askResolve = null;

function askText({ title = '输入', label = '', value = '', ok = '确定', placeholder = '' } = {}) {
  const box = $('#ask');
  if (!box) return Promise.resolve(null);
  // 上一个还没关就又来一个：先把它按取消处理，免得 Promise 永远悬着
  if (askResolve) { const prev = askResolve; askResolve = null; prev(null); }
  return new Promise((resolve) => {
    askResolve = resolve;
    box.innerHTML = `
      <div class="ask-back" data-ask="cancel"></div>
      <div class="ask-card" role="dialog" aria-label="${esc(title)}">
        <div class="ask-title">${esc(title)}</div>
        ${label ? `<div class="ask-label">${esc(label)}</div>` : ''}
        <input type="text" class="ask-input" value="${esc(value)}"
               placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off">
        <div class="ask-foot">
          <span class="ask-sp"></span>
          <button class="btn small" data-ask="cancel">取消</button>
          <button class="btn small primary" data-ask="ok">${esc(ok)}</button>
        </div>
      </div>`;
    box.classList.add('open');
    const input = box.querySelector('.ask-input');
    input.focus();
    try { input.select(); } catch (_) { /* noop */ }
  });
}

/**
 * 确认弹窗（v2.5.0）。和 askText 共用 #ask 那层壳与 .ask-* 样式，
 * 返回 Promise<boolean>（取消/点背景/Esc 都是 false）。
 *
 * 为什么不直接用 window.confirm：
 *   整个应用只有「删除主题」「清空队列」这种**没得选**的事在用系统 confirm，
 *   它的按钮是「确定/取消」，说不出「一键替换」这种具体动作；
 *   而且它不会在卡片里列清楚**哪几首会变成什么** ——
 *   一次改几十首歌的信息，用户有权在点之前看到样例。
 *
 * @param {{title?:string, body?:string, lines?:string[], ok?:string, cancel?:string}} opts
 */
function askConfirm({ title = '确认', body = '', lines = [], ok = '确定', cancel = '取消' } = {}) {
  const box = $('#ask');
  if (!box) return Promise.resolve(false);
  // 上一个还没关就又来一个：先把它按取消处理，免得 Promise 永远悬着
  if (askResolve) { const prev = askResolve; askResolve = null; prev(null); }
  return new Promise((resolve) => {
    askResolve = resolve;
    const li = (Array.isArray(lines) ? lines : []).filter((x) => x)
      .map((x) => `<div class="ask-li">${esc(x)}</div>`).join('');
    box.innerHTML = `
      <div class="ask-back" data-ask="cancel"></div>
      <div class="ask-card" role="dialog" aria-label="${esc(title)}">
        <div class="ask-title">${esc(title)}</div>
        ${body ? `<div class="ask-label">${esc(body)}</div>` : ''}
        ${li ? `<div class="ask-list">${li}</div>` : ''}
        <div class="ask-foot">
          <span class="ask-sp"></span>
          <button class="btn small" data-ask="cancel">${esc(cancel)}</button>
          <button class="btn small primary" data-ask="ok">${esc(ok)}</button>
        </div>
      </div>`;
    box.classList.add('open');
    // 默认焦点给「确定」：这是用户主动点开的确认，不该让他再摸一次鼠标。
    // 但**不给**回车绑死 —— 破坏性动作回车就执行太容易误触。
    const okBtn = box.querySelector('[data-ask="ok"]');
    if (okBtn) { try { okBtn.focus(); } catch (_) { /* noop */ } }
  });
}

function closeAsk(v) {
  const box = $('#ask');
  if (!box) return;
  const lyricSearch = !!$('#lyFindInput');
  box.classList.remove('open');
  box.innerHTML = '';
  const r = askResolve;
  askResolve = null;
  if (r) r(v);
  if (lyricSearch && $('#lyrics').classList.contains('open')) {
    $('[data-action="lyric-options"]').focus({ preventScroll: true });
  }
}

function editSmartPlaylist(playlist) {
  const box = $('#ask');
  if (box.classList.contains('open')) closeAsk(null);
  const rules = playlist?.rules || {};
  const title = playlist ? '编辑智能歌单' : '新建智能歌单';
  box.innerHTML = `
    <div class="ask-back" data-ask="cancel"></div>
    <form id="smartPlaylistForm" class="ask-card smart-playlist-form" role="dialog"
          aria-modal="true" aria-labelledby="smartPlaylistTitle">
      <div class="ask-title" id="smartPlaylistTitle">${title}</div>
      <label>名称<input class="ask-input" name="title" value="${esc(playlist?.name || '智能歌单')}" required maxlength="60"></label>
      <label>歌曲标签<input class="ask-input" name="tag" value="${esc(rules.tag || '')}"
                           placeholder="例如 粤语、爵士（可留空）" maxlength="40"></label>
      <label>播放记录<select class="ask-input" name="history">
        <option value="all">不限</option>
        <option value="recent">近 30 天播过</option>
        <option value="unplayed">从未播放</option>
        <option value="stale">近 30 天没播过</option>
      </select></label>
      <label class="smart-playlist-check"><input type="checkbox" name="liked" ${rules.liked ? 'checked' : ''}>只收录已收藏曲目</label>
      <div class="smart-playlist-order">
        <label>排序<select class="ask-input" name="order">
          <option value="title">按标题</option>
          <option value="lastPlayed">最近播放优先</option>
          <option value="plays">播放最多优先</option>
          <option value="added">最近添加优先</option>
        </select></label>
        <label>曲目上限<input class="ask-input" type="number" name="limit" min="1" max="9999"
                              value="${rules.limit || ''}" placeholder="不限"></label>
      </div>
      <div class="ask-foot">
        <span class="ask-sp" id="smartPlaylistCount" role="status"></span>
        <button class="btn small" type="button" data-ask="cancel">取消</button>
        <button class="btn small primary" type="submit">保存</button>
      </div>
    </form>`;
  const form = $('#smartPlaylistForm');
  const fields = form.elements;
  fields.history.value = rules.history || 'all';
  fields.order.value = rules.order || 'title';
  const readRules = () => ({
    tag: fields.tag.value, history: fields.history.value, liked: fields.liked.checked,
    order: fields.order.value, limit: fields.limit.value
  });
  const preview = () => {
    $('#smartPlaylistCount').textContent = `匹配 ${lib.smartPlaylistTracks(readRules()).length} 首`;
  };
  form.addEventListener('input', event => {
    if (event.target === fields.title) fields.title.setCustomValidity('');
    else if (event.target !== fields.order) preview();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const name = fields.title.value.trim();
    if (!name || name === '我喜欢的') {
      fields.title.setCustomValidity(name ? '这个名称已用于收藏' : '请输入歌单名称');
      fields.title.reportValidity();
      return;
    }
    const saved = lib.saveSmartPlaylist(playlist?.id, name, readRules());
    if (!saved) { toast('智能歌单未保存，请重试', 'warn'); return; }
    closeAsk(null);
    if (!playlist) gotoView('playlist', saved.id);
    else if (isActivePl(saved.id)) renderView();
    toast(`已保存「${saved.name}」`, 'ok', 1800);
  });
  box.classList.add('open');
  preview();
  fields.title.focus();
  fields.title.select();
}

function openLyricFind() {
  if (!player.currentId) { toast('先播放一首歌', 'info'); return; }
  if (askResolve) closeAsk(null);
  toggleLyricOptions(false);
  const box = $('#ask');
  box.innerHTML = `
    <div class="ask-back" data-ask="cancel"></div>
    <div class="ask-card" role="dialog" aria-modal="true" aria-labelledby="lyFindTitle">
      <div class="ask-title" id="lyFindTitle">在歌词中查找</div>
      <input type="search" class="ask-input" id="lyFindInput" placeholder="输入一句歌词"
             aria-label="歌词关键词" spellcheck="false" autocomplete="off">
      <p class="ask-label" id="lyFindStatus" role="status"></p>
      <div class="ask-list ly-find-results" id="lyFindResults" hidden></div>
      <div class="ask-foot"><span class="ask-sp"></span><button class="btn small" data-ask="cancel">关闭</button></div>
    </div>`;
  box.classList.add('open');
  $('#lyFindInput').focus();
  renderLyricFind();
}

function renderLyricFind() {
  const input = $('#lyFindInput');
  if (!input) return;
  const query = input.value.trim().toLowerCase();
  const timed = ui.lyrics.length > 0;
  const lines = timed ? ui.lyrics : ui.plainLyrics;
  const hits = [];
  if (query) {
    lines.forEach((line, index) => {
      const choices = timed ? [line.text, ...(line.translations || []), ...(line.romanizations || []), ...(line.background || [])] : [line];
      const content = choices.find(text => text?.toLowerCase().includes(query));
      if (!content) return;
      const row = `<span>${esc(content)}</span>`;
      hits.push(timed && Number.isFinite(line.t)
        ? `<button class="ask-li ly-find-hit" data-ly-find-index="${index}">${row}<span class="ly-find-time">${fmtTime(line.t)}</span></button>`
        : `<div class="ask-li ly-find-hit">${row}</div>`);
    });
  }
  const results = $('#lyFindResults');
  results.innerHTML = hits.join('');
  results.hidden = !hits.length;
  $('#lyFindStatus').textContent = !lines.length ? '当前没有可搜索的歌词'
    : !query ? '' : !hits.length ? '没有匹配的歌词'
      : `找到 ${hits.length} 句${timed ? '' : ' · 无时间轴'}`;
}

function bindAskDialog() {
  const box = $('#ask');
  if (!box) return;
  box.addEventListener('click', (e) => {
    const hit = e.target.closest('[data-ly-find-index]');
    if (hit && ui.lyricTrackId === player.currentId) {
      const index = Number(hit.dataset.lyFindIndex);
      closeAsk(null);
      clearLyricHold();
      seekLyric(index);
      syncLyric(true);
      return;
    }
    const el = e.target.closest('[data-ask]');
    if (!el) return;
    if (el.getAttribute('data-ask') !== 'ok') { closeAsk(null); return; }
    /* 输入框那种（askText）返回文本；确认那种（askConfirm）卡片里没有 .ask-input，
       这时 ok 的语义就是「同意」→ true。
       ⚠ 以前这里写死 `box.querySelector('.ask-input').value`，
         没有输入框时直接 TypeError —— 点确定一点反应都没有。 */
    const input = box.querySelector('.ask-input');
    closeAsk(input ? input.value : true);
  });
  box.addEventListener('input', (e) => {
    if (e.target.id === 'lyFindInput') renderLyricFind();
  });
  // 回车 = 确定（只对输入框生效；确认弹窗里回车不替用户做决定）
  box.addEventListener('keydown', (e) => {
    if (e.target.id === 'lyFindInput') {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        $('[data-ly-find-index]', box)?.focus();
      }
      return;
    }
    if (e.key === 'Enter' && e.target.classList.contains('ask-input')) {
      e.preventDefault();
      closeAsk(box.querySelector('.ask-input').value);
    }
  });
}

function showTrackInfo(id) { openTrackEditor(id); }

/** 弹窗里的按钮走事件委托：卡片每次重绘，逐个绑会漏 */
function bindTrackEditor() {
  const box = $('#tinfo');
  if (!box) return;
  box.addEventListener('input', (e) => {
    if (tiState && e.target.hasAttribute('data-ti-tags')) tiState.tags = e.target.value;
  });
  box.addEventListener('click', (e) => {
    const el = e.target.closest('[data-ti]');
    if (!el || el.disabled) return;
    const act = el.getAttribute('data-ti');
    if (act === 'close') { closeTrackEditor(); return; }
    if (!tiState) return;
    if (act === 'pick') { tiPickCover(); return; }
    if (act === 'drop') { tiState.cover = ''; renderTrackEditor(); return; }
    if (act === 'save') { tiSave(); return; }
    if (act === 'copy') {
      const t = lib.get(tiState.id);
      if (t) { navigator.clipboard.writeText(t.path); toast('路径已复制', 'ok', 1400); }
      return;
    }
    if (act === 'restore') {
      const id = tiState.id;
      lib.clearTrackInfo(id);
      lib.removeCover(id);
      tiState.cover = ''; tiState.origCover = '';
      renderTrackEditor();
      toast('已恢复成文件里原来的信息', 'ok', 1800);
    }
  });

  // 输入框里回车 = 保存，跟普通表单一致
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT') { e.preventDefault(); tiSave(); }
  });
}

function removeTrack(id) {
  const t = lib.get(id);
  if (!t) return;
  const wasPlaying = player.currentId === id;
  lib.tracks.delete(id);
  lib.removeCover(id);   // 换过的封面跟着歌一起走，别在 localStorage 里留垃圾
  // 从队列和播放列表里一起清
  player.order = player.order.filter((x) => x !== id);
  if (!wasPlaying) player.cursor = player.order.indexOf(player.currentId);
  for (const p of lib.playlists) p.trackIds = p.trackIds.filter((x) => x !== id);
  lib.save(); lib.savePlaylists();
  if (wasPlaying) {
    if (player.order.length) { player.cursor = Math.min(player.cursor, player.order.length - 1); player._loadAt(player.cursor, player.playing); }
    else player.stop();
  }
  renderAll(); syncPlayerUI();
  toast(`已从曲库移除「${t.title}」`, 'ok', 2200, {
    label: '撤销',
    fn: () => { lib.tracks.set(id, t); lib.save(); renderAll(); toast('已恢复', 'ok', 1400); }
  });
}

/* ══════════════════ 提示条 ══════════════════ */

let toastSeq = 0;
function toast(text, kind = 'info', ms = 2200, action = null) {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.seq = String(++toastSeq);
  const ico = kind === 'ok' ? I.check : (kind === 'warn' ? I.info : I.info);
  el.innerHTML = `${ico}<span>${esc(text)}</span>${action ? `<button class="t-undo">${esc(action.label)}</button>` : ''}`;
  box.appendChild(el);

  if (action) {
    el.querySelector('.t-undo').addEventListener('click', () => {
      action.fn();
      dismiss();
    });
  }
  let timer = setTimeout(dismiss, ms);
  function dismiss() {
    clearTimeout(timer);
    if (!el.parentNode) return;
    el.classList.add('out');
    setTimeout(() => el.remove(), 240);
  }
  // 最多同时 3 条
  while (box.children.length > 3) box.firstChild.remove();
  return dismiss;
}

/* ══════════════════ 拖放 ══════════════════ */

function bindDragDrop() {
  let depth = 0;
  // 拖拽提示默认是隐藏的（见 .drop-hint 的 display:none），
  // 靠 body.dragging 在拖拽期间把它浮出来。
  const setDragging = (on) => document.body.classList.toggle('dragging', on);

  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    depth++;
    setDragging(true);
    for (const h of $$('.drop-hint')) h.classList.add('hot');
  });
  window.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) { setDragging(false); for (const h of $$('.drop-hint')) h.classList.remove('hot'); }
  });
  window.addEventListener('drop', async (e) => {
    depth = 0;
    setDragging(false);
    for (const h of $$('.drop-hint')) h.classList.remove('hot');
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    e.preventDefault();
    await handleDroppedPaths(Array.from(files).map((f) => f.path).filter(Boolean));
  });
  // 拖拽被系统取消（按 Esc / 拖出窗口）时也要收干净
  window.addEventListener('dragend', () => { depth = 0; setDragging(false); });
}

function changeQueueTab(tab) {
  ui.queueTab = tab;
  for (const button of $$('.q-tab')) {
    button.classList.toggle('active', button.dataset.qtab === tab);
    button.setAttribute('aria-pressed', String(button.dataset.qtab === tab));
  }
  $('#qSearch').value = '';
  $('#qBody').scrollTop = 0;
  renderQueue();
}

function reorderQueue(fromId, targetId, after) {
  const from = player.order.indexOf(fromId);
  const target = player.order.indexOf(targetId);
  if (from < 0 || target < 0 || from === target) return;
  player.moveInQueue(from, target + Number(after));
  renderQueue();
  persistQueue();
}

function bindQueueTools() {
  const input = $('#qSearch'), body = $('#qBody');
  const search = () => { body.scrollTop = 0; renderQueue(); };
  const delayed = debounce(value => { if (input.value === value) search(); }, 100);
  input.addEventListener('input', () => delayed(input.value));
  input.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (input.value) { input.value = ''; search(); }
      else { input.blur(); toggleQueue(false); }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      search();
      body.querySelector('.qi-meta')?.click();
    }
  });

  let moving = null;
  const reset = () => {
    moving = null;
    for (const el of $$('.dragging, .drop-above, .drop-below', body)) el.classList.remove('dragging', 'drop-above', 'drop-below');
  };
  body.addEventListener('dragstart', e => {
    const row = e.target.closest('.q-item[draggable="true"]');
    if (!row || !e.dataTransfer) return;
    moving = row.dataset.qid;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-anplayer-queue', moving);
    row.classList.add('dragging');
  });
  const below = (row, e) => {
    const rect = row.getBoundingClientRect();
    return e.clientY >= rect.top + rect.height / 2;
  };
  body.addEventListener('dragover', e => {
    if (moving == null || ui.queueTab === 'history' || input.value.trim()) return;
    const row = e.target.closest('.q-item');
    if (!row) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    for (const el of $$('.drop-above, .drop-below', body)) el.classList.remove('drop-above', 'drop-below');
    if (row.dataset.qid !== moving) row.classList.add(below(row, e) ? 'drop-below' : 'drop-above');
  });
  body.addEventListener('drop', e => {
    const row = e.target.closest('.q-item');
    if (!row || moving == null || ui.queueTab === 'history' || input.value.trim()) return;
    e.preventDefault();
    const id = moving;
    reset();
    reorderQueue(id, row.dataset.qid, below(row, e));
  });
  window.addEventListener('dragend', reset);
  window.addEventListener('drop', reset);
}

async function handleDroppedPaths(paths) {
  const dirs = [];
  const files = [];
  for (const p of paths) {
    const isDir = await window.anp.isDir(p).catch(() => false);
    if (isDir) dirs.push(p); else files.push(p);
  }
  let addedDir = 0;
  for (const d of dirs) if (lib.addFolder(d)) addedDir++;

  if (files.length) {
    // 直接拖文件：把它们的父目录作为扫描范围，并自动加一首
    const ext = /\.(m3u|m3u8)$/i;
    const m3us = files.filter((f) => ext.test(f));
    for (const m of m3us) {
      const text = await window.anp.readTextFile(m);
      if (text) {
        const dir = m.replace(/[\\/][^\\/]+$/, '');
        const ids = lib.importM3U(text, dir);
        if (ids.length) {
          const base = m.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '');
          const pl = lib.createPlaylist(base || '导入的列表');
          lib.addToPlaylist(pl.id, ids);
          toast(`从 M3U 导入 ${ids.length} 首`, 'ok');
          renderNav();
        } else toast('M3U 里的曲目都不在曲库中', 'warn');
      }
    }
    const audioFiles = files.filter((f) => !ext.test(f));
    if (audioFiles.length) {
      const parents = Array.from(new Set(audioFiles.map((f) => f.replace(/[\\/][^\\/]+$/, ''))));
      let n = 0;
      for (const d of parents) if (lib.addFolder(d)) n++;
      addedDir += n;
      if (n) { await doScan(); }
      else {
        toast(`${audioFiles.length} 个文件所在的目录已在曲库中`, 'info', 2000);
      }
    }
  }

  if (addedDir) {
    renderNav();
    await doScan();
  }
}

/* ══════════════════ 顶栏与全局事件绑定 ══════════════════ */

function bindChrome() {
  if (!window.anp || !window.anp.winToggleMax) return;

  /* 双击顶栏留白 = 最大化 / 还原，跟系统标题栏的习惯一致。
     判定要排除按钮、输入框、搜索框和窗口按钮那一块 —— 否则双击
     「搜索框旁边的空白」会意外把窗口最大化，体感很糟。 */
  const isChromeArea = (el) => {
    if (!el) return false;
    if (el.closest('button,input,select,a,textarea,.search,.win-controls')) return false;
    return !!el.closest('.drag-strip,.head-spacer,#header');
  };

  document.addEventListener('dblclick', async (e) => {
    if (e.button !== 0) return;
    if (!isChromeArea(e.target)) return;
    applyWinState(await window.anp.winToggleMax());
  });

  /* 主进程推来的最大化状态。
     走事件而不是只在点按钮时改 —— 用户可能双击标题栏或按 Win+↑，
     那些途径不经过我们的按钮，图标就会和真实状态对不上。 */
  if (window.anp.onWinState) window.anp.onWinState(applyWinState);
  if (window.anp.winIsMax) {
    window.anp.winIsMax().then(applyWinState).catch(() => { /* 非 Electron 环境忽略 */ });
  }
}

function bindGlobalEvents() {
  // 侧栏导航 + 通用动作（事件委托）
  document.addEventListener('click', async (e) => {
    /* ══ 浮层菜单要「点一下就收」 ══
       这段以前写在委托链的最末尾，可上面每一条分支都 return 了：
       点侧导航、点扫描、点任何按钮都到不了那一句，菜单就一直赖在屏幕上，
       只有点真正的空白处才关得掉。所以必须放在最前面。 */
    const menuEl = $('#menu');
    if (menuEl.classList.contains('open')) {
      const anchor = menuEl._anchor;
      if (anchor && anchor.contains(e.target)) {
        // 又点了一次触发它的那个按钮 → 只收起，不再原地重开。
        // 必须 stopImmediatePropagation：下面还挂着一个专门处理
        // 行内「⋯」按钮的委托，光 return 拦不住它，菜单会被重新弹出来。
        e.stopImmediatePropagation();
        closeMenu();
        return;
      }
      // 点的是别处（含菜单项之外的任何东西）→ 先把菜单收掉，再照常办正事
      if (!e.target.closest('#menu')) closeMenu();
    }

    /* v2.5.1：歌词皮肤浮层 —— **任何**点在它外面的东西都收掉它。
       放在这里（委托链最前面）而不是 handleAction 之后：
       下面每一条分支都 return，放后面等于「点行、点侧栏都关不掉」。
       点 chip 自己（data-action="lyric-skin"）不算"外面" ——
       它会由 applyLyricSkin 收，否则用户点完 chip 会看到浮层闪一下再关。 */
    if($('#lyOptions').classList.contains('open')&&!e.target.closest('#lyOptions,[data-action="lyric-options"]'))toggleLyricOptions(false);
    const skinBox = $('#lySkins');
    if (skinBox && skinBox.classList.contains('open') &&
        !e.target.closest('#lySkins') &&
        !e.target.closest('[data-action="lyric-skin-menu"]') &&
        !e.target.closest('[data-action="lyric-skin"]')) {
      closeLyricSkins();
    }

    // 主题卡片上的「⋯」
    const tm = e.target.closest('[data-tc-more]');
    if (tm) { themeCardMenu(tm.getAttribute('data-tc-more'), e.clientX, e.clientY, tm); return; }

    // 主题卡片本体 → 立刻换色
    const tc = e.target.closest('.theme-card[data-arg]');
    if (tc) {
      if (switchTheme(tc.getAttribute('data-arg'))) renderSettings();
      return;
    }

    // 播放组的「⋯」按钮 —— 必须在 nav-item 之前判断
    const more = e.target.closest('[data-pl-more]');
    if (more) { groupMenu(more.getAttribute('data-pl-more'), e.clientX, e.clientY, more); return; }

    const navBtn = e.target.closest('.nav-item[data-view]');
    if (navBtn) {
      const view = navBtn.getAttribute('data-view');
      const arg = navBtn.getAttribute('data-arg') || null;
      gotoView(view, arg);
      // 点侧栏的组 = 顺手把「当前播放组」标记切过去
      if (view === 'playlist' && arg) setScope(arg, { silent: false });
      return;
    }
    /* v2.5.3：设置页的分类切换。必须在 [data-action] 之前 ——
       分类按钮用的是 data-set-tab（不是 data-action），
       但放前面更保险：万一以后有人把 tab 也做成 data-action，
       顺序反了就会被 handleAction 截走。 */
    const setTabBtn = e.target.closest('[data-set-tab]');
    if (setTabBtn) {
      applySetTab(setTabBtn.getAttribute('data-set-tab'));
      return;
    }

    const stageAction = e.target.closest('[data-action="lyric-layout"], [data-action="stage-seek"]');
    if (stageAction) {
      if (stageAction.dataset.action === 'stage-seek') {
        const time=Number(stageAction.dataset.time);
        if(Number.isFinite(time)&&stageAction.dataset.time!==undefined)player.seek(time);
        else seekLyric(Number(stageAction.dataset.arg));
      }
      else applySetting('lyricLayout', stageAction.dataset.arg);
      return;
    }
    const act = e.target.closest('[data-action]');
    if (act) {
      const a = act.getAttribute('data-action');
      const arg = act.getAttribute('data-arg');
      handleAction(a, arg, act, e);
      return;
    }

    /* 行内 / 队列里的小按钮（喜欢、⋯、移出队列）由下面那个专门的委托处理。
       必须在「点了这一行」之前拦掉 —— 这些按钮就长在 .row / .q-item 里面，
       不拦的话点个心会被当成「点了这一行」→ playTracks → 当前曲从头重播，
       喜欢是加上了，歌却断掉重来。 */
    if (e.target.closest('[data-act="like"],[data-act="menu"],[data-act="q-remove"]')) return;

    const row = e.target.closest('.row[data-id]');
    if (row) {
      const id = row.getAttribute('data-id');
      const list = sortCurrent(currentTracks());
      const idx = list.findIndex((t) => t.id === id);
      playTracks(list, idx < 0 ? 0 : idx);
      return;
    }

    const qi = e.target.closest('.q-item[data-qid]');
    if (qi && ui.queueTab === 'history') {
      const id = qi.dataset.qid;
      if (lib.get(id)) {
        player.playId(id);
        syncPlayerUI(); renderQueue(); persistQueue();
      }
      return;
    }
    if (qi && ui.queueTab === 'queue') {
      const id = qi.getAttribute('data-qid');
      const i = player.order.indexOf(id);
      if (i >= 0) {
        /* 同一条播放保护：队列里点自己那一条也别重载。
           这里走的是 _loadAt（队列本来就是当前队列，不需要换 order），
           所以只需要「正在播就什么都不做、暂停着就续播」。 */
        if (id !== player.currentId) player._loadAt(i, true);
        else if (!player.playing) player.play();
        syncPlayerUI(); renderQueue(); persistQueue();
      }
      return;
    }

    const card = e.target.closest('.card[data-act]');
    if (card) {
      const a = card.getAttribute('data-act');
      const arg = card.getAttribute('data-arg');
      if (a === 'open-album') { gotoView('albums', arg); return; }
      if (a === 'open-artist') { gotoView('artists', arg); return; }
      if (a === 'open-folder') { gotoView('folders', arg); return; }
    }

    const ly = e.target.closest('.ly-line[data-lyric]');
    if (ly) { seekLyric(parseInt(ly.getAttribute('data-lyric'), 10)); return; }

    // 点击别处关菜单
    if (!e.target.closest('#menu')) closeMenu();
  });

  // 行内小按钮（喜欢 / 菜单）
  document.addEventListener('click', (e) => {
    const mini = e.target.closest('[data-act]');
    if (mini) {
      const a = mini.getAttribute('data-act');
      const id = mini.getAttribute('data-id');
      if (a === 'like') {
        e.stopPropagation();
        const now = lib.toggleLike(id);
        renderAll(); syncPlayerUI();
        if (!$('#menu').classList.contains('open')) { /* noop */ }
        toast(now ? '已加入「我喜欢的」' : '已取消喜欢', 'ok', 1400);
        return;
      }
      if (a === 'menu') {
        e.stopPropagation();
        const r = mini.getBoundingClientRect();
        const row = mini.closest('.row');
        if (row) row.classList.add('menu-open');
        trackMenu(id, Math.min(r.left, window.innerWidth - 220), r.bottom + 4, mini);
        return;
      }
      if (a === 'q-remove') {
        e.stopPropagation();
        if (ui.queueTab === 'history') {
          const index = Number(mini.closest('.q-item').dataset.qindex);
          if (player.history[index] === id) player.history.splice(index, 1);
          renderQueue();
        } else {
          const i = player.order.indexOf(id);
          if (i >= 0) player.removeFromQueue(i);
          renderQueue(); syncPlayerUI(); persistQueue();
        }
        return;
      }
      if (a.startsWith('open-dir')) { window.anp.revealInExplorer(mini.getAttribute('data-arg')); return; }
      if (a === 'rm-dir') {
        const d = mini.getAttribute('data-arg');
        if (confirm(`移除目录？\n${d}\n\n只会从曲库中移除，不会删除任何文件。`)) {
          lib.removeFolder(d);
          renderNav(); renderAll(); renderSettings();
          toast('已移除目录', 'ok', 1600);
        }
        return;
      }
      if (a === 'gain') {
        const v = parseFloat(mini.getAttribute('data-arg'));
        lib.settings.gainDb = v; lib.saveSettings(); player.setGainDb(v);
        renderSettings(); toast('增益 ' + (v > 0 ? '+' : '') + v + ' dB', 'ok', 1200);
        return;
      }
      if (a === 'rate') {
        const v = parseFloat(mini.getAttribute('data-arg'));
        ui.playerRate = v; player.setRate(v); renderSettings();
        toast('播放速度 ' + v + '×', 'ok', 1200);
        return;
      }
    }
  });

  // 搜索
  const si = $('#searchInput');
  const onSearch = debounce((v) => {
    if (v === si.value && v !== ui.query) setViewQuery(v);
  }, 130);
  si.addEventListener('input', e => { if (!e.isComposing) onSearch(si.value); });
  si.addEventListener('compositionend', () => onSearch(si.value));
  si.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      setViewQuery(''); si.blur();
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (si.value !== ui.query) setViewQuery(si.value);
      if (ui.view === 'bookmarks') { desk.playFirst(); si.blur(); return; }
      if (ui.view === 'atlas') { atlas.pickFirst(); si.blur(); return; }
      const card = $('#view .card[data-act]');
      if (card) { card.click(); si.blur(); return; }
      const tracks = sortCurrent(currentTracks());
      if (tracks.length) playTracks(tracks, 0);
    }
  });

  /* v2.4.2：桌宠对话的输入框**不在主窗口了**（整块搬到桌宠对话面板窗）。
     那边的表单绑定在 js/pet-chat.js 里，用它自己的 data-pc 委托。
     这里原来的绑定连同 #agentForm 一起删掉了 ——
     留着的话就是一段「永远进不去的死代码」（元素早就不存在了）。 */

  // 队列标签
  bindQueueTools();
  for (const t of $$('.q-tab')) {
    t.setAttribute('aria-pressed', String(t.dataset.qtab === ui.queueTab));
    t.addEventListener('click', () => changeQueueTab(t.dataset.qtab));
  }

  // 设置项
  document.addEventListener('change', (e) => {
    if(e.target.matches('[data-scene-color]')) {
      saveScenePalette({...scenePalette(effectiveSkinId(),lib.settings.lyricScenePalettes?.[effectiveSkinId()]),[e.target.dataset.sceneColor]:e.target.value});return;
    }
    const sel = e.target.closest('[data-set]');
    if (!sel) return;
    const k = sel.getAttribute('data-set');
    let v;
    if (sel.tagName === 'SELECT') v = isNaN(Number(sel.value)) ? sel.value : Number(sel.value);
    else v = sel.value;
    applySetting(k, v);
    if (k === 'lyricStageMotion') lyricStage?.replayEntrance();
  });

  /* 字号滑杆：拖的过程中就实时变（不落盘），松手那一下由上面的 change 存。
     两处用同一个 data-set，所以 applySetting 只认这一个键名。 */
  document.addEventListener('input', (e) => {
    const el = e.target;
    if(el.matches('[data-scene-color]')) {
      saveScenePalette({...scenePalette(effectiveSkinId(),lib.settings.lyricScenePalettes?.[effectiveSkinId()]),[el.dataset.sceneColor]:el.value},true);return;
    }
    if (!el || !el.dataset || !el.dataset.set) return;
    const k = el.dataset.set;
    if (k === 'lyricAppearanceMs') { applySetting(k, el.value, { live:true }); return; }
    if (k !== 'fontUi' && k !== 'fontLyricMain' && k !== 'fontLyricMini') return;
    applySetting(k, el.value, { live: true });
    const n = document.querySelector(`[data-range-n="${k}"]`);
    if (n) n.textContent = fontReadout(k, Number(el.value));
  });

  /* v2.3.9：人设那栏是 textarea，**边打边存**。
     为什么单独一条：上面那个 input 委托只认三个字号键
     （`if (k !== 'fontUi' && ...) return;`），人设走到那儿会被直接 return 掉。
     而用 change（失焦）存的话，「改了人设→ 关掉设置页 → 再打开」
     那一趟值是空白的，因为 change 在关面板时未必触发。
     ⚠️ live:true = 只更新 agent、不落盘；松手/失焦时上面的 change 委托落盘。
       打字过程中每一下都写 localStorage 是浪费（还可能撞配额）。 */
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!el || el.id !== 'agentPersona') return;
    lib.settings.agentPersona = el.value;
    if (agent) agent.configure({ persona: el.value });
  });

  /* EQ 滑杆：走 data-eq-band（**不是** data-set），所以上面那两个
     委托都看不见它 —— 这是故意的：EQ 十根滑杆共享一份增益数组，
     每一根单独走 data-set 就得存十个键，还得再拼回去。
     这里直接按索引改数组，然后整份交给 applyEqGains。
     预设那一栏在用户手动拖过之后要变成「自定义」——
     applyEqGains 传 'custom' 就是干这个的。 */
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!el || !el.dataset || el.dataset.eqBand == null) return;
    const i = Number(el.dataset.eqBand);
    if (!Number.isFinite(i) || i < 0 || i >= EQ_BANDS.length) return;
    const g = normalizeEq(lib.settings.eqGains);
    g[i] = Number(el.value);
    /* live：拖动中只写链和滑杆读数，松手（change）才落盘 */
    applyEqGains(g, 'custom', true);
    const v = document.querySelector(`[data-eq-val="${i}"]`);
    if (v) v.textContent = (g[i] > 0 ? '+' : '') + g[i];
  });
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (!el || !el.dataset || el.dataset.eqBand == null) return;
    /* 松手这一刻才落盘。拖动过程中每写一次 localStorage 都会
       同步 JSON.stringify 整个设置对象，没必要。 */
    lib.saveSettings();
  });

  /* 设置分组折叠（现在只剩「字号」这一组）。状态记在 ui 上，
     重新 renderSettings() 之后还能保持展开/收起。

     注意这里按**当前 DOM 状态**取反，而不是折 ui.foldedSets 里那个布尔 ——
     默认值是「展开」，折布尔会让第一下点击把已经展开的组又标成展开。
     （这条以前专治配色那两组的「默认收起」，现在仍然是对的写法。） */
  document.addEventListener('click', (e) => {
    const head = e.target.closest('[data-fold-set]');
    if (!head) return;
    const key = head.getAttribute('data-fold-set');
    ui.foldedSets = ui.foldedSets || {};
    const closed = !head.classList.contains('closed');
    ui.foldedSets[key] = closed;
    head.classList.toggle('closed', closed);
    head.setAttribute('aria-expanded', String(!closed));
    const body = document.querySelector(`[data-fold-body="${key}"]`);
    if (body) body.classList.toggle('hidden', closed);
  });

  document.addEventListener('click', (e) => {
    const sw = e.target.closest('.switch[data-set]');
    if (!sw) return;
    const k = sw.getAttribute('data-set');
    const v = !sw.classList.contains('on');
    sw.classList.toggle('on', v);
    if (sw.hasAttribute('aria-checked')) sw.setAttribute('aria-checked', String(v));
    applySetting(k, v);
  });

  // 滑条（进度 / 音量）
  const seekSlider = $('#seekSlider');
  const seekPreview = $('#seekPreview');
  const seekPreviewTime = $('#seekPreviewTime');
  const seekPreviewLyric = $('#seekPreviewLyric');
  const canSeek = () => !!player.currentId && Number.isFinite(player.audio.duration) && player.audio.duration > 0;
  seekSlider.addEventListener('contextmenu', event => {
    event.preventDefault();
    if (!canSeek()) return;
    const rect = seekSlider.querySelector('.s-track').getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
    openSegmentMenu(seekSlider, ratio * player.audio.duration);
  });
  const cancelSeekDrag = setupSlider(seekSlider, (ratio, isFinal) => {
    if (!canSeek()) { cancelSeekDrag(); return; }
    if (isFinal) {
      seekPreview.hidden = true;
      player.seekRatio(ratio);
      return;
    }
    const time = player.audio.duration * ratio;
    const lines = ui.lyricTrackId === player.currentId ? ui.lyrics : [];
    const text = lines[findLyricIndex(lines, time)]?.text || '';
    const label = fmtTime(time);
    showCurrentTime(time, player.audio.duration);
    setSliderRatio('#seekSlider', '#seekFill', '#seekKnob', ratio);
    if (seekPreviewTime.textContent !== label) seekPreviewTime.textContent = label;
    if (seekPreviewLyric.textContent !== text) seekPreviewLyric.textContent = text;
    seekPreviewLyric.hidden = !text;
    const sliderRect = seekSlider.getBoundingClientRect();
    const barTop = $('#nowbar').getBoundingClientRect().top;
    const scale = sliderRect.width / seekSlider.offsetWidth || 1;
    const viewportWidth = document.documentElement.clientWidth;
    seekPreview.style.setProperty('--seek-preview-max', (viewportWidth - 16) / scale + 'px');
    seekPreview.style.setProperty('--seek-preview-bottom', (sliderRect.bottom - barTop) / scale + 8 + 'px');
    seekPreview.hidden = false;
    const halfWidth = seekPreview.getBoundingClientRect().width / 2;
    const desired = sliderRect.left + sliderRect.width * ratio;
    const center = Math.max(halfWidth + 8, Math.min(viewportWidth - halfWidth - 8, desired));
    seekPreview.style.setProperty('--seek-preview-x', (center - sliderRect.left) / scale + 'px');
  }, {
    canStart: canSeek,
    onCancel: () => {
      seekPreview.hidden = true;
      player.emit('time', { t: player.audio.currentTime, d: canSeek() ? player.audio.duration : 0 });
    }
  });
  setupSlider($('#volSlider'), (r) => {
    player.setVolume(r);
    player.setMuted(false);
    lib.settings.volume = r; lib.settings.muted = false; lib.saveSettings();
    setSliderRatio('#volSlider', '#volFill', '#volKnob', r);
    updateVolIcon();
  });

  /* 播放条上的「喜欢」按钮。
     以前这里只有下面那句「点它不算点封面」的排除条件，却没人接它的 click ——
     于是键盘 L 能收藏、鼠标点这颗心毫无反应。补上它自己的一手。 */
  $('#npFav').addEventListener('click', (e) => {
    e.stopPropagation();                       // 别再冒泡成「点封面 → 展开歌词」
    const id = player.currentId;
    if (!id) return;
    const now = lib.toggleLike(id);
    renderAll(); syncPlayerUI();
    toast(now ? '已加入「我喜欢的」' : '已取消喜欢', 'ok', 1400);
  });

  /* 点封面 / 曲名区域 → 歌词栏「开↔收」来回切。
     以前这里写的是 toggleLyrics(true)，只负责打开，收不回来 ——
     用户点一下封面开了歌词，想关还得跑到底部再点一次歌词按钮。
     现在点一下开、再点一下收。（喜欢按钮和艺人/专辑链接各自拦掉，
     它们有自己的活要干。） */
  $('#nowbar').addEventListener('click', (e) => {
    if (e.target.closest('.np-fav')) return;
    if (e.target.closest('.np-link')) return;   // 艺人/专辑名字：跳转，不是展歌词
    if (!e.target.closest('.np-art, .np-meta')) return;
    if (!player.currentId) return;
    toggleLyrics();
  });
  // 键盘可达性：封面/曲名是 role=button，回车或空格也是「开↔收」
  $('#nowbar').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('.np-link')) return;
    if (!e.target.closest('.np-art, .np-meta')) return;
    e.preventDefault();
    if (!player.currentId) return;
    toggleLyrics();
  });

  // 滚轮调音量
  $('#nowbar').addEventListener('wheel', (e) => {
    if (!e.target.closest('.np-right, .vol-slider')) return;
    e.preventDefault();
    const d = e.deltaY > 0 ? -0.04 : 0.04;
    const v = Math.max(0, Math.min(1, player.volume + d));
    player.setVolume(v);
    lib.settings.volume = v; lib.saveSettings();
    setSliderRatio('#volSlider', '#volFill', '#volKnob', v);
    updateVolIcon();
  }, { passive: false });

  // 窗口化列表的滚动补画。#view / #qBody 这两个容器本身不会被替换（只换
  // 它们的 innerHTML），所以监听挂一次就一直有效。
  vlWatch(VL.tracks, $('#view'));
  vlWatch(VL.queue, $('#qBody'));
  // 窗口变大变小会改变「一屏能放几行」，得重新算一遍窗口
  window.addEventListener('resize', () => { vlPaint(VL.tracks); vlPaint(VL.queue); });
  // 播放统计是攒着写的，关窗前一定补一次，别把最后几首的计数丢了
  window.addEventListener('pagehide', () => { lib.flushStats(); saveQueueNow(); });

  // 库事件
  lib.addEventListener('playlists', () => {
    if (mix.mode === 'liked' && (ui.view !== 'mix' || !mix.ids?.length)) mix.ids = null;
    renderNav();
  });
  // 当前播放组变了 → 顶栏标签和侧栏标记都要跟着更新
  lib.addEventListener('group', syncNavSelection);
  lib.addEventListener('folders', () => { renderNav(); renderSettings(); });
  lib.addEventListener('cover', (e) => {
    // 补上已经渲染出来的占位（和自动补全后刷新走的是同一个函数）
    applyCoverToDom(e.detail.id, e.detail.url);
  });
  // 逐首歌换封面 / 改信息：正在播放的那张要立刻跟着变
  lib.addEventListener('trackcover', (e) => {
    const id = e.detail.id;
    trackThumbs.update(id, artOf(id));
    if (player.currentId === id) renderNowCover(lib.get(id));
    for (const el of $$(`[data-cover="${id}"]`)) if (el.tagName === 'IMG') el.src = artOf(id);
    /* 换了封面可能让这张专辑 / 这位艺人的「代表图」换人 ——
       而旧卡上画的是占位块（data-cover-need=""），上面那个循环认不出它。
       只在这一屏才重画。 */
    if (ui.view === 'albums' || ui.view === 'artists') renderMain();
  });
  lib.addEventListener('trackinfo', () => { atlas.invalidate(); renderAll(); syncPlayerUI(); });
  lib.addEventListener('quota', () => toast('曲库数据过大，本地存储写入失败。可以移除一些目录后重试。', 'warn', 5000));

  // 播放器事件
  player.on('track', (id) => {
    cancelSeekDrag();
    player.pushHistory(id);
    lib.bumpPlay(id);
    const gid = inferGroupForTrack(id);
    if (gid !== lib.activeGroupId()) setScope(gid, { silent: true });
    const rules = ui.view === 'playlist' && lib.playlists.find(p => p.id === ui.viewArg)?.rules;
    if ((rules && (rules.history !== 'all' || ['plays', 'lastPlayed'].includes(rules.order))) ||
        (ui.view === 'library' && ['new', 'return'].includes(ui.libraryFilter))) {
      const view = $('#view');
      const scrollTop = view.scrollTop;
      renderView();
      view.scrollTop = scrollTop;
    }
    syncPlayerUI();
    renderQueue();
    persistQueue();
    markPlayingRow(id);
    /* 歌词**一律**解析，不再只在歌词面板开着时才解析。
       v1.6.4：迷你窗也要读这份歌词，而迷你模式下面板多半是关着的 ——
       于是 ui.lyrics 一直停在上首歌上，小窗就拿着上一首的歌词顶班
       （用户报的「切到无歌词的歌会用上一首的歌词代替」）。
       代价是多读一次同目录的 .lrc；比起「同一时刻有两份『当前歌词』」，
       这个代价完全可以接受。 */
    loadLyrics(lib.get(id));
    // 这首歌缺封面/歌词就顺手补一下（后台跑，不挂在切歌路径上等它）
    maybeAutoMeta(id);
    /* 换歌：系统那三处（媒体浮层 / 托盘提示 / 任务栏）要立刻知道放的是哪首。
       放在最后 —— 标题、歌手、时长这时候都已经就位了。 */
    pushSysState(true);
    /* 歌词面板开着的话，动态背景要重新取一次主色、重新起 rAF：
       上一首的频谱衰减状态不该带过来。面板没开时这里是空操作。 */
    if ($('#lyrics').classList.contains('open')) startLyricBg();
  });

  player.on('state', () => {
    document.body.classList.toggle('is-playing', player.playing);
    syncMixControls();
    atlas.sync();
    for (const row of $$('#view .row')) {
      const bars = row.querySelector('.bars');
      if (bars) bars.classList.toggle('paused', !player.playing);
    }
    // 播放/暂停会让迷你窗的中间那颗键换图标，得推一次
    pushMiniState();
    /* 桌宠那三颗键也要换（play/pause 图标），推的是同一时刻。
       挂在同一个事件上而不是在 pushMiniState 里顺带推 ——
       那样看起来省一次调用，实际上是把"桌宠"这件事
       藏进了一个叫"迷你窗"的函数里，将来谁看代码都会找错地方。
       而且两个窗口可以一个开一个关，pushMiniState 里有 if (miniOpen) 早退，
       跟着它推的话桌宠就永远收不到。 */
    pushPetState();
  });

  /* 系统那一侧（托盘提示 / 缩略图按钮图标 / 图标上的进度 / 系统媒体浮层）
     也要知道在播什么。播/停、停、换歌这三类给 force —— 它们必须立刻过去；
     进度那类走节流（见 sysPushKey）。 */
  player.on('play', () => { document.body.classList.add('is-playing'); pushMiniState(); pushPetState(); pushSysState(true); _syncLyricBg(); });
  player.on('pause', () => { document.body.classList.remove('is-playing'); if (isFsMode()) setFsBar(true); pushMiniState(); pushPetState(); pushSysState(true); _syncLyricBg(); });
  player.on('stop', () => {
    updateSegmentUI();
    if ($('#lyFindInput')) closeAsk(null);
    cancelSeekDrag(); syncPlayerUI(); renderQueue(); pushSysState(true); _syncLyricBg();
  });
  player.on('sleep', updateSleepButton);
  player.on('pause', savePosition);
  player.on('queue', persistQueue);
  player.on('cue', persistQueue);
  player.on('segment', range => {
    if (!range) dismissSegmentHint?.();
    updateSegmentUI();
  });
  player.on('sleep-finished', () => {
    persistQueue();
    toast('睡眠定时已结束', 'info');
  });
  // 跳到同一句的其他位置也要刷新填色进度。
  try {
    player.audio.addEventListener('seeking', () => { miniLyricSeeking = true; });
    player.audio.addEventListener('seeked', () => {
      if (!player.segment) savePosition();
      syncLyric(true);
      miniLyricSeeking = false;
    });
  } catch (_) { /* audio 还没就绪时静默 —— 换歌后会重新走到这里 */ }
  player.on('finished', () => {
    toast('队列播放完毕', 'info', 1800);
    syncPlayerUI();
  });
  player.on('fatal', (msg) => toast(msg, 'warn', 3600));
  player.on('error', ({ id, code }) => {
    const t = lib.get(id);
    const why = { 2: '网络/读取错误', 3: '解码失败', 4: '格式不支持' }[code] || ('错误码 ' + code);
    toast(`无法播放「${t ? t.title : '?'}」：${why}`, 'warn', 3000);
  });

  player.on('time', ({ t, d }) => {
    if (player.playing && Date.now() - lastPositionSave >= 15000) savePosition();
    if (!$('#seekSlider').classList.contains('dragging')) {
      const r = d ? t / d : 0;
      setSliderRatio('#seekSlider', '#seekFill', '#seekKnob', r);
      showCurrentTime(t, d || lib.get(player.currentId)?.duration || 0);
      if (d && $('#tDur').textContent === '0:00') $('#tDur').textContent = fmtTime(d);
    }
    syncLyric();
    pushSysState();          // 同一秒里推过了就不再发，见 sysPushKey 的注释
  });
  player.on('duration', (d) => {
    updateSegmentUI();
    const duration = d || lib.get(player.currentId)?.duration || 0;
    $('#tDur').textContent = fmtTime(duration);
    if (!seekSlider.classList.contains('dragging')) showCurrentTime(player.audio.currentTime, duration);
  });
  player.on('buffer', ({ buffered, duration }) => {
    const r = duration ? buffered / duration : 0;
    $('#seekBuf').style.width = (Math.max(0, Math.min(1, r)) * 100).toFixed(2) + '%';
  });
  player.on('volume', () => { updateVolIcon(); });

  // 窗口尺寸变化（菜单重定位不需要，直接关掉最省事）
  window.addEventListener('resize', closeMenu);
}

async function handleAction(a, arg, el, ev) {
  if (a.startsWith('simple-')) return simpleMode.action(a, arg, el);
  if (a.startsWith('atlas-')) return atlas.action(a, arg, el);
  if (a.startsWith('desk-') || a.startsWith('bookmark-')) return desk.action(a, arg, el);
  switch (a) {
    case 'add-folder': {
      const r = await window.anp.pickFolder();
      if (r && r.dirs && r.dirs.length) {
        let n = 0;
        for (const d of r.dirs) if (lib.addFolder(d)) n++;
        renderNav();
        if (n) await doScan();
        else toast('这些目录已经在曲库里了', 'info');
      }
      break;
    }
    case 'add-folder-arg': {
      if (arg && lib.addFolder(arg)) { renderNav(); await doScan(); }
      break;
    }
    case 'pick-files': {
      const r = await window.anp.pickFiles();
      if (r && r.files && r.files.length) await handleDroppedPaths(r.files);
      break;
    }
    case 'scan': {
      if (ui.scanning) { toast('正在扫描中…', 'info'); break; }
      await doScan();
      break;
    }
    case 'goto': gotoView(arg || 'library'); break;
    case 'go-home': gotoView(lib.settings.startPage === 'desk' ? 'desk' : 'library'); break;
    case 'view-back': goBackView(); break;
    case 'compact-nav': toggleCompactNav(); break;
    case 'toggle-simple': simpleMode.toggle(); break;
    case 'quick-find': quickFind.open($('#searchInput').value); break;
    /* 播放条上点艺人名 / 专辑名 → 跳对应的详情页。
       key 由 lib.artistKeyOf / lib.albumKeyOf 算，和视图里那套完全一致。 */
    case 'goto-artist': if (arg) gotoView('artists', arg); break;
    case 'goto-album': if (arg) gotoView('albums', arg); break;

    /* —— 窗口控制（主窗口无边框，按钮走 IPC 到主进程）—— */
    case 'win-min': {
      if (window.anp && window.anp.winMinimize) await window.anp.winMinimize();
      break;
    }
    case 'win-max': {
      if (isFsMode()) await setFullscreen(false);
      if (window.anp?.winToggleMax) applyWinState(await window.anp.winToggleMax());
      break;
    }
    case 'win-close': {
      if (window.anp && window.anp.winClose) await window.anp.winClose();
      break;
    }
    case 'clear-search': {
      setViewQuery('');
      $('#searchInput').focus();
      break;
    }
    case 'library-filter': showLibraryFilters(el); break;
    case 'library-filter-clear': chooseLibraryFilter('all'); break;
    case 'locate-track': locatePlayingTrack(); break;
    case 'play-group': {
      const group = viewGroups()?.find(g => g.key === arg);
      if (group?.tracks.length) playTracks(group.tracks);
      break;
    }
    case 'sort': {
      if (arg === 'queueOrder') {
        if (ui.view === 'albums') delete ui.sortTouched.albums;
        delete ui.sortTouched['playlist:' + ui.viewArg];
        renderMain();
        break;
      }
      const playlist = orderedPlaylist();
      const orderWasDefault = (playlist && !ui.sortTouched['playlist:' + ui.viewArg]) || (ui.view === 'albums' && !ui.sortTouched.albums);
      if (ui.sortKey === arg && !orderWasDefault) ui.sortDir = ui.sortDir === 'asc' ? 'desc' : 'asc';
      else { ui.sortKey = arg; ui.sortDir = 'asc'; }
      // 手动排过序的视图，之后进来不再套默认排序
      ui.sortTouched[ui.view] = { key: ui.sortKey, dir: ui.sortDir };
      if (playlist) ui.sortTouched['playlist:' + ui.viewArg] = true;
      lib.settings.sortKey = ui.sortKey; lib.settings.sortDir = ui.sortDir; lib.saveSettings();
      renderMain();
      break;
    }
    case 'density': {
      ui.density = arg === 'compact' ? 'compact' : 'list';
      lib.settings.view = arg; lib.saveSettings();
      renderMain();
      break;
    }
    /* v2.3.0：单键切换密度。取反当前值再走 density 那条路 ——
       状态恢复、落盘、重画全在那一处，这里只负责算「切过去是什么」。
       别在这里重复写 ui.density = ... / lib.saveSettings()，
       落盘逻辑一散开，改一处漏一处就是「切换不生效且不自检」。 */
    case 'density-toggle': {
      handleAction('density', ui.density === 'compact' ? 'list' : 'compact', null, null);
      break;
    }
    case 'play-all': playAll(); break;
    case 'mix-play': {
      if (isPlayingMix()) player.toggle();
      else playTracks(listeningTracks());
      break;
    }
    case 'mix-mode': case 'mix-length': case 'mix-reroll': {
      changeMix(a === 'mix-mode' ? arg : mix.mode, a === 'mix-length' ? Number(arg) : mix.minutes, a === 'mix-reroll');
      const target = a === 'mix-reroll' ? '[data-action="mix-reroll"]' : `[data-action="${a}"][aria-pressed="true"]`;
      $(target)?.focus({ preventScroll: true });
      break;
    }
    case 'sleep-menu': openSleepMenu(el || $('#sleepBtn')); break;
    case 'segment-menu': openSegmentMenu(el || $('#segmentBtn')); break;
    case 'toggle-remaining-time': {
      lib.settings.showRemainingTime = !lib.settings.showRemainingTime;
      lib.saveSettings();
      syncTimePreference();
      const duration = player.currentId ? player.audio.duration || lib.get(player.currentId)?.duration || 0 : 0;
      if (!$('#seekSlider').classList.contains('dragging')) showCurrentTime(player.audio.currentTime || 0, duration);
      break;
    }
    case 'shuffle-all': shuffleAll(); break;
    case 'queue-all': queueAll(); break;
    case 'toggle-play': togglePlayback(); break;
    case 'prev': player.prev(); break;
    case 'next': player.next({ user: true }); break;
    case 'toggle-shuffle': {
      player.setShuffle(!player.shuffle);
      lib.settings.shuffle = player.shuffle; lib.saveSettings();
      syncPlayerUI();
      toast(player.shuffle ? '随机播放：开' : '随机播放：关', 'ok', 1200);
      break;
    }
    case 'cycle-repeat': {
      const m = player.cycleRepeat();
      lib.settings.repeat = m; lib.saveSettings();
      syncPlayerUI();
      pushPetState();   // 桌宠开着时，那颗键的亮灯/「1」要跟着变
      toast(REPEAT_LABEL[m] || '循环模式', 'ok', 1200);
      break;
    }
    case 'toggle-mute': {
      player.toggleMute();
      lib.settings.muted = player.muted; lib.saveSettings();
      updateVolIcon();
      break;
    }
    case 'toggle-lyrics': toggleLyrics(); break;
    case 'im-toggle': toggleImmersive(); break;
    case 'im-fav': $('#npFav').click(); break;
    case 'im-play': togglePlayback(); break;
    case 'im-prev': player.prev(); break;
    case 'im-next': player.next({ user: true }); break;
    case 'im-atlas':
      if (player.currentId) {
        toggleLyrics(false);
        atlas.pick(player.currentId);
      }
      break;
    case 'im-pick': if (lib.get(arg)) player.playId(arg); break;
    case 'im-import': return handleAction('search-lyric', null, el, ev);
    case 'im-tone':
      if (Object.hasOwn(IMMERSIVE_TONES, arg)) {
        lib.settings.immersiveTone = arg;
        lib.saveSettings();
        immersive.sync();
        for (const option of $$('#lySkins [data-action="im-tone"]')) {
          option.setAttribute('aria-pressed', String(option.dataset.arg === arg));
        }
      }
      break;
    case 'close-lyrics': toggleLyrics(false); break;
    /* v2.4.2：桌宠对话面板**整块搬走了**（用户：「不留主窗口，放桌宠里面」）。
       聊天界面、记录板、输入框、随机话题全在桌宠对话面板窗里
       （pet-chat.html / js/pet-chat.js）。
       → 主窗口这边只剩「设置页要用的」那几条：
         拉模型列表、清记忆（设置页那两个按钮）。 */
    case 'agent-load-models': agentLoadModels(); break;
    /* 「忘掉这些对话」：只清记忆。设置页那个按钮在主窗口，
       桌宠对话窗里的「清空」按钮走 anp:agentCall（见 js/pet-chat.js），
       两条路最后都落到 ensureAgent().clearHistory() —— 同一个真源。 */
    case 'agent-clear-memory':
      /* ★ v2.5.4：await —— agent 模块是动态加载的，要等它到位。
         handleAction 本身就是 async，所以这里 await 零成本。 */
      (await ensureAgentAsync()).clearHistory();
      toast('它不记得了', 'ok', 1600);
      break;
    /* v2.4.2：桌宠对话面板窗的唯一入口。
       ★ 走同一个函数 openPetChat()：桌宠那颗「聊」键也是它
         （MEMORY 铁律：入口一律收口到一个函数）。
       ⚠ 没填 Key 也照开 —— 窗里会显示提示条 + 「去设置」按钮。
         之前这里是「没 Key 就 toast + 跳去设置页」，
         症状就是用户说的「点了没反应」。 */
    case 'open-pet-chat': openPetChat(); break;
    case 'lyric-options':
      if (toggleLyricOptions() && ev?.detail === 0) focusLyricPopover('#lyOptions');
      break;
    case 'find-in-lyrics': openLyricFind(); break;
    case 'lyric-repair-toggle': {
      const repair = $('#lyRepair');
      repair.hidden = !repair.hidden;
      $('[data-action="lyric-repair-toggle"]').setAttribute('aria-expanded', String(!repair.hidden));
      syncLyricRepairControls();
      break;
    }
    case 'lyric-shift': previewLyricShift(Number(arg)); break;
    case 'lyric-shift-cancel':
      if(lyricShiftBase){ui.lyrics=lyricShiftBase;resetLyricShift();renderLyricLines($('#lyScroll'));}
      break;
    case 'lyric-shift-apply': {
      const track=lib.get(player.currentId);
      if(!track||ui.lyricTrackId!==track.id||!lyricShiftSteps||!ui.lyrics.length){toast('先用提前或延后预览时间调整','info');break;}
      try{saveLyricRepair(trackKey(track),ui.lyrics);resetLyricShift();syncLyricRepairControls();$('#lySrc').textContent='手动校时 · 已保存';toast('已覆盖此歌曲使用的歌词时间戳','ok');}
      catch{toast('保存失败，时间预览仍保留','warn');}
      break;
    }
    case 'lyric-shift-restore': {
      const track=lib.get(player.currentId);if(!track)break;
      try{removeLyricRepair(trackKey(track));await loadLyrics(track);toast('已恢复原歌词','ok');}catch{toast('恢复失败，请重试','warn');}
      break;
    }
    case 'toggle-fs': toggleFullscreenLyrics(); break;
    /* 「回到当前句」：免打扰期间浮出来的那颗小药丸，点了就不用等满 3 秒 */
    case 'lyric-resume': {
      clearLyricHold();
      if (ui.lyricIndex >= 0) centerLyric(ui.lyricIndex, 'smooth');
      else centerLyric(-1, 'auto');
      break;
    }
    // 不传 force：再点一次「设置」就把面板收起来（以前是写死打开，点第二下没反应）
    case 'settings': toggleSettings(); break;
    case 'close-settings': toggleSettings(false); break;

    /* 迷你窗入口：点一下就切进迷你模式（主界面让位）。
       这里仍然写成开关 —— 万一主窗口这次没被藏住（比如窗口创建失败、
       或者开发时手工 show 过），再点一次至少能收干净，不会卡在
       「两个窗口同一首歌」的状态里。 */
    case 'mini': {
      const r = ui.miniOpen ? await window.anp.closeMini() : await window.anp.openMini();
      if (r && r.ok === false) toast('迷你窗打不开：' + (r.error || '未知原因'), 'warn', 3000);
      break;
    }
    /* 桌宠模式入口。和迷你窗一样写成开关，但**没有互斥**：
       开着桌宠再开迷你窗是可以的（桌宠继续飘着），
       关掉桌宠主界面连动都不动。所以这里不碰 miniOpen、不碰 enterMiniMode。

       ★ v2.5.3：不再拿缓存的 ui.petOpen 决定开还是关 ——
         **直接问主进程「桌宠现在开着吗」**（anp:petIsOpen）。
         为什么：ui.petOpen 是主进程推过来的镜像，一旦漏推一次就**永久错**：
           · 桌宠被 owner（聊天窗）连带销毁时，桌宠窗的 'closed' 回调跑不到；
           · 主窗口重载（Ctrl+R）时又没重新问过；
           · 用户手动关掉聊天窗带走桌宠 —— 上面那条。
         一旦错成「以为开着、其实没开」，用户点那颗开关就是想**打开**桌宠，
         而代码走的是 closePet() → 对着一个不存在的窗 close() → **什么都没发生**
         —— 症状正是用户报的「桌宠打开后没关闭」（怎么点都不对）。
         ★ 问主进程只有一次 IPC，代价可忽略；换来的是「状态永远以事实为准」。 */
    case 'pet': {
      /* 先问主进程「桌宠现在开着吗」（不信缓存的 ui.petOpen）。
         为什么：ui.petOpen 是主进程推过来的镜像，一旦漏推一次就**永久错**：
           · 桌宠被 owner（聊天窗）连带销毁时，桌宠窗的 'closed' 回调跑不到；
           · 主窗口重载（Ctrl+R）时又没重新问过。
         一旦错成「以为开着、其实没开」，用户点那颗开关就是想**打开**桌宠，
         而代码走的是 closePet() → 对着一个不存在的窗 close() → **什么都没发生**
         —— 症状正是用户报的「桌宠打开后没关闭」（怎么点都不对）。
         ★ 问主进程只有一次 IPC，代价可忽略；换来的是「状态永远以事实为准」。 */
      let open = ui.petOpen;
      try {
        if (window.anp && window.anp.petIsOpen) {
          open = !!(await window.anp.petIsOpen());
        }
      } catch (_) { /* 问不到就退回缓存值 */ }
      const r = open ? await window.anp.closePet() : await window.anp.openPet();
      /* ★ 缓存要按**刚做完的那个动作**更新，不是按「问的时候的值」。
         问的时候是 false（所以决定开），开完就应该是 true ——
         按问到的值写回去的话，按钮显示灭的、桌宠却开着，
         用户看到的是「开了但按钮没亮」，下一次点又变成「关」（问到现在是 true）
         —— 又是一个「怎么点都不对」的状态。 */
      ui.petOpen = open ? false : true;
      syncPetBtn();
      if (r && r.ok === false) toast('桌宠打不开：' + (r.error || '未知原因'), 'warn', 3000);
      break;
    }
    case 'toggle-queue': toggleQueue(); break;
    /* v2.3.0：面板内那颗「收回」。走的是同一个 toggleQueue(false)，
       不新开一条收起路径 —— 两条路各写一遍，早晚会出现「按钮收了但
       body 的 class 还在」这种假状态。 */
    case 'close-queue': toggleQueue(false); break;
    case 'queue-search-clear':
      changeQueueTab(ui.queueTab);
      $('#qSearch').focus();
      break;
    case 'queue-locate': {
      changeQueueTab('queue');
      const current = $('#qBody .q-item.playing');
      current?.scrollIntoView({ block: 'center' });
      current?.querySelector('.qi-meta')?.focus({ preventScroll: true });
      break;
    }
    case 'queue-next': {
      if (ui.queueTab !== 'queue' || !player.currentId || arg === player.currentId) break;
      queueNextTrack(arg);
      break;
    }
    case 'mix-save':
    case 'save-queue-playlist': {
      const isMix = a === 'mix-save';
      const ids = isMix ? listeningTracks().map(t => t.id) : player.order.filter((id) => lib.get(id));
      if (!ids.length || (!isMix && ui.queueTab !== 'queue')) break;
      const base = isMix ? MIX_MODES.find(m => m.id === mix.mode).title + ' · ' + mix.minutes + ' 分钟' : '播放队列';
      const name = await askText({
        title: isMix ? '随心听存为歌单' : '队列另存为歌单', label: `将按当前顺序保存 ${ids.length} 首歌曲`,
        value: uniquePlaylistName(base), ok: '保存'
      });
      if (!name?.trim()) break;
      const playlist = lib.createPlaylist(name.trim(), ids);
      if (!playlist) { toast('歌单未保存，请重试', 'warn'); break; }
      toast(`已保存歌单「${playlist.name}」`, 'ok', 3500, {
        label: '查看', fn: () => gotoView('playlist', playlist.id)
      });
      break;
    }
    case 'clear-queue': {
      const history = ui.queueTab === 'history';
      const count = history ? player.history.length : player.order.length;
      if (!count) break;
      if (await askConfirm({
        title: history ? '清空本次播放历史？' : '清空整个播放队列？',
        body: history ? `移除本次的 ${count} 条记录，保留当前队列和曲库播放统计。`
          : `将停止播放并移除队列中的 ${count} 首歌，保留本地文件。`,
        ok: '清空'
      })) {
        if (history) player.history = [];
        else { player.clearQueue(); syncPlayerUI(); persistQueue(); markPlayingRow(null); }
        changeQueueTab(ui.queueTab);
      }
      break;
    }
    case 'new-smart-playlist': editSmartPlaylist(); break;
    case 'edit-smart-playlist': {
      const playlist = lib.playlists.find(p => p.id === arg && p.rules);
      if (playlist) editSmartPlaylist(playlist);
      break;
    }
    case 'new-playlist': {
      const name = await askText({
        title: '新建播放组', label: '这一组叫什么', value: lib.nextGroupName(), ok: '创建'
      });
      if (name && name.trim()) {
        const p = lib.createPlaylist(name.trim());
        renderNav();
        gotoView('playlist', p.id);
        setScope(p.id, { silent: true });
        toast(`已创建「${p.name}」，已切到这一组`, 'ok', 2400);
      }
      break;
    }
    case 'pick-scope': {
      // 顶栏那个小标签：标记「当前播放组」是哪一组，顺便能直接跳过去
      const anchor = el || $('#scopeChip');
      const r = anchor.getBoundingClientRect();
      const gid = lib.activeGroupId();
      const openQueue = () => {
        if (!document.body.classList.contains('queue-open')) toggleQueue(true);
      };
      openMenu(r.left, r.bottom + 6, [
        { label: '当前播放组' },
        { text: '全部音乐', icon: I.list, checked: gid === '__all__',
          fn: () => { setScope('__all__'); gotoView('library'); } },
        { text: '当前序列', icon: I.list, checked: gid === '__queue__',
          fn: () => { setScope('__queue__', { silent: true }); openQueue(); } },
        ...lib.playlists.map((p) => ({
          text: p.name, icon: p.builtin ? I.heart : I.list, checked: gid === p.id,
          fn: () => { setScope(p.id); gotoView('playlist', p.id); }
        })),
        { sep: true },
        { text: '新建播放组…', icon: I.plus, fn: () => handleAction('new-playlist') }
      ], anchor);
      break;
    }
    case 'open-data-dir': {
      const d = await window.anp.userDataDir();
      window.anp.revealInExplorer(d);
      break;
    }
    case 'open-launcher-dir': {
      // 打开 exe 旁边那个可自由修改的「启动器」文件夹
      if (app._launcherDir) window.anp.openPath(app._launcherDir);
      else toast('没有找到「启动器」文件夹', 'warn');
      break;
    }
    case 'search-lyric': {
      const t = lib.get(player.currentId);
      if (!t) break;
      const r = await window.anp.pickFiles([{ name: '歌词文件', extensions: ['lrc', 'ttml', 'txt'] }]);
      const file = r?.files?.[0];
      if (!file) break;
      const text = await window.anp.readTextFile(file).catch(() => null);
      const parsed = parseTimedLyrics(text, file);
      if (!parsed.length) { toast('这个文件里没有可解析的时间轴歌词', 'warn'); break; }
      const key = trackKey(t);
      const lyricFormat = parsed[0].format === 'ttml' ? 'ttml' : 'lrc';
      const saved = await window.anp.mediaSave({ key, lyricText: text, lyricFormat }).catch(() => null);
      if (saved?.ok && saved.lrc) {
        const f = ui.fetched[key] || {};
        ui.fetched[key] = { ...f, lrc: saved.lrc, src: { ...f.src, lyric: 'manual' } };
        lyricSrcPref[key] = SRC_NET;
        saveLyricSrcPref();
        try { removeLyricRepair(key); } catch (_) { /* 缓存歌词已保存 */ }
        if (player.currentId === t.id) await loadLyrics(t);
        toast(`已导入并保存 ${parsed.length} 行歌词`, 'ok', 2600);
      } else if (player.currentId === t.id) {
        ++loadLyrics._token;
        resetLyricShift();
        ui.lyricTrackId = t.id;
        ui.plainLyrics = [];
        ui.lyrics = parsed;
        renderLyricSrc($('#lySrc'), null);
        $('#lySrc').textContent = '手动指定 · 临时预览';
        renderLyricLines($('#lyScroll'));
        toast('歌词已经预览，保存失败', 'warn', 3200);
      } else {
        toast('歌词保存失败', 'warn', 3200);
      }
      break;
    }
    case 'import-m3u': {
      const r = await window.anp.pickFiles([{ name: 'M3U 播放列表', extensions: ['m3u', 'm3u8'] }]);
      if (r && r.files && r.files.length) {
        const p = r.files[0];
        const text = await window.anp.readTextFile(p);
        const dir = p.replace(/[\\/][^\\/]+$/, '');
        const ids = lib.importM3U(text || '', dir);
        if (ids.length) {
          const nm = (p.split(/[\\/]/).pop() || '').replace(/\.[^.]+$/, '');
          const pl = lib.createPlaylist(nm || '导入的列表');
          lib.addToPlaylist(pl.id, ids);
          renderNav(); gotoView('playlist', pl.id);
          toast(`已导入 ${ids.length} 首`, 'ok');
        } else toast('M3U 里的曲目都没有匹配到（可能需要先扫描对应目录）', 'warn', 3200);
      }
      break;
    }
    case 'export-m3u': {
      // arg 可以是一个播放组 id（从组的⋯菜单进来），否则导出当前视图
      const pl = arg ? lib.playlists.find((x) => x.id === arg) : null;
      const list = pl ? lib.playlistTracks(pl.id) : currentTracks();
      const label = pl ? pl.name : currentViewName();
      if (!list.length) { toast('这个列表是空的', 'warn'); break; }
      const text = lib.exportM3U(list.map((t) => t.id));
      const r = await window.anp.showSaveDialog(label + '.m3u');
      if (r && r.path) {
        const w = await window.anp.writeTextFile(r.path, text);
        if (w.ok) toast('已导出到 ' + r.path, 'ok', 3000);
        else toast('导出失败：' + w.err, 'warn', 3000);
      }
      break;
    }
    case 'clear-stats': {
      if (confirm('清空播放次数和最近播放记录？')) {
        lib.stats = {}; lib.saveStats(); renderView();
        toast('播放统计已清空', 'ok');
      }
      break;
    }

    /* —— 封面 / 歌词的联网补全 —— */

    // 手动跑一批：只动当前视图里缺的那些
    case 'auto-meta-run': {
      const list = currentTracks();
      if (!list.length) { toast('当前列表是空的', 'info', 2000); break; }
      await autoMetaBatch(list, { label: currentViewName() });
      refreshMetaStats();
      break;
    }
    case 'auto-meta-stop': stopMetaBatch(); break;
    /* 自选歌词字体。选完立刻套用 —— 用户是在看着歌词面板挑字体的，
       让他再切回去看有没有生效是多余的。
       取消是正常结果（用户自己关掉对话框），不当错误、不弹提示。 */
    case 'lyric-font-pick': {
      if (!window.anp || !window.anp.pickFontFile) {
        toast('这个功能要在播放器里用', 'bad'); break;
      }
      let r = null;
      try { r = await window.anp.pickFontFile(); } catch (_) { r = null; }
      if (!r || r.ok === false) {
        toast('没能打开文件选择框' + (r && r.error ? '：' + r.error : ''), 'bad');
        break;
      }
      if (r.canceled || !r.path) break;
      lib.settings.lyricFont = r.path;
      applyLyricFontNow();
      lib.saveSettings();
      toast('歌词字体换成「' + fileBaseName(r.path) + '」了', 'ok');
      renderSettings();
      break;
    }
    case 'lyric-font-clear':
      lib.settings.lyricFont = '';
      applyLyricFontNow();
      lib.saveSettings();
      renderSettings();
      break;
    /* 「回到平直」= 把十根滑杆全推回 0。
       走 applyEqGains 而不是只改设置 —— 用户的直觉是"点了立刻变平"，
       只改存档的话声音会等到下一首歌才变。 */
    case 'eq-reset':
      applyEqGains(new Array(EQ_BANDS.length).fill(0), 'flat');
      toast('均衡器回到平直了', 'ok', 1800);
      break;
    /* v2.3.0：点播放条那颗均衡器图标 → 向上弹预设列表。
       再点一次收起 —— 和顶栏那颗「当前播放组」同一个手势
       （openMenu 的注释里写了为什么必须这样：只开不关的话，
       再点只会把同一个菜单原地重开一次，看上去像「点不掉」）。 */
    case 'eq-pick': {
      const b = document.getElementById('eqPickBtn');
      if ($('#menu').classList.contains('open') && $('#menu')._anchor === b) closeMenu();
      else openEqPicker(b);
      break;
    }
    /* v2.3.0：把当前十段存成「我的」里的一档。
       ★ 存的是**链上正在响的那份**（currentEq），不是 lib.settings.eqGains ——
         拖动过程中 applyEqGains(…, true) 只写链不落盘，
         万一用户拖到一半就点保存，读 settings 会拿到上一次的形状。 */
    case 'eq-save': {
      const cur = currentEq();
      /* 拿当前选中的用户档当默认名：连着按两次「存成我的」是在改同一份，
         每次弹框让用户重新打字反而是折磨。 */
      const curId = String(lib.settings.eqPreset || '');
      const same = curId.startsWith(EQ_USER_PREFIX) ? curId.slice(EQ_USER_PREFIX.length) : '';
      const name = await askText({
        title: '存成我的调音',
        label: '给这档起个名字 —— 之后在播放条那颗均衡器图标里就能挑到它',
        value: same || '',
        ok: '保存',
        placeholder: '比如「深夜」',
      });
      if (name == null) break;                 // 取消：什么都没发生，不弹提示
      const r = upsertEqUser(lib.settings.eqCustom, name, cur);
      if (r.limit) { toast(`已保存 ${r.limit} 档调音。可以覆盖同名档位，或删掉一档后再保存。`, 'info', 3600); break; }
      if (!r.id) { toast('名字不能空着', 'info', 1800); break; }
      lib.settings.eqCustom = r.list;
      /* 选中它：保存完界面上应该「当前 = 刚存的那档」，
         否则下拉还停在「自定义」上，用户会以为没存成。 */
      lib.settings.eqPreset = r.id;
      lib.saveSettings();
      renderSettings();
      toast(`存好了：${String(name).trim()}`, 'ok', 1800);
      break;
    }
    case 'eq-del-user': {
      const id = String(lib.settings.eqPreset || '');
      if (!id.startsWith(EQ_USER_PREFIX)) { toast('当前不是「我存的」那一档', 'info', 1800); break; }
      const r = removeEqUser(lib.settings.eqCustom, id);
      if (!r.removed) { toast('这一档已经不在了', 'info', 1800); break; }
      lib.settings.eqCustom = r.list;
      /* 删掉之后当前档位就没了 —— 明确回到「自定义」（形状还是原来那个，
         只是不再声称它对应某个已存的名字）。不假装成 flat：
         那样会静默把用户刚调好的声音清零。 */
      applyEqGains(lib.settings.eqGains, 'custom');
      renderSettings();
      toast('删掉了', 'ok', 1600);
      break;
    }
    /* 只补歌曲信息：整库扫一遍（专辑 / 艺人 / 年份）。
       走全库而不是当前视图 —— 「我的音乐里有一半歌没有专辑」这种事，
       用户是站在设置页里发现的，不是站在某个列表里。 */
    case 'auto-meta-tags': {
      const list = lib.all();
      if (!list.length) { toast('曲库是空的', 'info', 2000); break; }
      await autoMetaBatch(list, { label: '全部音乐', only: 'tags' });
      refreshMetaStats();
      break;
    }
    case 'open-meta-dir': {
      const r = await window.anp.fetchedList().catch(() => null);
      const dir = (r && r.dir) || '';
      if (!dir) { toast('还没补过任何一首，目录还没建出来', 'info', 2600); break; }
      await window.anp.openPath(dir);
      break;
    }
    case 'auto-meta-clear': {
      const s = await window.anp.fetchedStats().catch(() => null);
      if (!s || !s.ok || !s.songs) { toast('还没有补过任何一首', 'info', 2200); break; }
      if (!confirm(`清掉已经补回来的 ${s.songs} 份封面/歌词？\n\n曲库本身和你的音乐文件都不受影响，需要的话下次还能重新补。`)) break;
      const r = await window.anp.fetchedClear().catch(() => null);
      ui.fetched = {};
      await loadFetched();          // 重新读一遍空账本，把内存里的也清掉
      refreshMetaStats();
      renderAll(); syncPlayerUI();
      if (player.currentId) renderNowCover(lib.get(player.currentId));
      toast(r && r.ok ? `已清掉 ${r.removed} 份` : '清掉了', 'ok', 2400);
      break;
    }
    /* ── v2.5.0：一键替换 / 一键还原 / 打开备份目录 ──
       三个动作都在设置页那一组里，彼此的关系是：
         补全（拿数据）→ 替换（写进曲库，先备份）→ 还原（把备份写回去）
       任何一步失败都要说清楚停在哪一步，不能"看起来做了"。 */
    case 'meta-replace': await runMetaReplace(); refreshBackupTip(); break;
    case 'meta-restore': await runMetaRestore(); refreshBackupTip(); break;
    case 'open-backup-dir': {
      const r = await window.anp.metaBackupList().catch(() => null);
      const dir = (r && r.dir) || '';
      if (!dir) { toast('还没替换过，备份目录还没建出来', 'info', 2600); break; }
      const o = await window.anp.openPath(dir);
      if (!o || !o.ok) toast('打不开备份目录', 'warn', 2400);
      break;
    }
    /* 歌词「换前 / 换后」的切换（v2.5.0）。
       ⚠ 必须用**渲染那一刻记下的可用性**（ui.lyricAvail）来判断能不能切：
         直接在点击时去读文件会让"点一下"多等两个异步往返，
         而且读到的可能已经不是同一首了。 */
    case 'lyric-src': {
      const t = lib.get(player.currentId);
      const av = ui.lyricAvail;
      if (!t || !av || av.key !== trackKey(t)) break;
      const p = prefAfterSwitch({ hasOrig: av.hasOrig, hasNet: av.hasNet, src: arg || '' });
      if (!p) break;
      lyricSrcPref[trackKey(t)] = p;
      saveLyricSrcPref();
      loadLyrics(t);
      break;
    }
    /* v2.5.1：歌词面板里的皮肤切换器 */
    case 'stage-motion-replay':
      if (!lyricStage?.replayEntrance()) toast('播放到正文歌词后可预览动效', 'info', 1500);
      break;
    case 'stage-game-preset':
      applySetting('lyricStageStyle','duotone');
      applySetting('lyricStageMotion','random');
      applySetting('lyricStageGame',true);
      toggleLyricOptions(true);
      break;
    case 'scene-preset':
      saveScenePalette(PALETTE_PRESETS[arg]||null);renderLyricSkins();break;
    case 'lyric-skin-menu':
      if (toggleLyricSkins() && ev?.detail === 0) focusLyricPopover('#lySkins');
      break;
    case 'lyric-skin': {
      const keyboardSelection = el.matches(':focus-visible');
      const got = applyLyricSkin(arg);
      closeLyricSkins();
      if (keyboardSelection) $('[data-action="lyric-skin-menu"]').focus();
      toast(got ? `歌词背景：${lyricBackgroundLabel(got)}` : '歌词背景跟随主题', 'ok', 1300);
      break;
    }
    case 'import-theme': {
      const r = await window.anp.pickFiles([{ name: '主题包', extensions: ['json'] }]);
      if (!r || !r.files || !r.files.length) break;
      await importThemeFile(r.files[0]);
      break;
    }
    case 'open-theme-studio': {
      /* 可视化主题编辑器。
         把「当前正在用的主题」（或菜单里点进来的那个主题）当起手点带过去 ——
         大多数人点「做主题」是想在自己现在这套配色上微调，而不是从零开始。
         传的是完整主题包文本而不只是 id：id 可能是用户自建的主题，
         工坊那边看不到播放器的 localStorage，只给 id 它认不出来。 */
      const targetId = arg || themes.currentId;
      const r = await window.anp.openThemeStudio({
        base: targetId,
        pack: serializeTheme(themes.resolvedTheme(targetId))
      });
      if (r && r.ok) toast('已打开主题工坊', 'ok', 1800);
      else toast('打不开主题工坊：' + ((r && r.error) || '未知原因'), 'warn', 3600);
      break;
    }
    case 'export-theme': {
      const t = themes.get(arg) || themes.current();
      const r = await window.anp.showSaveDialog(t.name + '.json');
      if (!r || !r.path) break;
      const w = await window.anp.writeTextFile(r.path, serializeTheme(t));
      if (w.ok) toast('主题已导出到 ' + r.path, 'ok', 3200);
      else toast('导出失败：' + w.err, 'warn', 3000);
      break;
    }
    default: break;
  }
}

/**
 * 把字号重新套一遍。
 *
 * 两件事，缺一样就会出现"设置里改了、界面上没动"：
 *   1. 把字号写进 :root 的变量（并给 #app 加 zoom）
 *   2. 重套当前主题 —— 主题里那些按字号推出来的值要重写一遍
 *
 * v1.9.0 起「强制浅色 / 强制深色」这个开关没有了（原来那一行在设置页，
 * 编辑明暗搬去了工坊：主题自己声明用浅色还是深色，工坊里能改这个声明）。
 * 所以这里固定把明暗交还给主题 —— **故意不读设置里那个老值**：
 * 留着一个再也改不掉的强制档，用户会永远卡在那套配色里，比换回自动更糟。
 *
 * 迷你窗不用管：它和主窗口同源、读同一份设置，自己会跟着变
 * （见 js/mini.js 里的 storage 监听）。
 */
function applyAppearanceNow() {
  /* ⚠️ 字号**只能读内存里的 lib.settings**，不能回读 localStorage。
     readAppearance() 是从 storage 里读的，而拖滑杆时的实时预览是故意
     不落盘的（live），松手那一下又是先套用、后 saveSettings() ——
     两种情况下 storage 里都还是**上一次**的值。回读它，就等于把刚改的
     值又刷回上一版，表现是「拖了没反应 / 总慢一拍」。 */
  const app = readAppearance();
  app.font = fontNow();
  applyAppearance(app, { appEl: $('#app') });
  themes.setMode(null);
  if (themes.currentId) themes.apply(themes.currentId);
  return app;
}

function applySetting(k, v, opts) {
  /* opts.live —— 拖滑杆途中的实时预览：立刻生效但**不落盘**。
     每动一格写一次 localStorage 又慢又没必要，松手（change）那一下才存。 */
  const live = !!(opts && opts.live);
  switch (k) {
    case 'fadeMs': lib.settings.fadeMs = Number(v); player.setFadeMs(Number(v)); break;
    case 'startPage': lib.settings.startPage = v === 'desk' ? 'desk' : 'library'; break;
    case 'simpleMode': simpleMode.setMode(v === 'simple'); return;
    case 'startupMode': {
      lib.settings.startupMode = v === 'empty' ? 'empty' : 'resume';
      /* 刚切成「空列表」就把已经存下的那份队列删掉。
         不删的话它只是一直躺在 storage 里等着被误解 ——
         下次改回「续播」会突然接上一份好几周前的队列，很怪。 */
      if (lib.settings.startupMode === 'empty') {
        try { localStorage.removeItem(LS_QUEUE); localStorage.removeItem(LS_POSITION); } catch (_) { /* noop */ }
      }
      break;
    }
    case 'scanOnStart': lib.settings.scanOnStart = !!v; break;
    /* ── 系统集成 ──
       这四个都是「推给主进程落地」的，主进程可能做出和用户刚点的那一下
       **相反**的决定（最典型：托盘没建起来 → 关窗藏托盘必须降级成直接退出）。
       所以推完要把实际结果拿回来更新那行状态 —— 不能让开关和事实各说各话。 */
    case 'sysTaskbar':
    case 'sysTray':
    case 'sysKeys':
    case 'closeToTray':
      lib.settings[k] = !!v;
      applySysConfigNow();
      break;
    /* ── v2.5.3 桌宠 / 聊天窗的窗口层级 ──
       一份设置管**两个窗**（桌宠 + 聊天窗）——
       用户原话：「将它们默认一起置于底层，也可在设置更改顶层」。
       分开设就会退回「桌宠压着聊天窗」的老毛病，所以只推一份给主进程。 */
    case 'petLayer': {
      const mode = (v === 'top' || v === 'bottom') ? v : 'normal';
      lib.settings.petLayer = mode;
      applyPetLayerNow(mode);
      break;
    }
    /* ── 外观：三个字号 ──
       存的是嵌套结构（settings.font.xxx），
       所以不能落进下面那个 default（它会写成扁平的 settings[k]）。 */
    case 'fontUi':
    case 'fontLyricMain':
    case 'fontLyricMini': {
      const key = { fontUi: 'ui', fontLyricMain: 'lyricMain', fontLyricMini: 'lyricMini' }[k];
      lib.settings.font = Object.assign({}, lib.settings.font, { [key]: Number(v) });
      break;
    }
    /* ── v2.0.5 歌词面板动态背景 ──
       存的是**注册表里的 id**。面板开着就立刻换（用户是在看着预览改的，
       等他收起面板再看就等于没有实时反馈）；没开着就只存，
       下次开面板时 startLyricBg 会读它。 */
    case 'lyricWordHighlight':
      lib.settings.lyricWordHighlight = !!v;
      for (const button of $$('[data-set="lyricWordHighlight"]')) {
        button.classList.toggle('on', !!v);
        button.setAttribute('aria-checked', String(!!v));
      }
      syncLyricStage();
      if(v)ensureWordLyrics(lib.get(player.currentId));
      break;
    case 'lyricStageStyle':
      lib.settings[k]=STAGE_STYLES.includes(v)?v:'inherit';syncLyricStage();break;
    case 'lyricStageMotion':
      lib.settings[k]=STAGE_MOTIONS.includes(v)?v:'none';syncLyricStage();break;
    case 'lyricStageGame':
    case 'lyricShowCues':
    case 'lyricShowTitle':
      lib.settings[k]=!!v;
      syncLyricStage();
      break;
    case 'lyricAppearanceMs':
      lib.settings.lyricAppearanceMs=Math.max(0,Math.min(2400,Number.isFinite(Number(v))?Number(v):800));
      document.querySelectorAll('[data-set="lyricAppearanceMs"]').forEach(e=>{if(e!==document.activeElement)e.value=lib.settings.lyricAppearanceMs;});
      document.querySelectorAll('[data-appearance-value]').forEach(e=>e.textContent=appearanceLabel(lib.settings.lyricAppearanceMs));
      syncLyricStage();break;
    case 'lyricLayout': {
      const prior = lyricLayout(lib.settings.lyricLayout);
      if (v === 'immersive' && prior !== v) lib.settings.previousLyricLayout = prior;
      lib.settings.lyricLayout = lyricLayout(v);
      const select = $('#setBody [data-set="lyricLayout"]');
      if (select) select.value = lib.settings.lyricLayout;
      clearLyricHold();
      syncLyricStage();
      const opened = $('#lyrics').classList.contains('open');
      if (opened && (prior === 'immersive' || v === 'immersive')) startLyricBg();
      const inSelector = document.activeElement?.dataset.action === 'lyric-layout';
      renderLyricSkins();
      if (inSelector) $('#lySkins [data-action="lyric-layout"][aria-pressed="true"]')?.focus();
      if (opened && lib.settings.lyricLayout !== 'stage') centerLyric(ui.lyricIndex, 'auto');
      break;
    }
    case 'lyricBg':
      lib.settings.lyricBg = normalizeSkin(v);
      if ($('#lyrics').classList.contains('open')) startLyricBg();
      /* v2.5.1：面板里那排 chip 要跟着变 —— 两处显示两个状态最容易被当成"没生效" */
      renderLyricSkins();
      break;
    /* 歌词字体走 appearance.js 统一套用（主界面歌词 + 迷你窗歌词一起变），
       别在这里自己写 CSS 变量 —— 那会让两处各写一份、然后必然走偏。
       applyAppearanceNow() 内部会读 memory 那份 app.font 再套一遍，
       顺带把 @font-face 也重新注册。 */
    case 'lyricFont':
      lib.settings.lyricFont = String(v || '');
      applyLyricFontNow();
      break;
    /* v2.5.8：歌词文字风格（标准/霓虹/卡拉OK/描边）。
       归一化交给 appearance.js 的 LYRIC_FX_KEYS 白名单 —— 这里存的
       一定是合法值，读回来不用再防。
       ⚠ 立刻写 <html data-lyfx>，别只改 lib.settings 然后等
         applyAppearanceNow 回读 storage —— applySetting 尾部才
         saveSettings()，此刻 storage 还是旧值（和字号那个坑同源）。
         再调 applyLyricFontNow() 走一遍完整外观，保持只有一条套用路径。 */
    case 'lyricFx': {
      const fx = normalizeLyricFx(String(v || ''));
      lib.settings.lyricFx = fx;
      const root = document.documentElement;
      if (fx) root.setAttribute('data-lyfx', fx);
      else root.removeAttribute('data-lyfx');
      applyLyricFontNow();
      break;
    }
    /* ── v2.0.5 图形均衡器 ──
       预设**不是**增益本身，它只是一次性的"把十根滑杆推到某个形状"。
       所以切预设要 applyEqGains（写链 + 写设置 + 回填滑杆），
       不能只记一个 id —— 只记 id 的话滑杆还停在旧位置，
       界面上「预设 = 人声」而实际声音是别的形状，两边各说各话。 */
    case 'eqPreset': {
      const id = String(v || '');
      const p = EQ_PRESETS.find((x) => x.id === id);
      if (p) {
        applyEqGains(p.gains, p.id);
      } else if (id.startsWith(EQ_USER_PREFIX)) {
        /* v2.3.0：用户自己存的那几档也走同一条路（推滑杆 + 写链 + 落盘）。
           找不到就**不**当它成功 —— 静默切到平直是最坏的解释，
           用户以为自己选的是「深夜」，听到的是平直。 */
        const u = normalizeEqCustom(lib.settings.eqCustom).list.find((x) => x.id === id);
        if (u) applyEqGains(u.gains, u.id);
        else { toast('这一档已经不在了', 'info', 1800); renderSettings(); }
      } else {
        // 自定义有独立快照，不能沿用刚切过的内置音效。
        const manual = lib.settings.eqManualGains || (lib.settings.eqPreset === 'custom' ? lib.settings.eqGains : null);
        applyEqGains(normalizeEq(manual), 'custom', live);
      }
      break;
    }
    /* ── v2.3.9 桌宠 Agent ──
       这四个键**除了落盘，还得灌进 agent 实例** ——
       放 default 分支的话设置能存住，但正在跑的那个 agent
       仍然拿着旧的人设/模型/Key，于是用户改完立刻问，
       它还用老配置回答（症状：改了没反应，重启才生效）。
       ⚠️ 人设那栏是 <textarea>：它在 **input** 事件里实时存，
          不用等失焦 —— 否则「改了人设，关掉设置页再打开」就白改了。 */
    case 'agentKey':
    case 'agentModel':
    case 'agentBaseUrl':
    case 'agentPersona':
      lib.settings[k] = String(v == null ? '' : v);
      syncAgentConfig();
      break;
    default: lib.settings[k] = v;
  }
  if (k.startsWith('font')) applyAppearanceNow();
  if (!live) lib.saveSettings();
}

/* ══════════════════ 滑条组件 ══════════════════ */

function setupSlider(root, onChange, { canStart = () => true, onCancel } = {}) {
  const track = root.querySelector('.s-track');
  let pointerId = null;
  let ratio = 0;

  const update = (event) => {
    const rect = track.getBoundingClientRect();
    ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
    onChange(ratio, false);
  };
  const finish = (commit) => {
    if (pointerId == null) return;
    const id = pointerId;
    pointerId = null;
    root.classList.remove('dragging');
    if (root.hasPointerCapture(id)) root.releasePointerCapture(id);
    if (commit) onChange(ratio, true);
    else onCancel?.();
  };
  const cancel = () => finish(false);
  root.addEventListener('pointerdown', (event) => {
    if (pointerId != null || event.button !== 0 || root.classList.contains('disabled') || !canStart()) return;
    pointerId = event.pointerId;
    root.setPointerCapture(pointerId);
    root.classList.add('dragging');
    update(event);
    event.preventDefault();
  });
  window.addEventListener('pointermove', (event) => {
    if (event.pointerId !== pointerId) return;
    if (event.buttons & 1) update(event);
    else cancel();
  });
  window.addEventListener('pointerup', (event) => {
    if (event.pointerId === pointerId && event.button === 0) finish(true);
  });
  window.addEventListener('pointercancel', (event) => {
    if (event.pointerId === pointerId) cancel();
  });
  window.addEventListener('blur', cancel);
  return cancel;
}

/* ══════════════════ 键盘 ══════════════════ */

function focusLyricPopover(selector) {
  const controls = $$(selector + ' :is(button, input, select):not(:disabled)');
  controls.find(control => control.getClientRects().length)?.focus({ preventScroll: true });
}

function bindKeyboard() {
  window.addEventListener('keydown', (e) => {
    if (e.target.closest?.('#menu.open')) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu(true);
      } else if (e.key === 'Tab') {
        closeMenu(true);
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
        const items = $$('#menu .menu-item');
        if (!items.length) return;
        const index = items.indexOf(document.activeElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
          : (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        e.preventDefault();
        items[next].focus();
      }
      return;
    }
    if(e.target.closest?.('#setTabs')&&['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) {
      const tabs=$$('#setTabs .set-tab');
      let index=tabs.indexOf(e.target.closest('.set-tab'));
      index=e.key==='Home'?0:e.key==='End'?tabs.length-1:(index+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;
      e.preventDefault();applySetTab(tabs[index].dataset.setTab);tabs[index].focus();return;
    }
    if (e.target.closest?.('#smartPlaylistForm')) {
      if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); closeAsk(null); }
      if (e.key === 'Tab') {
        const first = $('#smartPlaylistForm input');
        const last = $('#smartPlaylistForm [type="submit"]');
        if ((e.shiftKey && e.target === first) || (!e.shiftKey && e.target === last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
      return;
    }
    if (e.target.closest?.('#ask.open:has(#lyFindInput)')) {
      if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); closeAsk(null); }
      if (e.key === 'Tab') {
        const first = $('#lyFindInput');
        const last = $('#ask .ask-foot button');
        if ((e.shiftKey && e.target === first) || (!e.shiftKey && e.target === last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
      return;
    }
    const localControl = e.target.closest?.('.ly-popover.open, .ly-head button, .stage-cues button, #eqPickBtn, #sleepBtn, #tCur, [data-action="save-queue-playlist"], [data-action="pick-scope"]');
    if (e.key === ' ' && e.target.matches?.('button:focus-visible')) return;
    if (localControl && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === 'Escape' && e.target.tagName !== 'SELECT') {
        e.preventDefault();
        closeTopLayer();
      }
      return;
    }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName);

    // Alt+← 返回上一页（在输入框里也放行，这是浏览器的通用返回手势）
    if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goBackView(); return; }

    // Ctrl 组合
    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === 'm' && e.shiftKey && !e.altKey && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat && !isFsMode()) simpleMode.toggle();
        return;
      }
      if (k === 'i' && !typing && !e.altKey && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat) toggleImmersive();
        return;
      }
      if (k === 'g' && !typing && !e.altKey && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat) gotoView('atlas');
        return;
      }
      if (k === 'b' && !typing && !e.altKey && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat && !isFsMode() && !lib.settings.simpleMode) toggleCompactNav();
        return;
      }
      if (k === 'k' && !e.altKey && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat) quickFind.open($('#searchInput').value);
        return;
      }
      if (k === 'd' && !typing && !e.altKey && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat) desk.save();
        return;
      }
      if (k === 'f') { e.preventDefault(); $('#searchInput').focus(); $('#searchInput').select(); return; }
      if (k === 'j') { e.preventDefault(); locatePlayingTrack(); return; }
      if (k === 'l') { e.preventDefault(); toggleLyrics(); return; }
      if (k === 'q') { e.preventDefault(); toggleQueue(); return; }
      if (k === 'r') { e.preventDefault(); doScan(); return; }
      if (k === 'a' && !typing) { e.preventDefault(); return; }
      if (k === 'o') { e.preventDefault(); handleAction('add-folder', null, null, e); return; }
    }
    if (typing) {
      if (e.key === 'Escape' && document.activeElement === $('#searchInput')) {
        ui.query = ''; $('#searchInput').value = ''; $('#searchBox').classList.remove('has-val');
        renderView(); document.activeElement.blur();
      }
      return;
    }

    if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && !e.repeat &&
        ['[', ']', '\\'].includes(e.key) && !$('#segmentBtn').disabled) {
      e.preventDefault();
      if (e.key === '[') setLoopPoints(player.audio.currentTime);
      else if (e.key === '\\') player.clearSegment();
      else if (player.segment) setLoopPoints(player.segment.start, player.audio.currentTime);
      else toast('先按 [ 设置起点 A', 'info', 1500);
      return;
    }
    switch (e.key) {
      case ' ':
        e.preventDefault();
        togglePlayback();
        break;
      case 'ArrowRight':
        e.preventDefault();
        if (e.shiftKey) player.seek(player.audio.currentTime + 5);
        else player.next({ user: true });
        break;
      case 'ArrowLeft':
        e.preventDefault();
        if (e.shiftKey) player.seek(player.audio.currentTime - 5);
        else player.prev();
        break;
      case 'ArrowUp': {
        e.preventDefault();
        const v = Math.min(1, player.volume + 0.05);
        player.setVolume(v); lib.settings.volume = v; lib.saveSettings();
        setSliderRatio('#volSlider', '#volFill', '#volKnob', v); updateVolIcon();
        break;
      }
      case 'ArrowDown': {
        e.preventDefault();
        const v = Math.max(0, player.volume - 0.05);
        player.setVolume(v); lib.settings.volume = v; lib.saveSettings();
        setSliderRatio('#volSlider', '#volFill', '#volKnob', v); updateVolIcon();
        break;
      }
      case 'Escape':
        closeTopLayer();
        break;
      default: break;
    }

    const k = e.key.toLowerCase();
    if (k === 'm') { player.toggleMute(); lib.settings.muted = player.muted; lib.saveSettings(); updateVolIcon(); }
    else if (k === 'l') {
      if (player.currentId) {
        const now = lib.toggleLike(player.currentId);
        renderAll(); syncPlayerUI();
        toast(now ? '已加入「我喜欢的」' : '已取消喜欢', 'ok', 1200);
      }
    } else if (k === 's') {
      player.setShuffle(!player.shuffle);
      lib.settings.shuffle = player.shuffle; lib.saveSettings(); syncPlayerUI();
      toast(player.shuffle ? '随机播放：开' : '随机播放：关', 'ok', 1100);
    } else if (k === 'r') {
      const m = player.cycleRepeat();
      lib.settings.repeat = m; lib.saveSettings(); syncPlayerUI();
      toast({ off: '循环：关', all: '循环：列表', one: '循环：单曲' }[m], 'ok', 1100);
    } else if (k === 'f') {
      toggleFullscreenLyrics();
    } else if (k === 'q') {
      toggleQueue();
    }
  });
}

/* ══════════════════ 测试钩子 ══════════════════ */

/**
 * v2.5.0 自检沙箱的记账（只有 probeBeginMetaSandbox 会填）。
 * 为什么要沙箱：一键替换这条路**天然要写用户的曲库**，而自检是在
 * 用户真实的 library.json 上跑的。所以进去时把 save() 按死、
 * 出来时把塞进去的假歌摘干净 —— 一次检查不该在曲库里留任何痕迹。
 */
let probeSandbox = null;

/**
 * 把歌词面板切到「打开」状态（摘 hidden + 加 open）。
 *
 * ★ 为什么要抽成函数：
 *   自检钩子里有两个入口（lyricBgStart / lyricSkinsOpen）都要做这件事，
 *   而**两处写同一串字面量**会踩「锚点唯一性」那条铁律 ——
 *   tools/dev/v205-marks-selftest.mjs 的注入靠「这串字在源码里恰好出现 1 次」
 *   来定位，抄一遍就变成 2 次，那一刀会砍错地方（自证直接失效）。
 *   （2026-10-26 真踩：加了 lyricSkinsOpen 之后，v205 自证报
 *     「锚点出现 2 次（必须恰好 1 次），这一刀会砍错地方」。）
 *
 * ★ 语义不变：#lyrics 默认带 hidden（.hidden { display:none !important }），
 *   祖先不渲染的话后代一律不渲染 → 面板里的东西全都量不到。
 */
function showLyricsPanel() {
  const el = document.getElementById('lyrics');
  if (el) { el.classList.remove('hidden'); el.classList.add('open'); }
  return el;
}

/* ══════════════════════════════════════════════════════════════
   首屏骨架屏的收尾（v2.5.4）

   骨架是 index.html 里的**静态 HTML**（不靠 JS 画 ——
   JS 要等模块图解析完才跑，那正是骨架要填的空窗，
   用 JS 画骨架等于「等雨下了才撑伞」）。

   这个函数负责把它撤掉：淡出 → 过渡结束 → 从 DOM 移除。

   ★ 为什么淡出而不是直接删：
     直接删 = 内容「啪」地出现；淡出 = 内容「填上来」。
     真实列表和骨架的列宽是对齐的（同一套 grid-template-columns），
     所以这个过渡看不出接缝。

   ★ 为什么用 transitionend 而不是 setTimeout：
     setTimeout(180) 是**猜**的过渡时长 —— 改 CSS 里的 .18s 就会不同步，
     于是「元素已删但动画还没结束」或反过来。
     transitionend 是浏览器告诉我们「真的结束了」。

   ★ 兜底：万一 transitionend 永远不来（窗口被隐藏时 Chromium 会节流动画），
     加一个 setTimeout 兜着 —— 宁可骨架多留 400ms，
     也不能让一屏灰条永远留在用户面前。
   ══════════════════════════════════════════════════════════════ */
function hideSkeleton() {
  const sk = document.getElementById('skeleton');
  if (!sk) return;
  if (sk.classList.contains('gone')) return;
  sk.classList.add('gone');

  let cleaned = false;
  const drop = () => {
    if (cleaned) return;
    cleaned = true;
    try { sk.remove(); } catch (_) { /* noop */ }
  };
  /* 动画结束 → 移除 */
  try {
    sk.addEventListener('transitionend', drop, { once: true });
  } catch (_) { /* noop */ }
  /* 兜底：动画被节流 / 没跑起来时，400ms 后也移除 */
  setTimeout(drop, 400);
}

/* ★ v2.5.4：骨架屏的**兜底看门狗**。
 *
 * 为什么需要它：
 *   骨架的正常撤除时机是 renderAll() 之后（见 boot() 里那段）。
 *   但如果 app.js **根本跑不到那里** —— 模块图解析失败、
 *   某个 import 抛异常、首屏抛异常 —— 骨架就会永远留在屏幕上。
 *   而「一屏灰条」比「一片空白」更糟：用户会以为程序卡死了，
 *   而空白至少看起来像"还在加载"。
 *
 * ★ 为什么用事件而不是直接 setTimeout：
 *   直接写死一个 setTimeout(3000) 有个问题 ——
 *   **用户早就看到内容了，骨架早就撤了**，那个定时器还在跑，
 *   纯属浪费；而且换个机器快一点慢一点，这个数字就得重调。
 *   而 anp:skeleton-ready 事件（由 js/boot-mark.js 派发，
 *   它是首屏最早执行的脚本）说的是：
 *   「骨架已经在 DOM 里了，#view 还是空的」。
 *   → 收到这个事件才开始计时，说明「内容确实还没就位」，值得兜底。
 *
 * ★ 3000ms 是「宁可骨架多留一会儿，也别留一屏灰条」的取舍：
 *   正常路径下这个定时器永远不会被触发（renderAll 早就撤了骨架，
 *   而且 hideSkeleton 里的 drop 是幂等的 —— 重复调无害）。
 *   它只在「app.js 挂了」这种异常路径上才真正生效。
 */
function watchSkeletonFallback() {
  try {
    window.addEventListener('anp:skeleton-ready', () => {
      setTimeout(() => {
        try { hideSkeleton(); } catch (_) { /* noop */ }
      }, 3000);
    }, { once: true });
  } catch (e) { /* noop */ }
}

function installTestHook() {
  window.__an = {
    get lib() { return lib; },
    get player() { return player; },
    get ui() { return ui; },
    get themes() { return themes; },
    /* ★ v2.4.3：桌宠对话链路的**端到端**自检入口。
       走产品自己的 agentAskRpc —— 不是复刻版，也不是探针自己造一条路
       （MEMORY 失效模式第 27 条：判据数的是探针自己造的数据 = 恒绿）。
       opt.model 仅供自检临时换模型（用来触发 403 自动回退）。 */
    agentE2E: (text, opt) => agentAskRpc(text, opt),
    /* ★ v2.4.3：自检前后把对话历史包起来。
       自检会在对话窗里真发一句话 —— 那句话会进历史、还会落盘。
       不还原的话，用户的历史里就多了一条他没说过的话。
       ★ v2.5.4：改成 async —— agent 模块动态加载，要等它到位。
         自检的探针那边本来就 await 这个函数（executeJavaScript 支持 Promise）。 */
    agentE2EBackup: () => agentApi().backupMemory(),
    agentE2ERestore: async (snap) => {
      const M = await loadAgentModule();
      const n = M.restoreMemory(snap);
      const a = await ensureAgentAsync();
      a.history = M.readMemory();
      return n;
    },
    count: () => lib.size,
    view: () => ui.view,
    rows: () => $$('#view .row').length,
    cards: () => $$('#view .card').length,
    /** 重画主区域（自检里改完曲库后要手动叫一次） */
    render: renderView,
    renderQueue: () => renderQueue(),
    /* ── v2.0.5 音频链 / 均衡器 / 动态背景的自检入口 ──
       为什么单独列这几个：这三样共用**一条** Web Audio 链，而
       createMediaElementSource 对同一个 <audio> 只能调一次
       （实测抛 InvalidStateError）。也就是说「动态背景和 EQ 能不能共存」
       是个只有运行时才答得出的问题，静态检查完全无能为力。
       把摊平后的结构暴露出来，探针就能在真应用里量。 */
    audioGraph: () => audioGraphInfo(),
    /** 当前生效的十段增益（从滤波器读回来，不是从设置抄一份） */
    eqGains: () => currentEq(),
    /* v2.3.1：自检入口 —— 拿一组假增益直接重画播放条上那个三推子图标。
       为什么必须暴露它：图标画得对不对**只有量 y 坐标才知道**。
       而真实状态常常是「平直 EQ」（三段均值全 0），三个滑块本来就
       都落在中线上，y 只差 1~2px —— 那种情况下任何「三个 y 不一样」的
       判据都恒绿，等于什么都没验。
       喂一个已知形状（低 +12 / 中 0 / 高 -12）进去，三根滑块就该
       分别在最上 / 正中 / 最下，跨距 ≥ 竖线可用高度的一半。
       ⚠️ 判据里调它之后要立刻还原（innerHTML）—— 后面还有别的判据
         要看这个图标的真实状态。 */
    paintEqIcon: (g) => { paintEqIcon(g); return true; },
    /* v2.3.2：全屏进出的自检入口。
       ★ 为什么必须暴露：判据要验的是「class 状态机 + 播放条几何」，
         而这两个只能通过**真的调那个函数**才会变。
         写 `window.__an && window.__an.setFullscreen ? ... : noop`
         是 MEMORY 里记过的经典恒绿 —— 真忘了挂就静默跳过，看着全绿。
         所以判据里改成「没挂上就返回 err」。
       ⚠️ 它会调主进程的 winSetFull：自检窗是 show:false 的，
         那里 setFullScreen 不生效（也不该生效 —— 会闪），
         返回 false 是预期的；判据只吃渲染层那一半。 */
    setFullscreen: (on) => setFullscreen(!!on),
    /** ★ 自检/探针专用：**只切布局 class，绝不碰主进程**。
        存在的理由是踩出来的：判据原来直接调 setFullscreen，
        而它最后一步会 `await winSetFull` → 自检的窗是 show:false 的，
        setFullScreen 对不可见窗无效（Windows 直接忽略），于是系统那边
        「没进全屏」→ fsState 推 false 回来 → onFsState 回调
        **把刚加上的 fs-lyrics 又摘掉**。
        症状极像「class 没加上」：读到的 className 里没有 fs-lyrics、
        播放条 position=static、底边热区整条不成立 → 7 条判据一起红，
        而真因是**判据自己踩了自己的尾巴**。
        → 判据要验的是渲染层那一半，就不该经过主进程那一半。 */
    fsLayoutOnly: (on) => {
      document.body.classList.toggle('fs-lyrics', !!on);
      setFsBar(false);
      return document.body.classList.contains('fs-lyrics');
    },
    /** 光标 y 是否算「在下边」/ 播放条此刻在不在外面。
        探针要靠它读真实判据结果，而不是自己复刻一遍阈值。 */
    fsBarProbe: (y) => {
      if (y != null) lastFsY = y;
      return { should: fsBarShouldShow(lastFsY), lastY: lastFsY, hot: FS_HOTZONE };
    },
    /** 频谱三段；接不上链时返回 null —— 返回 null 而不是 0，
        因为「量不到」和「量到 0」是完全不同的两件事。 */
    audioBands: () => readBands(),
    /** 起 / 停歌词面板动态背景，走的是和真实按钮同一条路。
        ★ v2.4.5：可以指定 id —— 真机自检要分别验 CSS 皮肤和 canvas 皮肤
          （canvas 皮肤没有伪元素，「伪元素上有渐变」那条判据对它不成立）。 */
    lyricBgStart: (id) => {
      /* ★ 必须把 hidden 摘掉 —— #lyrics 上默认带 hidden 类
         （.hidden { display:none !important }）。
         只加 open 不摘 hidden → 面板 display:none → 祖先不渲染 →
         宿主 #lyBg 的盒子是 0×0 → canvas 被 resize 成 2×2 →
         「画出来了没有」这条判据读到 0 个像素 → 报红，
         而**皮肤本身没坏，是面板根本没打开**。
         （祖先 display:none 时后代一律不渲染，position:fixed 也救不回来。） */
      showLyricsPanel();
      return startLyricBg(id || undefined);
    },
    lyricBgStop: () => {
      /* ★★★ 必须把 hidden **还回去** —— 这是 start/stop 成对的另一半。
         v2.4.5 之前的版本只摘 open（那时 hidden 从来没被摘过，
         所以摘 open 就等于面板收回去了）。
         这版 start 摘了 hidden，stop 却不还 →
         面板停在「既没有 hidden 也没有 open」的状态：
         display:flex、transform:translateY(100%)，
         **永久占着 612px 的布局**（`#main` 是 overflow:hidden 才没出滚动条），
         而且它自己是个带 transform 的**合成层** →
         跟全屏下播放条的收起动画抢合成层 → **播放条收不回去**
         （真机自检实测：y 停在 668 = 视口高 - 条高 = 没收起）。
         ⚠ 症状离病因很远：看起来像「全屏热区判据坏了」，
           真因是「一个自检钩子没把自己摘干净」。
         → start 摘了什么，stop 就还什么。 */
      const el = document.getElementById('lyrics');
      if (el) { el.classList.remove('open'); el.classList.add('hidden'); }
      return stopLyricBg();
    },
    /* ★ v2.5.3：歌词皮肤浮层的自检入口。
       用户报「主界面歌词背景更改不了，ui 点不动」——
       这件事静态层答不了（DOM 在、case 分支在、按钮也在），
       答不了的是「浮层被谁盖住了」。那只有**真渲染 + 真命中测试**能答：
       document.elementFromPoint(chip 中心) 命中的到底是不是 chip 自己。

       ⚠ 这里必须把 #lyrics 的 hidden 类摘掉（display:none !important）——
         祖先不渲染的话，浮层和 chip 全都没有盒子，量出来是「无矩形」，
         那种读数**不能**当成「点不动」的证据（会假绿）。
         同 lyricBgStart 的理由：祖先 display:none 时后代一律不渲染。 */
    lyricSkinsOpen: (open) => {
      showLyricsPanel();
      return toggleLyricSkins(open == null ? true : !!open);
    },
    /** 把设置页真画一遍（探针要先有 DOM 才能拖滑杆） */
    openSettings: () => { renderSettings(); $('#settings').classList.add('open'); return true; },
    /* ── v2.5.0 自检入口：一键替换 / 一键还原 / 歌词换前换后 ─────────
       为什么必须暴露这三个：这一版三样东西**全都发生在"用户点下去之后"**
       —— 弹窗确认 → 备份落盘 → 写曲库 → 重画。
       静态检查只能证明函数存在；而"点确定之后曲库真的变了、点还原真的
       回到原样、右上角那两颗 chip 真的能切"只有走一遍才知道。
       探针复刻一份逻辑等于恒绿（MEMORY 失效模式 27），所以给的是产品原路。

       ⚠️ metaReplace 默认**会弹窗**：探针拿到的是一次还没走完的 Promise
          （弹窗在等用户点）。点完再 await —— 别为了省事传 ask:false，
          那会把"改之前先问一句"这件事整个跳过，等于没验。 */
    metaReplace: (opt) => runMetaReplace(opt || {}),
    metaRestore: () => runMetaRestore(),
    /** 补全账本里现在有哪些键（探针据此确认自己喂的假数据真被读进来了） */
    metaLedger: () => Object.keys(ui.fetched || {}),
    /** 把某首歌唱到歌词面板上（验「换前 / 换后」必须真渲染一次） */
    lyricFor: (id) => {
      const t = lib.get(id);
      if (!t) return Promise.resolve({ err: 'no track' });
      return loadLyrics(t).then(() => ({
        lines: ui.lyrics.length,
        avail: ui.lyricAvail,
        text: ($('#lySrc') || {}).textContent || ''
      }));
    },
    /* ── v2.5.1：歌词皮肤切换器的自检入口 ──
       ★ 为什么必须暴露 active：判据要问的是「**真的**在跑哪一套」，
         而不是「设置里写着哪一套」—— 这两者会分叉（不认识的 id 会回退）。 */
    lyricBgActive: () => currentLyricBackground() || '',
    /* ★ v2.5.7：注册表里的皮肤 id 列表（顺序 = 下拉顺序 = 默认项 ids[0]）。
       真机自检靠它把「下拉有几项 / 有几颗 chip」这类**数量**断言
       从写死改成推导 —— 以后再加皮肤不用回来改断言。 */
    lyricBgIds: () => lyricBackgroundIds().slice(),
    /* 注册表里每套皮肤的中文名（顺序同上）。
       真机自检拿它核对「面板里那颗 chip 上写的就是它该有的名字」——
       只核对数量的话，名字写错（比如把「棱镜」写成「棱镜 」）照样绿。 */
    lyricBgLabels: () => lyricBackgroundIds().map((id) => lyricBackgroundLabel(id)),
    lyricSkinApply: (id) => applyLyricSkin(id),
    lyricSkinOpen: (on) => toggleLyricSkins(on),
    /**
     * ★ 仅限 --selftest：造一个**不落盘**的沙箱，把「一键替换」整条路走一遍。
     *
     * 判据（judge-meta-replace.mjs）验的是纯逻辑，它用假 lib 复刻了
     * setTrackInfo 的语义 —— 那验不到 app.js 这一层：弹窗有没有弹、
     * 备份 IPC 通不通、改完界面刷不刷新。
     *
     * 四件事，缺一件就可能往用户曲库里塞幽灵：
     *   ① lib.save 换成空函数（setTrackInfo / clearTrackInfo 都会调它）
     *   ② 两首假歌塞进 tracks（路径是假的，永远扫不回来）
     *   ③ 账本只在内存里加两条（ui.fetched 不落盘）
     *   ④ 出来时 ①~③ 全部收回
     *
     * @param {{netLrc?:string}} [opt] 给 B 那首一份「补回来的」歌词（真文件路径），
     *        歌词面板那两颗 chip 要靠它才凑得齐「换前 + 换后」
     */
    probeBeginMetaSandbox(opt) {
      const o = opt || {};
      probeSandbox = null;
      const mk = (id, name, title, extra) => Object.assign({
        id, path: 'C:\\__anp_probe__\\' + name, fileName: name, title,
        artist: '', album: '', albumArtist: '', year: '', genre: '',
        duration: 200, fromFilename: false
      }, extra || {});
      const A = mk('__probe_mr_a', '大哥 - 卫兰.mp3', '大哥 - 卫兰', { fromFilename: true });
      const B = mk('__probe_mr_b', '张敬轩 - 樱花树下.mp3', '张敬轩 - 樱花树下', {
        /* 内嵌歌词（换前）+ 手改过的 genre（验替换不会顺手抹掉） */
        lyrics: '[00:01.00]原词第一行\n[00:05.00]原词第二行',
        genre: '流行',
        _ov: { genre: '流行' }
      });
      const s = {
        ids: [A.id, B.id],
        keys: [],
        prev: {},
        hadOwnSave: Object.prototype.hasOwnProperty.call(lib, 'save'),
        hadOwnSaveStats: Object.prototype.hasOwnProperty.call(lib, 'saveStats'),
        save: lib.save,
        saveStats: lib.saveStats
      };
      /* ① 按死写盘 */
      lib.save = () => {};
      lib.saveStats = () => {};
      /* ② 假歌 */
      lib.tracks.set(A.id, A);
      lib.tracks.set(B.id, B);
      /* ③ 内存账本 */
      const seed = {
        [trackKey(A)]: { name: '大哥', tags: { artist: '卫兰', albumArtist: '卫兰', album: 'Janice Vidal I', year: '2026' }, lrc: '' },
        [trackKey(B)]: { name: '樱花树下', tags: { artist: '张敬轩' }, lrc: String(o.netLrc || '') }
      };
      for (const [k, v] of Object.entries(seed)) {
        s.keys.push(k);
        s.prev[k] = ui.fetched[k];
        ui.fetched[k] = v;
      }
      probeSandbox = s;
      renderAll();
      return { ok: true, ids: s.ids.slice(), keys: s.keys.slice() };
    },
    /** 收摊：假歌摘掉、账本还原、写盘放开。返回 left=0 才算干净。 */
    probeEndMetaSandbox() {
      const s = probeSandbox;
      if (!s) return { ok: false, err: '没有沙箱' };
      probeSandbox = null;
      for (const id of s.ids) lib.tracks.delete(id);
      for (const k of s.keys) {
        if (s.prev[k] === undefined) delete ui.fetched[k];
        else ui.fetched[k] = s.prev[k];
      }
      /* 恢复成「原型上的方法」而不是「自有属性」—— 沙箱留下的自有属性
         会让 lib 看起来动过手脚，下次谁去 delete 都删不干净。 */
      if (!s.hadOwnSave) delete lib.save; else lib.save = s.save;
      if (!s.hadOwnSaveStats) delete lib.saveStats; else lib.saveStats = s.saveStats;
      renderAll();
      const left = s.ids.filter((id) => lib.tracks.has(id)).length;
      return { ok: true, left, fetchedLeft: s.keys.filter((k) => k in ui.fetched && !s.prev[k]).length };
    },
    /* v2.4.2：随机话题的自检钩子**搬到桌宠对话窗了**
       （js/pet-chat.js 里那个 window.__an.agentTopics）。
       主窗口这边整段删掉 —— 元素（#agentTopics / #agentTopicList）
       已经不在 index.html 里了，留着就是一段永远读不到东西的死代码。
       ★ 探针要改加载 pet-chat.html 而不是 index.html。 */
    /**
     * 设置页自检：把设置页真画一遍，回报它画出了什么。
     *
     * 为什么要走这条路：所有静态检查都能在「renderSettings 一抛异常」时
     * 照样全绿，而用户看到的是一片空白。打包后的 --selftest 拿这个钩子
     * 验一遍，就不必靠人肉点开设置页才发现。
     *
     * v1.9.0 起设置页不再管配色（整块搬去工坊），所以这里改验「这一版
     * 想保证的那件事」：配色控件一个都不剩、工坊入口在、字号那组还在。
     * 数令牌个数是老写法，现在令牌根本不画在设置页上了。
     */
    settingsProbe: () => {
      try {
        renderSettings();
        const body = $('#setBody');
        const q = (sel) => body.querySelectorAll(sel).length;
        return {
          /* 下面五项期望全是 0。任何一个不为 0，就说明配色编辑又多了一个
             入口 —— 两个入口写同一份数据，迟早出现「设置里改完工坊里没变」。 */
          tokRows: q('[data-tok]'),
          paletteFolds: q('[data-fold-set="themeMain"], [data-fold-set="themeMini"]'),
          modeSeg: q('[data-act="theme-mode"]'),
          miniArtSwitch: q('[data-act="mini-art"]'),
          miniArtPick: q('[data-action="mini-art-pick"]'),
          /* 还在的：工坊入口、主题卡片网格、字号折叠组和它的三根滑杆 */
          studioEntry: q('[data-action="open-theme-studio"]'),
          themeCards: q('.theme-card'),
          fontFold: q('[data-fold-set="font"]'),
          fontRows: q('[data-fold-body="font"] [data-set^="font"]'),
          /* v2.0.0 的系统集成那一组：四个开关（期望 4）+ 那行「实际生效情况」。
             这行状态必须画出来 —— 它是「托盘没建起来」这类降级唯一能被用户
             看见的地方，画不出来就等于把降级藏起来了。 */
          sysSwitches: q('[data-set="sysTaskbar"], [data-set="sysTray"], [data-set="closeToTray"], [data-set="sysKeys"]'),
          sysStatus: q('#sysStatus'),
          /* v2.0.5 的图形均衡器。十根滑杆 + 预设下拉 + 那行「实际生效情况」。
             期望 10 / 1 / 1 —— 三样都少一样，用户看到的就是「这功能没做出来」，
             而所有静态检查照样全绿。 */
          eqSliders: q('[data-eq-band]'),
          eqReadouts: q('[data-eq-val]'),
          eqPresetSel: q('[data-set="eqPreset"]'),
          eqStatus: q('#eqStatus'),
          /* v2.0.5 的歌词动态背景下拉：预制两组必须都在，
             少一组就是「预制的动态背景没做全」。 */
          lyricBgSel: q('[data-set="lyricBg"]'),
          lyricBgOptions: q('[data-set="lyricBg"] option'),
          /* 歌词字体那个下拉（动态背景是顺带加的，字体是用户点名要的）。 */
          lyricFontSel: q('[data-set="lyricFont"]'),
          /* v2.5.8：歌词文字风格下拉（标准/霓虹/卡拉OK/描边）。 */
          lyricFxSel: q('[data-set="lyricFx"]'),
          lyricFxOptions: q('[data-set="lyricFx"] option'),
          /* 滑杆范围必须正好是 ±12：写小了用户拉不动，写大了容易削顶。
             读 min/max 而不是数属性个数。 */
          eqMin: q('[data-eq-band]') ? Number(body.querySelector('[data-eq-band]').min) : null,
          eqMax: q('[data-eq-band]') ? Number(body.querySelector('[data-eq-band]').max) : null,
          /* v2.5.0：写曲库 / 还原 / 「补完问一句」这三行。
             用户点名要的两个入口（一键替换、设置里的一键还原）如果只在
             代码里存在、页面上没画出来，那和没做是一样的 ——
             静态检查对这种事一句都答不上来。 */
          metaReplaceBtn: q('[data-action="meta-replace"]'),
          metaRestoreBtn: q('[data-action="meta-restore"]'),
          metaOpenDirBtn: q('[data-action="open-backup-dir"]'),
          metaAskSwitch: q('[data-set="autoMetaAskReplace"]'),
          metaTip: q('#metaBackupTip'),
          metaTipText: (function () {
            const el = body.querySelector('#metaBackupTip');
            return el ? el.textContent.trim() : '';
          })(),
          /* ── v2.5.3：分类 + 说明气泡 ──
             用户点名两件事：「设置太乱了，归类」和「说明改成悬停显示」。
             这两项都是**页面上看得见**的，静态检查一句都答不上来。

             ⚠️ 计数用 querySelectorAll，**不看可见性** ——
               所以「所有组都留在 DOM 里、非当前分类只加 .hidden」
               这个方案下，下面这些计数天然成立。
               要是哪天改成「只渲染当前分类」，这些数会一起变 0。 */
          setCats: (function () {
            /* 分类条在 #setTabs，不在 #setBody 里 —— 分开数 */
            const row = document.getElementById('setTabs');
            return row ? row.querySelectorAll('[data-set-tab]').length : 0;
          })(),
          setGroups: q('.set-group'),
          setGroupsTagged: q('.set-group[data-cat]'),
          /* 每一类都得有组 —— 分类错了会漏 */
          setCatCounts: (function () {
            const o = {};
            for (const g of body.querySelectorAll('.set-group[data-cat]')) {
              const c = g.getAttribute('data-cat');
              o[c] = (o[c] || 0) + 1;
            }
            return o;
          })(),
          /* 当前分类下有几个组是**可见**的（.hidden 的不算） */
          setVisibleGroups: (function () {
            let n = 0;
            for (const g of body.querySelectorAll('.set-group')) {
              if (!g.classList.contains('hidden')) n++;
            }
            return n;
          })(),
          setCurCat: (function () {
            const on = body.querySelector('.set-group:not(.hidden)');
            return on ? on.getAttribute('data-cat') : '';
          })(),
          /* 说明气泡：多少条说明藏在 .set-tip-src 里，
             多少条是**白名单**（状态值 / 路径，要常驻可见）。 */
          setTipSrc: q('span.set-tip-src'),
          setTipLive: q('#sysStatus, #eqStatus, #metaBackupTip, #metaStats, #setDataDir, #setLauncherCfg'),
          setTipBox: (function () {
            const t = document.getElementById('setTip');
            return !!t;
          })(),
          /* 说明文字**必须还在 DOM 里**（只是被 CSS 藏了）——
             少一条就等于那条设置从此没有说明了。 */
          setTipTextLen: (function () {
            let n = 0;
            for (const el of body.querySelectorAll('span.set-tip-src')) {
              n += (el.textContent || '').trim().length;
            }
            return n;
          })()
        };
      } catch (e) {
        return { err: String((e && e.message) || e) };
      }
    },
    /**
     * 搜索自检：把「相关度排序 + 拼音首字母」在**这个内核上**跑一遍。
     *
     * 为什么非得在页面里再跑一次：拼音那套没有数据表，全靠运行时 ICU 的
     * 中文排序。同一份界碑在开发机的 Node 上对、到了打包内核里被挪位，
     * 是完全可能的 —— 而那时候的表现是「敲 cqbs 搜不到此去半生」，
     * 一个完全看不出病根在排序规则上的症状。Node 端的探针验不到这一层。
     */
    searchProbe: () => {
      try {
        let n = 0;
        const mk = (o) => Object.assign({
          id: 'sp' + (++n), title: '', artist: '', album: '',
          albumArtist: '', genre: '', fileName: '',
        }, o);
        const noPlays = { playCount: () => 0 };
        /* 一个查询 qb 就能踩到全部 15 个字面/缩写档位：
           「七北」的首字母正好是 qb（qb 里没有汉字的拼音是 u/i/v 开头，
           所以这是唯一能造出「首字母 = qb」的写法）。 */
        const Q = 'qb';
        const bands = [
          ['曲名完全相同', { title: 'qb' }],
          ['曲名以它开头', { title: 'qbxx' }],
          ['曲名首字母', { title: '七北' }],
          ['曲名中间含着', { title: 'xxqbx' }],
          ['歌手完全相同', { title: 'x1', artist: 'qb' }],
          ['歌手以它开头', { title: 'x2', artist: 'qbzz' }],
          ['歌手首字母', { title: 'x3', artist: '七北' }],
          ['歌手中间含着', { title: 'x4', artist: 'xxqbx' }],
          ['专辑完全相同', { title: 'x5', artist: 'y5', album: 'qb' }],
          ['专辑以它开头', { title: 'x6', artist: 'y6', album: 'qbzz' }],
          ['专辑首字母', { title: 'x7', artist: 'y7', album: '七北' }],
          ['专辑中间含着', { title: 'x8', artist: 'y8', album: 'xxqbx' }],
          ['专辑艺人', { title: 'x9', artist: 'y9', album: 'w9', albumArtist: 'qb' }],
          ['文件名', { title: 'xa', artist: 'ya', album: 'wa', fileName: 'qb.mp3' }],
          ['流派', { title: 'xb', artist: 'yb', album: 'wb', genre: 'qb' }],
        ].map(([label, o]) => [label, trackMatchScore(mk(o), Q, noPlays)]);
        /* 再真排一次（用的就是列表里那个表达式），回来看顺序对不对 */
        const pool = [
          { title: 'xx', artist: 'yy', album: 'qb' },
          { title: 'qb' },
          { title: 'xx', artist: 'cb' },
          { title: 'xxqbx' },
          { title: '七北' },
          { title: 'xx', artist: 'qb' },
        ];
        const rank = pool.map((o) => ({ o, s: trackMatchScore(mk(o), Q, noPlays) }))
          .filter((x) => x.s >= 0)
          .sort((a, b) => b.s - a.s)
          .map((x) => x.o.title + (x.o.artist ? '/' + x.o.artist : ''));
        return {
          pyAvail: pinyinAvailable(),
          initials: {
            此去半生: initialsOf('此去半生'),
            七里香: initialsOf('七里香'),
            周杰伦: initialsOf('周杰伦'),
          },
          bands,
          rank,
          placeholder: $('#searchInput').placeholder,
        };
      } catch (e) {
        return { err: String((e && e.message) || e) };
      }
    },
    /** 窗口化状态：自检用来断言「几千首只画了十几行」 */
    vlInfo: () => ({
      on: !!VL.tracks.host,
      rows: $$('#view .row').length,
      total: VL.tracks.items.length,
      rowH: VL.tracks.rowH,
      height: VL.tracks.host ? VL.tracks.host.style.height : '',
      firstIndex: (() => { const r = $('#view .row'); return r ? Number(r.getAttribute('data-index')) : -1; })()
    }),
    queueInfo: () => ({
      on: !!VL.queue.host,
      rows: $$('#qBody .q-item').length,
      total: VL.queue.items.length
    }),
    titles: () => Array.from($$('#view .r-title')).map((e) => e.textContent),
    state: () => player.state(),
    /** 探针用：把某首歌（可先塞张封面）画到播放条上，回来看用的是不是它 */
    probeCover: async (id, url) => {
      const t = lib.get(id);
      if (!t) return { err: 'no track' };
      if (url) lib.setCover(id, url);
      player.currentId = id;
      await renderNowCover(t);
      const img = $('#npArt').querySelector('img');
      return { hasImg: !!img, usesCustom: !!img && img.src === url, chars: lib.coverChars(id) };
    },
    diag() {
      return {
        view: ui.view,
        viewArg: ui.viewArg,
        query: ui.query,
        tracks: lib.size,
        rows: $$('#view .row').length,
        cards: $$('#view .card').length,
        queue: player.order.length,
        current: player.currentId && lib.get(player.currentId) ? lib.get(player.currentId).title : null,
        playing: player.playing,
        t: Math.round(player.audio.currentTime * 10) / 10,
        d: Math.round((player.audio.duration || 0) * 10) / 10,
        volume: player.volume,
        shuffle: player.shuffle,
        repeat: player.repeat,
        lyricsOpen: $('#lyrics').classList.contains('open'),
        lyricsLines: ui.lyrics.length,
        lyricIndex: ui.lyricIndex,
        settingsOpen: $('#settings').classList.contains('open'),
        queueOpen: document.body.classList.contains('queue-open'),
        miniOpen: ui.miniOpen,
        playlists: lib.playlists.length,
        folders: lib.folders.length,
        stats: Object.keys(lib.stats).length,
        // 「启动器」文件夹的接入情况
        launcherDir: app._launcherDir || null,
        launcherApplied: !!app._launcherApplied,
        launcherFolders: app._launcherFolders || 0,
        launcherPlaylist: app._launcherPlaylist || null
      };
    },
    /**
     * 系统集成自检：媒体会话 + 托盘 / 任务栏 / 媒体键。
     *
     * 这个探针刻意分成两半，因为**可验程度差很多** —— 混在一起看会以为
     * 都验过了：
     *
     *   能真验的（读回来比）：媒体会话里的歌名 / 歌手 / 播放态，
     *   加上「真调一次 seekto，看播放器有没有真的动」。
     *
     *   只能验「调过」的：托盘 / 缩略图按钮 / 进度条**没有 getter**，
     *   设了就查不回来。所以读的是主进程自己的记账（anp.sysState()），
     *   断言的是「调过、没抛异常、记下的数量对」。这条边界写在自检输出里，
     *   假装验过比不验更糟。
     *
     *   最狠的那条反而不在这儿：媒体键能不能抢到，取决于本机有没有别的
     *   程序占着（注册返回 false 是**正常**的，不是错误），所以不能断言
     *   「一定成功」。那一手在主进程的自检里，它会临时借一次那几颗键，
     *   验的是「四颗都试过，且和 isRegistered 对得上」。
     */
    sysProbe: async () => {
      try {
        const t = lib.get(player.currentId);
        const ms = (typeof navigator !== 'undefined' && navigator.mediaSession) || null;
        const md = (ms && ms.metadata) || null;
        const a = player.audio;
        const t0 = a.currentTime || 0;
        const d0 = a.duration || 0;
        /* 真调一次「跳到某秒」：调的就是注册进媒体会话的那个函数对象，
           所以这一步验的是「动作名 → 播放器」这段接线，而不是系统有没有
           派发过来（那得按一次物理媒体键，这里验不到）。

           ⚠️ 必须先把播放位置**拉回开头**再验，否则这条会偶发假红：
           自检跑到这里之前已经播了两三分钟，如果碰上一首短的（比如 187 秒），
           currentTime 正好卡在结尾 → 歌已经 ended，seekto 被播放器拒掉，
           读回来是个接近 0 的数（ended 时 currentTime 被 reset），
           断言于是报「播放器真的动了 → ok:false」。
           看着像回归，实际是**这条断言自己挑了个没法验的位置**。
           —— v2.0.4 第一次跑真 exe 自检就撞上了，from 正好等于整首时长。 */
        let seek = { ok: false, from: t0, to: t0, target: null, primed: false };
        if (d0 > 4) {
          const target = Math.max(1, Math.min(d0 - 1, d0 * 0.5));
          /* 先归零并等它落定：位置没落定就发 seekto，媒体会话那条链路
             可能拿到的是旧位置。150ms 是下面等 seek 结果用的同一档。 */
          let from = t0;
          if (t0 > 1 || a.ended) {
            player.seek(0);
            await new Promise((r) => setTimeout(r, 150));
            from = a.currentTime || 0;
            seek.primed = true;
          }
          SYS_MEDIA_ACTIONS.seekto({ seekTime: target });
          await new Promise((r) => setTimeout(r, 150));
          const to = a.currentTime || 0;
          seek = { ok: Math.abs(to - target) < 2.5, from, to, target, primed: seek.primed };
          player.seek(from);                // 放回原处，别干扰后面那几条播放断言
        }
        return {
          supported: !!(ms && globalThis.MediaMetadata),
          installed: MS_INSTALL.installed,
          missing: MS_INSTALL.missing,
          title: md ? md.title : '',
          artist: md ? md.artist : '',
          album: md ? md.album : '',
          state: ms ? ms.playbackState : '',
          /* 进度没有 getter：这份是**模块记的收据**（我们报上去的那组数），
             不是从系统读回来的。别当成都验过了。 */
          pos: msLastPosition(),
          seek,
          /* 音量为什么要看：播放是「先置 0 再淡入」，淡入若被后台节流卡住，
             声音就不会回来 —— 播放中音量为 0 是最难自查的一种「没反应」。 */
          vol: typeof a.volume === 'number' ? a.volume : -1,
          nowTitle: t ? (t.title || t.fileName) : '',
          nowArtist: t ? lib.displayArtist(t) : '',
          playing: !!player.playing,
          snap: await window.anp.sysState()
        };
      } catch (e) {
        return { err: String((e && e.message) || e) };
      }
    },
    goto: (v, a) => gotoView(v, a || null),
    goBack: () => goBackView(),
    historyDepth: () => viewStack.length,
    setQuery: (q) => setViewQuery(q),
    playIndex: (i) => {
      const list = sortCurrent(currentTracks());
      playTracks(list, i);
    },
    next: () => player.next({ user: true }),
    seek: (s) => player.seek(s),
    toggle: () => player.toggle(),
    like: (id) => lib.toggleLike(id),
    /** 播放指定曲目（按 id）。找不到就返回 false，方便测试里断言。 */
    play(id) {
      const t = lib.get(id);
      if (!t) return false;
      // 以「全部音乐」为队列，定位到这首再播
      const list = lib.all();
      playTracks(list, Math.max(0, list.findIndex((x) => x.id === id)));
      return true;
    },
    toggleLyrics: (force) => toggleLyrics(force),
    toggleSettings: (force) => toggleSettings(force),
    toggleQueue: (force) => toggleQueue(force),
    scan: () => doScan(),
    addFolder: (d) => { lib.addFolder(d); renderNav(); }
  };
}

/* ══════════════════ 启动 ══════════════════ */

window.app = { _env: null, _suggestedDir: '' };

window.addEventListener('error', (e) => {
  console.error('[window error]', e.message, e.filename, e.lineno);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[unhandled rejection]', e.reason);
});

(async function main() {
  try {
    const env = await window.anp.env();
    app._env = env;
    lib.settings._dir = env.dataDir;
  } catch (e) { console.warn('env 读取失败', e); }
  await boot();
  /* ★ 启动打点（v2.5.4）：首屏业务跑完了。
     这是四段里的第 ④ 段的终点 —— 到这一刻，用户面前
     才是「一个能用的播放器」，而不是「一个空壳窗口」。 */
  try { window.anp.bootMark('boot-done'); } catch (e) { /* noop */ }
})();
