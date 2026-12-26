import { isUnknownAlbum, isUnknownArtist, sortWithUnknownLast } from './unknown-art.js';
/* ============================================================
   library.js · 曲库
   扫描目录 → 读标签 → 归一化 → 持久化（localStorage）
   也负责「播放列表」与「统计（播放次数 / 最近播放）」。
   ============================================================ */

import { parseFile } from './tags.js';
import { migratePetPersona } from './pet-persona.js';
import { hasCurrentMusicTags, stampMusicTags } from './music-tags.js';
import { musicCandidates } from './music-memory.js';
import { initialsOf, pinyinAvailable } from './pinyin.js';
/* 设置那把钥匙的定义放在 appearance.js（那边要读它给迷你窗用）。
   曾经两边各写一份字面量，而 appearance.js 那份**读错了对象**
   （去曲库存档里找 settings），于是迷你窗的字号永远是默认值 ——
   字面量只留一份，这种错就不会再发生。 */
import { LS_SETTINGS } from './appearance.js';
/* 编码嗅探（tags.js 也导入同一份）。这里显式再导入一次是刻意的：
   别让「它已经被人导入过了」成为隐式依赖。ESM 会去重，不会重复执行。 */
import '../charset.js';
const CS = globalThis.AnpCharset;

const LS_KEY = 'anplayer.library.v1';

/**
 * 标签解析结果的结构/算法版本。**改动与「解析出来什么」有关的代码时，这里 +1。**
 *
 * 为什么必须有它：scan() 的增量判断只看 size + mtime（文件没动就不重解析）。
 * 于是「修好中文编码」「kuwo 水印改用文件名」这类修复对**已经扫描过的库完全无效** ——
 * 文件没变，旧结果被原样复用，用户升级完一看：名字还是错的、歌词还是乱码。
 * 版本对不上就全量重解析一次，让修复真正生效。
 *
 * 历史：
 *   1  ID3v2 首个版本（UTF-16 缺 BOM 会被当 LE 解；USLT 切分错位）
 *   2  共用 charset.js 嗅探；USLT 按规范解析；kuwo/乱码标签回退原文件名
 */
const PARSE_VERSION = 3;

const LS_PLAYLISTS = 'anplayer.playlists.v1';
const PLAYLIST_HISTORY = ['all', 'recent', 'unplayed', 'stale'];
const PLAYLIST_ORDERS = ['title', 'lastPlayed', 'plays', 'added'];

function normalizePlaylistRules(rules) {
  return {
    tag: String(rules.tag || '').trim().slice(0, 40),
    liked: rules.liked === true,
    history: PLAYLIST_HISTORY.includes(rules.history) ? rules.history : 'all',
    order: PLAYLIST_ORDERS.includes(rules.order) ? rules.order : 'title',
    limit: Math.max(0, Math.min(9999, Math.trunc(Number(rules.limit) || 0)))
  };
}
const LS_STATS = 'anplayer.stats.v1';
/** 逐首歌自己换的封面：id -> dataURL。单独存一把钥匙，
 *  不塞进曲库那条大 JSON —— 曲库一大会把配额顶掉，封面跟着一起丢。 */
const LS_COVERS = 'anplayer.covers.v1';

/* —— 纯 JS 的字符串哈希（FNV-1a 32bit）—— */
function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(36);
}

export function trackId(t) {
  const key = (t.path || '') + '|' + (t.size || 0) + '|' + (t.mtime || 0);
  return 't' + hash32(key);
}

/**
 * 与 trackId 不同，这个键只依赖文件路径 —— 文件被重新拷贝、
 * 被云盘同步、或者文件系统把 mtime 改掉之后它依然不变。
 *
 * 播放列表必须用这个键存，否则「扫描一次歌单就空了」：
 * trackId 里含 mtime，mtime 一变 id 就变，scan() 拿新 id 集合去
 * filter 旧的 trackIds，全部落空被静默删掉。
 */
export function trackKey(t) {
  return String((t && t.path) || '').replace(/\//g, '\\').toLowerCase();
}

function playlistPathKey(value, base = '') {
  let path = value.replace(/\//g, '\\');
  const directory = base.replace(/\//g, '\\');
  const rootOf = path => path.match(/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\?)/i)?.[0] || '';
  if (!rootOf(path)) {
    const baseRoot = rootOf(directory);
    if (path.startsWith('\\')) {
      if (baseRoot) path = baseRoot.replace(/\\$/, '') + path;
    } else if (directory) {
      path = directory.replace(/\\+$/, '') + '\\' + path;
    }
  }
  const root = rootOf(path);
  const parts = [];
  for (const part of path.slice(root.length).split(/\\+/)) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else if (part !== '..' || !root) parts.push(part);
  }
  return (root + parts.join('\\')).toLowerCase();
}

/** 从文件名解析「艺人 - 标题」，作为没有标签时的兜底 */
export function parseFromFilename(name) {
  let base = name.replace(/\.[^.]+$/, '');
  // 去掉常见的音轨号前缀： 01. 01_ 01- [01]
  const stripped = base.replace(/^\s*[\[(]?\d{1,3}[\])\-_.\s]+\s*/, '');
  let artist = '', title = stripped || base;
  const seps = [' - ', ' – ', ' — ', '－'];
  for (const s of seps) {
    const i = base.indexOf(s);
    if (i > 0) {
      artist = base.slice(0, i).trim();
      title = base.slice(i + s.length).trim();
      break;
    }
  }
  if (!title) title = base;
  return { artist, title };
}

/**
 * 「按原名称」：去掉扩展名、去掉明确的音轨号前缀，**不猜**「艺人 - 标题」怎么拆。
 *
 * 为什么不再猜：真实曲库里两种顺序同时存在 ——
 *   一人之境 - 林家谦.mp3    是  歌名 - 艺人
 *   张敬轩 - 樱花树下.flac   是  艺人 - 歌名
 * 同一个文件夹里就能两种都有，没有任何信息能可靠区分。猜错就是**把歌名和艺人
 * 调一个个儿**，比不拆更糟（列表里「标题=林家谦、艺人=一人之境」）。
 * 所以标签用不了时就用整个文件名当标题，艺人留空由界面显示「未知艺人」。
 */
export function titleFromFileName(name) {
  const base = String(name || '').replace(/\.[^.\\/]+$/, '').trim();
  if (!base) return '';
  // 只剥「01. / 01- / [01] / 01_ / 01 」这种一眼是序号的写法
  const stripped = base.replace(/^\s*[\[(]?\d{1,3}[\])]?\s*[-_.、·]\s*/, '')
    .replace(/^\s*\[\d{1,3}\]\s*/, '')
    .trim();
  return stripped || base;
}

/**
 * 这个标签值能不能用？
 *
 * 为什么要这道检查：标签「有值」不等于「有意义」。真实曲库里最常见的三种废值：
 *  · 空 / 只有空格；
 *  · 下载器的水印 —— 酷我把 title / artist / album 全写成 "kuwo"，
 *    于是列表里一排歌的艺人都是 "kuwo"；
 *  · 乱码 —— 编码没认对时解出来的一串生僻字（æ·± / 锟斤拷 / ï¿½）；
 *  · 键盘乱敲 —— 转码工具顺手写的 zsezr / dsxewtg / HITArzrzf。
 *    这种每个字符都是合法 ASCII，只有「不像人写的词」能认出它，
 *    见 charset.js 的 looksLikeMash（只对短标签字段用，不碰整段歌词）。
 * 这些都不该直接进列表，应该回退到文件名（这就是「处理失败就按原名称」）。
 */
const JUNK_TAG = new RegExp(
  '^(?:kuwo|kugou|qqmusic|netease|cloudmusic|unknown'
  + '|unknown\\s*(?:artist|album|title)|untitled|no\\s*title|track|track\\s*\\d+'
  + '|id3|id3v2|v1|v2|none|null|nil|n/a|na|undefined|nan'
  + '|未知|未知艺人|未知专辑|未知歌手|未命名|无名|佚名|不详'
  + '|歌手|艺术家|专辑|标题|title|artist|album'
  + '|https?://.*|www\\..*|[a-z0-9-]+\\.(?:com|cn|net|org|top|xyz))$', 'i');

export function tagValueUnusable(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return true;
  if (s.length > 200) return true;                  // 整段歌词被塞进了标题
  if (JUNK_TAG.test(s)) return true;
  if (CS && CS.looksGarbled(s)) return true;
  if (CS && CS.looksLikeMash && CS.looksLikeMash(s)) return true;
  return false;
}

const IMG_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' };

/** 「编辑歌曲信息」里允许用户改的字段（改过的存在 track._ov） */
export const OV_FIELDS = ['title', 'artist', 'album', 'albumArtist', 'genre', 'year'];

export class Library extends EventTarget {
  constructor() {
    super();
    /** @type {Map<string, object>} id -> track */
    this.tracks = new Map();
    /** @type {string[]} 已添加的根目录 */
    this.folders = [];
    /** @type {Array<{id,name,trackIds,created}>} */
    this.playlists = [];
    /** id -> { plays, lastPlayed, added } */
    this.stats = {};
    this.settings = this.defaultSettings();

    /** 扫描时建立的「相对路径 → objectURL」表，只为内嵌封面用 */
    this._coverUrls = new Map();
    this._coverLoads = new Map();

    /** 用户在「编辑歌曲信息」里逐首换的封面：trackKey -> 磁盘路径 */
    this.covers = {};

    /* 「这首歌还有没有别的图」的补充判据，由 app.js 注入。
       曲库这一层不认识联网补全那份账本（它归主进程管），
       但专辑 / 艺人卡片的封面必须认它 —— 不认的话，重开应用之后
       凡是封面靠联网补回来的专辑，卡片全变回字母占位块，
       用户只能靠「再放一遍让它再搜一次」把它弄回来（就是这句抱怨）。 */
    this._artExtra = null;

    /** 上次扫描的错误列表，设置页要做「为什么这几首没进来」给用户看 */
    this.lastErrors = [];
    /** 上次扫描里「标签不可用改用文件名 / 歌词编码读不出来」的记录 */
    this.lastNotes = [];
    /** 上次扫描用的解析器版本（load() 会覆盖成存档里的值） */
    this.parseVersion = 0;
  }

  defaultSettings() {
    return {
      volume: 0.8,
      muted: false,
      shuffle: false,
      repeat: 'off',
      showRemainingTime: false,
      fadeMs: 120,
      gainDb: 0,
      /* 启动时怎么对待上次的队列。'resume' = 把上次没播完的那首接上（默认），
         'empty' = 每次都从空列表开始。
         它的前身是一个布尔 rememberQueue；老存档里那个键由
         load() 里的迁移负责换算过来（见下面 settings 合并那一段）。 */
      startPage: 'library',
      compactNav: false,
      simpleMode: false,
      startupMode: 'resume',
      scanOnStart: true,
      /* —— 系统集成（v2.0.0）——
         桌面播放器「挂着听」那一半的四个开关。存在这里、由渲染进程推给
         主进程落地（主进程读不到 localStorage，见 electron-main.js）。
         默认值一个开一个关都是有理由的，不是随手写的：
           sysTaskbar   开 —— 纯增益，不抢任何东西
           sysTray      开 —— 常驻是「挂着听」的前提
           closeToTray  开 —— 关窗不停音乐；不过托盘没就绪时主进程会强制降级
           sysKeys      **关** —— 它是把键盘那几颗媒体键**抢**过来，别的播放器
                                就收不到了。这种副作用不该默认替用户打开；
                                系统媒体会话那条路是免费的，默认就在走。 */
      sysTaskbar: true,
      sysTray: true,
      closeToTray: true,
      sysKeys: false,
      /* —— 封面 / 歌词的联网补全（网易云，实现见 metadata-net.js）——
         默认关闭播放时和扫描后的自动请求：扫描完就朝人家
         接口打几百个请求，该由用户自己决定，不该默认替他决定。
         save 默认 cache（存应用数据目录）—— 往用户的音乐文件夹里
         凭空写文件是不可逆的惊讶，「写进歌曲旁边」要他自己点。 */
      autoMetaOnPlay: false,
      autoMetaAfterScan: false,
      autoMetaSave: 'cache',      // cache | sidecar
      /* 补的时候顺手把空的专辑 / 艺人 / 发行年份填上。
         默认开：它不额外发请求（和封面歌词共用同一次搜索），
         而且只填空的 —— 已经写过的不会被改写。 */
      autoMetaTags: true,
      /* v2.5.0：补完一批后问一句「要不要把补回来的信息写进曲库」。
         默认**开** —— 用户的原话是「默认修改歌曲信息」，而补全只把数据
         拉到本地、曲库里还是文件名那串，看着就像补了没用。
         但"改曲库"是动用户的数据，所以是**先问再改**，不是默默改。 */
      autoMetaAskReplace: true,
      /* v2.5.3：桌宠 + 聊天窗的窗口层级。
         用户原话：「将它们默认一起置于底层，也可在设置更改顶层」。
         ★ 为什么默认是 normal（= 不置顶）：
           桌宠原来 alwaysOnTop:true、聊天窗 false —— 一个压一个，
           别的窗口拖过来时「桌宠在图层上方、聊天窗被遮挡」，
           正是用户报的那个现象。
           「一起置于底层」在 Windows 里的实际体感就是「**不被别的窗盖住**」，
           而 setAlwaysOnTop(false) 正好是这个效果。
           ⚠ Electron 31 **没有 moveBottom()**（只有 moveTop），
             严格意义的 HWND_BOTTOM 在本技术栈下没有干净实现 ——
             所以 normal 档不假装自己是「真置底」，它就是「不置顶」。
             要真置底得走 PowerShell + P/Invoke（见 electron-main.js）。
         ★ 一份设置管**两个窗**：桌宠和聊天窗必须同进同退，
           分开设置就会出现「桌宠浮在上面、聊天窗沉在下面」的老毛病。 */
      petLayer: 'normal',        // normal | top | bottom
      view: 'list',              // list | compact
      sortKey: 'title',
      sortDir: 'asc',
      /* 当前「正在播放的组」—— 点侧栏的组会切过来。
         存组 id；'__all__' 表示全部音乐，'__queue__' 表示当前播放序列。
         只当标记用，起播放什么一律看用户正在看的那个列表
         （见 app.js playAll / inferGroupForTrack）。 */
      activeGroup: '__all__',
      /* 当前主题 id。真正的主题数据在 localStorage 的
         anplayer.themes.v1 里，这里只记「用哪一个」。 */
      activeTheme: 'builtin-default',
      /* —— 外观 ——
         一个主题按「界面 × 明暗」带好几套配色（见 js/theme-tokens.js），
         themeMode 决定用这个主题的哪一套：'auto' 跟主题自己声明的明暗，
         也可以强制浅色 / 深色。默认 auto = 主题说了算。
         font 是三个字号，解析和套用都在 js/appearance.js，
         迷你窗直接从这份设置里读（同源 storage），不走 IPC。 */
      themeMode: 'auto',
      font: { ui: 1, lyricMain: 17, lyricMini: 1 },
      /* 歌词面板的动态背景（v2.0.5）。可选值就是 js/lyric-bg.js 注册表里的
         id 列表；空串 = 用第一个预制。加新背景只要在那边 register 一次，
         这里不用动（设置页的选择器直接读注册表）。 */
      lyricBg: 'geometry',
      lyricScenePalettes: {},
      lyricLayout: 'stage',
      previousLyricLayout: 'stage',
      immersiveTone: 'cover',
      lyricAppearanceMs: 800,
      lyricWordHighlight: false,
      lyricShowCues: true,
      lyricStageStyle:'inherit',
      lyricStageMotion:'none',
      lyricStageGame:false,
      lyricShowTitle: true,
      /* 歌词字体（v2.0.5）。'' = 跟随主题的默认字体；
         其余是系统字体的族名，或一个用户自选字体文件的绝对路径。 */
      lyricFont: '',
      /* 歌词文字风格（v2.5.8）。'' = 标准（现状的样子）；
         其余合法值见 appearance.js 的 LYRIC_FX_KEYS（neon/karaoke/outline）。
         合法值归一化在 appearance.normalizeLyricFx，这里只存默认。 */
      lyricFx: '',
      /* 图形均衡器（v2.0.5）。两个键：
         eqPreset  —— 'flat'/'bass'/… 或者 'custom'（用户自己拖过）。
                      它本身**不是**声音，只是"上次是按哪个形状推的"，
                      所以界面上选它的时候会顺手把滑杆推过去。
         eqGains   —— 十段各多少 dB，**这才是声音本身**。
                      长度必须跟 js/audio-graph.js 的 EQ_BANDS 一致；
                      旧存档没有这个键或者长度不对时，由 normalizeEq 补/夹，
                      不在这里做（那一层的真源在 audio-graph.js）。
                      默认全 0 = 平直，也就是"什么都不调"。
         eqCustom  —— **v2.3.0 新增**：用户自己存下来的调音。
                      形状是 [{ id, label, gains }]，id 走 'user:<名字>' 命名空间
                      （和内置的 'flat'/'bass'/… 天然不撞，内置那些永远匹配不上）。
                      为什么不塞进 EQ_PRESETS：那是代码里的常量，
                      用户存的东西不能混进去 —— 混了就会「删不掉」，
                      而且下次改内置预设列表时容易把用户的数据一起改坏。
                      载入时由 audio-graph.js 的 normalizeEq 兜底（长度不对就补/夹），
                      这里**不做**校验：那一层的真源在 audio-graph.js。 */
      eqPreset: 'flat',
      eqGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      eqCustom: [],
      /* —— 桌宠 Agent（v2.3.9）——
         ⚠️ apiKey 存这里（localStorage）这件事是**刻意的取舍**，不是疏忽：
           本项目的设置全在 localStorage，主进程读不到（见 electron-main.js
           里那句「配置是渲染进程推过来的」）。要把 key 挪到主进程，
           就得再加一套「读-改-写」的同步通路，为一个功能引入那种复杂度不划算。
           代价说清楚：同源的任何脚本都能读到它 —— 而这个页面只有自己，
           没有第三方脚本、没有 iframe、没有用户内容被当 HTML 插入
           （LLM 的回复走 textContent，不走 innerHTML，见 js/app.js）。
           → 真要收紧，把 llm-agent.js 的接口改成主进程存盘即可，
             调用方（js/agent.js）一个字都不用动。
         persona 空字符串 = 用 js/agent.js 里的 DEFAULT_PERSONA。
         baseUrl / model 留空 = 用主进程给的默认值（llm-agent.js）。 */
      agentKey: '',
      agentModel: '',
      agentBaseUrl: '',
      agentPersona: '',
      /* —— 迷你窗方块显示什么（v2.5.6）——
         ''  = 跟随主题（主题包里的 miniArt；老主题没这个字段就是「自定义图」）
         'custom' = 强制用主题里配的「迷你窗方块」图
         'cover'  = 强制用当前播放这首歌的专辑封面
         ★ 为什么是**全局设置**而不只是主题里的一个字段：
           主题里的那个字段要「导出的包」才带得走（theme.miniArt），
           而用户要的是「我现在就想让小窗显示封面」——
           那个开关以前只藏在主题工坊里（还要切到「迷你窗」那套才出现），
           改完不落到正在跑的小窗上 ⇒ 用户点完什么都没变
           （用户 2026-10-27 报：「改迷你窗为专辑封面图显示时路不通，
             还是默认图片」）。
           → 放成全局设置：设置页里直接能改、改完立刻生效、重开还在。 */
      miniArt: ''
    };
  }

  /* ══════════════ 持久化 ══════════════ */

  load() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
        const d = JSON.parse(raw);
        this.folders = Array.isArray(d.folders) ? d.folders : [];
        /* 上一次扫描用的解析器版本。对不上就让 scan() 全量重解析 ——
           否则升级后文件没变 → 走增量复用 → 用户看到的还是旧名字 / 旧乱码。 */
        this.parseVersion = Number(d.parseVersion) || 0;
        if (Array.isArray(d.tracks)) {
          for (const t of d.tracks) {
            const id = t.id || trackId(t);
            t.id = id;
            this.tracks.set(id, t);
          }
        }
      }
    } catch (e) { console.warn('[library] 曲库读取失败', e); }

    try {
      const raw = localStorage.getItem(LS_PLAYLISTS);
      if (raw) {
        const d = JSON.parse(raw);
        if (d && Array.isArray(d.lists)) {
          // v2：存的是 path key，这里先原样留着，等曲库就绪后再映射成运行时 id
          this.playlists = d.lists
            .filter((p) => p && p.id && Array.isArray(p.keys))
            .map((p) => ({
              id: p.id, name: p.name, created: p.created,
              builtin: !!p.builtin, keepOrder: p.keepOrder === true,
              trackIds: [], _pendingKeys: p.keys,
              ...(!p.builtin && p.rules && typeof p.rules === 'object'
                ? { rules: normalizePlaylistRules(p.rules) } : {})
            }));
        } else if (Array.isArray(d)) {
          // v1（旧版）：存的就是运行时 id。能映射多少算多少，
          // 映射不到的留给 remapPlaylistKeys() 用路径兜底。
          this.playlists = d.filter((p) => p && p.id && Array.isArray(p.trackIds))
            .map((p) => Object.assign({}, p, { _pendingKeys: null }));
        }
      }
    } catch (e) { console.warn('[library] 播放列表读取失败', e); }

    try {
      const raw = localStorage.getItem(LS_STATS);
      if (raw) this.stats = JSON.parse(raw) || {};
    } catch (_) { this.stats = {}; }

    try {
      const raw = localStorage.getItem(LS_COVERS);
      if (raw) this.covers = JSON.parse(raw) || {};
    } catch (_) { this.covers = {}; }

    try {
      const raw = localStorage.getItem(LS_SETTINGS);
      if (raw) {
        const saved = JSON.parse(raw) || {};
        this.settings = Object.assign(this.defaultSettings(), saved);
        /* 迁移：startupMode 的前身是布尔 rememberQueue。
           老存档里只有那个键，用户当时关掉它（false）表达的就是
           「启动时别给我续播」→ 换算成 'empty'。
           在 load() 里做，和曲库其它迁移待在一起 —— 让每个读取方
           都只认识 startupMode 一个键，检查点只有一处。 */
        if (saved.startupMode == null && typeof saved.rememberQueue === 'boolean'
            && saved.rememberQueue === false) {
          this.settings.startupMode = 'empty';
        }
        if (this.settings.startupMode !== 'empty') this.settings.startupMode = 'resume';
      }
    } catch (_) { /* 用默认 */ }

    /* 曲库和播放列表都读完了，立刻把「路径 key」还原成运行时 id。
       放在 load() 内部而不是让调用方记得调 —— 否则忘记调一次，
       歌单就会显示成空的，看起来像数据丢了。 */
    this.applyAllOverrides();
    this.remapPlaylistKeys();

    if (migratePetPersona(this.settings)) this.saveSettings();

    return this;
  }

  // Upgrade old libraries in the background, once per file version. No visible tags.
  async refreshMusicTags(bridge = window.anp) {
    if (this._tagRefresh || !bridge?.readSlice) return;
    this._tagRefresh = true;
    let changed = 0;
    try {
      for (const track of this.all()) {
        if (hasCurrentMusicTags(track)) continue;
        try {
          const meta = await parseFile(bridge, track.path, track.size);
          if (this.get(track.id) !== track) continue; // A scan may replace this record.
          if (!track.language) track.language = meta.language || '';
          if (!track.genre) track.genre = meta.genre || '';
          stampMusicTags(track);
          if (++changed % 40 === 0) this.save();
        } catch (_) { /* Leave unreadable files for a later scan. */ }
        await new Promise(resolve => setTimeout(resolve, 12));
      }
    } finally {
      if (changed) this.save();
      this._tagRefresh = false;
    }
  }

  save() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        folders: this.folders,
        parseVersion: this.parseVersion || PARSE_VERSION,
        tracks: Array.from(this.tracks.values())
      }));
    } catch (e) {
      console.warn('[library] 曲库保存失败（可能超出配额）', e);
      this.dispatchEvent(new CustomEvent('quota'));
    }
  }

  savePlaylists() {
    try {
      // 存磁盘时把运行时 id 换成「只由路径决定」的 trackKey。
      // 运行时内存里仍然用 trackId（含 mtime），但落盘必须是稳定的，
      // 否则扫描一次就全丢。keys 用于反查，见 load()。
      const stale = this._staleIdPath || null;
      const payload = {
        v: 2,
        lists: this.playlists.map((p) => ({
          id: p.id,
          name: p.name,
          created: p.created,
          builtin: !!p.builtin,
          ...(p.keepOrder ? { keepOrder: true } : {}),
          ...(p.rules ? { rules: p.rules } : {}),
          keys: p.trackIds.map((id) => {
            const t = this.tracks.get(id);
            if (t) return trackKey(t);
            // id 已经失效但路径还认得（mtime 刚变过）——照样存下来，
            // 不能因为这一步丢掉用户的歌单。
            return stale ? (stale.get(id) || null) : null;
          }).filter(Boolean)
        }))
      };
      localStorage.setItem(LS_PLAYLISTS, JSON.stringify(payload));
      return true;
    } catch (e) {
      console.warn('[library] 播放列表保存失败', e);
      return false;
    }
  }

  /**
   * 把播放列表里「只由路径决定」的 key 映射回当前的运行时 trackId。
   *
   * 每次 load() 和 scan() 之后都要调一次：
   *   · load 后 —— 曲库就绪了才能反查
   *   · scan 后 —— mtime 变了会产生新 id，必须重新绑
   *
   * @returns {number} 实际发生变化的播放列表数量
   */
  remapPlaylistKeys() {
    // path -> 运行时 id
    const byKey = new Map();
    for (const [id, t] of this.tracks) byKey.set(trackKey(t), id);

    let changed = 0;
    for (const p of this.playlists) {
      if (p.rules) { delete p._pendingKeys; continue; }
      const next = [];
      const seen = new Set();

      // ① 优先用 pendingKeys（刚从磁盘读出来时走这条）
      const pending = Array.isArray(p._pendingKeys) ? p._pendingKeys : null;
      if (pending) {
        for (const k of pending) {
          const id = byKey.get(k);
          if (id && !seen.has(id)) { seen.add(id); next.push(id); }
        }
      }

      // ② 再用现有 trackIds。分两种：
      //    · id 仍然有效 → 直接留
      //    · id 已失效   → 说明 mtime 变了导致 id 换了。
      //      曲目本身记录里有 path，兜底按路径找回来。
      for (const id of (p.trackIds || [])) {
        if (this.tracks.has(id)) {
          if (!seen.has(id)) { seen.add(id); next.push(id); }
        } else {
          const stale = this._staleIdPath && this._staleIdPath.get(id);
          const byPath = stale ? byKey.get(stale) : null;
          if (byPath && !seen.has(byPath)) { seen.add(byPath); next.push(byPath); }
        }
      }

      delete p._pendingKeys;
      const before = (p.trackIds || []).join(',');
      if (before !== next.join(',')) changed++;
      p.trackIds = next;
    }
    if (changed) this.savePlaylists();
    return changed;
  }

  saveStats() { try { localStorage.setItem(LS_STATS, JSON.stringify(this.stats)); } catch (_) {} }

  saveSettings() { try { localStorage.setItem(LS_SETTINGS, JSON.stringify(this.settings)); } catch (_) {} }

  /* ══════════════ 逐首歌的封面 ══════════════
     原来是主题里的一个「封面底板」槽位 —— 但那是全库同一张，
     用户真正想要的是「这首歌换成这张图」。移到每首歌身上：
     存在单独的 key 里，删掉这首歌时跟着清掉。 */

  saveCovers() {
    try {
      localStorage.setItem(LS_COVERS, JSON.stringify(this.covers));
      return true;
    } catch (e) {
      console.warn('[library] 封面保存失败（可能超出配额）', e);
      this.dispatchEvent(new CustomEvent('quota'));
      return false;
    }
  }

  /**
   * 这首歌自己换过的封面（没换过返回 ''）。
   *
   * 记账用的是 **trackKey（文件路径）**，不是运行时 id ——
   * id 里含 mtime，文件时间戳一变 id 就换一个，封面会整个认错人
   * （这就是「重开应用封面掉了」的其中一半原因）。
   * 存的也是**磁盘路径**而不是 base64：后者几张就把 localStorage 撑爆，
   * 写失败时静默回滚，用户以为存了其实没存（另一半原因）。
   */
  coverOf(id) {
    if (!id) return '';
    const k = this._coverKey(id);
    // 先按路径找（现在的写法），再按 id 找（老数据，值是 data URL）
    return (k && this.covers[k]) || this.covers[id] || '';
  }

  /** 把「运行时 id」翻成记账用的路径键；查不到曲目就返回 '' */
  _coverKey(id) {
    const t = this.tracks && this.tracks.get ? this.tracks.get(id) : null;
    return t ? trackKey(t) : '';
  }

  /**
   * 注入「除了内嵌 / 自定义之外，这首歌还有没有图」的判据。
   *
   * 由 app.js 在启动读完补全账本之后调用（见 boot()）：那边才知道
   * 「联网补回来的封面存在哪个路径」。不注入就是老行为（只认内嵌 + 自定义），
   * 所以测试里不注入也不会炸。
   */
  setArtResolver(fn) {
    this._artExtra = (typeof fn === 'function') ? fn : null;
  }

  /**
   * 这首歌有没有「现在就能画出来」的图 —— 内嵌 / 用户自定义 / 联网补回来的。
   *
   * 专辑卡片和艺人头像靠它挑一个「有图的代表曲目」。以前只判前两项，
   * 于是封面靠补全得来的专辑，重开应用后卡片全变回字母占位块 ——
   * 图就在本地 cache 目录里躺着，界面却当它不存在，用户看到的就是
   * 「每次都要重新联网搜一遍」（**这就是那句抱怨的真因**）。
   */
  _hasArt(t) {
    if (!t) return false;
    if (t.hasCover) return true;
    if (this.coverOf(t.id)) return true;
    return this._artExtra ? !!this._artExtra(t) : false;
  }

  /**
   * 记下自定义封面。
   * @param {string} id 运行时 id
   * @param {string} urlOrPath 磁盘路径（推荐）或 data URL（老数据迁移用）
   */
  setCover(id, urlOrPath) {
    if (!id || !urlOrPath) return false;
    const k = this._coverKey(id) || id;
    const old = this.covers[id];
    if (old && old !== urlOrPath) delete this.covers[id];   // 老键（按 id）不再用
    this.covers[k] = urlOrPath;
    if (!this.saveCovers()) { delete this.covers[k]; return false; }
    this.dispatchEvent(new CustomEvent('trackcover', { detail: { id, url: urlOrPath } }));
    return true;
  }

  /** 撤掉自定义封面，回到内嵌封面 / 占位符号 */
  removeCover(id) {
    const k = this._coverKey(id) || id;
    if (!this.covers[k] && !this.covers[id]) return true;
    delete this.covers[k];
    delete this.covers[id];
    this.saveCovers();
    this.dispatchEvent(new CustomEvent('trackcover', { detail: { id, url: '' } }));
    return true;
  }

  /** 自定义封面的体积（字符数），界面上给用户看个明白。
   *  存的是路径时返回 0 —— 图已经在磁盘上了，不占 localStorage 的额度。 */
  coverChars(id) {
    const v = this.coverOf(id) || '';
    return v.indexOf('data:') === 0 ? v.length : 0;
  }

  /* ══════════════ 逐首歌改过的信息（标题 / 艺人 / …） ══════════════
     在「编辑歌曲信息」里改过的字段存在 track._ov 里（只存改动过的），
     track._src 记着改之前从文件里读出来的原值，用来「恢复原始信息」。
     为什么不能直接改 track.title：
       scan() 会按文件标签重建 core，一扫描手改的东西就全没了。
       所以字段值照旧由标签填充，只在读出来之后再套一层 _ov；
       扫描时也按路径把 _ov 带回新 id 上（mtime 一变 id 就变）。 */

  applyOverride(t) {
    if (!t || !t._ov) return t;
    for (const k of OV_FIELDS) if (t._ov[k] !== undefined) t[k] = t._ov[k];
    return t;
  }

  applyAllOverrides() {
    for (const t of this.tracks.values()) this.applyOverride(t);
  }

  /** 这首歌有没有被手改过 */
  hasOverride(id) {
    const t = this.get(id);
    return !!(t && t._ov && Object.keys(t._ov).length);
  }

  /**
   * 写入/更新手改信息。patch 里给空字符串的字段 = 恢复该字段的原值。
   * @param {string} id
   * @param {{title?:string,artist?:string,album?:string,albumArtist?:string,genre?:string,year?:string}} patch
   */
  setTrackInfo(id, patch) {
    const t = this.get(id);
    if (!t) return false;

    // 第一次改之前，先把文件里的原值留一份底
    if (!t._src) {
      t._src = {};
      for (const k of OV_FIELDS) t._src[k] = t[k] == null ? '' : t[k];
    }

    const ov = {};
    for (const k of OV_FIELDS) {
      const v = patch[k] == null ? '' : String(patch[k]).trim();
      // 留空 = 这个字段不覆盖了，回落到原值
      if (v) ov[k] = v;
      else t[k] = t._src[k];
    }
    t._ov = ov;
    this.applyOverride(t);

    // 一个字段都没覆盖 → 把痕迹清干净，别在 JSON 里留下空壳
    if (!Object.keys(ov).length) { delete t._ov; delete t._src; }

    this.save();
    this.dispatchEvent(new CustomEvent('trackinfo', { detail: { id } }));
    return true;
  }

  /** 撤销全部手改，回到文件标签里的值 */
  clearTrackInfo(id) {
    const t = this.get(id);
    if (!t || !t._src) return false;
    for (const k of OV_FIELDS) t[k] = t._src[k];
    delete t._ov; delete t._src;
    this.save();
    this.dispatchEvent(new CustomEvent('trackinfo', { detail: { id } }));
    return true;
  }

  /* ══════════════ 目录 ══════════════ */

  addFolder(dir) {
    if (!dir) return false;
    const norm = dir.replace(/[\\/]+$/, '');
    if (this.folders.some((f) => f.toLowerCase() === norm.toLowerCase())) return false;
    this.folders.push(norm);
    this.save();
    this.dispatchEvent(new CustomEvent('folders'));
    return true;
  }

  removeFolder(dir) {
    const before = this.folders.length;
    this.folders = this.folders.filter((f) => f !== dir);
    if (this.folders.length === before) return false;
    // 顺带清掉只属于该目录的曲目
    const pref = dir.toLowerCase();
    for (const [id, t] of Array.from(this.tracks)) {
      if ((t.path || '').toLowerCase().startsWith(pref)) this.tracks.delete(id);
    }
    this.save();
    this.dispatchEvent(new CustomEvent('folders'));
    return true;
  }

  /* ══════════════ 扫描 ══════════════ */

  /**
   * 扫描所有已添加目录。
   * @param {(p:{phase:string,done:number,total:number,file?:string})=>void} onProgress
   * @returns {Promise<{added:number,updated:number,removed:number,failed:number}>}
   */
  async scan(onProgress = () => {}) {
    if (!window.anp || !window.anp.listFiles) return { added: 0, updated: 0, removed: 0, failed: 0 };
    const t0 = performance.now();

    /** @type {{rel:string,size:number,mtime:number}[]} */
    let files = [];
    const errors = [];
    for (const dir of this.folders) {
      onProgress({ phase: 'walk', done: 0, total: 0, file: dir });
      try {
        const res = await window.anp.listFiles(dir);
        if (!res || !res.ok) { errors.push({ dir, err: res && res.err }); continue; }
        for (const f of res.files) files.push({ dir, rel: f.rel, size: f.size, mtime: f.mtime });
        for (const s of (res.skipped || [])) errors.push({ dir, err: s });
      } catch (e) { errors.push({ dir, err: String(e && e.message || e) }); }
    }

    onProgress({ phase: 'parse', done: 0, total: files.length, file: '' });

    /** 旧曲目按 path 建索引，便于统计保持 */
    const oldByPath = new Map();
    for (const [id, t] of this.tracks) oldByPath.set(trackKey(t), { id, t, path: t.path });

    const next = new Map();
    let added = 0, updated = 0, failed = 0, reused = 0;
    const coverWanted = [];
    /* 「标签用不了，改用文件名」的记录。和 errors 分开：
       这不是失败，是兜底，用户需要能看见是哪几首、为什么。 */
    const notes = [];
    let byFilename = 0;
    let garbledLyrics = 0;

    let done = 0;
    const bump = async (file) => {
      done++;
      if (done % 24 === 0 || done === files.length) {
        onProgress({ phase: 'parse', done, total: files.length, file });
        // 让出主线程，保持 UI 可响应
        await new Promise((r) => setTimeout(r, 0));
      }
    };

    /* ---------- 增量：size + mtime 都没变就直接复用上次的解析结果 ----------
       500 首歌里改了 3 首，就只解析那 3 首。

       但**解析器升级时必须整体作废**：标签解析规则、编码嗅探、兜底策略
       改了之后，文件本身一个字节没变，旧结果却已经是错的。不认版本号的话
       用户升级完发现「名字还是错的、歌词还是乱码」，会以为没修好。
       所以把 PARSE_VERSION 一起存下来，对不上就全量重解析一次。 */
    const stale = [];
    const cacheOk = this.parseVersion === PARSE_VERSION;
    for (const f of files) {
      const full = f.dir + (f.dir.endsWith('\\') ? '' : '\\') + f.rel;
      const prev = oldByPath.get(trackKey({ path: full }));
      const p = prev && prev.t;
      if (cacheOk && p && p.size === f.size && p.mtime === f.mtime && p.title !== undefined && !p._err) {
        next.set(prev.id, { ...p, dir: f.dir, rel: f.rel });
        if (p.hasCover) coverWanted.push(p);
        reused++;
        await bump(f.rel.split(/[\\/]/).pop());
      } else {
        stale.push({ f, full, prev });
      }
    }

    /* ---------- 解析：并发 4 条流水线 ----------
       解析一首歌要读两三次盘、跑一次 IPC，串行做 500 首要等到天荒地老。
       并发 4 在机械盘和 SSD 上都不会把 IO 打满，又能快 3 倍左右。 */
    const CONCURRENCY = 4;
    let cursor = 0;

    const worker = async () => {
      while (true) {
        const i = cursor++;
        if (i >= stale.length) return;
        const { f, full, prev } = stale[i];
        try {
          const meta = await parseFile(window.anp, full, f.size);
          const id = trackId({ path: full, size: f.size, mtime: f.mtime });
          const rawName = meta.fileName || f.rel.split(/[\\/]/).pop() || '';

          /* 标签「有值」不等于「能用」。库里最常见的是下载器把
             title/artist/album 全写成 "kuwo"，或者编码解错留下一串生僻字。
             这类值一律当成「处理失败」→ 回退到**原文件名**（用户要的就是这个）。
             注意这里刻意不拆「艺人 - 标题」：真实曲库里两种顺序并存，
             猜错就是把歌名和艺人调个个儿，还不如整条原名摆上去。 */
          const reasons = [];
          const fallbackTitle = titleFromFileName(rawName);
          /* quiet：专辑/年份这类字段「没有」太常见了，不该记进
             「按文件名显示」的理由里（那句话是解释标题为什么长这样）。
             但**乱码**一样要丢 —— 显示一串 HITArzrzf 比空着更糟。 */
          const pick = (raw, fallback, what, quiet) => {
            const v = String(raw == null ? '' : raw).trim();
            if (!tagValueUnusable(v)) return v;
            if (!quiet && v && reasons.length < 4) reasons.push(`${what}标签「${v.slice(0, 20)}」不可用`);
            else if (!quiet && !v && reasons.length < 4) reasons.push(`${what}标签缺失`);
            return fallback;
          };
          const title = pick(meta.title, fallbackTitle, '标题');
          const artist = pick(meta.artist, '', '艺人');
          const album = pick(meta.album, '', '专辑', true);
          const albumArtist = pick(meta.albumArtist, '', '专辑艺人', true);
          const genre = pick(meta.genre, '', '流派', true);
          const year = pick(meta.year, '', '年份', true);
          /* 「用了文件名」只看标题和艺人 —— 专辑没有标签太常见了，
             不该因此说这首歌是「按文件名显示」。 */
          const usedFilename = tagValueUnusable(meta.title) || tagValueUnusable(meta.artist);
          /* 歌词同理：解出来是乱码的话，显示乱码比「没找到」更糟 ——
             列表/歌词栏会看着像程序坏了。丢掉它，让「自动补歌词」去救。 */
          let lyrics = String(meta.lyrics || '');
          if (lyrics && CS && CS.looksGarbled(lyrics)) {
            garbledLyrics++;
            if (notes.length < 40) notes.push(`歌词读不出来（编码无法识别）: ${f.rel}`);
            lyrics = '';
          }
          if (usedFilename) {
            byFilename++;
            if (notes.length < 40) notes.push(`按文件名显示: ${f.rel} —— ${reasons.join('；') || '标签缺失'}`);
          }

          const core = {
            id,
            path: full,
            dir: f.dir,
            rel: f.rel,
            size: f.size,
            mtime: f.mtime,
            fileName: meta.fileName || '',
            ext: meta.ext || '',
            title,
            artist,
            album,
            albumArtist,
            genre,
            language: meta.language || '',
            year,
            trackNo: meta.trackNo || 0,
            discNo: meta.discNo || 0,
            duration: meta.duration || 0,
            bitrate: meta.bitrate || 0,
            sampleRate: meta.sampleRate || 0,
            channels: meta.channels || 0,
            codec: meta.codec || '',
            lossless: !!meta.lossless,
            hasCover: !!meta.hasCover,
            coverExt: meta.coverExt || '',
            // 注意字段名：tags.js 产出的是 coverAbsOffset（文件内绝对偏移），
            // 读封面时必须用这个值，写错会导致读出来一堆乱码。
            coverOffset: meta.coverAbsOffset || 0,
            coverSize: meta.coverSize || 0,
            lyrics,
            /* 标题/艺人是从文件名来的（标签缺失或不可用）。
               UI 可以据此标一个「文件名」，也让用户知道为什么名字是这样。 */
            fromFilename: usedFilename,
            addedAt: prev ? prev.t.addedAt : Date.now()
          };

          if (!prev) added++;
          else updated++;

          if (core.hasCover) coverWanted.push(core);
          next.set(id, stampMusicTags(core));
        } catch (e) {
          failed++;
          if (errors.length < 40) errors.push({ dir: f.dir, err: '解析失败: ' + f.rel + ' :: ' + (e && e.message || e) });
        }
        await bump(f.rel.split(/[\\/]/).pop());
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, stale.length || 1) }, worker));

    /* 手改过的标题/艺人等（_ov）按路径带回新曲目。
       重新解析后 core 是全新的对象，_ov 不会自己跟过来；
       而 mtime 变了 id 也变，光靠「上一个 id」找不回来，所以一律走路径。 */
    for (const [id, t] of next) {
      if (t._ov) continue;
      const prev = oldByPath.get(trackKey(t));
      if (prev && prev.t && prev.t._ov) { t._ov = prev.t._ov; t._src = prev.t._src; }
    }

    /** 统计迁移：trackId 含 mtime，文件被重拷/同步后 id 会变，
        若直接用新 id 去查旧 stats，播放次数会全部归零。
        所以按「路径」把旧统计搬到新 id 上。 */
    this._migrateStats(oldByPath, next);

    const removed = this.tracks.size - (next.size - added);

    /* 备份「旧 id → 路径」。mtime 变化会让 id 换新，
       而歌单里存的还是旧 id；remapPlaylistKeys() 靠这张表把
       它们按路径捞回来，否则歌单会被当成「文件已删除」清掉。 */
    this._staleIdPath = new Map();
    for (const [id, t] of this.tracks) {
      if (!next.has(id)) this._staleIdPath.set(id, trackKey(t));
    }

    this.tracks = next;
    // 这一轮是用当前解析器算出来的，记下来供下次增量判断
    this.parseVersion = PARSE_VERSION;
    // 标签是刚解析出来的原值，把手改的那层覆盖重新套上去
    this.applyAllOverrides();

    /** 重建播放列表的 id 绑定。
        注意：曲目被重新拷贝 / 云盘同步 / 时间戳漂移都会让 mtime 改变，
        而 trackId 含 mtime —— 直接拿新 id 集合去 filter 会把歌单清空。
        所以这里走 remapPlaylistKeys()：按「路径」重新绑定，
        只有文件真的不在了才会从歌单里消失。 */
    this.remapPlaylistKeys();

    this.save();
    this.saveStats();

    this.lastErrors = errors.slice(0, 40);
    this.lastNotes = notes.slice(0, 40);

    const ms = Math.round(performance.now() - t0);
    onProgress({ phase: 'done', done: files.length, total: files.length, file: '', ms });

    const detail = {
      added, updated, removed: Math.max(0, removed), failed, reused,
      total: next.size, ms, errors, coverWanted,
      notes, byFilename, garbledLyrics,
      /* 解析规则升级导致的全量重读。UI 要说明白，否则「扫描完成」但
         处理了几百首会让人以为卡住了。 */
      reparsed: !cacheOk,
    };
    this.dispatchEvent(new CustomEvent('scan', { detail }));
    return detail;
  }

  /** 单个目录的文件数（设置页展示用） */
  countIn(dir) {
    const pref = dir.toLowerCase();
    let n = 0;
    for (const t of this.tracks.values()) if ((t.path || '').toLowerCase().startsWith(pref)) n++;
    return n;
  }

  /**
   * 把旧统计按路径搬到新曲目 id 上。
   * @param {Map<string,{id:string,t:object}>} oldByPath scan 开始时建的 path → 旧曲目 索引
   * @param {Map<string,object>} next 扫描后的新曲目表
   */
  _migrateStats(oldByPath, next) {
    // 先建「路径 → 新 id」索引，避免下面 O(n²) 扫
    const newIdByPath = new Map();
    for (const [newId, nt] of next) newIdByPath.set(trackKey(nt), newId);

    const moved = {};
    for (const [pathKey, entry] of oldByPath) {
      const oldStat = this.stats[entry.id];
      if (!oldStat) continue;
      // 路径没变 → 取它在新曲目表里的 id（id 相同就是原样，id 变了就是搬过去）
      const newId = newIdByPath.get(pathKey);
      if (newId) moved[newId] = oldStat;
    }
    // 路径索引覆盖不到的（极少见）—— 只保留 id 仍然有效的，别把统计凭空丢了
    for (const id of next.keys()) {
      if (moved[id] === undefined && this.stats[id]) moved[id] = this.stats[id];
    }
    this.stats = moved;
  }

  /* ══════════════ 封面 objectURL ══════════════ */

  async coverUrl(track) {
    if (!track || !track.hasCover) return '';
    const key = track.id;
    if (this._coverUrls.get(key)) return this._coverUrls.get(key);
    if (this._coverLoads.has(key)) return this._coverLoads.get(key);
    const request = this._readCover(track);
    this._coverLoads.set(key, request);
    try { return await request; }
    finally { if (this._coverLoads.get(key) === request) this._coverLoads.delete(key); }
  }

  async _readCover(track) {
    const key = track.id;
    try {
      const buf = await window.anp.readCover(track.path, track.coverOffset, track.coverSize);
      if (!buf || !buf.byteLength) return '';
      const mime = IMG_EXT[(track.coverExt || '').toLowerCase()] || 'image/jpeg';
      const url = URL.createObjectURL(new Blob([buf], { type: mime }));
      this._coverUrls.set(key, url);
      this._trimCovers();
      this.dispatchEvent(new CustomEvent('cover', { detail: { id: key, url } }));
      return url;
    } catch (e) {
      console.warn('[library] 封面读取失败', track.path, e);
      return '';
    }
  }

  /**
   * 封面缓存封顶。
   * objectURL 一旦建出来就占着内存，不撤掉的话曲库越大吃得越多，
   * 最后就是把渲染进程拖崩 —— 这是「放着放着就崩」的主因之一。
   * 超过上限就把最早的先撤（Map 的插入顺序就是时间顺序）。
   */
  _trimCovers() {
    const MAX = 120;
    if (this._coverUrls.size <= MAX) return;
    for (const [k, u] of this._coverUrls) {
      if (this._coverUrls.size <= MAX) break;
      if (u && String(u).startsWith('blob:')) URL.revokeObjectURL(u);
      this._coverUrls.delete(k);
    }
  }

  /* ══════════════ 查询 ══════════════ */

  get(id) { return this.tracks.get(id) || null; }

  all() { return Array.from(this.tracks.values()); }

  get size() { return this.tracks.size; }

  /** 归一化后的键，用于聚类（专辑 / 艺人 / 流派） */
  static normKey(s) {
    return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  displayArtist(t) {
    return t.artist || t.albumArtist || '未知艺人';
  }
  displayAlbum(t) {
    return t.album || '未知专辑';
  }

  /* ── 专辑 / 艺人在各自视图里的 key ──
     播放条上点艺人、点专辑要跳到对应的详情页，跳转用的 key 必须和
     albums() / artists() 里算出来的一模一样，否则点进去是空列表。
     所以算法只写在这两个方法里，视图和跳转都走它们。 */
  albumKeyOf(t) {
    return Library.normKey(this.displayAlbum(t)) + '||' +
      Library.normKey(t.albumArtist || this.displayArtist(t));
  }

  artistKeyOf(name) {
    return Library.normKey(name);
  }

  albums() {
    const m = new Map();
    for (const t of this.tracks.values()) {
      const album = this.displayAlbum(t);
      const artist = this.displayArtist(t);
      const k = this.albumKeyOf(t);
      let a = m.get(k);
      if (!a) {
        a = { key: k, name: album, artist: t.albumArtist || artist, year: t.year,
          cover: '', tracks: [], duration: 0 };
        m.set(k, a);
      }
      a.tracks.push(t);
      a.duration += t.duration || 0;
      if (!a.cover && this._hasArt(t)) a.cover = t.id;
      if (!a.year && t.year) a.year = t.year;
    }
    for (const a of m.values()) a.tracks.sort(compareAlbumTracks);
    return sortWithUnknownLast(Array.from(m.values()), a=>isUnknownAlbum(a.name) || isUnknownArtist(a.artist), (x,y)=>x.name.localeCompare(y.name,'zh-Hans-CN'));
  }

  albumTracks(key) {
    const tracks = [];
    for (const track of this.tracks.values()) {
      if (this.albumKeyOf(track) === key) tracks.push(track);
    }
    return tracks.sort(compareAlbumTracks);
  }

  artists() {
    const m = new Map();
    for (const t of this.tracks.values()) {
      for (const name of splitArtists(this.displayArtist(t))) {
        const k = this.artistKeyOf(name);
        if (!m.has(k)) m.set(k, { key: k, name, tracks: [], albumKeys: new Set() });
        const a = m.get(k);
        a.tracks.push(t);
        a.albumKeys.add(Library.normKey(this.displayAlbum(t)));
        /* v2.3.0：**不再**把「这个歌手第一首歌的封面」当艺人头像。
           那张图是**专辑封面** —— 方形的、还可能是合辑或另一张碟的图，
           挂在圆形头像位上既不对版也不对内容。
           现在头像走 metadata-net 的艺人查询（按名字），
           由渲染进程 artAvatarOf() 异步取，取不到就退回字母块。 */
      }
    }
    const out = Array.from(m.values())
      .filter((a) => a.name)
      .map((a) => ({ key: a.key, name: a.name, tracks: a.tracks, albumCount: a.albumKeys.size }));
    return sortWithUnknownLast(out, a=>isUnknownArtist(a.name), (x,y)=>x.name.localeCompare(y.name,'zh-Hans-CN'));
  }

  genres() {
    const m = new Map();
    for (const t of this.tracks.values()) {
      const g = splitFirst(t.genre);
      if (!g) continue;
      const k = Library.normKey(g);
      if (!m.has(k)) m.set(k, { key: k, name: g, tracks: [] });
      m.get(k).tracks.push(t);
    }
    return Array.from(m.values()).sort((x, y) => x.name.localeCompare(y.name, 'zh-Hans-CN'));
  }

  /** 曲目所在的顶层目录名 */
  folderRoots() {
    const m = new Map();
    for (const f of this.folders) {
      m.set(f, { path: f, name: f.split(/[\\/]/).filter(Boolean).pop() || f, tracks: [] });
    }
    for (const t of this.tracks.values()) {
      const key = this.folders.find((f) => t.path.toLowerCase().startsWith(f.toLowerCase()));
      if (key && m.has(key)) m.get(key).tracks.push(t);
    }
    return Array.from(m.values());
  }

  /** 曲目所属的二级子目录（相对根目录） */
  subfolders() {
    const m = new Map();
    const roots = folderPrefixes(this.folders);
    for (const t of this.tracks.values()) {
      const location = trackSubfolder(t.path, roots);
      if (!location) continue;
      const { key, root, sub } = location;
      let group = m.get(key);
      if (!group) {
        const name = sub || root.split(/[\\/]/).filter(Boolean).pop() || root;
        group = { key, name, isRoot: !sub, root, sub, tracks: [] };
        m.set(key, group);
      }
      group.tracks.push(t);
    }
    return Array.from(m.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }

  navigationCounts() {
    const albums = new Set(), artistFields = new Set(), folders = new Set();
    const roots = folderPrefixes(this.folders);
    for (const t of this.tracks.values()) {
      albums.add(this.albumKeyOf(t));
      artistFields.add(this.displayArtist(t));
      const location = trackSubfolder(t.path, roots);
      if (location) folders.add(location.key);
    }
    const artists = new Set();
    for (const field of artistFields) {
      for (const name of splitArtists(field)) artists.add(this.artistKeyOf(name));
    }
    return { all: this.size, albums: albums.size, artists: artists.size, folders: folders.size, liked: this.liked().length };
  }

  liked() {
    const arr = this.getPlaylistByName('我喜欢的')?.trackIds || [];
    return arr.map((id) => this.tracks.get(id)).filter(Boolean);
  }

  recent(limit = 100) {
    return this.all()
      .filter((t) => this.stats[t.id] && this.stats[t.id].lastPlayed)
      .sort((a, b) => (this.stats[b.id].lastPlayed || 0) - (this.stats[a.id].lastPlayed || 0))
      .slice(0, limit);
  }

  mostPlayed(limit = 100) {
    const byPlays = (a, b) => (this.stats[b.id].plays || 0) - (this.stats[a.id].plays || 0)
      || (a.title || '').localeCompare(b.title || '', 'zh-Hans-CN');
    const played = this.all().filter((t) => this.stats[t.id] && this.stats[t.id].plays > 0);
    const known = [], unknown = [];
    for (const t of played) (isUnknownArtist(this.displayArtist(t)) ? unknown : known).push(t);
    /* 次数上限只裁已经认出歌手的歌。未知艺人仍留在榜上，但固定排在后面，
       避免这批数量多、试听次数也高的条目把真正的排行顶到前面。 */
    return known.sort(byPlays).slice(0, limit).concat(unknown.sort(byPlays));
  }

  recentlyAdded(limit = 60) {
    return this.all()
      .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
      .slice(0, limit);
  }

  /* ══════════════ 播放统计 ══════════════ */

  bumpPlay(id) {
    if (!id || !this.tracks.has(id)) return;
    const s = this.stats[id] || { plays: 0, lastPlayed: 0, added: Date.now() };
    s.plays = (s.plays || 0) + 1;
    s.lastPlayed = Date.now();
    this.stats[id] = s;
    this.scheduleSaveStats();
  }

  /**
   * 播放计数攒一攒再落盘。
   * 每切一首歌就把整张统计表序列化写进 localStorage，曲库一大就是几百 KB
   * 的同步写 —— 连着放就是在给主线程上刑。攒 1.2 秒写一次，
   * 关窗前由 app.js 的 pagehide 兜底 flush，不会丢。
   */
  scheduleSaveStats() {
    if (this._statsTimer) clearTimeout(this._statsTimer);
    this._statsTimer = setTimeout(() => {
      this._statsTimer = null;
      this.saveStats();
    }, 1200);
  }

  flushStats() {
    if (!this._statsTimer) return;
    clearTimeout(this._statsTimer);
    this._statsTimer = null;
    this.saveStats();
  }

  playCount(id) { return (this.stats[id] && this.stats[id].plays) || 0; }

  /** 最后一次播放的时间戳（没播过返回 0） */
  lastPlayedAt(id) { return (this.stats[id] && this.stats[id].lastPlayed) || 0; }

  /* ══════════════ 播放列表 ══════════════ */

  getPlaylistByName(name) { return this.playlists.find((p) => p.name === name) || null; }

  ensureLiked() {
    let p = this.getPlaylistByName('我喜欢的');
    if (!p) {
      p = { id: 'pl-liked', name: '我喜欢的', trackIds: [], created: Date.now(), builtin: true };
      this.playlists.unshift(p);
      this.savePlaylists();
      this.dispatchEvent(new CustomEvent('playlists'));
    }
    return p;
  }

  isLiked(id) {
    const p = this.getPlaylistByName('我喜欢的');
    return !!p && p.trackIds.indexOf(id) !== -1;
  }

  toggleLike(id) {
    const p = this.ensureLiked();
    const i = p.trackIds.indexOf(id);
    if (i === -1) p.trackIds.unshift(id); else p.trackIds.splice(i, 1);
    this.savePlaylists();
    this.dispatchEvent(new CustomEvent('playlists'));
    return i === -1;
  }

  createPlaylist(name, queueIds) {
    const n = String(name || '').trim() || this.nextGroupName();
    const p = { id: this.newPlaylistId(n), name: n, trackIds: [], created: Date.now() };
    if (queueIds) {
      p.trackIds = [...new Set(queueIds)].filter((id) => this.tracks.has(id));
      if (!p.trackIds.length) return null;
      p.keepOrder = true;
    }
    this.playlists.push(p);
    if (!this.savePlaylists() && queueIds) {
      this.playlists.pop();
      return null;
    }
    this.dispatchEvent(new CustomEvent('playlists'));
    return p;
  }

  newPlaylistId(name) {
    const base = 'pl' + hash32(name + Date.now());
    let id = base;
    for (let i = 2; this.playlists.some(p => p.id === id); i++) id = base + '-' + i;
    return id;
  }

  saveSmartPlaylist(id, name, rules) {
    const n = String(name || '').trim();
    if (!n || n === '我喜欢的') return null;
    const p = id ? this.playlists.find(item => item.id === id && item.rules) : null;
    if (id && !p) return null;
    const updated = { id: id || this.newPlaylistId(n), name: n, created: p?.created ?? Date.now(),
      trackIds: [], rules: normalizePlaylistRules(rules) };
    const previous = this.playlists;
    this.playlists = p ? previous.map(item => item === p ? updated : item) : [...previous, updated];
    if (!this.savePlaylists()) { this.playlists = previous; return null; }
    this.dispatchEvent(new CustomEvent('playlists'));
    return updated;
  }

  smartPlaylistTracks(rules, now = Date.now()) {
    const { tag, liked, history, order, limit } = normalizePlaylistRules(rules);
    const favorites = liked ? new Set(this.getPlaylistByName('我喜欢的')?.trackIds) : null;
    const cutoff = now - 30 * 86400000;
    const candidates = tag ? musicCandidates(this, { tag }) : this.all();
    const matches = candidates.filter(track => {
      if (favorites && !favorites.has(track.id)) return false;
      const last = this.lastPlayedAt(track.id);
      if (history === 'recent') return last > 0 && last >= cutoff;
      if (history === 'unplayed') return !last && !this.playCount(track.id);
      if (history === 'stale') return !last || last < cutoff;
      return true;
    });
    const sorted = sortTracks(matches, order, order === 'title' ? 'asc' : 'desc',
      track => this.playCount(track.id), track => this.lastPlayedAt(track.id));
    return limit ? sorted.slice(0, limit) : sorted;
  }

  /** 自动起名：跳过已被占用的「组N」，取最小可用编号。 */
  nextGroupName() {
    const used = new Set(this.playlists.filter((p) => !p.builtin).map((p) => p.name));
    for (let i = 1; i < 999; i++) {
      const n = '组' + i;
      if (!used.has(n)) return n;
    }
    return '组' + Date.now();
  }

  /** 当前播放组 id（不可用时回落到全部）。 */
  activeGroupId() {
    const id = this.settings.activeGroup;
    if (id === '__all__' || id === '__queue__') return id;
    if (id && !this.playlists.some((p) => p.id === id)) {
      return '__all__';
    }
    return id || '__all__';
  }

  /** 把当前播放组指向某个组（或 '__all__' / '__queue__'）。 */
  setActiveGroup(id) {
    const next = id || '__all__';
    if (next !== '__all__' && next !== '__queue__' && !this.playlists.some((p) => p.id === next)) return false;
    if (this.settings.activeGroup === next) return true;
    this.settings.activeGroup = next;
    this.saveSettings();
    this.dispatchEvent(new CustomEvent('group'));
    return true;
  }

  /** 当前组的显示名，给顶栏用。 */
  activeGroupName() {
    const id = this.activeGroupId();
    if (id === '__all__') return '全部音乐';
    if (id === '__queue__') return '当前序列';
    const p = this.playlists.find((x) => x.id === id);
    return p ? p.name : '全部音乐';
  }

  renamePlaylist(id, name) {
    const p = this.playlists.find((x) => x.id === id);
    if (!p) return false;
    p.name = String(name || '').trim() || p.name;
    this.savePlaylists();
    this.dispatchEvent(new CustomEvent('playlists'));
    return true;
  }

  deletePlaylist(id) {
    const p = this.playlists.find((x) => x.id === id);
    if (p && p.builtin) return false;
    this.playlists = this.playlists.filter((x) => x.id !== id);
    // 删掉的正好是当前播放组 → 回落「全部音乐」，否则标记会指向一个不存在的组
    if (this.settings.activeGroup === id) {
      this.settings.activeGroup = '__all__';
      this.saveSettings();
      this.dispatchEvent(new CustomEvent('group'));
    }
    this.savePlaylists();
    this.dispatchEvent(new CustomEvent('playlists'));
    return true;
  }

  addToPlaylist(plId, ids) {
    const p = this.playlists.find((x) => x.id === plId);
    if (!p || p.rules) return 0;
    const list = Array.isArray(ids) ? ids : [ids];
    let n = 0;
    for (const id of list) {
      if (p.trackIds.indexOf(id) === -1) { p.trackIds.push(id); n++; }
    }
    if (n) { this.savePlaylists(); this.dispatchEvent(new CustomEvent('playlists')); }
    return n;
  }

  removeFromPlaylist(plId, ids) {
    const p = this.playlists.find((x) => x.id === plId);
    if (!p || p.rules) return 0;
    const del = new Set(Array.isArray(ids) ? ids : [ids]);
    const before = p.trackIds.length;
    p.trackIds = p.trackIds.filter((id) => !del.has(id));
    const n = before - p.trackIds.length;
    if (n) { this.savePlaylists(); this.dispatchEvent(new CustomEvent('playlists')); }
    return n;
  }

  playlistTracks(plId) {
    const p = this.playlists.find((x) => x.id === plId);
    if (!p) return [];
    if (p.rules) return this.smartPlaylistTracks(p.rules);
    return p.trackIds.map((id) => this.tracks.get(id)).filter(Boolean);
  }

  /** 导入 m3u / m3u8 文本 → 匹配本库曲目 */
  importM3U(text, baseDir) {
    const paths = String(text).split(/\r?\n/).map(line => line.trim())
      .filter(line => line && !line.startsWith('#')).map(line => playlistPathKey(line, baseDir));
    const matches = new Map();
    const wanted = new Set(paths);
    for (const track of this.tracks.values()) {
      if (!wanted.size) break;
      const key = playlistPathKey(track.path || '');
      if (wanted.delete(key)) matches.set(key, track.id);
    }
    return paths.map(key => matches.get(key)).filter(id => id != null);
  }

  exportM3U(ids) {
    const lines = ['#EXTM3U'];
    for (const id of ids) {
      const t = this.tracks.get(id);
      if (!t) continue;
      lines.push('#EXTINF:' + Math.round(t.duration || 0) + ',' + this.displayArtist(t) + ' - ' + t.title);
      lines.push(t.path);
    }
    return lines.join('\r\n');
  }
}

/* ══════════════ 工具 ══════════════ */

export function splitFirst(s) {
  return String(s || '').split(/[;\/,]/)[0].trim();
}

export function splitArtists(s) {
  const raw = String(s || '').trim();
  if (!raw) return [];
  const parts = raw.split(/\s*(?:\/|;|、|&|\bfeat\.?\b|\bft\.?\b|\bwith\b)\s*/i)
    .map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts : [raw];
}

function folderPrefixes(folders) {
  return folders.map(root => ({ root, prefix: root.toLowerCase() }));
}

function trackSubfolder(trackPath, roots) {
  if (!trackPath || !roots.length) return null;
  const path = trackPath.toLowerCase();
  const folder = roots.find(({ prefix }) => path.startsWith(prefix));
  if (!folder?.root) return null;
  const { root } = folder;
  const rest = trackPath.slice(root.length).replace(/^[\\/]+/, '');
  const separator = rest.search(/[\\/]/);
  const sub = separator < 0 ? '' : rest.slice(0, separator);
  return { key: root + '||' + sub, root, sub };
}

const compareAlbumTracks = compareTracks('discNo', 'asc', compareTracks('trackNo', 'asc'));

/** 生成排序比较器 */
export function compareTracks(key, dir = 'asc', tie) {
  const sgn = dir === 'desc' ? -1 : 1;
  return (a, b) => {
    let r;
    if (key === 'title') {
      r = (a.title || '').localeCompare(b.title || '', 'zh-Hans-CN');
    } else if (key === 'artist') {
      r = (a.artist || a.albumArtist || '').localeCompare(b.artist || b.albumArtist || '', 'zh-Hans-CN');
    } else if (key === 'album') {
      r = (a.album || '').localeCompare(b.album || '', 'zh-Hans-CN');
    } else if (key === 'duration') {
      r = (a.duration || 0) - (b.duration || 0);
    } else if (key === 'plays') {
      r = 0; // 由外部提供（需要 stats），此处占位
    } else if (key === 'added') {
      r = (a.addedAt || 0) - (b.addedAt || 0);
    } else if (key === 'year') {
      r = String(a.year || '').localeCompare(String(b.year || ''));
    } else if (key === 'trackNo') {
      r = (a.trackNo || 0) - (b.trackNo || 0);
    } else if (key === 'discNo') {
      r = (a.discNo || 0) - (b.discNo || 0);
    } else if (key === 'path') {
      r = (a.rel || '').localeCompare(b.rel || '', 'zh-Hans-CN');
    } else {
      r = 0;
    }
    if (r === 0 && tie) return tie(a, b);
    if (r === 0) r = (a.title || '').localeCompare(b.title || '', 'zh-Hans-CN');
    return r * sgn;
  };
}

/** 排序曲目数组（返回新数组） */
export function sortTracks(list, key, dir, statsFn, lastFn) {
  const arr = list.slice();
  // 数字键的降序 = 「大的在前」：比较值取 (b - a)，desc 不再翻号。
  // 旧代码写成 (b - a) * (desc ? -1 : 1)，实际把降序排成了升序 ——
  // 一直没暴露是因为界面上从来没有能选出 'plays' 的入口。
  if (key === 'plays') {
    const sgn = dir === 'desc' ? 1 : -1;
    arr.sort((a, b) => ((statsFn(b) || 0) - (statsFn(a) || 0)) * sgn ||
      (a.title || '').localeCompare(b.title || '', 'zh-Hans-CN'));
    return arr;
  }
  if (key === 'lastPlayed') {
    const sgn = dir === 'desc' ? 1 : -1;
    const lf = lastFn || (() => 0);
    arr.sort((a, b) => ((lf(b) || 0) - (lf(a) || 0)) * sgn ||
      (a.title || '').localeCompare(b.title || '', 'zh-Hans-CN'));
    return arr;
  }
  arr.sort(compareTracks(key, dir));
  return arr;
}

/* ══════════════════ 搜索：相关度打分 ══════════════════ */

/**
 * 各字段的命中档位。数字只用来排序，绝对值没有意义 —— **有意义的是它们之间的次序**：
 *
 *     曲名（850–1000）> 歌手（680–800）> 专辑（480–600）> 其它（200–380）
 *
 * 三段刻意不重叠，于是「字段优先级」就是全局优先级：
 * 不会出现「某歌手精确命中」压过「某曲名模糊命中」这种反直觉的结果。
 * 字段内部：完全相同 > 以它开头 > 首字母缩写 > 中间含着。
 *
 * 首字母缩写排在同字段「中间含着」之上，是因为敲 cqbs / qlx / zjl 这种缩写时
 * 字面几乎不可能命中，这时首字母前缀远比「中间凑巧含这串字母」更可信。
 */
const SCORE = {
  title: { exact: 1000, starts: 950, py: 900, has: 850 },
  artist: { exact: 800, starts: 760, py: 720, has: 680 },
  album: { exact: 600, starts: 560, py: 520, has: 480 },
  albumArtist: 380,
  fileName: 320,
  genre: 260,
  tag: 230,
  playCount: 200,
  none: -1,
};

/** 一个字段的命中档位；不命中返回 0（0 是「没有分」，不是「最低分」） */
function fieldScore(value, q, band) {
  if (!value) return 0;
  const v = String(value).toLowerCase();
  if (v === q) return band.exact;
  if (v.startsWith(q)) return band.starts;
  return v.includes(q) ? band.has : 0;
}

/** 其余字段只分「命中 / 不命中」 */
function hasField(value, q) {
  return !!value && String(value).toLowerCase().includes(q);
}

/** 只有纯小写字母、且两个字符以上才当缩写试：一个字母太泛，全库都是它 */
const PY_QUERY = /^[a-z]{2,}$/;

/** 逐首缓存首字母。一次搜索要问几千首，每敲一个键重算是白算；
 *  用 WeakMap 挂在曲目对象上，曲库重建时自己就放掉了。 */
const pyCache = new WeakMap();
function trackInitials(t) {
  let hit = pyCache.get(t);
  if (!hit || hit.name !== t.title || hit.performer !== t.artist || hit.record !== t.album) {
    hit = { name: t.title, performer: t.artist, record: t.album,
      title: initialsOf(t.title), artist: initialsOf(t.artist), album: initialsOf(t.album) };
    pyCache.set(t, hit);
  }
  return hit;
}

/** 缩写只认前缀：敲 hl 找到「后来」是对的，敲 lh 不该找到它 */
function pyScore(t, q) {
  if (!PY_QUERY.test(q) || !pinyinAvailable()) return 0;
  const py = trackInitials(t);
  if (py.title && py.title.startsWith(q)) return SCORE.title.py;
  if (py.artist && py.artist.startsWith(q)) return SCORE.artist.py;
  if (py.album && py.album.startsWith(q)) return SCORE.album.py;
  return 0;
}

/** 用简繁无关的宽松匹配给一首歌打分：越高越靠前，-1 = 不命中，0 = 没查询（全命中）
 *
 *  为什么要分数而不是「命中/不命中」：搜索时得让「曲名命中」排在「专辑命中」前面，
 *  布尔值做不到这件事。字段优先级 = 分数档位，见下面 SCORE 的注释。
 */
export function trackMatchScore(t, q, lib, matchesTag) {
  const needle = String(q == null ? '' : q).trim().toLowerCase();
  if (!needle) return 0;

  let best = Math.max(
    fieldScore(t.title, needle, SCORE.title),
    fieldScore(t.artist, needle, SCORE.artist),
    fieldScore(t.album, needle, SCORE.album),
  );
  if (!best) {
    if (hasField(t.albumArtist, needle)) best = SCORE.albumArtist;
    else if (hasField(t.fileName, needle)) best = SCORE.fileName;
    else if (hasField(t.genre, needle)) best = SCORE.genre;
    else if (matchesTag?.(t)) best = SCORE.tag;
    else if (lib) {
      /* 播放次数也能拿来搜：以前想找「播了 7 次那首」得先点开统计面板。
         只在真有播放记录、且查询正好等于这个数字时才命中 ——
         否则敲个「1」会把全库都搜出来。 */
      const n = lib.playCount(t.id);
      if (n > 0 && String(n) === needle) best = SCORE.playCount;
    }
  }
  /* 首字母是这个函数里最贵的一步（要遍历歌名、查逐字缓存），
     所以只有「还没拿到比首字母档更高的分」时才去算。 */
  if (best < SCORE.title.py) best = Math.max(best, pyScore(t, needle));
  return best || SCORE.none;
}
