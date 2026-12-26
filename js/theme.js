/**
 * NekomiMusicPlayer · 主题引擎
 *
 * 职责只有三件：
 *   1. 管住「当前主题是什么」（内置 + 用户自建）
 *   2. 把主题的令牌写进 :root 的 CSS 变量
 *   3. 存下来，下次打开还在
 *
 * 不做 UI。设置页只负责把主题列出来让人点。
 */

import {
  TOKENS, TOKEN_KEYS, TOKEN_BY_KEY, TOKEN_GROUPS, EXTRA_KEYS,
  IMAGE_SLOTS, IMAGE_SLOT_KEYS, IMAGE_BY_KEY, IMAGE_FITS, validateImages,
  imageCssVars, imageSlotFlags, imageSrc, isFileRec, isColorRec, normalizeImageRec,
  validateTheme, serializeTheme, auditTheme, tokensFrom, readableOn,
  parseColor, toCss, toHex, mix, shade, contrast, luminance,
  /* v1.8：一个主题按「界面 × 模式」放好几套配色，这里是取用的入口 */
  paletteFor, basePaletteFor, storedPalette, setStoredPalette, derivePalette,
  SURFACES, SURFACE_KEYS, SURFACE_BY_KEY, MODES, MODE_LABEL, otherMode,
  MINI_ART_MODES, MINI_ART_KEYS, DEFAULT_MINI_ART, normalizeMiniArt,
  /* v2.5.6：全局设置那两把（'跟随主题' 那一档 + 生效值计算） */
  normalizeMiniArtPref, effectiveMiniArt,
  /* v1.8.2：设置页的两个大类各自能调哪些令牌 */
  MINI_TOKEN_KEYS, MINI_TOKENS, editableTokensOf,
  imageSlotsOf, rgbToHsl, hslToRgb, shiftHueJs
} from './theme-tokens.js';

const LS_THEMES = 'anplayer.themes.v1';

/* 主题图片槽位的本地文件引用（rec.file）要变成能加载的东西，得走
   anp-art:// 自定义协议 —— 那是渲染进程唯一能读本地任意路径的通道。
   桥只在播放器窗口里有；工坊窗口是另一份 preload，它自己实现了
   同一个 artUrl（见 theme-studio.html 顶部），两边算出来的 URL 逐字相同。

   没桥时（比如直接用浏览器打开 theme.js 跑测试）返回空串，
   调用方会把那个槽位当没有 —— 不显示图，也不报错。 */
export function artUrlOf(absPath) {
  const anp = (typeof window !== 'undefined') ? window.anp : null;
  return (anp && typeof anp.artUrl === 'function') ? anp.artUrl(absPath) : '';
}

/* 写进 :root 的样式表 id。用一张专门的 <style> 而不是改内联 style，
   这样优先级天然高于 :root 默认值，又不用 !important。 */
const STYLE_ID = 'anplayer-theme-vars';

/* 图片槽位的变量单独一张 <style>：颜色和图片是两件事，
   分开写的好处是换主题时不会把几十 KB 的 dataURL 重新拼一遍字符串。 */
const IMG_STYLE_ID = 'anplayer-theme-imgs';

/* ══════════════════ 内置主题 ══════════════════ */

/**
 * 内置主题。
 * 只写「和默认不一样」的令牌，其余用 tokensFrom 兜底 —— 这样以后
 * 加新令牌时，内置主题不会因为没写而缺一块。
 */
function builtinThemes() {
  return [
    {
      id: 'builtin-default',
      name: '墨青（默认）',
      mode: 'light',
      builtin: true,
      desc: '中性浅色 + 单一墨青强调色，最耐看',
      tokens: tokensFrom({})
    },
    {
      id: 'builtin-dusk',
      name: '暮色',
      mode: 'dark',
      builtin: true,
      desc: '深灰蓝底，夜里看眼睛舒服',
      tokens: tokensFrom({
        '--bg':          '#15181b',
        '--bg-tint':     '#1b1f23',
        '--panel':       '#1f2429',
        '--panel-2':     '#242a2f',
        '--panel-hover': '#2a3137',
        '--surface-white': '#e8edf0',

        '--line':        '#2c3339',
        '--line-soft':   '#252b30',
        '--line-strong': '#3a434a',

        '--text':        '#e6ebee',
        '--text-2':      '#a4afb7',
        '--text-3':      '#74808a',

        '--accent':      '#4aa8a2',
        '--accent-hi':   '#5fbfb8',
        '--accent-lo':   '#3a8a85',
        '--accent-soft': '#1e3235',
        '--on-accent':   '#0d1416',

        '--danger':      '#e0705f',
        '--warn':        '#d9a441',
        '--ok':          '#65b57f',

        /* 暗色下「墨叠」要反过来 —— 用白色低透明才压得亮 */
        '--ink-a1':      'rgba(255,255,255,.045)',
        '--ink-a2':      'rgba(255,255,255,.06)',
        '--ink-a3':      'rgba(255,255,255,.08)',
        '--ink-a4':      'rgba(255,255,255,.1)',
        '--ink-a5':      'rgba(6,9,11,.92)',
        '--rise-a1':     'rgba(255,255,255,.05)',
        '--rise-a2':     'rgba(255,255,255,.06)',
        '--rise-a3':     'rgba(255,255,255,.07)',
        '--on-accent-2': 'rgba(13,20,22,.68)',
        '--on-accent-3': 'rgba(13,20,22,.2)',
        '--on-ink-a1':   'rgba(255,255,255,.72)',
        '--on-ink-a2':   'rgba(255,255,255,.85)',

        '--scroll':      '#3a434a',
        '--scroll-hi':   '#4b565e',
        '--ink-shadow':  'rgba(0,0,0,.5)',
        '--accent-glow': 'rgba(74,168,162,.35)',
        '--accent-glow-2': 'rgba(74,168,162,.3)',
        '--danger-soft':   'rgba(224,112,95,.16)',
        '--danger-soft-2': 'rgba(224,112,95,.12)',
        '--glass':       'rgba(21,24,27,.76)',

        '--shadow-sm': '0 1px 2px rgba(0,0,0,.3), 0 1px 3px rgba(0,0,0,.22)',
        '--shadow':    '0 4px 16px rgba(0,0,0,.38), 0 1px 3px rgba(0,0,0,.26)',
        '--shadow-lg': '0 12px 40px rgba(0,0,0,.55)'
      })
    },
    {
      id: 'builtin-paper',
      name: '宣纸',
      mode: 'light',
      builtin: true,
      desc: '暖米底 + 赭石色，像旧书页',
      tokens: tokensFrom({
        '--bg':          '#f6f1e7',
        '--bg-tint':     '#efe8db',
        '--panel':       '#fffdf8',
        '--panel-2':     '#fbf7ee',
        '--panel-hover': '#f4ede0',
        '--surface-white': '#fffdf8',

        '--line':        '#e5dccb',
        '--line-soft':   '#efe8db',
        '--line-strong': '#d2c5ad',

        '--text':        '#2e2820',
        '--text-2':      '#6b6055',
        '--text-3':      '#9b8f80',

        '--accent':      '#9c5b34',
        '--accent-hi':   '#b56c40',
        '--accent-lo':   '#7d4626',
        '--accent-soft': '#f2e4d5',
        '--on-accent':   '#fffaf3',

        '--danger':      '#b04a3a',
        '--warn':        '#a87a22',
        '--ok':          '#5d7d45',

        '--ink-a1': 'rgba(70,55,35,.05)',
        '--ink-a2': 'rgba(70,55,35,.07)',
        '--ink-a3': 'rgba(70,55,35,.09)',
        '--ink-a4': 'rgba(70,55,35,.11)',
        '--rise-a1': 'rgba(255,253,248,.75)',
        '--rise-a2': 'rgba(255,253,248,.8)',
        '--rise-a3': 'rgba(255,253,248,.85)',

        '--scroll':      '#d2c5ad',
        '--scroll-hi':   '#bcab8e',
        '--accent-glow': 'rgba(156,91,52,.34)',
        '--accent-glow-2': 'rgba(156,91,52,.28)',
        '--glass':       'rgba(246,241,231,.76)'
      })
    },
    {
      id: 'builtin-mint',
      name: '薄荷',
      mode: 'light',
      builtin: true,
      desc: '冷白 + 青绿，干净清爽',
      tokens: tokensFrom({
        '--bg':          '#f1f6f5',
        '--bg-tint':     '#e6efee',
        '--panel':       '#ffffff',
        '--panel-2':     '#f8fcfb',
        '--panel-hover': '#eef6f5',

        '--line':        '#dbe8e6',
        '--line-soft':   '#e8f1f0',
        '--line-strong': '#c3d8d5',

        '--text':        '#16211f',
        '--text-2':      '#546663',
        '--text-3':      '#879894',

        /* #12908a 上放白字只有 3.9:1，不达标。
           压深一档到 #0d7a75，白字能到 4.9:1 —— 深色主色配白字才稳。 */
        '--accent':      '#0d7a75',
        '--accent-hi':   '#12908a',
        '--accent-lo':   '#095e5a',
        '--accent-soft': '#d9f0ee',
        '--on-accent':   '#ffffff',

        '--scroll':      '#c3d8d5',
        '--scroll-hi':   '#a8c4c0',
        '--accent-glow': 'rgba(13,122,117,.34)',
        '--accent-glow-2': 'rgba(13,122,117,.28)',
        '--glass':       'rgba(241,246,245,.76)'
      })
    },
    {
      id: 'builtin-sakura',
      name: '夜樱',
      mode: 'dark',
      builtin: true,
      desc: '深紫底 + 樱粉，柔和不刺眼',
      tokens: tokensFrom({
        '--bg':          '#191622',
        '--bg-tint':     '#201c2b',
        '--panel':       '#241f31',
        '--panel-2':     '#2a2438',
        '--panel-hover': '#312a41',
        '--surface-white': '#f3eef7',

        '--line':        '#332c45',
        '--line-soft':   '#2b2539',
        '--line-strong': '#433a58',

        '--text':        '#ece6f2',
        '--text-2':      '#ada3bd',
        '--text-3':      '#7d7490',

        '--accent':      '#e07fa8',
        '--accent-hi':   '#ef93b8',
        '--accent-lo':   '#c4628a',
        '--accent-soft': '#3a2436',
        '--on-accent':   '#241521',

        '--danger':      '#e6786b',
        '--warn':        '#daa94f',
        '--ok':          '#7cbb8d',

        '--ink-a1': 'rgba(255,255,255,.045)',
        '--ink-a2': 'rgba(255,255,255,.065)',
        '--ink-a3': 'rgba(255,255,255,.085)',
        '--ink-a4': 'rgba(255,255,255,.105)',
        '--ink-a5': 'rgba(10,7,16,.92)',
        '--rise-a1': 'rgba(255,255,255,.05)',
        '--rise-a2': 'rgba(255,255,255,.06)',
        '--rise-a3': 'rgba(255,255,255,.075)',
        '--on-accent-2': 'rgba(36,21,33,.7)',
        '--on-accent-3': 'rgba(36,21,33,.22)',

        '--scroll':      '#433a58',
        '--scroll-hi':   '#564a70',
        '--ink-shadow':  'rgba(0,0,0,.5)',
        '--accent-glow': 'rgba(224,127,168,.34)',
        '--accent-glow-2': 'rgba(224,127,168,.28)',
        '--danger-soft':   'rgba(230,120,107,.16)',
        '--danger-soft-2': 'rgba(230,120,107,.12)',
        '--glass':       'rgba(25,22,34,.78)',

        '--shadow-sm': '0 1px 2px rgba(0,0,0,.32), 0 1px 3px rgba(0,0,0,.24)',
        '--shadow':    '0 4px 16px rgba(0,0,0,.4), 0 1px 3px rgba(0,0,0,.28)',
        '--shadow-lg': '0 12px 40px rgba(0,0,0,.58)'
      })
    }
  ];
}

/* ══════════════════ 主题管理 ══════════════════ */

export class ThemeManager extends EventTarget {
  constructor() {
    super();
    this.builtin = builtinThemes();
    /** @type {Array<object>} 用户自建/导入的主题 */
    this.custom = [];
    this.currentId = 'builtin-default';
    /** 强制走的明暗（null = 跟主题自己的 mode）。见 setMode() */
    this.mode = null;
    this._el = null;
  }

  load() {
    try {
      const raw = localStorage.getItem(LS_THEMES);
      if (raw) {
        const d = JSON.parse(raw);
        if (d && Array.isArray(d.custom)) {
          // 存进来的时候是干净的，但用户手改过 storage 就可能坏 —— 再校验一次
          this.custom = d.custom
            .map((t) => { const v = validateTheme(t); return v.ok ? v.theme : null; })
            .filter(Boolean);
        }
        if (d && d.currentId) this.currentId = String(d.currentId);
      }
    } catch (e) { console.warn('[theme] 自定义主题读取失败', e); }
    return this;
  }

  save() {
    try {
      localStorage.setItem(LS_THEMES, JSON.stringify({
        v: 1,
        currentId: this.currentId,
        custom: this.custom
      }));
    } catch (e) { console.warn('[theme] 主题保存失败', e); }
  }

  /** 全部主题：内置在前，自建在后 */
  all() { return [...this.builtin, ...this.custom]; }

  get(id) { return this.all().find((t) => t.id === id) || null; }

  current() { return this.get(this.currentId) || this.builtin[0]; }

  /* ── 配色模式（明暗） ──

     主题自己带着 mode = 它是为哪种明暗设计的。但用户可以在设置里强制
     走另一套（同一个主题、两套配色），所以这里多一个**覆盖**：
       null      → 跟主题自己的 mode（默认）
       'light'   → 强制走浅色那套（缺了就由深色那套推出来）
       'dark'    → 强制走深色那套
     mini 窗口和主窗口读的是同一份存档，所以这个覆盖值不从这里存 ——
     由调用方（app.js / mini.js）从设置里读出来再 setMode()，
     免得两个窗口各自往主题存储里写。 */
  setMode(mode) {
    this.mode = MODES.includes(mode) ? mode : null;
    return this;
  }

  /** 这个主题当前该用哪个模式 */
  activeMode(theme) {
    const t = theme || this.current();
    return this.mode || (t && t.mode) || 'light';
  }

  /**
   * 得到某个界面 + 模式真正生效的完整令牌表（已补全缺失项）。
   * 不传 surface / mode 就是「主界面 + 当前模式」—— 也就是这个主题
   * 在播放器里实际画出来的那一套。
   */
  resolvedTokens(theme, opts) {
    const t = theme || this.current();
    const surface = (opts && opts.surface) || 'main';
    const mode = (opts && opts.mode) || this.activeMode(t);
    return paletteFor(t, surface, mode);
  }

  /**
   * 得到主题里实际生效的图片槽位。
   * 走一遍 validateImages：storage 可能被手改过，坏图不能进 DOM。
   * 没有图的主题返回 {}（不是 null），调用方不用到处判空。
   */
  resolvedImages(theme) {
    const t = theme || this.current();
    return validateImages(t.images);
  }

  /**
   * 把主题展开成一份「自带全部令牌」的完整对象。
   *
   * 和 get() 的区别：get() 拿到的是原始定义（内置主题只写了差异），
   * 这里是展开后的成品。要把它交给外部（主题工坊、导出文件）时必须用这个，
   * 否则对方拿到的是一个缺令牌的半成品。
   *
   * v1.8 起还带上 surfaces（另外几套配色）和 miniArt —— 工坊要能拿到
   * 整套东西接着改，不能只给它基准那一份。tokens 仍然是「主界面 +
   * 当前模式」，老调用方（主题卡片色板、导出）读它都还是对的。
   */
  resolvedTheme(id) {
    const t = this.get(id || this.currentId) || this.builtin[0];
    const out = {
      id: t.id,
      name: t.name,
      mode: t.mode,
      builtin: !!t.builtin,
      author: t.author || '',
      desc: t.desc || '',
      created: t.created || Date.now(),
      miniArt: normalizeMiniArt(t.miniArt),
      tokens: this.resolvedTokens(t, { surface: 'main', mode: t.mode }),
      images: this.resolvedImages(t)
    };
    // 另外几套配色：深拷一份给出去，外面改了不该影响引擎里这份
    const sf = cloneSurfaces(t.surfaces);
    if (Object.keys(sf).length) out.surfaces = sf;
    return out;
  }

  /* ── 应用 ── */

  /**
   * 把主题写进 DOM。
   * 只写主题真正定义了值的令牌 —— 没定义的交给 :root 默认值，
   * 这样以后加新令牌，旧主题也不会突然缺一块。
   *
   * opts.silent  —— 只套用、不写回 localStorage。
   *   给迷你窗用的：它和主窗口同源，共享同一份 storage，读得到当前主题，
   *   但它只是个显示窗，没资格决定「当前主题是什么」。不静默的话它会把自己
   *   读到的主题再存一遍，和主窗口对着写 —— 数据看起来一样，语义上是错的。
   *
   * opts.surface —— 'main'（默认）| 'mini'。
   *   同一个主题里主界面和迷你窗各有一套配色。两个窗口是**两份文档**，
   *   各自往自己的 :root 写自己那套就行 —— 迷你窗加载的 css/mini.css
   *   用的变量名和主窗口一模一样，它不需要知道"这是另一套"。
   *
   * opts.mode —— 覆盖明暗。不传就用这个管理器上的 setMode()（再退到主题自己的 mode）。
   */
  apply(id, opts) {
    const theme = this.get(id) || this.builtin[0];
    this.currentId = theme.id;

    const surface = (opts && opts.surface) === 'mini' ? 'mini' : 'main';
    const mode = ((opts && opts.mode) || this.mode || theme.mode) === 'dark' ? 'dark' : 'light';
    const tokens = this.resolvedTokens(theme, { surface, mode });
    const lines = [];
    for (const [k, v] of Object.entries(tokens)) lines.push(`  ${k}: ${v};`);

    if (!this._el) {
      this._el = document.getElementById(STYLE_ID);
      if (!this._el) {
        this._el = document.createElement('style');
        this._el.id = STYLE_ID;
        document.head.appendChild(this._el);
      }
    }
    this._el.textContent = `:root {\n${lines.join('\n')}\n}`;

    // 图片槽位（用户自定义 UI 图）
    this._applyImages(opts?.images === false ? { images: {} } : theme);

    // 让原生控件（滚动条、表单、以及 titlebar 之类的系统绘制）也跟着走
    const root = document.documentElement;
    root.style.colorScheme = mode === 'dark' ? 'dark' : 'light';
    root.setAttribute('data-theme', theme.id);
    root.setAttribute('data-theme-mode', mode);
    /* 这套配色是给哪个窗口用的。CSS 目前不靠它分流（分流靠窗口本身加载了
       哪份样式表），但留着它，出问题时在开发者工具里一眼能看出
       "小窗到底套上了没"，比翻代码快。 */
    root.setAttribute('data-surface', surface);
    /* 迷你窗方块里放专辑封面还是主题图。挂在 <html> 上而不是给 .mini-art
       加类：主题一换、或者用户在工坊里一拨开关，样式立刻生效，
       不用等 JS 去重画那块方块（见 css/mini.css 里那两条规则）。 */
    root.setAttribute('data-mini-art', normalizeMiniArt(theme.miniArt));

    // 移动端/桌面浏览器的 theme-color（窗口标题栏在支持的环境下会跟着变）
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'theme-color');
      document.head.appendChild(meta);
    }
    meta.setAttribute('content', tokens['--bg'] || '');
    /* 无边框窗口的系统蓝边不会跟着 CSS 走。把当前底色交给主进程，
       让边框和窗口底色跟主题一致。浏览器里打开时没有这座桥，直接跳过。 */
    try {
      const parsed = parseColor(tokens['--bg'] || '');
      if (parsed && window.anp && typeof window.anp.winChrome === 'function') {
        window.anp.winChrome(toHex(parsed));
      }
    } catch (_) { /* 边框没跟上时，界面本身仍然可用 */ }

    if (!(opts && opts.silent)) this.save();
    this.dispatchEvent(new CustomEvent('theme', { detail: { theme, surface, mode } }));
    return theme;
  }

  /* ── 图片槽位 ── */

  /**
   * 把主题带的图片写进 DOM。
   *
   * 每个槽位在 <html> 上打一个 data-img-<槽位>="1" 开关，css/style.css
   * 里所有图片层都挂在 html[data-img-xx="1"] 之下。没配图的槽位开关是 "0"，
   * 那些规则一条都不命中 —— 所以不配图的主题不会多出任何图层，
   * 也不会有额外的合成开销。
   *
   * 图本身和它的尺寸/透明度/模糊/暗化都写成 CSS 变量，CSS 里因此
   * 不需要出现任何裸色值，主题换色照样能染上这些图层。
   */
  _applyImages(theme) {
    const imgs = this.resolvedImages(theme);

    if (!this._imgEl) {
      this._imgEl = document.getElementById(IMG_STYLE_ID);
      if (!this._imgEl) {
        this._imgEl = document.createElement('style');
        this._imgEl.id = IMG_STYLE_ID;
        document.head.appendChild(this._imgEl);
      }
    }

    const root = document.documentElement;
    const flags = imageSlotFlags(imgs);
    for (const k of IMAGE_SLOT_KEYS) root.setAttribute('data-img-' + k, flags[k] ? '1' : '0');
    root.setAttribute('data-img-count', String(Object.keys(imgs).length));

    const lines = imageCssVars(imgs, { fileUrl: artUrlOf }).map((v) => `  --${v.name}: ${v.value};`);
    this._imgEl.textContent = `:root {\n${lines.join('\n')}\n}`;
  }

  /* ── 增删改 ── */

  /** 把一个（已校验的）主题加进来；同 id 就覆盖。返回主题。 */
  upsert(theme) {
    if (!theme || !theme.id) return null;
    // 入口处再洗一遍图片：坏了就丢，绝不让一张读不出来的图进 storage
    theme.images = validateImages(theme.images);
    const i = this.custom.findIndex((t) => t.id === theme.id);
    if (i >= 0) this.custom[i] = theme; else this.custom.push(theme);
    this.save();
    this.dispatchEvent(new CustomEvent('themes'));
    return theme;
  }

  /** 从外部 json 文本导入。返回 { ok, theme, errors, warnings } */
  importFromText(text) {
    let raw;
    try { raw = JSON.parse(text); }
    catch (e) { return { ok: false, errors: ['这个文件不是合法的 JSON：' + e.message], warnings: [] }; }

    const v = validateTheme(raw);
    if (!v.ok) return v;

    // 内置主题不允许被顶掉：换个 id 存成自建副本
    if (this.builtin.some((b) => b.id === v.theme.id)) {
      v.theme.id = 'custom-' + Date.now().toString(36);
      v.theme.builtin = false;
      v.warnings.push('主题 id 与内置主题重名，已存为副本');
    }
    v.theme.builtin = false;
    return v;
  }

  remove(id) {
    const t = this.get(id);
    if (!t || t.builtin) return false;
    this.custom = this.custom.filter((x) => x.id !== id);
    this.save();
    this.dispatchEvent(new CustomEvent('themes'));
    return true;
  }

  duplicate(id) {
    const t = this.get(id);
    if (!t) return null;
    const copy = {
      id: 'custom-' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36),
      name: t.name + ' 副本',
      mode: t.mode,
      builtin: false,
      author: t.author || '',
      desc: t.desc || '',
      created: Date.now(),
      tokens: { ...this.resolvedTokens(t, { surface: 'main', mode: t.mode }) },
      // 图片跟着复制：用户复制一个主题的意图通常是「在它基础上改」
      images: cloneImages(this.resolvedImages(t))
    };
    // 另外几套配色和小窗方块的内容也跟着 —— 否则复制出来的主题
    // 一切到深色就变成一份推出来的配色，用户得重新调一遍
    const sf = cloneSurfaces(t.surfaces);
    if (Object.keys(sf).length) copy.surfaces = sf;
    if (t.miniArt) copy.miniArt = normalizeMiniArt(t.miniArt);
    this.upsert(copy);
    return copy;
  }

  /** 从头造一个新主题：拿当前主题当底，换名字，改几个色好认出来 */
  createBlank(baseId) {
    const base = this.get(baseId || this.currentId) || this.builtin[0];
    const tokens = { ...this.resolvedTokens(base) };
    // 主色挪一格色相，让人一眼看出「这是个新主题」而不是没生效
    const shiftHue = (hex, deg) => shiftHueJs(hex, deg);
    tokens['--accent'] = shiftHue(tokens['--accent'], 40);
    tokens['--accent-hi'] = shiftHue(tokens['--accent-hi'], 40);
    tokens['--accent-lo'] = shiftHue(tokens['--accent-lo'], 40);
    tokens['--on-accent'] = readableOn(tokens['--accent']);
    tokens['--accent-soft'] = mix(tokens['--panel'], tokens['--accent'], 0.14);
    tokens['--accent-glow'] = toCss({ ...parseColor(tokens['--accent']), a: 0.34 });
    tokens['--accent-glow-2'] = toCss({ ...parseColor(tokens['--accent']), a: 0.28 });

    const theme = {
      id: 'custom-' + Date.now().toString(36),
      name: '我的主题',
      mode: base.mode,
      builtin: false,
      author: 'neko',
      desc: '',
      created: Date.now(),
      tokens,
      images: cloneImages(this.resolvedImages(base))
    };
    /* 迷你窗那套和小窗方块内容继承过来（主界面的另一模式不继承：
       它的基准已经被挪过色相了，继承一份旧的反而对不上，
       留给 derivePalette 现场推一份更一致）。 */
    if (base.surfaces && base.surfaces.mini) {
      theme.surfaces = { mini: {} };
      for (const [m, rec] of Object.entries(base.surfaces.mini)) {
        theme.surfaces.mini[m] = { ...rec };
      }
    }
    if (base.miniArt) theme.miniArt = normalizeMiniArt(base.miniArt);
    this.upsert(theme);
    return theme;
  }

  /** 让小窗方块换成"用封面"还是"用主题图"（工坊里那个开关，也走这里） */
  setMiniArt(id, v) {
    const t = this.get(id);
    if (!t) return false;
    t.miniArt = normalizeMiniArt(v);
    this.save();
    this.dispatchEvent(new CustomEvent('themes'));
    return true;
  }

  /* ══════════════ 设置页：两个大类的写入口 ══════════════

     工坊那边改的是它自己手里那份副本；设置页改的是**当前主题**本身，
     所以多一道保险：内置主题不允许直接改，先复制成自建副本再写。

     这里只做「改数据」，不碰 CSS —— 主窗口怎么重画由 app.js 决定
     （迷你窗那份不能在这儿套：小窗配色套到主窗口上会把主界面染花）。 */

  /** 拿到可编辑的主题；内置的先复制一份自建副本，返回那个副本 */
  ensureEditable(id) {
    const t = this.get(id || this.currentId);
    if (!t) return null;
    if (!t.builtin) return t;
    return this.duplicate(t.id);
  }

  /**
   * 改某个大类下、某个模式里的一个令牌。
   *
   * 写哪儿由「界面 × 模式」决定，跟引擎的读取规则一一对应：
   *   主界面 + 主题自己声明的模式 → theme.tokens（基准，唯一非稀疏的地方）
   *   另外三套                     → theme.surfaces[界面][模式] 的稀疏差异
   *
   * 值如果正好等于「推出来的底子」，那条差异会被**删掉**而不是留着 ——
   * 主题包不会因为「改回去又改回来」慢慢变胖，导出也还是那么小。
   * 返回 { ok, theme }：theme 是实际被写的那个（内置主题换了副本时就是副本）。
   */
  setToken(id, surface, mode, key, value) {
    const t = this.get(id);
    if (!t || !key) return { ok: false, theme: null };
    const s = SURFACE_KEYS.includes(surface) ? surface : 'main';
    const m = MODES.includes(mode) ? mode : 'light';
    const v = String(value == null ? '' : value).trim();
    if (!v) return { ok: false, theme: null };

    if (s === 'main' && m === (t.mode === 'dark' ? 'dark' : 'light')) {
      if (!t.tokens) t.tokens = {};
      t.tokens[key] = v;
    } else {
      const base = basePaletteFor(t, s, m);
      const cur = Object.assign({}, storedPalette(t, s, m) || {});
      if (base[key] === v) delete cur[key]; else cur[key] = v;
      if (!setStoredPalette(t, s, m, cur)) return { ok: false, theme: null };
    }
    this.save();
    this.dispatchEvent(new CustomEvent('themes'));
    return { ok: true, theme: t };
  }

  /** 这一套（界面 × 模式）里有没有自己的覆盖 */
  hasOverrides(theme, surface, mode) {
    return !!storedPalette(theme || this.current(), surface, mode);
  }

  /** 把这一套的覆盖全清掉 —— 退回「跟着另一套推出来」的状态 */
  resetPalette(id, surface, mode) {
    const t = this.get(id);
    if (!t) return false;
    const s = SURFACE_KEYS.includes(surface) ? surface : 'main';
    const m = MODES.includes(mode) ? mode : 'light';
    if (!setStoredPalette(t, s, m, {})) return false;
    this.save();
    this.dispatchEvent(new CustomEvent('themes'));
    return true;
  }

  /** 换掉一个图片槽位（设置页只用得到 miniart）。rec 传 null = 清空 */
  setImageSlot(id, slotKey, rec) {
    const t = this.get(id);
    const slot = IMAGE_BY_KEY[slotKey];
    if (!t || !slot) return false;
    const images = Object.assign({}, t.images || {});
    if (rec) images[slotKey] = normalizeImageRec(rec, slot);
    else delete images[slotKey];
    t.images = validateImages(images);
    this.save();
    this.dispatchEvent(new CustomEvent('themes'));
    return true;
  }
}

/** 深拷一份另外几套配色（值是字符串，两层浅拷就够） */
function cloneSurfaces(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const sk of SURFACE_KEYS) {
    const sv = src[sk];
    if (!sv || typeof sv !== 'object') continue;
    for (const mk of MODES) {
      if (sv[mk] && typeof sv[mk] === 'object') {
        out[sk] = out[sk] || {};
        out[sk][mk] = { ...sv[mk] };
      }
    }
  }
  return out;
}

/** 深拷一份图片槽位（都是字符串/数字，浅拷一层就够） */
function cloneImages(src) {
  const out = {};
  if (!src) return out;
  for (const k of IMAGE_SLOT_KEYS) if (src[k]) out[k] = { ...src[k] };
  return out;
}

/* 色相旋转 / 色彩空间换算现在住在 js/theme-tokens.js（derivePalette 要用，
   而依赖方向是 theme.js → theme-tokens.js，不能反过来）。这里再导出一次 ——
   工坊（theme-studio.html）和 tools/theme-roundtrip.mjs 一直是从这个文件拿的。 */
export { shiftHueJs, rgbToHsl, hslToRgb };

export {
  serializeTheme, validateTheme, auditTheme, tokensFrom, readableOn,
  parseColor, toCss, toHex, mix, shade, contrast, luminance,
  validateImages, imageCssVars, imageSlotFlags, imageSrc, isFileRec, isColorRec,
  IMAGE_SLOTS, IMAGE_SLOT_KEYS, IMAGE_BY_KEY, IMAGE_FITS,
  TOKENS, TOKEN_KEYS, TOKEN_BY_KEY, TOKEN_GROUPS, EXTRA_KEYS,
  /* v1.8：按界面 / 模式取配色的那套 API —— 工坊和设置页要用 */
  paletteFor, basePaletteFor, storedPalette, setStoredPalette, derivePalette,
  SURFACES, SURFACE_KEYS, SURFACE_BY_KEY, MODES, MODE_LABEL, otherMode,
  MINI_ART_MODES, MINI_ART_KEYS, DEFAULT_MINI_ART, normalizeMiniArt,
  /* v2.5.6：全局设置那两把（'跟随主题' 那一档 + 生效值计算） */
  normalizeMiniArtPref, effectiveMiniArt,
  /* v1.8.2：两个大类各自的可编辑令牌（设置页照着渲染滑块） */
  MINI_TOKEN_KEYS, MINI_TOKENS, editableTokensOf,
  normalizeImageRec,
  imageSlotsOf
};
