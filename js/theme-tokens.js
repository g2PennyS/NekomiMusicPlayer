/**
 * NekomiMusicPlayer · 主题令牌清单
 *
 * 这个文件是「主题包到底有哪些颜色」的唯一事实来源，
 * 播放器（js/theme.js）和主题编辑器（theme-studio.html）都读它。
 *
 * 加新令牌的步骤：
 *   1. 在 css/style.css 的 :root 里加一个默认值
 *   2. 在下面 TOKENS 里加一条（label 写给人看，group 决定编辑器分组）
 *   3. 每个内置主题都要补上这个令牌，否则 static-check 会报「缺令牌」
 */

/** 令牌分组 —— 编辑器里按这个分区显示 */
export const TOKEN_GROUPS = [
  { key: 'surface', label: '表面', hint: '窗口、面板、卡片的底色' },
  { key: 'line',    label: '线条', hint: '分隔线与描边' },
  { key: 'text',    label: '文字', hint: '从主文字到最弱的辅助文字' },
  { key: 'accent',  label: '强调色', hint: '主色调：按钮、选中态、进度条' },
  { key: 'state',   label: '状态色', hint: '成功 / 警告 / 危险' },
  { key: 'overlay', label: '叠加层', hint: '悬停与浮起的半透明底色' },
  { key: 'special', label: '特殊', hint: '滚动条、投影等零碎' },
];

/* ══════════════ 界面 与 模式 ══════════════

   一个主题不再是「一张配色表」了，而是**按界面分开的两套**：
   播放器主界面和迷你窗各有一套令牌值 —— 小窗是个长期挂在桌面角落的
   小东西，它想要的颜色和主窗口往往不是一回事（比如主窗口用浅色，
   小窗想压深一点贴在壁纸上）。这两套各自还分浅色 / 深色两份，
   切模式时整套一起换，字色才不会留在另一头（深底配深字就是一片糊）。

   所以下面这些是「主题里能放几份配色」的坐标系：
     界面（surface）× 模式（mode）= 最多 4 份，缺的按回退链补。
   存储是**稀疏**的：和回退值一样的令牌不写进主题包，老主题包读进来
   只有一份 main 配色，导出时也还是那么大。

   注意这两个词在别处都另有含义，别混：
     · 这里说的「界面」是窗口，不是 css/style.css 里那个 --panel（面板）；
     · 这里说的「模式」是明暗，不是设置页里那个「视图」（列表/紧凑）。 */

/** 界面：一套配色服务哪个窗口 */
export const SURFACES = [
  { key: 'main', label: '播放器主界面', hint: '主窗口：侧栏、曲库、播放栏' },
  { key: 'mini', label: '迷你窗',       hint: '小窗：方块、歌名、歌词' },
];

export const SURFACE_KEYS = SURFACES.map((s) => s.key);

export const SURFACE_BY_KEY = Object.fromEntries(SURFACES.map((s) => [s.key, s]));

/** 明暗。顺序即编辑器里的按钮顺序 */
export const MODES = ['light', 'dark'];

export const MODE_LABEL = { light: '浅色', dark: '深色' };

/** 另一个模式 */
export function otherMode(mode) { return mode === 'dark' ? 'light' : 'dark'; }

/** 界面 + 模式 的组合键，只用于存档和日志，不进 CSS */
export function paletteKey(surface, mode) { return `${surface}:${mode}`; }

/* ── 迷你窗方块里放什么 ──

   小窗左边那个 1:1 方块有两个来源，主题里用 miniArt 记着用哪个：
     cover  —— 当前播放这首歌的专辑封面（跟着歌走）
     custom —— 主题里配的「迷你窗方块」图（见 IMAGE_SLOTS.miniart）
   默认 custom：这是这个槽位一直以来的行为（配了图就盖住封面），
   所以老主题读进来观感不变；想要「方块永远显示封面」的才主动去切。

   选了 custom 却没配图时，CSS 那两个开关都不命中，方块自己退回封面 ——
   不需要额外规则，这是 data-img-miniart 本来就有的行为。 */
export const MINI_ART_MODES = [
  { key: 'custom', label: '自定义图', desc: '用主题里配的「迷你窗方块」' },
  { key: 'cover',  label: '专辑封面', desc: '用正在播的那首歌的封面' },
];

export const MINI_ART_KEYS = MINI_ART_MODES.map((m) => m.key);

export const DEFAULT_MINI_ART = 'custom';

/** 主题里那个字段的归一化（只有 custom / cover）。 */
export function normalizeMiniArt(v) {
  return MINI_ART_KEYS.includes(v) ? v : DEFAULT_MINI_ART;
}

/**
 * **全局设置**那个字段的归一化（v2.5.6）。
 * 比主题那个多一档「跟随主题」（空串）——
 * 主题自带一个默认值（老主题没这个字段 = 自定义图），
 * 用户在设置页可以选「跟随主题」，也可以强制指定。
 * @param {*} v 存档里的原始值
 * @returns {''|'custom'|'cover'}
 */
export function normalizeMiniArtPref(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  return MINI_ART_KEYS.includes(s) ? s : '';
}

/**
 * 小窗方块**现在**到底显示什么？（v2.5.6）
 *
 * 优先级：全局设置 > 主题自带 > 默认（自定义图）。
 *   · 全局设置是用户在设置页直接挑的（「跟随主题」时为空串）；
 *   · 主题自带的是主题包里的 miniArt（导出的包带着它走）；
 *   · 都没有 = 自定义图（这个槽位一直以来的行为，老主题观感不变）。
 *
 * ★ 两处都要用同一个函数（主窗口 / 迷你窗）——
 *   各写一份的话，迟早一份改了另一份没改，
 *   于是「设置里说专辑封面、小窗还是默认图」。
 */
export function effectiveMiniArt(pref, themeValue) {
  const p = normalizeMiniArtPref(pref);
  if (p) return p;
  return normalizeMiniArt(themeValue);
}

/**
 * 令牌定义。
 *  kind: 'color'   —— 纯色，编辑器给取色器
 *        'alpha'   —— 半透明叠加，编辑器给「浓度」滑杆 + 取色器
 *        'shadow'  —— 值里可能含多个 rgba，编辑器只做提示不做取色
 */
export const TOKENS = [
  // —— 表面 ——
  { key: '--bg',          group: 'surface', label: '窗口底',   kind: 'color', def: '#f2f3f2' },
  { key: '--bg-tint',     group: 'surface', label: '窗口底(深)', kind: 'color', def: '#e9ebea' },
  { key: '--panel',       group: 'surface', label: '面板',     kind: 'color', def: '#ffffff' },
  { key: '--panel-2',     group: 'surface', label: '面板(浅)', kind: 'color', def: '#fafbfa' },
  { key: '--panel-hover', group: 'surface', label: '面板悬停', kind: 'color', def: '#f4f6f5' },
  { key: '--surface-white', group: 'surface', label: '中性白面', kind: 'color', def: '#ffffff',
    hint: '滑块圆钮、开关圆点这类「白点」' },

  // —— 线条 ——
  { key: '--line',        group: 'line', label: '分隔线',     kind: 'color', def: '#e2e5e3' },
  { key: '--line-soft',   group: 'line', label: '分隔线(浅)', kind: 'color', def: '#edefee' },
  { key: '--line-strong', group: 'line', label: '分隔线(强)', kind: 'color', def: '#cfd5d2' },

  // —— 文字 ——
  { key: '--text',   group: 'text', label: '主文字',   kind: 'color', def: '#1c1f1e' },
  { key: '--text-2', group: 'text', label: '次文字',   kind: 'color', def: '#5c6461' },
  { key: '--text-3', group: 'text', label: '弱文字',   kind: 'color', def: '#8d9591' },

  // —— 强调色 ——
  { key: '--accent',      group: 'accent', label: '主色',       kind: 'color', def: '#2b6e6b' },
  { key: '--accent-hi',   group: 'accent', label: '主色(亮)',   kind: 'color', def: '#34827e' },
  { key: '--accent-lo',   group: 'accent', label: '主色(深)',   kind: 'color', def: '#1f5451' },
  { key: '--accent-soft', group: 'accent', label: '主色(淡底)', kind: 'color', def: '#e4ecea' },
  { key: '--on-accent',   group: 'accent', label: '主色上的字', kind: 'color', def: '#ffffff',
    hint: '按主色深浅自动取黑或白，编辑器有「自动」' },
  { key: '--on-accent-2', group: 'accent', label: '主色上弱字', kind: 'alpha', def: 'rgba(255,255,255,.72)' },
  { key: '--on-accent-3', group: 'accent', label: '主色上按钮底', kind: 'alpha', def: 'rgba(255,255,255,.18)' },

  // —— 状态色 ——
  { key: '--danger', group: 'state', label: '危险', kind: 'color', def: '#b3453a' },
  { key: '--warn',   group: 'state', label: '警告', kind: 'color', def: '#a9791f' },
  { key: '--ok',     group: 'state', label: '成功', kind: 'color', def: '#3d7d54' },

  // —— 叠加层 ——
  { key: '--ink-a1', group: 'overlay', label: '墨叠 1(最轻)', kind: 'alpha', def: 'rgba(28,31,30,.045)' },
  { key: '--ink-a2', group: 'overlay', label: '墨叠 2',      kind: 'alpha', def: 'rgba(28,31,30,.06)' },
  { key: '--ink-a3', group: 'overlay', label: '墨叠 3',      kind: 'alpha', def: 'rgba(28,31,30,.08)' },
  { key: '--ink-a4', group: 'overlay', label: '墨叠 4(最重)', kind: 'alpha', def: 'rgba(28,31,30,.09)' },
  { key: '--ink-a5', group: 'overlay', label: '反色浮层底',   kind: 'alpha', def: 'rgba(28,31,30,.9)' },
  { key: '--rise-a1', group: 'overlay', label: '浮起底 1',   kind: 'alpha', def: 'rgba(255,255,255,.72)' },
  { key: '--rise-a2', group: 'overlay', label: '浮起底 2',   kind: 'alpha', def: 'rgba(255,255,255,.78)' },
  { key: '--rise-a3', group: 'overlay', label: '浮起底 3',   kind: 'alpha', def: 'rgba(255,255,255,.82)' },
  { key: '--on-ink-a1', group: 'overlay', label: '浮层上次字', kind: 'alpha', def: 'rgba(255,255,255,.72)' },
  { key: '--on-ink-a2', group: 'overlay', label: '浮层上强字', kind: 'alpha', def: 'rgba(255,255,255,.85)' },
  { key: '--on-ink-soft',   group: 'overlay', label: '浮层按钮底', kind: 'alpha', def: 'rgba(255,255,255,.16)' },
  { key: '--on-ink-soft-2', group: 'overlay', label: '浮层按钮底(悬停)', kind: 'alpha', def: 'rgba(255,255,255,.28)' },
  { key: '--glass', group: 'overlay', label: '顶栏玻璃底', kind: 'alpha', def: 'rgba(242,243,242,.72)' },

  // —— 特殊 ——
  { key: '--scroll',      group: 'special', label: '滚动条',       kind: 'color', def: '#cfd5d2' },
  { key: '--scroll-hi',   group: 'special', label: '滚动条(悬停)', kind: 'color', def: '#b4bcb8' },
  { key: '--ink-shadow',  group: 'special', label: '浮层投影色',   kind: 'alpha', def: 'rgba(0,0,0,.12)' },
  { key: '--accent-glow', group: 'special', label: '主色投影',     kind: 'alpha', def: 'rgba(43,110,107,.4)' },
  { key: '--accent-glow-2', group: 'special', label: '主色投影(弱)', kind: 'alpha', def: 'rgba(43,110,107,.32)' },
  { key: '--danger-soft',   group: 'special', label: '危险淡底',   kind: 'alpha', def: 'rgba(179,69,58,.12)' },
  { key: '--danger-soft-2', group: 'special', label: '危险淡底(悬停)', kind: 'alpha', def: 'rgba(179,69,58,.09)' },
];

export const TOKEN_KEYS = TOKENS.map((t) => t.key);

export const TOKEN_BY_KEY = Object.fromEntries(TOKENS.map((t) => [t.key, t]));

/* ══════════════ 两个大类各自能调什么 ══════════════

   设置页把配色拆成「主界面 / 迷你窗」两个大类，各自只列**那一侧真的会吃到**
   的令牌。这不是为了好看：迷你窗根本不画滚动条、不画对话框、不画侧栏，
   把它跟主界面列成同一套滑块，用户改完那些「小窗没有的东西」只会觉得
   「怎么调了半天没反应」—— 这正是要避免的。

   迷你窗那份是照着 css/mini.css 里实际出现的 var(--x) 定的，不是凭感觉挑的
   （尺寸类 --radius / --shadow-* 和图片类 --img-* 不算配色，不在这里）。
   static-check 有一条断言盯着「这份清单 = mini.css 真正用到的颜色令牌」，
   以后谁往 mini.css 里加一个主题令牌而忘了加进这里，那条断言会先红。

   主界面那份就是全部：主窗口是这套配色的基准，所有令牌都落在它身上。 */
export const MINI_TOKEN_KEYS = [
  '--bg', '--panel', '--panel-hover', '--line',
  '--text', '--text-2', '--text-3',
  '--accent', '--accent-hi', '--accent-lo', '--on-accent',
  '--ink-a2', '--ink-a3', '--accent-glow-2',
];

export const MINI_TOKENS = MINI_TOKEN_KEYS.map((k) => TOKEN_BY_KEY[k]).filter(Boolean);

/** 某个大类下可编辑的令牌（主界面 = 全部；顺序沿用 TOKENS，分组才好排） */
export function editableTokensOf(surface) {
  if (surface !== 'mini') return TOKENS;
  const allow = new Set(MINI_TOKEN_KEYS);
  return TOKENS.filter((t) => allow.has(t.key));
}

/** 主题包里允许出现、但不参与取色编辑的尺寸类令牌（可选覆盖） */
export const EXTRA_KEYS = ['--radius', '--radius-sm', '--radius-lg', '--shadow-sm', '--shadow', '--shadow-lg'];

/* ══════════════ 自定义图片（个性化槽位） ══════════════

   主题除了颜色，还允许用户塞自己的图。槽位是固定的五个，
   这样播放器和工坊用的是同一份定义，不会各写各的。
     注意「封面底板」不在这里：封面是每首歌自己的事，
     改成在歌曲信息里逐首换（见 library.covers），主题不再管它。
     knobs 决定这个槽位能调什么（背景图能调透明度/模糊/暗化/铺法，
     图标就没什么可调的）；长边上限 max 用来在导出前压尺寸。

   一个槽位有三种来源，互斥，优先级 data > file > color：
     data  —— 内嵌的 dataURL。主题包自带，换台机器照样显示。
     file  —— 只存一个本地绝对路径，显示时过 anp-art:// 协议。
              给「压不动的大动图」用的：一张 6MB 的 GIF 转成 dataURL 是
              8M 个字符，塞进 localStorage 必炸（配额约 2.5M 字符）。
              路径只有几十个字符，多大都能放 —— 代价是换台机器就没了，
              所以工坊导出主题包时会把它内联回 data 再写文件（见
              theme-studio.html 的 inlineFileImages）。
     color —— 纯色底，不贴图，直接铺一块颜色。 */

export const IMAGE_SLOTS = [
  { key: 'bg',      surface: 'main', label: '应用背景',   desc: '铺在整个窗口最底层',     knobs: ['fit', 'opacity', 'blur', 'dim'], max: 1920, chars: 640 * 1024 },
  { key: 'sidebar', surface: 'main', label: '侧栏底纹',   desc: '左侧导航栏的底图',       knobs: ['fit', 'opacity', 'blur'],        max: 1024, chars: 340 * 1024 },
  { key: 'nowbar',  surface: 'main', label: '播放栏底图', desc: '底部正在播放条自己的图', knobs: ['fit', 'opacity', 'blur', 'dim'], max: 1920, chars: 280 * 1024 },
  { key: 'miniart', surface: 'mini', label: '迷你窗方块', desc: '迷你窗左边那个 1:1 方块', knobs: ['fit', 'opacity', 'blur', 'dim'], max: 768,  chars: 260 * 1024 },
  { key: 'minibg',  surface: 'mini', label: '迷你窗背景', desc: '迷你窗自己的底图（不跟主窗口共用）', knobs: ['fit', 'opacity', 'blur', 'dim'], max: 1024, chars: 128 * 1024 },
  { key: 'logo',    surface: 'main', label: '应用图标',   desc: '左上角品牌方块里的图',   knobs: [],                                max: 256,  chars: 120 * 1024 }
];

export const IMAGE_SLOT_KEYS = IMAGE_SLOTS.map((s) => s.key);

export const IMAGE_BY_KEY = Object.fromEntries(IMAGE_SLOTS.map((s) => [s.key, s]));

/** 某个界面名下的图片槽位（工坊按这个分组显示） */
export function imageSlotsOf(surface) {
  return IMAGE_SLOTS.filter((s) => s.surface === surface);
}

export const IMAGE_FITS = ['cover', 'contain', 'repeat'];

/** 单个图片槽位的绝对上限（dataURL 字符数）—— 导入别人的主题包时卡这条 */
export const IMAGE_MAX_CHARS = 2.2 * 1024 * 1024;

/** 本地文件引用（file 来源）能带多大。
 *  6MB：动图压不动，用户手里现成的 GIF 基本都在这个量级以内。
 *  这条闸在工坊选图时按「文件真实字节数」当场卡（见 theme-studio.html），
 *  不再受 dataURL 字符数那套换算的牵制。 */
export const IMAGE_FILE_MAX_BYTES = 6 * 1024 * 1024;

/** 能当本地文件引用用的扩展名。不含 svg —— svg 走协议加载能被执行脚本。 */
export const IMAGE_FILE_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

/** 六个槽位合计上限（只算 data 来源）。
 *  主题包是整体存进 localStorage 的，而浏览器给的通常只有 5MB（按 UTF-16
 *  算，也就是 2.5M 个字符左右）。几张图加起来必须留出余量，否则存盘会直接
 *  抛 QuotaExceededError —— 那是最难查的一类 bug：界面看着好好的，
 *  关掉再开主题就没了。
 *  各槽位 chars 合计 1768K ≤ 1843K（1.8M），静态校验守着这条。
 *  file / color 两种来源不占这里：前者只是一个路径字符串，
 *  后者是七个字符的色值。
 *  （1.7M → 1.8M 是因为加了第六个槽位「迷你窗背景」：小窗不该被迫
 *    用主窗口那张底图，得有自己的一张，而它同样要进 localStorage。）
 *  （封面底板已挪出主题，逐首存在 anplayer.covers.v1，不占这里的额度。） */
export const IMAGE_TOTAL_CHARS = 1.8 * 1024 * 1024;

const DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

/** 纯色底的颜色写法：和令牌同一套解析器，认 #rgb/#rrggbb/#rrggbbaa/rgb()/rgba() */
function hasColor(v) { return !!(v && parseColor(v)); }

/** 这条记录用的是本地文件引用吗 */
export function isFileRec(rec) { return !!(rec && rec.file && !rec.data); }

/** 这条记录用的是纯色底吗 */
export function isColorRec(rec) { return !!(rec && rec.color && !rec.data && !rec.file); }

/**
 * 把一个槽位记录规范成固定字段顺序，保证序列化幂等（diff 干净）。
 * 三种来源只保留最先命中的那一个：data > file > color。
 */
export function normalizeImageRec(rec, slot) {
  const def = slot || IMAGE_BY_KEY[rec && rec.slot] || null;
  const knobs = (def && def.knobs) || [];
  const out = {};
  if (rec.data != null) out.data = String(rec.data);
  else if (rec.file != null) out.file = String(rec.file);
  else if (rec.color != null) out.color = String(rec.color);
  if (knobs.includes('fit') && rec.fit) out.fit = IMAGE_FITS.includes(rec.fit) ? rec.fit : 'cover';
  if (knobs.includes('opacity') && rec.opacity != null) out.opacity = round3(clampNum(rec.opacity, 0, 1, 1));
  if (knobs.includes('blur') && rec.blur != null) out.blur = round3(clampNum(rec.blur, 0, 60, 0));
  if (knobs.includes('dim') && rec.dim != null) out.dim = round3(clampNum(rec.dim, 0, 1, 0));
  return out;
}

function clampNum(v, lo, hi, dflt) {
  const n = Number(v);
  if (!isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

/**
 * 校验主题包里的 images 字段。
 * 宽容策略和颜色一致：坏掉的槽位只丢那一个 + 一条 warning，不整体拒绝。
 *
 * 槽位记录的三种来源都在这里收口：
 *   data  —— 卡 DATA_URL_RE 和单张字符上限
 *   file  —— 只认「绝对路径 + 图片扩展名」。这里**不查文件在不在**：
 *            这个函数是同步的，调用方（播放器套主题、工坊预览）都在渲染
 *            主路径上，为一张图挂一次 await 不划算。文件没了的表现是那一层
 *            图不显示，其余一切照常 —— 比卡住界面好。
 *   color —— 必须是能解析的颜色
 */
export function validateImages(src, warnings) {
  const out = {};
  if (src == null) return out;
  if (typeof src !== 'object' || Array.isArray(src)) {
    if (warnings) warnings.push('images 字段不是对象，已忽略');
    return out;
  }
  for (const slot of IMAGE_SLOTS) {
    const v = src[slot.key];
    if (v == null) continue;
    /* 老写法是一个裸字符串（就是 dataURL），新写法是带来源字段的对象。
       两种都得认 —— 用户手改过 storage、或者拿的是上一版导出的主题包。 */
    const o = (typeof v === 'string') ? { data: v } : v;
    if (typeof o !== 'object') continue;

    const data = o.data;
    if (typeof data === 'string' && data) {
      if (!DATA_URL_RE.test(data)) {
        if (warnings) warnings.push(`「${slot.label}」的图片不是可用的 dataURL，已忽略`);
        continue;
      }
      if (data.length > IMAGE_MAX_CHARS) {
        if (warnings) warnings.push(`「${slot.label}」的图片太大（${Math.round(data.length / 1024)}KB），已忽略`);
        continue;
      }
      out[slot.key] = normalizeImageRec(Object.assign({}, o, { data }), slot);
      continue;
    }

    const file = o.file;
    if (typeof file === 'string' && file) {
      // 路径长度设个上限：正常 Windows 路径到不了 300 字符，
      // 超过的基本是拿别的字段冒充路径，放进去只会变成一条废 CSS。
      // 只收绝对路径（盘符 C:\ / UNC \\server\share / POSIX /）：
      // 相对路径是相对谁？工坊和播放器的工作目录还不一样，一律不收。
      if (file.length > 1024 || !IMAGE_FILE_RE.test(file) ||
          !(/^[a-zA-Z]:[\\/]/.test(file) || /^\\\\/.test(file) || /^\//.test(file))) {
        if (warnings) warnings.push(`「${slot.label}」的本地文件引用不合法，已忽略`);
        continue;
      }
      out[slot.key] = normalizeImageRec(Object.assign({}, o, { file }), slot);
      continue;
    }

    const color = o.color;
    if (typeof color === 'string' && color) {
      if (!hasColor(color)) {
        if (warnings) warnings.push(`「${slot.label}」的纯色（${color}）读不出来，已忽略`);
        continue;
      }
      out[slot.key] = normalizeImageRec(Object.assign({}, o, { color }), slot);
      continue;
    }
  }
  // 未知槽位提示一下
  for (const k of Object.keys(src)) {
    if (!IMAGE_BY_KEY[k] && warnings) warnings.push(`未知图片槽位 ${k}，已忽略`);
  }

  /* 合计体积也要卡住：主题包整体进 localStorage，几张图加起来超了
     会导致保存时抛 QuotaExceededError。超了就从最大的那张开始丢，
     并明确说丢了哪张 —— 比「主题莫名其妙存不住」好查得多。
     只数内嵌图：文件引用是一个路径，纯色底是七个字符，都压不爆配额。 */
  let total = 0;
  for (const k of Object.keys(out)) total += out[k].data ? out[k].data.length : 0;
  if (total > IMAGE_TOTAL_CHARS) {
    const order = Object.keys(out).sort((a, b) => (out[b].data || '').length - (out[a].data || '').length);
    for (const k of order) {
      if (total <= IMAGE_TOTAL_CHARS) break;
      const n = (out[k].data || '').length;
      delete out[k];
      total -= n;
      if (warnings) warnings.push(`图片总容量超上限，「${IMAGE_BY_KEY[k].label}」被丢弃`);
    }
  }
  return out;
}

/**
 * 一条槽位记录 → 能直接塞进 CSS 的取图值。返回 '' 表示这条用不了。
 *
 * file 来源必须有人告诉我「本地路径怎么变成 URL」：播放器过 anp-art://
 * 协议（fileUrl 由 theme.js 传进来），工坊用自己那份同样的实现。没人给
 * 解析器时宁可当这个槽位没有，也不要吐一个半截的 url() 出去。
 */
export function imageSrc(rec, fileUrl) {
  if (!rec) return '';
  if (rec.data) return `url("${rec.data}")`;
  if (rec.file) return fileUrl ? `url("${fileUrl(rec.file)}")` : '';
  if (rec.color) {
    /* 纯色底写成 linear-gradient(同一色,同一色)：
       css/style.css 里那些图层都是 background-image: ... , var(--img-xx)，
       是个「图」位，不能塞纯色值 —— 塞 url(#rrggbb) 根本不合法。
       渐变是最省事的伪装：看起来就是一块纯色，还不用动一行 CSS，
       而且 --img-xx-dim 那层用它当前景照样成立。 */
    return `linear-gradient(${rec.color},${rec.color})`;
  }
  return '';
}

/**
 * 把一个主题的 images 展开成一组 CSS 变量行。
 *
 * 播放器（js/theme.js）和工坊预览（theme-studio.html）共用这一份：
 * 两边各抄一遍的话，以后加一个旋钮（比如「翻转」）只会改到其中一边，
 * 预览就又跟真机不一致了 —— 那个坑刚踩过。
 *
 * opts.fileUrl —— 把「本地文件引用」的路径变成可加载的 URL。
 * 不传的话，file 来源的槽位直接当没有（见 imageSrc）。
 *
 * 返回 [{ name, value }]，name 不含前面的 `--`。
 */
export function imageCssVars(images, opts) {
  const imgs = validateImages(images);
  const fileUrl = (opts && opts.fileUrl) || null;
  const out = [];
  for (const slot of IMAGE_SLOTS) {
    const rec = imgs[slot.key];
    if (!rec) continue;
    const k = slot.key;
    const src = imageSrc(rec, fileUrl);
    if (!src) continue;   // 用不了就别写变量，免得往 CSS 里塞一条 url()
    out.push({ name: `img-${k}`, value: src });

    if (slot.knobs.includes('fit')) {
      const fit = IMAGE_FITS.includes(rec.fit) ? rec.fit : 'cover';
      out.push({ name: `img-${k}-size`, value: fit === 'repeat' ? 'auto' : fit });
      out.push({ name: `img-${k}-repeat`, value: fit === 'repeat' ? 'repeat' : 'no-repeat' });
    }
    if (slot.knobs.includes('opacity')) {
      out.push({ name: `img-${k}-opacity`, value: String(rec.opacity == null ? 1 : rec.opacity) });
    }
    if (slot.knobs.includes('blur')) {
      out.push({ name: `img-${k}-blur`, value: (rec.blur || 0) + 'px' });
    }
    if (slot.knobs.includes('dim')) {
      // 暗化是盖在图上一层黑，CSS 里用 linear-gradient(该色,该色) 垫在图片前面实现，
      // 这样不用多一层 DOM。颜色从 JS 给，CSS 里就不会出现裸色值。
      out.push({ name: `img-${k}-dim`, value: `rgba(0,0,0,${rec.dim || 0})` });
    }
  }
  return out;
}

/** 每个槽位有没有图 —— 播放器/工坊拿它写 data-img-<槽位> 开关 */
export function imageSlotFlags(images) {
  const imgs = validateImages(images);
  const out = {};
  for (const slot of IMAGE_SLOTS) out[slot.key] = !!imgs[slot.key];
  return out;
}

/* ══════════════ 颜色工具 ══════════════ */

/** '#abc' / '#aabbcc' / '#aabbccdd' → {r,g,b,a} (0-255, a=0-1)；失败返回 null */
export function parseColor(s) {
  if (typeof s !== 'string') return null;
  let t = s.trim();

  const m = t.match(/^rgba?\(([^)]+)\)$/i);
  if (m) {
    const p = m[1].split(/[,\/\s]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.slice(0, 3).some((n) => !Number.isFinite(n))) return null;
    return {
      r: clamp(p[0], 0, 255), g: clamp(p[1], 0, 255), b: clamp(p[2], 0, 255),
      a: p.length > 3 && Number.isFinite(p[3]) ? clamp(p[3], 0, 1) : 1
    };
  }

  if (/^#/.test(t)) {
    t = t.slice(1);
    if (t.length === 3 || t.length === 4) t = t.split('').map((c) => c + c).join('');
    if (t.length !== 6 && t.length !== 8) return null;
    if (!/^[0-9a-f]+$/i.test(t)) return null;
    const n = (i) => parseInt(t.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: t.length === 8 ? n(6) / 255 : 1 };
  }
  return null;
}

function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

const hex2 = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');

/** {r,g,b,a} → '#rrggbb'（丢掉 alpha） */
export function toHex(c) {
  return '#' + hex2(c.r) + hex2(c.g) + hex2(c.b);
}

/** {r,g,b,a} → 'rgba(r,g,b,a)' 或 '#rrggbb'（a=1 时） */
export function toCss(c) {
  if (c.a >= 1) return toHex(c);
  return `rgba(${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)},${round3(c.a)})`;
}

/**
 * 统一的 alpha 写法：去掉前导 0（.68 而不是 0.68）。
 * 不统一的话，一个主题存盘读回一次就会变成另一种写法，
 * 导出 diff 全是噪音，测试也没法按字符串断言。
 */
function round3(n) {
  const v = Math.round(n * 1000) / 1000;
  const s = String(v);
  return s.startsWith('0.') ? s.slice(1) : s;
}

/** 相对亮度（WCAG 2.x），用于算对比度 */
export function luminance(c) {
  const f = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

/** WCAG 对比度，返回 1~21。调用方自己判断 4.5 这条线。 */
export function contrast(a, b) {
  const ca = parseColor(a), cb = parseColor(b);
  if (!ca || !cb) return null;
  const la = luminance(ca), lb = luminance(cb);
  const hi = Math.max(la, lb), lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/* ── 色彩空间换算 ──

   原本这两个住在 js/theme.js，为了「由一套配色推另一套」（derivePalette）
   搬到了这里 —— 那个算法要用它，而 theme.js 是**依赖** theme-tokens.js 的，
   反过来 import 会绕成环。theme.js 仍然把它们再导出一次，
   老调用方（工坊的随机配色、tools/theme-roundtrip.mjs）不用改。 */

export function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return { h: h * 360, s, l };
}

export function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360 / 360;
  if (s === 0) { const v = Math.round(l * 255); return { r: v, g: v, b: v }; }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return { r: Math.round(f(h + 1 / 3) * 255), g: Math.round(f(h) * 255), b: Math.round(f(h - 1 / 3) * 255) };
}

/** 主色挪一格色相（「新建主题」用它让人一眼看出这是个新主题） */
export function shiftHueJs(color, deg) {
  const c = parseColor(color);
  if (!c) return color;
  const { h, s, l } = rgbToHsl(c.r, c.g, c.b);
  const rgb = hslToRgb((h + deg + 360) % 360, s, l);
  return toCss({ ...rgb, a: c.a });
}

/**
 * 给一个底色挑最合适的文字色（黑或白）。
 * 编辑器里 --on-accent 的「自动」按钮用它，
 * 内置主题生成时也用它，省得手工配对。
 */
export function readableOn(bg) {
  const c = parseColor(bg);
  if (!c) return '#ffffff';
  // 白字与黑字哪个对比度高就用哪个
  const white = (1.05) / (luminance(c) + 0.05);
  const black = (luminance(c) + 0.05) / 0.05;
  return white >= black ? '#ffffff' : '#1c1f1e';
}

/** 混合两个颜色，t=0 取 a，t=1 取 b */
export function mix(a, b, t) {
  const ca = parseColor(a), cb = parseColor(b);
  if (!ca || !cb) return a;
  return {
    r: ca.r + (cb.r - ca.r) * t,
    g: ca.g + (cb.g - ca.g) * t,
    b: ca.b + (cb.b - ca.b) * t,
    a: ca.a + (cb.a - ca.a) * t
  };
}

/** 按比例提亮(正)或压暗(负)，v 取 -1~1 */
export function shade(color, v) {
  const c = parseColor(color);
  if (!c) return color;
  const target = v >= 0 ? { r: 255, g: 255, b: 255, a: c.a } : { r: 0, g: 0, b: 0, a: c.a };
  return toCss(mix(c, target, Math.abs(v)));
}

/* ══════════════ 由一套配色推另一套 ══════════════

   什么时候用：主题里某一套配色缺了（老主题包只有一份、或者用户只调了
   浅色就切到深色）。**只在生成时用一次**，生成出来就是一坨普通颜色值，
   用户随后随便改 —— 它不是运行时行为，不会覆盖用户已存的值。

   为什么不统一「取反亮度」：不同角色的令牌要往不同方向搬。
     · surface / line   亮底搬暗底要**保序**（面板永远比窗口底亮一档），
                        所以是把一段亮度区间整体挪过去；
     · text             必须**取反**（浅底上的深字 ↔ 深底上的浅字）；
     · accent / state   保色相与饱和度，只把亮度搬进该模式的可读区间；
     · 半透明的墨叠 / 浮起底 / 玻璃底  按各自的「基底色」重算 RGB，保住 alpha。
   这套规则只需要「大概能用」——它生成的是一份可继续手调的起点，
   不是要跟手工调过的内置主题长得一样。 */

/** 把亮度 l 从区间 [a1,a2] 线性搬到 [b1,b2]，超出部分夹在端点 */
function remapL(l, a1, a2, b1, b2) {
  const t = (l - a1) / ((a2 - a1) || 1);
  const k = t < 0 ? 0 : t > 1 ? 1 : t;
  return b1 + k * (b2 - b1);
}

/** 保住色相/饱和度/alpha，只换亮度 */
function atL(hsl, l, a) {
  const rgb = hslToRgb(hsl.h, hsl.s, l);
  return toCss({ r: rgb.r, g: rgb.g, b: rgb.b, a: a == null ? 1 : a });
}

/** 把一个颜色的 RGB 换成另一个颜色的 RGB，alpha 保持不动 */
function withAlphaOf(rgbSrc, alphaFrom) {
  const a = alphaFrom == null ? 1 : alphaFrom;
  return toCss({ r: rgbSrc.r, g: rgbSrc.g, b: rgbSrc.b, a });
}

/** 深色下要「翻过来」的叠加层：墨叠与墨色底（它们本身就代表"压暗"）。
 *  暗色主题里这些位置要变成**白色低透明**才压得亮，见内置「暮色」。 */
const OVERLAY_KEEP = [
  '--rise-a1', '--rise-a2', '--rise-a3',
  '--on-ink-a1', '--on-ink-a2', '--on-ink-soft', '--on-ink-soft-2',
  '--ink-a5', '--ink-shadow',
];

/**
 * 由一套配色推出目标模式的那一套。
 * src 缺的令牌用默认值补，所以随便给个残包也不会吐半个出来。
 */
export function derivePalette(src, toMode) {
  const dark = toMode === 'dark';
  const raw = (k) => (src && src[k] != null ? src[k] : (TOKEN_BY_KEY[k] ? TOKEN_BY_KEY[k].def : '#000000'));

  const baseAccent = parseColor(raw('--accent')) || { r: 0, g: 0, b: 0, a: 1 };
  /* 主色的可读区间：深色模式下主色要偏亮（不然压在暗底上看不见），
     浅色模式下要偏深（不然白底上飘）。区间中点是"目标亮度"，
     实际是给原主色加一个**统一的位移** —— 这样 --accent / -hi / -lo
     三档之间的相对关系不会被拉平。 */
  const accentBand = dark ? [0.58, 0.80] : [0.24, 0.40];
  const accentShift = clamp(
    (accentBand[0] + accentBand[1]) / 2 - rgbToHsl(baseAccent.r, baseAccent.g, baseAccent.b).l,
    -0.32, 0.32
  );
  const stateBand = dark ? [0.52, 0.78] : [0.26, 0.50];

  const out = {};

  /* ── 第一遍：按角色分组换算 ── */
  for (const t of TOKENS) {
    const c = parseColor(raw(t.key));
    if (!c) { out[t.key] = raw(t.key); continue; }
    const hsl = rgbToHsl(c.r, c.g, c.b);

    if (t.key === '--surface-white') {
      // 滑块圆钮 / 开关圆点：两个模式下都得是"白点"，不能跟着变暗
      out[t.key] = atL(hsl, clamp(hsl.l, 0.88, 1), c.a);
      continue;
    }
    if (t.key === '--on-accent' || t.key === '--on-accent-2' || t.key === '--on-accent-3'
        || t.key === '--accent-soft' || t.key === '--accent-glow' || t.key === '--accent-glow-2'
        || t.key === '--danger-soft' || t.key === '--danger-soft-2' || t.key === '--glass'
        || t.key === '--ink-a1' || t.key === '--ink-a2' || t.key === '--ink-a3' || t.key === '--ink-a4') {
      out[t.key] = null;          // 留给第二遍（要拿第一遍的结果算）
      continue;
    }
    if (OVERLAY_KEEP.includes(t.key)) { out[t.key] = raw(t.key); continue; }

    switch (t.group) {
      case 'surface':
        out[t.key] = atL(hsl, dark ? remapL(hsl.l, 0.86, 1, 0.06, 0.20)
                                   : remapL(hsl.l, 0.06, 0.20, 0.86, 1), c.a);
        break;
      case 'line':
        out[t.key] = atL(hsl, dark ? remapL(hsl.l, 0.80, 1, 0.10, 0.34)
                                   : remapL(hsl.l, 0.10, 0.34, 0.80, 1), c.a);
        break;
      case 'text':
        /* 取反：浅底上的深字 → 深底上的浅字。
           下限 0.52 是给"弱文字"兜底的：浅色主题的弱文字是中灰（l≈0.55），
           取反之后正好落在深色面板上最看不清的那一档，必须抬起来。 */
        out[t.key] = atL(hsl, dark ? clamp(1 - hsl.l, 0.52, 0.97)
                                   : clamp(1 - hsl.l, 0.06, 0.58), c.a);
        break;
      case 'accent':
        out[t.key] = atL(hsl, clamp(hsl.l + accentShift, accentBand[0], accentBand[1]), c.a);
        break;
      case 'state':
        out[t.key] = atL(hsl, clamp(hsl.l, stateBand[0], stateBand[1]), c.a);
        break;
      default:
        out[t.key] = atL(hsl, dark ? clamp(1 - hsl.l, 0.12, 0.40)
                                   : clamp(1 - hsl.l, 0.66, 0.90), c.a);
    }
  }

  /* ── 第二遍：依赖别的令牌的那几个 ── */
  const accentC = parseColor(out['--accent']) || baseAccent;
  const alphaOf = (k) => { const c = parseColor(raw(k)); return c ? c.a : 1; };
  const onAccent = parseColor(readableOn(out['--accent'])) || { r: 255, g: 255, b: 255, a: 1 };

  // 主色上/主色上的弱字：跟着「主色上的字」的明暗走
  out['--on-accent'] = toCss(onAccent);
  out['--on-accent-2'] = withAlphaOf(onAccent, alphaOf('--on-accent-2'));
  out['--on-accent-3'] = withAlphaOf(onAccent, alphaOf('--on-accent-3'));

  // 淡色底：拿目标模式的面板去调主色，浅色模式得到很淡的色，深色模式得到很暗的色
  out['--accent-soft'] = toCss(mix(out['--panel'], out['--accent'], dark ? 0.17 : 0.12));

  const accentGlow = withAlphaOf(accentC, alphaOf('--accent-glow'));
  out['--accent-glow'] = accentGlow;
  const dangerC = parseColor(out['--danger']) || accentC;
  const dangerGlow = withAlphaOf(dangerC, alphaOf('--danger-soft'));
  out['--danger-soft'] = dangerGlow;
  out['--accent-glow-2'] = withAlphaOf(accentC, alphaOf('--accent-glow-2'));
  out['--danger-soft-2'] = withAlphaOf(dangerC, alphaOf('--danger-soft-2'));

  // 玻璃底 = 目标模式的窗口底 + 原来的 alpha（顶栏那种半透明）
  const bgC = parseColor(out['--bg']) || { r: 0, g: 0, b: 0, a: 1 };
  out['--glass'] = withAlphaOf(bgC, alphaOf('--glass'));

  /* 墨叠 1~4：暗色下必须换成白色低透明，否则在深底上等于没画。
     浅色下用目标模式的"主文字"色当墨色 —— 它已经是被推过的那一档，
     和窗口底的关系跟原来一致。 */
  const inkC = parseColor(out['--text']) || { r: 0, g: 0, b: 0, a: 1 };
  for (const k of ['--ink-a1', '--ink-a2', '--ink-a3', '--ink-a4']) {
    out[k] = dark ? withAlphaOf({ r: 255, g: 255, b: 255 }, alphaOf(k))
                  : withAlphaOf(inkC, alphaOf(k));
  }

  const done = {};
  for (const t of TOKENS) if (out[t.key] != null) done[t.key] = out[t.key];
  for (const k of EXTRA_KEYS) if (src && src[k] != null) done[k] = src[k];
  return done;
}

/* ══════════════ 多套配色的读取 ══════════════

   theme.tokens 是**基准那一套**：主界面 + 主题自己声明的模式（theme.mode）。
   它永远是完整的、始终有效的，历史上主题包就只有它 —— 所以它继续
   占着主路径，别的地方（审计、卡片色板、工坊导出）读它都还是对的。

   另外三套（主界面的另一模式、迷你窗的两套）存在 theme.surfaces 里，
   而且是**稀疏**的：只放"和推导出来的底子不一样"的令牌。
   没存过 = 跟着推出来的走，导出也就不会凭空胖一圈。 */

const normMode = (m) => (m === 'dark' ? 'dark' : 'light');
const normSurface = (s) => (SURFACE_KEYS.includes(s) ? s : 'main');

/** 主界面某个模式的**基准**（不含用户覆盖） */
function mainBase(theme, mode) {
  const t = tokensFrom((theme && theme.tokens) || {});
  return normMode(mode) === normMode(theme && theme.mode) ? t : derivePalette(t, mode);
}

/**
 * 某一套配色的底子（不含 theme.surfaces 里的覆盖）。
 * 迷你窗的底子 = 主界面同模式那套 —— 用户没单独配过小窗时，
 * 小窗就该跟主窗口一个样，这也是它一直以来的行为。
 */
export function basePaletteFor(theme, surface, mode) {
  return mainBase(theme, mode);
}

/** theme.surfaces[surface][mode] 里存着的覆盖；没有返回 null */
export function storedPalette(theme, surface, mode) {
  const s = normSurface(surface), m = normMode(mode);
  // 基准那一套永远以 theme.tokens 为准，不接受 surfaces 里的同名副本
  if (s === 'main' && m === normMode(theme && theme.mode)) return null;
  const rec = theme && theme.surfaces && theme.surfaces[s] && theme.surfaces[s][m];
  return (rec && typeof rec === 'object') ? rec : null;
}

/**
 * 拿到某个界面 + 模式真正生效的完整配色。
 * 一定返回完整的表（缺的都是默认值），调用方不用到处判空。
 */
export function paletteFor(theme, surface, mode) {
  const base = basePaletteFor(theme, surface, mode);
  const ov = storedPalette(theme, surface, mode);
  const out = ov ? Object.assign({}, base, ov) : base;
  for (const t of TOKENS) if (out[t.key] == null) out[t.key] = t.def;
  for (const k of EXTRA_KEYS) {
    if (out[k] == null && theme && theme.tokens && theme.tokens[k] != null) out[k] = theme.tokens[k];
  }
  return out;
}

/**
 * 把一份「覆盖」写回主题（稀疏）。传空对象 = 这一套不再有任何覆盖，
 * 会顺手把空壳删掉，免得导出时多出 `{}`。
 * 基准那一套（主界面 + 主题模式）不允许走这里 —— 它只能落在 theme.tokens。
 */
export function setStoredPalette(theme, surface, mode, overrides) {
  const s = normSurface(surface), m = normMode(mode);
  if (s === 'main' && m === normMode(theme.mode)) return false;
  if (!theme.surfaces) theme.surfaces = {};
  const bucket = theme.surfaces[s] || (theme.surfaces[s] = {});
  const clean = {};
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v != null && String(v).trim()) clean[k] = String(v);
  }
  if (Object.keys(clean).length) bucket[m] = clean; else delete bucket[m];
  if (!Object.keys(bucket).length) delete theme.surfaces[s];
  if (!Object.keys(theme.surfaces).length) delete theme.surfaces;
  return true;
}

/** 从存储里读 surfaces，坏掉的一律丢掉（宽容策略和 images 一致） */
function readSurfaces(raw, mode, tokens, warnings) {
  const src = raw && raw.surfaces;
  const out = {};
  if (src == null) return out;
  if (typeof src !== 'object' || Array.isArray(src)) {
    if (warnings) warnings.push('surfaces 字段不是对象，已忽略');
    return out;
  }
  for (const [sk, sv] of Object.entries(src)) {
    if (!SURFACE_KEYS.includes(sk)) {
      if (warnings) warnings.push(`未知界面 ${sk}，已忽略`);
      continue;
    }
    if (!sv || typeof sv !== 'object' || Array.isArray(sv)) continue;
    for (const [mk, mv] of Object.entries(sv)) {
      if (!MODES.includes(mk)) {
        if (warnings) warnings.push(`未知配色模式 ${sk}/${mk}，已忽略`);
        continue;
      }
      if (!mv || typeof mv !== 'object' || Array.isArray(mv)) continue;
      const rec = {};
      for (const [k, v] of Object.entries(mv)) {
        if (!TOKEN_BY_KEY[k] && !EXTRA_KEYS.includes(k)) {
          if (warnings) warnings.push(`未知令牌 ${k}（${sk}/${mk}），已忽略`);
          continue;
        }
        const s = String(v == null ? '' : v).trim();
        if (!s) continue;
        if (TOKEN_BY_KEY[k]) {
          const c = parseColor(s);
          if (!c) {
            if (warnings) warnings.push(`${TOKEN_BY_KEY[k].label}（${sk}/${mk}）的颜色「${s}」读不出来，已忽略`);
            continue;
          }
          rec[k] = toCss(c);
        } else rec[k] = s;
      }
      /* 基准那一套：直接并进 theme.tokens —— 只留一份事实，
         免得 tokens 和 surfaces.main[mode] 两份数据打架。 */
      if (sk === 'main' && mk === mode) {
        Object.assign(tokens, rec);
        continue;
      }
      if (Object.keys(rec).length) {
        out[sk] = out[sk] || {};
        out[sk][mk] = rec;
      }
    }
  }
  return out;
}

/* ══════════════ 主题包校验 ══════════════ */

/**
 * 校验一个主题包对象。返回 { ok, theme, errors, warnings }。
 * 播放器导入和编辑器导出都走这里，保证两边规则一致。
 *
 * 宽容策略：缺的令牌用默认值补齐并记 warning（旧版主题包还能用），
 * 但格式根本不对（不是对象 / 没名字 / 颜色解析不了）才报 error。
 * images 也一样宽容 —— 某张图坏了只丢那张图。
 */
export function validateTheme(raw) {
  const errors = [], warnings = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['这不是一个主题包（应该是个对象）'], warnings: [] };
  }

  const name = String(raw.name || '').trim();
  if (!name) errors.push('缺少名字（name）');
  const id = String(raw.id || '').trim() || ('custom-' + Date.now().toString(36));
  const tokens = {};

  const src = (raw.tokens && typeof raw.tokens === 'object') ? raw.tokens : {};
  for (const t of TOKENS) {
    const v = src[t.key];
    if (v === undefined || v === null || v === '') {
      tokens[t.key] = t.def;
      warnings.push(`${t.label}（${t.key}）没填，用了默认值`);
      continue;
    }
    const c = parseColor(v);
    if (!c) {
      tokens[t.key] = t.def;
      warnings.push(`${t.label}（${t.key}）的颜色「${v}」读不出来，用了默认值`);
      continue;
    }
    tokens[t.key] = toCss(c);
  }

  // 尺寸类可选令牌：只在给得合法时带上
  for (const k of EXTRA_KEYS) {
    if (src[k] != null && String(src[k]).trim()) tokens[k] = String(src[k]).trim();
  }

  if (raw.tokens && typeof raw.tokens === 'object') {
    for (const k of Object.keys(raw.tokens)) {
      if (!TOKEN_BY_KEY[k] && !EXTRA_KEYS.includes(k)) warnings.push(`未知令牌 ${k}，已忽略`);
    }
  }

  const mode = raw.mode === 'dark' ? 'dark' : 'light';
  /* 另外几套配色（主界面的另一模式 / 迷你窗的两套）。读的时候会把
     「主界面 + 本主题模式」那一份并回 tokens —— 那里可能来自老版本工坊，
     而 tokens 才是这一套的唯一事实来源。 */
  const surfaces = readSurfaces(raw, mode, tokens, warnings);

  const theme = {
    id, name,
    mode,
    builtin: !!raw.builtin,
    author: raw.author ? String(raw.author) : '',
    desc: raw.desc ? String(raw.desc) : '',
    created: raw.created || Date.now(),
    tokens,
    // 迷你窗方块放什么。缺省 custom = 这个槽位一直以来的行为
    miniArt: normalizeMiniArt(raw.miniArt),
    // 图片槽位也是宽容策略：坏掉的槽位丢那一个 + 一条 warning，
    // 不因为一张图读不出来就把整包主题拒了。
    images: validateImages(raw.images, warnings)
  };
  if (Object.keys(surfaces).length) theme.surfaces = surfaces;

  return { ok: errors.length === 0, theme, errors, warnings };
}

/** 把 surfaces 整理成固定顺序、只留真正存过的那些（导出用） */
function surfacesForWrite(theme) {
  const out = {};
  const src = theme && theme.surfaces;
  if (!src || typeof src !== 'object') return out;
  for (const sk of SURFACE_KEYS) {
    const sv = src[sk];
    if (!sv || typeof sv !== 'object') continue;
    for (const mk of MODES) {
      // 基准那一套永远由 tokens 表达，不写两份
      if (sk === 'main' && mk === normMode(theme.mode)) continue;
      const mv = sv[mk];
      if (!mv || typeof mv !== 'object') continue;
      const rec = {};
      for (const t of TOKENS) if (mv[t.key] != null) rec[t.key] = String(mv[t.key]);
      for (const k of EXTRA_KEYS) if (mv[k] != null) rec[k] = String(mv[k]);
      if (Object.keys(rec).length) {
        out[sk] = out[sk] || {};
        out[sk][mk] = rec;
      }
    }
  }
  return out;
}

/** 把主题对象序列化成可导出的 json 文本（固定字段顺序，diff 友好） */
export function serializeTheme(theme) {
  const ordered = {
    format: 'anplayer-theme',
    version: 2,
    id: theme.id,
    name: theme.name,
    mode: theme.mode,
  };
  /* 迷你窗方块的内容只在**不是默认值**时才写出去。
     默认 custom 是这个槽位一直以来的行为，所以没动过这个开关的主题包
     导出文本跟 1.7 时代逐字相同 —— diff 里全是噪音的话，
     主题作者根本没法看自己改了啥。 */
  const miniArt = normalizeMiniArt(theme.miniArt);
  if (miniArt !== DEFAULT_MINI_ART) ordered.miniArt = miniArt;

  ordered.author = theme.author || '';
  ordered.desc = theme.desc || '';
  ordered.tokens = {};
  for (const t of TOKENS) {
    if (theme.tokens[t.key] != null) ordered.tokens[t.key] = theme.tokens[t.key];
  }
  for (const k of EXTRA_KEYS) {
    if (theme.tokens[k] != null) ordered.tokens[k] = theme.tokens[k];
  }

  /* 另外几套配色（主界面的另一模式 / 迷你窗）。同样是"没有就不写" ——
     只调过一份配色的主题包，导出文本不会因为这次升级凭空胖一圈。 */
  const sf = surfacesForWrite(theme);
  if (Object.keys(sf).length) ordered.surfaces = sf;

  /* 图片放在 tokens 后面：没有图的主题（内置主题、绝大多数自建主题）
     这里一个字段都不会多出来，老主题包导出的文本和以前逐字相同。

     这里走一遍 validateImages 而不是直接读 theme.images：
     外面的写法有两种（整槽位直接给 dataURL 字符串，或给 {data,...} 记录），
     直接读 .data 会把字符串写法整张丢掉 —— 那是个只在导出时才现形、
     极难查的坑。validateImages 顺手把两种写法都规整好。 */
  const imgs = validateImages(theme.images);
  const keep = IMAGE_SLOT_KEYS.filter((k) => imgs[k]);
  if (keep.length) {
    ordered.images = {};
    // 按 IMAGE_SLOTS 的顺序写，字段顺序也固定 —— 否则存盘读回一次
    // 因为键序不同就变成另一段文本，幂等测试和 diff 全成噪音。
    for (const k of keep) ordered.images[k] = imgs[k];
  }
  return JSON.stringify(ordered, null, 2);
}

/**
 * 主题包整体可读性体检 —— 编辑器右侧「检查」用。
 * 返回一组 { level: 'error'|'warn', text }。
 */
export function auditTheme(theme) {
  const out = [];
  const t = theme.tokens;
  const check = (label, fg, bg, min) => {
    const c = contrast(fg, bg);
    if (c == null) return;
    if (c < min) {
      out.push({
        level: c < min * 0.72 ? 'error' : 'warn',
        text: `${label} 对比度 ${c.toFixed(1)}:1，低于 ${min}:1，可能看不清`
      });
    }
  };

  check('主文字 / 面板', t['--text'], t['--panel'], 4.5);
  check('次文字 / 面板', t['--text-2'], t['--panel'], 3.0);
  check('面板上的主色文字', t['--accent'], t['--panel'], 3.0);
  check('主色上的字 / 主色', t['--on-accent'], t['--accent'], 4.5);
  check('主色上的弱字 / 主色', t['--on-accent-2'], t['--accent'], 2.0);

  // 表面之间如果几乎一样，卡片会糊成一片
  const flat = (a, b, label) => {
    const c = contrast(a, b);
    if (c != null && c < 1.04) {
      out.push({ level: 'warn', text: `${label} 几乎同色（${c.toFixed(2)}:1），层次会看不出来` });
    }
  };
  flat(t['--panel'], t['--bg'], '面板 / 窗口底');
  flat(t['--line'], t['--panel'], '分隔线 / 面板');

  return out;
}

/** 内置主题的令牌就按 TOKENS 的 def 兜底，这里只补差异 */
export function tokensFrom(overrides) {
  const out = {};
  for (const t of TOKENS) out[t.key] = overrides[t.key] != null ? overrides[t.key] : t.def;
  return out;
}
