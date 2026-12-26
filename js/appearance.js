/**
 * NekomiMusicPlayer · 外观偏好（配色模式 + 字号）
 *
 * 这一份是**跨窗口**的：主窗口和迷你窗读的是同一份存档（同源 localStorage），
 * 所以两边都从这儿读，别各写一份。一份解析错了，另一个窗口的字号就跟不上，
 * 而且现象是"设置里改了、小窗没反应"这种最难查的一类。
 *
 * 存在哪：**曲库设置那把独立的钥匙**（js/library.js 的 settings，
 * key `anplayer.settings.v1`）。为什么不自己再开一个 key：设置页本来就在写
 * 那个对象，两处存迟早出现「设置页显示 A、实际生效 B」。
 *
 * ⚠️ v2.0.4 修的就是这里。以前这份代码去读**曲库**那把钥匙
 * （`anplayer.library.v1`）里的 `settings` 字段 —— 而曲库的存档里根本没有
 * settings（save() 只写 folders / parseVersion / tracks），设置写在
 * `anplayer.settings.v1` 这个顶层对象上。于是 readAppearance() 永远返回默认值：
 *   · 主窗口看着"能用"，是因为 app.js 那边另外从**内存**里取了一份字号
 *     （applyAppearanceNow 里的 `app.font = fontNow()`）；
 *   · 迷你窗没有内存源，它只有 readAppearance() → 字号永远是 ×1.00，
 *     用户拖滑杆什么都不会发生。
 * 这类"读错一把钥匙"的错没有任何语法/语义检查能抓到：调用方拿到的是一个
 * 合法的对象。所以这把钥匙由 appearance.js 定义、library.js import 过去，
 * 全项目只有这一处字面量。
 * 三个字号各管一段，互不干扰：
 *   ui        —— 整个界面的字号倍率。主窗口和迷你窗都靠 CSS 变量
 *                --ui-scale（css 里写成 calc(Npx * var(--ui-scale))），
 *                **不碰 zoom** —— zoom 会把内容切出窗口，v2.0.2 栽在这上面。
 *   lyricMain —— 主界面歌词面板的字号（px），写成 --fs-lyric-main。
 *   lyricMini —— 迷你窗歌词的额外倍率（--lyric-scale）。迷你窗的歌词字号本来
 *                就跟着窗口大小算，所以给的是**倍率**而不是 px ——
 *                给 px 就等于把"窗口拉大、字跟着大"这个行为关掉了。
 */

/* v2.5.6：迷你窗方块那档设置的归一化。
   放在 theme-tokens.js 是因为它跟主题里那个 miniArt 是**同一件事的两面**
   （主题自带一份 / 全局覆盖一份），归一化规则必须只有一份 ——
   两处各写一份的话，迟早一份改了另一份没改。 */
import { normalizeMiniArtPref } from './theme-tokens.js';

/** 设置存的那把钥匙（唯一真源，js/library.js 从这里 import） */
export const LS_SETTINGS = 'anplayer.settings.v1';

/** 曲库那把钥匙。这里只用来兜底读，见 readAppearance 的说明。 */
export const LS_LIBRARY = 'anplayer.library.v1';

/** 配色模式：'auto' = 跟主题自己声明的那个 */
export const MODE_CHOICES = [
  { key: 'auto',  label: '跟随主题', desc: '主题是什么明暗就用什么' },
  { key: 'light', label: '浅色',     desc: '强制用浅色那套配色' },
  { key: 'dark',  label: '深色',     desc: '强制用深色那套配色' },
];

export const MODE_CHOICE_KEYS = MODE_CHOICES.map((m) => m.key);

/** 每一项：[最小, 最大, 步长] */
export const FONT_RANGES = {
  ui:        [0.85, 1.4, 0.05],
  lyricMain: [12, 30, 1],
  lyricMini: [0.7, 1.6, 0.05],
};

/** 默认值就是 v1.7.4 的行为（UI 不缩放、歌词 17px、小窗按窗口自适应） */
export const DEFAULT_FONT = { ui: 1, lyricMain: 17, lyricMini: 1 };

function clampNum(v, lo, hi, dflt) {
  const n = Number(v);
  if (!isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

/** 把一份（可能是手改过的 / 老版本留下的）字号设置规范成合法值 */
export function normalizeFont(raw) {
  const f = (raw && typeof raw === 'object') ? raw : {};
  return {
    ui: clampNum(f.ui, FONT_RANGES.ui[0], FONT_RANGES.ui[1], DEFAULT_FONT.ui),
    lyricMain: Math.round(clampNum(f.lyricMain, FONT_RANGES.lyricMain[0], FONT_RANGES.lyricMain[1], DEFAULT_FONT.lyricMain)),
    lyricMini: clampNum(f.lyricMini, FONT_RANGES.lyricMini[0], FONT_RANGES.lyricMini[1], DEFAULT_FONT.lyricMini),
  };
}

export function normalizeMode(v) {
  return MODE_CHOICE_KEYS.includes(v) ? v : 'auto';
}

/* ── v2.5.8：歌词文字风格（借 JIZURA 的「文字の加工」词汇）────────
   '' = 标准（现状的样子）；neon = 霓虹发光；karaoke = 逐字填充；
   outline = 袋文字（描边）。
   白名单归一化：设置被手改/老版本留了脏值时退回标准，
   而不是把任意字符串塞进 data-lyfx（那等于让 CSS 选择器吃脏数据）。 */
export const LYRIC_FX_KEYS = ['', 'neon', 'karaoke', 'outline', 'shadow', 'marker'];
export function normalizeLyricFx(v) {
  return LYRIC_FX_KEYS.includes(v) ? v : '';
}

/**
 * 读当前的外观偏好。**不抛异常**：storage 被清、被手改、或者
 * 曲线库还没写进去，都退回默认值 —— 这个函数在窗口启动的第一屏就要用，
 * 为了一份读坏的设置把界面卡掉不值得。
 *
 * 读的必须是**设置那把钥匙**（LS_SETTINGS），不是曲库那把。见文件头那段。
 * 读不到才退回去看一眼曲库存档里的 settings —— 那是为了兜住手改过 /
 * 极老版本的存档，不是日常路径。
 */
export function readAppearance() {
  let s = null;
  try {
    const raw = localStorage.getItem(LS_SETTINGS);
    if (raw) {
      const d = JSON.parse(raw);
      if (d && typeof d === 'object' && !Array.isArray(d)) s = d;
    }
  } catch (_) { s = null; }
  if (!s) {
    try {
      const raw = localStorage.getItem(LS_LIBRARY);
      if (raw) {
        const d = JSON.parse(raw);
        if (d && d.settings && typeof d.settings === 'object') s = d.settings;
      }
    } catch (_) { /* 用默认 */ }
  }
  const o = s || {};
  return {
    mode: normalizeMode(o.themeMode),
    font: normalizeFont(o.font),
    lyricFont: normalizeLyricFont(o.lyricFont),
    /* ★ v2.5.8：歌词文字风格（标准/霓虹/卡拉OK/描边）。 */
    lyricFx: normalizeLyricFx(o.lyricFx),
    /* ★ v2.5.6：迷你窗方块显示什么（全局设置）。
       迷你窗是**另一个渲染进程**，它读不到主窗口的内存状态，
       只能自己从这份存档里读 —— 所以这个键必须走 readAppearance
       （主窗口和迷你窗共用的那把读设置入口）。 */
    miniArt: normalizeMiniArtPref(o.miniArt)
  };
}

/**
 * 歌词字体归一化。两种形态，性质完全不同，别混：
 *   · 系统字体的**族名**（'Microsoft YaHei UI'）—— 直接当 font-family 用；
 *   · 用户自选的**字体文件路径**（'C:\\...\\某某.ttf'）—— 族名是未知的，
 *     必须先 @font-face 注册，给它起一个自己的族名。
 * 判据就是「长得像路径吗」：有盘符、有斜杠、或者以字体扩展名结尾。
 * 混为一谈的后果是：把路径当族名塞进 font-family，浏览器静默不生效，
 * 用户看到的是「我选的字体没反应」—— 而界面上一句提示都没有。
 */
export function normalizeLyricFont(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  if (s.length > 260) return '';                 // 明显不是族名
  if (/[\\/]/.test(s) || /\.(ttf|otf|woff2?|ttc)$/i.test(s)) return s;
  /* 系统族名：只放过看起来合法的（字母数字、空格、连字符）。
     含分号 / 花括号 / 引号的直接拒掉 —— 那不是族名，是想往 CSS 里塞东西。 */
  if (!/^[\w \-()一-鿿]{1,60}$/.test(s)) return '';
  return s;
}

/** 字体族名要 quote 一下：族名里有空格（'Microsoft YaHei'）不 quote 会解析错。 */
export function lyricFontFamily(raw) {
  const s = normalizeLyricFont(raw);
  if (!s) return '';
  if (/[\\/]/.test(s)) return '"anp-lyric-user"';   // 自选文件的族名，见 fontFaceFor
  return '"' + s.replace(/"/g, '') + '"';
}

/** 自选字体文件 → 注入一条 @font-face。重复调不会重复插。 */
export function fontFaceFor(raw) {
  const s = normalizeLyricFont(raw);
  if (!s || !/[\\/]/.test(s)) return '';            // 系统字体不需要 @font-face
  const id = 'anp-lyric-ff';
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('style');
    el.id = id;
    document.head.appendChild(el);
  }
  /* 路径要转成 file:// URL 并把反斜杠换成正斜杠；
     路径里的引号和反斜杠会截断 CSS url()，所以顺手编码一下。 */
  const url = 'file:///' + s.replace(/\\/g, '/').replace(/"/g, '%22').replace(/'/g, '%27');
  el.textContent = `@font-face{font-family:"anp-lyric-user";src:url("${url}") format("truetype");font-display:swap;}`;
  return 'anp-lyric-user';
}

/**
 * 把外观偏好写进 CSS 变量。
 *
 * opts.appEl —— 主窗口那个根元素（index.html 的 #app）。给了就顺便
 *   用 zoom 缩放整个 UI。迷你窗**不要**传 —— 它的字号本来就是按
 *   窗口尺寸算的，再叠一层 zoom 会让内容撑出窗口（100vh 不跟着缩）。
 */
export function applyAppearance(app, opts) {
  const mode = normalizeMode(app && app.mode);
  const font = normalizeFont(app && app.font);
  const root = document.documentElement;

  root.style.setProperty('--ui-scale', String(font.ui));
  root.style.setProperty('--lyric-scale', String(font.lyricMini));
  root.style.setProperty('--fs-lyric-main', font.lyricMain + 'px');
  /* 歌词字体（v2.0.5）。空串 = 跟随主题（CSS 里不给 font-family，
     歌词就用 --font 那一套）。有值时写 --lyric-font-family，
     由 CSS 在 .ly-line / .mini-lyric 上消费。
     —— 放这里而不是 app.js，是因为迷你窗没有内存源、只能读档 +
     storage 事件自己跟（见文件头），放主进程就等于两边各写一份。 */
  const lf = normalizeLyricFont(app && app.lyricFont);
  if (lf) {
    /* 自选文件要先注册 @font-face，否则它只是个未定义的族名。 */
    const fam = fontFaceFor(lf);
    root.style.setProperty('--lyric-font-family', fam || ('"' + lf + '"'));
  } else {
    root.style.removeProperty('--lyric-font-family');
  }

  /* 主窗口 UI 的字号倍率。
     之前这里用 zoom 缩放整个 #app，但 zoom 会把 #app 当成一张图放大，
     而窗口视口尺寸没变，右侧/下侧内容会被切出屏幕外（关闭按钮消失 /
     播放栏少一截）。改成让 CSS 变量 --ui-scale 真正生效：把字号相关的
     px 都乘上这个倍率，只缩放文字而不缩放整体布局。 */
  const el = opts && opts.appEl;
  if (el) {
    el.style.removeProperty('zoom');
    el.style.removeProperty('width');
    el.style.removeProperty('height');
  }

  root.setAttribute('data-font-ui', font.ui.toFixed(2));
  /* v2.5.8：歌词文字风格写在 <html data-lyfx> 上，CSS 按属性值分流。
     ★ 空串要**移除**属性而不是留着 —— data-lyfx="" 和没有这个属性
     在 CSS 选择器里等价（[data-lyfx="neon"] 都不命中），但留着会让
     「现在到底是什么风格」在 DOM 上看不出干净的状态。 */
  const fx = normalizeLyricFx(app && app.lyricFx);
  if (fx) root.setAttribute('data-lyfx', fx);
  else root.removeAttribute('data-lyfx');
  return { mode, font, lyricFx: fx };
}

/** 主界面歌词：以基准字号算出来的几个档（CSS 里也用同一组比例） */
export const LYRIC_RATIO = { active: 1.18, plain: 0.82 };
