/* 交付包抽查：把包里的文件**真读出来**验内容，不是搜字符串。
 *
 * 搜字符串的好处是快，坏处是：别的文件 require 一下、或者注释里提一嘴，
 * 就能凑出一个假阳性。所以这里把关键文件从 app.asar 里抽出来真加载一遍。
 *
 * 版本号一律以项目 package.json 为准（不写死），所以升版不用改这里。
 *
 * 用法：node tools/dev/pkg-spot.mjs [交付目录]，默认使用 package.json 的构建目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const source = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const dir = process.argv[2] || source.build.directories.output;
const asar = path.join(ROOT, dir, 'win-unpacked', 'resources', 'app.asar');

let pass = 0, fail = 0;
const ok = (label, cond, extra) => {
  if (cond) { pass++; return; }
  fail++;
  console.log(`  ✗ ${label}` + (extra !== undefined ? `  ⟨${JSON.stringify(extra)}⟩` : ''));
};

if (!fs.existsSync(asar)) { console.log('找不到 ' + asar); process.exit(1); }
const { listPackage, extractFile } = await import('@electron/asar');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anplayer-pkg-'));
fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"type":"module"}');

/* ── 1. 条目表：这一版新增的文件必须真的在包里 ── */
console.log('── 包内条目 ──');
/* 这两个是 v2.0.0 新增的，性质都是「漏了就一定崩」：
     · sys-icons.js 在**根目录**，js 那条通配盖不到，必须显式进白名单；
       漏了 → 主进程第一句 require 就抛，连窗口都出不来。
     · js/mediasession.js 被 app.js import，漏了 → 白屏。 */
const entries = listPackage(asar).map((s) => s.replace(/\\/g, '/').replace(/^\//, ''));
for (const f of ['js/appearance.js', 'js/theme-tokens.js', 'js/theme.js', 'js/mini.js',
  'js/pinyin.js', 'js/mediasession.js', 'sys-icons.js', 'js/album-artwork.js',
  'js/listening-mix.js', 'css/library.css',
  'js/atlas-model.js', 'js/atlas-view.js', 'js/atlas.js', 'js/immersive.js',
  'js/postcard.js', 'js/postcard-art.js', 'css/atlas.css', 'css/immersive.css',
  'css/postcard.css', 'assets/atlas-sky.jpg',
  'profile-path.js', 'js/simple-mode.js', 'css/nekomi.css', 'assets/sleeve.svg', 'assets/nekomi.svg',
  'js/listening-desk.js', 'js/desk-controls.js', 'js/sound-bookmarks.js', 'js/bookmark-editor.js',
  'js/quick-find.js', 'css/listening-desk.css', 'css/quick-find.css', 'assets/nekomi.png', 'assets/nekomi.ico',
  'theme-studio.html', 'mini.html', 'css/mini.css', 'css/style.css', 'README.txt']) {
  const inAsar = entries.includes(f);
  if (f === 'README.txt') {
    /* README 走 extraFiles，落在 exe 旁边而不是 asar 里 ——
       拿它验 asar 条目会永远 NG，那是判据写错了，不是包错了。 */
    ok('包外 README.txt 在（extraFiles）', fs.existsSync(path.join(ROOT, dir, 'win-unpacked', 'README.txt')));
    ok('README.txt 不该在 asar 里', !inAsar);
  } else {
    ok('包内条目 ' + f, inAsar);
  }
}

/* ── 2. appearance.js：真 import 一次，验接口和默认值 ── */
console.log('── js/appearance.js ──');
const dump = (name, to) => {
  const p = path.join(tmpDir, to);
  fs.writeFileSync(p, Buffer.from(extractFile(asar, name)));
  return p;
};
try {
  // appearance.js 和 theme.js 都从同一相对路径加载主题定义。
  dump('js/theme-tokens.js', 'theme-tokens.js');
  const p = dump('js/appearance.js', 'appearance.mjs');
  const ap = await import(pathToFileURL(p).href);
  ok('三个字号默认值和 v1.7.4 的行为一致',
    ap.DEFAULT_FONT.ui === 1 && ap.DEFAULT_FONT.lyricMain === 17 && ap.DEFAULT_FONT.lyricMini === 1,
    ap.DEFAULT_FONT);
  ok('配色模式默认 auto', ap.MODE_CHOICES.map((m) => m.key).join(',') === 'auto,light,dark');
  ok('乱值被规范回默认（storage 被手改也不会崩）',
    JSON.stringify(ap.normalizeFont({ ui: 99, lyricMain: -5, lyricMini: 'x' })) ===
    JSON.stringify({ ui: 1.4, lyricMain: 12, lyricMini: 1 }),
    ap.normalizeFont({ ui: 99, lyricMain: -5, lyricMini: 'x' }));
  ok('配色模式乱值回 auto', ap.normalizeMode('') === 'auto' && ap.normalizeMode('DARK') === 'auto');
  ok('主界面歌词比例常数还在（CSS 用的是同一组）',
    ap.LYRIC_RATIO.active === 1.18 && ap.LYRIC_RATIO.plain === 0.82);
} catch (e) {
  ok('js/appearance.js 能被 ESM 载入', false, e.message);
}

/* ── 3. theme-tokens.js：真 import，跑一遍四套配色的读写与序列化 ── */
console.log('── js/theme-tokens.js ──');
try {
  const p = dump('js/theme-tokens.js', 'theme-tokens.mjs');
  const TT = await import(pathToFileURL(p).href);
  ok('两个界面 + 两个明暗', TT.SURFACE_KEYS.join(',') === 'main,mini' && TT.MODES.join(',') === 'light,dark');
  ok('小窗方块两个来源', TT.MINI_ART_KEYS.join(',') === 'custom,cover');
  ok('图片槽位按界面分组：主界面 4 / 迷你窗 2',
    TT.imageSlotsOf('main').length === 4 && TT.imageSlotsOf('mini').length === 2,
    [TT.imageSlotsOf('main').length, TT.imageSlotsOf('mini').length]);

  const base = {
    id: 'spot', name: '抽查', mode: 'light',
    tokens: TT.tokensFrom({}), images: {}, miniArt: 'custom'
  };
  TT.setStoredPalette(base, 'mini', 'light', { '--accent': '#ff00aa' });
  ok('小窗那套只存差异', JSON.stringify(base.surfaces) === '{"mini":{"light":{"--accent":"#ff00aa"}}}',
    base.surfaces);
  ok('小窗读到改过的值', TT.paletteFor(base, 'mini', 'light')['--accent'] === '#ff00aa');
  ok('主界面不受影响', TT.paletteFor(base, 'main', 'light')['--accent'] !== '#ff00aa');

  const text = TT.serializeTheme(base);
  const v = TT.validateTheme(JSON.parse(text));
  ok('version 2 的主题包能读回', v.ok === true, v.errors);
  if (v.ok) {
    ok('读回后小窗那套还在', TT.paletteFor(v.theme, 'mini', 'light')['--accent'] === '#ff00aa');
    ok('读回后 miniArt 还在', TT.normalizeMiniArt(v.theme.miniArt) === 'custom');
  }
  /* 老包（version 1，只有 tokens）必须照样能读 —— 这是升级不破坏用户的底线 */
  const old = {
    format: 'anplayer-theme', version: 1, id: 'old', name: '老主题', mode: 'dark',
    tokens: { '--bg': '#101010', '--accent': '#3366ff' }
  };
  const ov = TT.validateTheme(old);
  ok('version 1 的老包照样能读', ov.ok === true && ov.theme.tokens['--accent'] === '#3366ff');
  if (ov.ok) {
    ok('老包缺的令牌被补齐', ov.theme.tokens['--text'] != null);
    ok('老包没有 surfaces 也不报错', TT.paletteFor(ov.theme, 'mini', 'dark')['--bg'] != null);
  }
  /* 另一明暗必须推得出来，而且不能是「一片糊」 */
  const d = TT.derivePalette(TT.tokensFrom({}), 'dark');
  ok('浅色能推出深色的底', d['--bg'] !== TT.tokensFrom({})['--bg']);
  const c = TT.contrast(d['--text'], d['--panel']);
  ok('推出来的深色文字对比度够看（≥ 3:1）', c != null && c >= 3, c);
} catch (e) {
  ok('js/theme-tokens.js 能被 ESM 载入并跑通', false, e.message);
}

/* ── 4. 主题引擎：按界面解析 ── */
console.log('── js/theme.js ──');
try {
  const p = dump('js/theme.js', 'theme.mjs');
  const { ThemeManager } = await import(pathToFileURL(p).href);
  const m = new ThemeManager();
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
    m.load();
  } finally {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
  }
  const b = m.builtin[0];
  const t = m.resolvedTheme(b);
  ok('内置主题能解析出完整配色', t && t.tokens && Object.keys(t.tokens).length > 30,
    t && t.tokens && Object.keys(t.tokens).length);
  const mini = m.resolvedTokens(b, { surface: 'mini', mode: 'light' });
  ok('可以按「界面 + 明暗」取一套', mini['--bg'] != null);
  const dark = m.resolvedTokens(b, { surface: 'main', mode: 'dark' });
  ok('主界面另一明暗也能取（没配过就推导）', dark['--bg'] != null && dark['--bg'] !== t.tokens['--bg']);
  m.setMode('dark');
  ok('setMode 能强制明暗', m.activeMode() === 'dark');
  m.setMode(null);
  ok('setMode(null) 交还给主题自己', m.activeMode() === (b.mode || 'light'));
  ok('迷你窗方块有 setMiniArt', typeof m.setMiniArt === 'function');
} catch (e) {
  ok('js/theme.js 能被 ESM 载入并跑通', false, e.message);
}

/* ── 5. 主题工坊：分类控件 + 三层方块 + 小窗专用预览 ── */
console.log('── theme-studio.html ──');
{
  const html = extractFile(asar, 'theme-studio.html').toString('utf8');
  ok('左栏有「要改哪一块」分段控件', html.includes('id="seg-surface"'));
  ok('左栏有「小窗方块显示什么」开关', html.includes('id="seg-miniart"'));
  ok('有「把这一套设为主题默认」按钮', html.includes('id="btn-canon"'));
  ok('方块是三层结构（占位 / 封面 / 自定义图）',
    html.includes('class="mw-ph"') && html.includes('class="mw-cover"'));
  ok('工坊预览的方块判据和真机一致（要带 data-mini-art）',
    html.includes('#preview-host[data-img-miniart="1"][data-mini-art="custom"] .mini-mw-art::before'));
  ok('编小窗时有专用预览', html.includes('function previewMiniOnly()'));
  ok('切分类不偷改主题默认明暗', html.includes('function selectSurface(surface)')
    && !/function selectSurface\(surface\)[\s\S]{0,400}?T\.mode =/.test(html));
  ok('旧编辑入口已绝迹', !html.includes('switchEditing'));
}

/* ── 6. 迷你窗：倍率接线 ── */
console.log('── css/mini.css + js/mini.js ──');
{
  const css = extractFile(asar, 'css/mini.css').toString('utf8');
  const js = extractFile(asar, 'js/mini.js').toString('utf8');
  ok('小窗字号 = 窗口自适应 × 两个设置倍率',
    css.includes('* var(--ui-scale, 1) * var(--lyric-scale, 1)'));
  ok('倍率有兜底（样式没加载也不会变成 0）',
    css.includes('var(--ui-scale, 1)') && css.includes('var(--lyric-scale, 1)'));
  ok('方块内容看 miniArt', css.includes('html[data-img-miniart="1"][data-mini-art="custom"]'));
  ok('小窗读同一份外观设置', js.includes('readAppearance') && js.includes('lyScale = a.font.ui * a.font.lyricMini;'));
  ok('字号下限跟着设置缩放',
    js.includes('Math.min(preferred, LY_MIN_PX * lyScale)') &&
    js.includes('Math.max(minimum, preferred * (width - 1) / textWidth)'));
  ok('小窗不传 appEl（不然内容会撑出窗口）', js.includes('applyAppearance(a, { appEl: null })'));
  ok('storage 变了会重算歌词（不用重开小窗）', js.includes("LS_LIBRARY"));
}

/* ── 7. 主窗口：设置页接线 ── */
console.log('── js/app.js + js/library.js ──');
{
  const app = extractFile(asar, 'js/app.js').toString('utf8');
  const lib = extractFile(asar, 'js/library.js').toString('utf8');
  ok('设置默认值里有 font（themeMode 那个老键还在，只为了别让存档缺字段）',
    lib.includes("themeMode: 'auto'") && lib.includes('font: { ui: 1, lyricMain: 17, lyricMini: 1 }'));
  ok('首帧之前套外观偏好', app.includes('applyAppearanceNow();'));
  /* v1.9.0：配色模式那一行删了，接线也得跟着断干净 ——
     留着 case 'themeMode' 就是一个没人能触发、却看着还挺像回事的分支。 */
  ok('配色模式不再是设置项', !app.includes("case 'themeMode':"));
  ok('明暗固定交还给主题', app.includes('themes.setMode(null);'));
  ok('三个字号是设置项', app.includes("case 'fontLyricMini': {"));
  ok('拖滑杆实时变', app.includes("if (k !== 'fontUi' && k !== 'fontLyricMain' && k !== 'fontLyricMini') return;"));
  ok('「字号」是可折叠分组', app.includes('data-fold-set="font"') && app.includes('fontRow('));
  /* v1.9.0：配色编辑整块搬去工坊 —— 源码里不该再有取色器 / 模式三选。 */
  ok('设置页不再渲染取色器', !app.includes('data-tok=') && !app.includes('tokenRowsOf('));
  /* 判据别写成「源码里不出现 data-act="theme-mode"」—— 设置页自检 settingsProbe
     里正拿这个选择器数它有几个（期望 0），那句话是必须留的。所以这里看**次数**：
     只准出现在自检那一处，多一处就是设置页又在渲染它。 */
  ok('设置页不再渲染配色模式三选',
    !app.includes('MODE_CHOICES') && (app.split('data-act="theme-mode"').length - 1) === 1);
  ok('设置页留了工坊入口', app.includes('data-action="open-theme-studio"'));
}

/* ── 8. 搜索：相关度排序 + 拼音首字母 ──
   这一节的价值在于「拼音是拿运行时 ICU 当唯一真相」——
   界碑在源码里对、在开发机上对，到了打包后的内核里被挪位，是完全可能的。
   所以这里把**包里的** pinyin.js 真载入一次，当面算 cqbs / qlx / zjl。 */
console.log('── 搜索 + 拼音首字母 ──');
{
  const app = extractFile(asar, 'js/app.js').toString('utf8');
  const lib = extractFile(asar, 'js/library.js').toString('utf8');
  const py = extractFile(asar, 'js/pinyin.js').toString('utf8');

  ok('曲库导出的是打分函数（布尔匹配那套删了）',
    /export function trackMatchScore\(t, q, lib[,)]/.test(lib)
    && !lib.includes('export function matchTrack('));
  /* 抠真实数字比大小：用户那句「曲名 > 歌手 > 专辑」的机器版本 */
  const band = (name) => {
    const m = new RegExp(name + ':\\s*\\{ exact: (\\d+), starts: (\\d+), py: (\\d+), has: (\\d+) \\}').exec(lib);
    return m ? m.slice(1).map(Number) : null;
  };
  const bt = band('title'), ba = band('artist'), bb = band('album');
  ok('曲名整段压在歌手之上', !!bt && !!ba && Math.min(...bt) > Math.max(...ba), [bt, ba]);
  ok('歌手整段压在专辑之上', !!ba && !!bb && Math.min(...ba) > Math.max(...bb), [ba, bb]);
  ok('搜索按分数排', app.includes('hits.sort((a, b) => b.s - a.s);'));
  ok('搜索时不再按用户的排序键重排（不然相关度白排）',
    /function sortCurrent\(list\) \{\s*if \(q1\(\)\) return list;/.test(app));
  ok('标题栏交代了排序口径', app.includes('按曲名 › 歌手 › 专辑排'));

  /* 注释之外的代码里只该有 23 个界碑字 —— 这是「没有对照表」的机器证明 */
  const codeOnly = py.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const hanCode = new Set(codeOnly.match(/[\u4e00-\u9fff]/g) || []).size;
  ok('拼音模块没有内嵌对照表（代码里只有界碑那些汉字）', hanCode >= 20 && hanCode <= 30, hanCode);

  try {
    const p = dump('js/pinyin.js', 'pinyin.mjs');
    const pm = await import(pathToFileURL(p).href);
    ok('包内 pinyin.js 真载入后拼音可用', pm.pinyinAvailable() === true);
    ok('界碑 23 个且与声母一一对应',
      pm.HEAD_CHARS.length === 23 && pm.HEAD_LETTERS.length === 23);
    const wrong = [['此去半生', 'cqbs'], ['七里香', 'qlx'], ['周杰伦', 'zjl'], ['后来', 'hl']]
      .filter(([w, want]) => pm.initialsOf(w) !== want)
      .map(([w]) => w + '→' + (pm.initialsOf(w) || '空'));
    ok('包内界碑在这个内核里没被挪位（cqbs / qlx / zjl / hl 都算得对）', wrong.length === 0, wrong);
  } catch (e) {
    ok('包内 pinyin.js 能被真 ESM 载入', false, e.message);
  }
}

/* ── 9. 系统集成（v2.0.0）：托盘 / 任务栏 / 媒体键 / 媒体会话 ──
   这一版的东西有个共同点：**一半的 API 没有 getter**（设完读不回来），
   所以「搜到那句 API」只能证明源码里有，证明不了**包里的那份**是对的。
   于是这里把两个新文件从 asar 里抽出来真加载一遍：
     · sys-icons.js —— 主进程 require 的图标。它是 CJS，所以真 require 一次，
       再把 base64 解回 PNG 验签名和尺寸（图坏了 → 任务栏那三颗键直接不画）。
     · js/mediasession.js —— 页面侧模块，用替身 navigator 跑一遍真实的
       「写元数据 / 写播放态 / 越界夹取」三条路径。 */
console.log('── 系统集成（v2.0.0）──');
{
  const main = extractFile(asar, 'electron-main.js').toString('utf8');
  const app = extractFile(asar, 'js/app.js').toString('utf8');
  const lib = extractFile(asar, 'js/library.js').toString('utf8');

  ok('包内主进程真的建了托盘', main.includes('sysTray = new Tray(icon);'));
  ok('包内主进程挂了任务栏按钮和进度条',
    main.includes('setThumbnailToolBar(btns)') && main.includes('setProgressBar('));
  ok('包内注册了媒体键并逐颗记账', main.includes('globalShortcut.register(acc') && main.includes('failed.push(acc)'));
  /* 这条是这一版最要命的一条：托盘没建起来就必须退回「关窗即退出」，
     否则窗口收起来了而托盘里没有 —— 一个看不见也关不掉的幽灵进程。 */
  ok('包内的降级还在（托盘没建起来 → 关窗行为强制退回直接退出）',
    main.includes('if (!sysTrayReady) sysCfg.closeToTray = false;'));
  ok('包内 sys-icons.js 是主进程 require 的（漏了就是启动即抛）',
    main.includes("require('./sys-icons.js')"));
  ok('包内四个开关的默认值带齐了（接管媒体键默认关）', lib.includes('sysKeys: false,'));
  {
    const blk = /const SYS_MEDIA_ACTIONS = \{([\s\S]*?)\n\};/.exec(app);
    const keys = blk ? (blk[1].match(/^\s{2}([a-z]+):/gm) || []).map((s) => s.trim().replace(':', '')) : [];
    ok('包内注册了 8 个媒体会话动作（少一个就是系统发过来没人接）', keys.length === 8, keys);
  }

  /* 图标：真 require 一次，再解回 PNG 验结构 */
  try {
    const p = dump('sys-icons.js', 'sys-icons.cjs');
    const { createRequire } = await import('node:module');
    const ic = createRequire(import.meta.url)(p);
    const keys = Object.keys(ic);
    ok('包内 sys-icons.js 真 require 成功（6 张图）', keys.length === 6, keys);
    ok('六张图都是 PNG data-URL',
      keys.every((k) => typeof ic[k] === 'string' && ic[k].startsWith('data:image/png;base64,')));
    const png = (name) => Buffer.from(String(ic[name]).split(',')[1] || '', 'base64');
    const sig = (b) => b.slice(0, 8).toString('hex');
    const wh = (b) => [b.readUInt32BE(16), b.readUInt32BE(20)];
    ok('托盘图是合法 PNG', sig(png('tray')) === '89504e470d0a1a0a', sig(png('tray')));
    ok('托盘图是 16×16', wh(png('tray'))[0] === 16 && wh(png('tray'))[1] === 16, wh(png('tray')));
    ok('2 倍图是 32×32（高分屏才不糊）', wh(png('tray2x'))[0] === 32 && wh(png('tray2x'))[1] === 32, wh(png('tray2x')));
    ok('四颗键的图两两不同（一样的话按了看不出区别）',
      new Set([ic.prev, ic.play, ic.pause, ic.next]).size === 4);
  } catch (e) {
    ok('包内 sys-icons.js 能真 require', false, e.message);
  }

  /* 媒体会话：用替身 navigator 真跑一遍 */
  try {
    const p = dump('js/mediasession.js', 'mediasession.mjs');
    const m = await import(pathToFileURL(p).href + '?cold=1');
    ok('包内 mediasession.js 能被真 ESM 载入', typeof m.setMetadata === 'function');
    ok('包内动作名单是 8 个', m.ACTION_NAMES.length === 8, m.ACTION_NAMES);

    const rec = { meta: null, state: '', pos: null, handlers: {} };
    Object.defineProperty(globalThis, 'MediaMetadata', {
      configurable: true, writable: true,
      value: class { constructor(o) { Object.assign(this, o); } }
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true, writable: true,
      value: {
        mediaSession: {
          set metadata(v) { rec.meta = v; }, get metadata() { return rec.meta; },
          set playbackState(v) { rec.state = v; }, get playbackState() { return rec.state; },
          setPositionState(o) { rec.pos = o || null; },
          setActionHandler(n, f) { rec.handlers[n] = f; }
        }
      }
    });
    const m2 = await import(pathToFileURL(p).href + '?warm=1');
    ok('装上替身后这套 API 认得出来', m2.mediaSessionSupported() === true);
    const r = m2.installHandlers(m2.ACTION_NAMES.reduce((a, n) => { a[n] = () => {}; return a; }, {}));
    ok('8 个动作全装上了', r.missing.length === 0 && r.installed.length === 8, r);
    ok('元数据真的写进去了', m2.setMetadata({ title: '十年', artist: '陈奕迅', album: '黑白灰' }) === true
      && rec.meta.title === '十年' && rec.meta.artist === '陈奕迅');
    ok('播放态写的是 playing', m2.setPlaybackState(true) === true && rec.state === 'playing');
    /* 进度越界 + 非法倍速：规范要求 0 ≤ position ≤ duration、rate > 0，
       不夹住的话内核直接抛 —— 这是这套 API 最经典的崩法。 */
    ok('越界进度被夹住了（不然内核会抛）',
      m2.setPosition({ duration: 100, position: 250, rate: 0 }) === true
      && rec.pos.position === 100 && rec.pos.playbackRate === 1, rec.pos);
    ok('时长为 0 时是清掉而不是报错',
      m2.setPosition({ duration: 0, position: 1 }) === true && m2.lastPosition() === null);
    rec.handlers.seekto({ seekTime: 42 });   // 装进去的动作能被派发
    ok('装进去的动作能被派发（不是只记了个名字）', typeof rec.handlers.seekto === 'function');
  } catch (e) {
    ok('包内 mediasession.js 能真 ESM 载入', false, e.message);
  }
}

console.log('── 本地播放和书签 ──');
try {
  const { SoundBookmarks, lyricCue } = await import(pathToFileURL(dump('js/sound-bookmarks.js', 'marks.mjs')).href);
  let record = null;
  const storage = { getItem: () => record, setItem: (_, next) => { record = next; } };
  const marks = new SoundBookmarks(storage);
  const cue = lyricCue([{ text: '片段', t: 1, end: 2.5 }, { text: '后句', t: 4 }], 0, 8);
  const saved = marks.add({ ...cue, key: 'example.wav' }).item;
  const reopened = new SoundBookmarks(storage);
  ok('包内书签按真实歌词终点截取并重载', reopened.items.length === 1 && reopened.items[0].end === 2.5);
  ok('同一片段不会重复保存', reopened.add(saved).duplicate && reopened.items.length === 1);
  const undo = reopened.remove(saved.id);
  undo();
  ok('删除后能够撤销', reopened.items[0]?.id === saved.id);
  const { buildListeningMix } = await import(pathToFileURL(dump('js/listening-mix.js', 'mix.mjs')).href);
  const tracks = new Map([['a', { id: 'a', duration: 600 }], ['b', { id: 'b', duration: 300 }]]);
  ok('包内随心听按时长选歌', buildListeningMix({ tracks }, { minutes: 15 }).length === 2);
  const ico = extractFile(asar, 'assets/nekomi.ico');
  ok('Windows 图标包含小尺寸和 256 像素主图', ico.readUInt16LE(2) === 1 && ico.readUInt16LE(4) === 10 &&
    ico[6] === 16 && ico[6 + 9 * 16] === 0 && ico.readUInt32LE(6 + 9 * 16 + 12) < ico.length);
} catch (e) {
  ok('包内新模块可正常运行', false, e.message);
}

/* ── 10. 版本号 ──
   版本以**项目 package.json** 为准，不写死。写死的话每次升版都得记得改探针，
   而忘记改的表现是「探针永远绿」—— 比没有检查更糟。
   反过来说，这条能抓到「源码升版了、包还是上一版」这种最坑的交付事故。 */
console.log('── 版本 ──');
{
  const want = source.version;
  const pk = JSON.parse(extractFile(asar, 'package.json').toString('utf8'));
  ok('发行名称与主进程一致', pk.productName === 'NekomiMusicPlayer' && pk.name === 'nekomimusicplayer');
  const rd = fs.readFileSync(path.join(ROOT, dir, 'win-unpacked', 'README.txt'), 'utf8');
  ok(`包内 package.json 版本 = 源码版本 ${want}`, pk.version === want, pk.version);
  ok(`包外 README 写的是 v${want}`, rd.includes('v' + want));
  ok(`README 的 exe 名对得上版本（NekomiMusicPlayer-${want}.exe）`, rd.includes(`NekomiMusicPlayer-${want}.exe`));
  ok('exe 产物存在', fs.existsSync(path.join(ROOT, dir, `NekomiMusicPlayer-${want}.exe`)));
}

try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* 沙盒可能拦删除 */ }

console.log(`\n交付包抽查：${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
