/**
 * 歌词面板的动态背景。
 *
 * ── 为什么音频链不在这个文件里 ────────────────────────────
 * 背景要读音频频谱，而频谱要一条 Web Audio 链。那条链**整条只有一条**
 * （`createMediaElementSource` 对同一个 <audio> 只能调一次，
 *  第二次抛 InvalidStateError），而图形均衡器也要用同一条链。
 * 所以链归 `js/audio-graph.js` 所有，本文件只从那儿取频谱。
 * —— v2.0.5 第一版把链建在这里，结果 EQ 一开就跟这里抢同一个元素，
 * 症状是「动态背景和 EQ 二选一」。这个坑不能再踩第二次。
 *
 * ── 颜色从哪来 ───────────────────────────────────────────
 * 跟 [明明音乐.html](https://music.lzmhhh.com/) 那套极光学的是同一件事：
 * 光斑用「主色 + 一个辅色」两层，交替铺开形成对角呼应。
 * 但它用的是 **纯时间驱动的 CSS 动画，和音频零耦合**（实测那个页面里
 * 没有 AudioContext、没有 AnalyserNode、连 getByteFrequencyData 都没有）。
 * 这里的差别就是「跟随歌曲自动变换」：颜色取自当前主题的 --accent，
 * 强度和呼吸幅度来自真实频段能量。
 *
 * ── 为什么不上 canvas ────────────────────────────────────
 * 纯 CSS 渐变 + transform 动画跑在合成层上，不触发 paint；
 * canvas 每帧都要重绘。歌词面板是个长期开着的大面积区域，
 * 在同时有毛玻璃 backdrop-filter 的情况下，canvas 会成为 GPU 瓶颈。
 * 频谱数据只用来写 **4 个 CSS 变量**，每帧一次 style.setProperty，
 * 比任何 canvas 方案都便宜。真正需要 canvas 的效果（粒子、流体），
 * 走下面的注册接口接进来即可。
 *
 * ── 接口 ─────────────────────────────────────────────────
 * 外部背景（比如以后要加粒子）这样接：
 *
 *   registerLyricBackground({
 *     id: 'my-effect',
 *     label: '我的特效',
 *     preset: true,                       // 预制：会出现在选择器里
 *     mount(el, api) { ...return { destroy() {...} } },
 *     update(api, info) { ... },          // 每帧调，info = { energy, bands, ... }
 *     unmount(el) { ... }
 *   })
 *
 * 背景不接管音频：音频这一层由 audio-graph.js 负责（频谱 → info），
 * 所以第三方背景只需要读 info，不用自己碰 AnalyserNode。
 */

import {
  ensureAudioChain, resumeAudioChain, readBands
} from './audio-graph.js';

const clamp01 = (v) => (v < 0 ? 0 : (v > 1 ? 1 : (Number.isFinite(v) ? v : 0)));

/* ── 主题色 → 可用的 rgb 三元组 ──────────────────────────────
   背景要写进 rgba()，所以需要 "R, G, B" 这个形式。
   优先问主题要 --accent-rgb（工坊那套令牌里已经有就更好），
   没有就从 --accent 的十六进制解一遍。 */
function readAccentRgb() {
  const cs = getComputedStyle(document.documentElement);
  let raw = cs.getPropertyValue('--accent-rgb').trim();
  if (raw) return raw;
  const hex = cs.getPropertyValue('--accent').trim();
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return '43,110,107';            // 主题没给就用项目默认主色
  const n = parseInt(m[1], 16);
  return ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255);
}

/* 副光的兜底色：与 readAccentRgb 同构 —— 先问 --accent-hi-rgb，
   没有就从 --accent-hi 解 hex，再没有用项目默认副色 #34827e。
   只有无彩色主题（duoRgb 返回 null）才会走到这里。 */
function readAccentHiRgb() {
  const cs = getComputedStyle(document.documentElement);
  let raw = cs.getPropertyValue('--accent-hi-rgb').trim();
  if (raw) return raw;
  const hex = cs.getPropertyValue('--accent-hi').trim();
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return '52,130,126';
  const n = parseInt(m[1], 16);
  return ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255);
}

/* v2.5.7：第二强调色 —— 从 --accent 派生的色相对偶色（纯函数，零副作用）。
   为什么不用 accent-hi 当副光：实测它与 accent 合成到面板底色后
   色相差只有 0.7°~12.2°，两束光肉眼是同一片（Phase 2 §4.1）；
   参考站的签名资产正是两个不同色相的对角光，派生方案色相差 47°~162° 才立得住。
   为什么安全：运行时从 --accent 算，零新令牌 / 零主题格式变更 / 零工坊改动，
   与 --lb-rgb 同一条路（--accent-rgb 这个令牌本来就不存在）。
   @param {string} hex 主题主色（#rrggbb）
   @returns {string|null} "r, g, b"（与 readAccentRgb 同格式）；无彩色主题返回 null，
     调用方退回 accent-hi（副光降级成「同族深浅」，总比没有强）。 */
export function duoRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  /* rgb → hsl（h 归一到 0~1；s/l 0~1）。
     ★ 算法与 tools/dev/verify-phase2.mjs 的 rgbToHsl/hslToRgb **逐行同构** ——
       验收表就是拿它算的；HSL↔RGB 有好几个数学等价的变体，
       浮点累积差会把某个通道推过 0.5 的舍入边界（dusk 的蓝通道 125/126），
       所以这里不「等价实现」，直接抄同款。 */
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return null;           // 全灰（s=0）：无彩色主题不派生
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  if (s < 0.08) return null;              // 近灰：派生出来的「色相」没有意义
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  /* 对偶色相：+150°；落进黄绿带（80~160°，混出来显脏）就翻到 +250°。 */
  let h2 = (h * 360 + 150) % 360;
  if (h2 >= 80 && h2 <= 160) h2 = (h * 360 + 250) % 360;
  /* 副光要「退后半步」：饱和度压到主色的 3/4（上限 0.42），
     亮度夹进 0.26~0.55 —— 太亮抢主光的戏，太暗直接沉底。 */
  const s2 = Math.min(s * 0.75, 0.42);
  const l2 = Math.min(0.55, Math.max(0.26, l));
  /* hsl → rgb（p/q 形式，与参考实现同款） */
  const hn = ((((h2 % 360) + 360) % 360) / 360);
  const q = l2 < 0.5 ? l2 * (1 + s2) : l2 + s2 - l2 * s2;
  const p = 2 * l2 - q;
  const f = (t) => {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const to255 = (v) => Math.round(v * 255);
  return to255(f(hn + 1 / 3)) + ', ' + to255(f(hn)) + ', ' + to255(f(hn - 1 / 3));
}

/* ── 背景注册表（这就是「插入接口」）───────────────────── */
const registry = new Map();

/**
 * 登记一组动态背景。
 * @param {{id:string,label:string,mount:Function,update?:Function,unmount?:Function,preset?:boolean}} def
 */
export function registerLyricBackground(def) {
  if (!def || !def.id || typeof def.mount !== 'function') return false;
  registry.set(String(def.id), Object.assign({ preset: false, update: null, unmount: null, selfDriven: false }, def));
  return true;
}

export function lyricBackgroundIds() {
  return [...registry.keys()];
}

export function lyricBackgroundLabel(id) {
  const d = registry.get(String(id));
  return d ? (d.label || d.id) : '';
}

/* ── 状态 ────────────────────────────────────────────────── */
let _active = null;          // 当前生效的背景 id
let _host = null;            // 挂载的容器
let _handle = null;          // mount 的返回值
let _raf = 0;
let _lastT = 0;
let _audio = null;
let _stopAt = null;          // 面板收起时停在哪一帧（回来时接着，不跳）
let _dimHost = null;         // 加过 lb-dim 的那个元素（停的时候从它身上摘）
/* 「频谱接在哪个 audio 上」这件事归 audio-graph.js 管（它有 _on），
   本文件不再记一份 —— 两份状态迟早会不一致，而不一致的表现是
   「换了 audio 之后背景还按老的那份频谱动」。 */

/** 预制背景之一：极光（照搬参考页那套多层 radial-gradient 漂移）。 */
registerLyricBackground({
  id: 'aurora',
  label: '极光',
  preset: true,
  mount(el) {
    el.classList.add('lb-aurora');
    return {
      destroy() { el.classList.remove('lb-aurora'); }
    };
  },
  /* 极光本体是 CSS 动画，这里只把频谱写进 CSS 变量：
     --lb-pulse 让光斑更亮、--lb-xdrift / --lb-ydrift 让它跟着低频晃。 */
  update(el, info) {
    const e = info.energy;
    el.style.setProperty('--lb-pulse', (0.55 + e * 0.85).toFixed(3));
    el.style.setProperty('--lb-sway', (6 + e * 16).toFixed(2) + 's');
    el.style.setProperty('--lb-blob-scale', (0.9 + info.low * 0.5).toFixed(3));
  }
});

/** 预制背景之二：律动光晕（四段频谱各管一个光斑的大小）。 */
registerLyricBackground({
  id: 'pulse',
  label: '律动',
  preset: true,
  mount(el) {
    el.classList.add('lb-pulse');
    return {
      destroy() { el.classList.remove('lb-pulse'); }
    };
  },
  update(el, info) {
    el.style.setProperty('--lb-low', info.low.toFixed(3));
    el.style.setProperty('--lb-mid', info.mid.toFixed(3));
    el.style.setProperty('--lb-high', info.high.toFixed(3));
    el.style.setProperty('--lb-energy', info.energy.toFixed(3));
  }
});

/* ── 预制背景之三：棱镜（v2.5.7）──────────────────────────
   硬边斜光带 + 一道更快的扫光。
   ★ 为什么是 CSS 类皮肤而不是 canvas：
     硬边光带就是 linear-gradient 的天然形状，只动 transform 即可
     （合成层上移动，渐变不重绘）；canvas 版每帧重绘纯属倒退。
   ★ 频谱耦合走 --lb-energy / --lb-high 两个 CSS 变量：
     readBands() 给的是原始 0~1 平均值（音乐里实际多在 0.05~0.45），
     所以这里按规格写**线性**映射（0.55→1.00 / 0.35→1.00）；
     若实测下来幅度偏小，感知拉伸（Math.pow(v, 0.65)）要**在 JS 侧做**
     ——别写进 CSS，CSS 侧没法对自定义属性做幂运算。 */
registerLyricBackground({
  id: 'prism',
  label: '棱镜',
  preset: true,
  mount(el) {
    el.classList.add('lb-prism');
    return {
      destroy() { el.classList.remove('lb-prism'); }
    };
  },
  update(el, info) {
    /* 光带组整体亮度 */
    el.style.setProperty('--lb-energy', info.energy.toFixed(3));
    /* 扫光亮度（镲片一闪） */
    el.style.setProperty('--lb-high', info.high.toFixed(3));
  }
});

/* ── 预制背景之四：网格（v2.5.7）──────────────────────────
   正交细栅格 + 一条自上而下的扫描线。
   ★ 中央留白由这套皮肤**自己**做：mask-image 挖一个椭圆。
     mask 是静态的（不逐帧变化）→ 不会引入额外重绘。
   ★ ⚠ mask 与 will-change: transform 同元素时，个别 Chromium 版本会
     退化成逐帧重绘。真机要切到 mesh 看 Paint flashing；
     若确实重绘，把栅格拆成「静态 mask 父层 + 动画 transform 子层」两层。 */
registerLyricBackground({
  id: 'mesh',
  label: '网格',
  preset: true,
  mount(el) {
    el.classList.add('lb-mesh');
    return {
      destroy() { el.classList.remove('lb-mesh'); }
    };
  },
  update(el, info) {
    /* 栅格整体亮度 */
    el.style.setProperty('--lb-energy', info.energy.toFixed(3));
    /* 扫描线亮度 */
    el.style.setProperty('--lb-high', info.high.toFixed(3));
  }
});

/* ── 预制背景之五：集中线（v2.5.8，借 JIZURA 的「放射/集中線」部件）──
   从中心向外发散的细射线，像漫画里的集中线 / JIZURA 的「放射」背景。
   ★ 为什么是 CSS：射线就是 repeating-conic-gradient 的天然形状，
     两层射线各转各的（transform 旋转在合成层上，渐变不重绘）；
     canvas 画几百条射线再逐帧重绘是倒退。
   ★ 射线从中心发出 → 中心最密，恰好和歌词区相冲。
     留白做法：mask 把**中心整块挖空**，只留外圈可见（mask 静态不逐帧），
     再叠加 #lyrics.lb-dim 那层中央柔化罩双保险。
   ★ 频谱耦合：--lb-energy 管整体亮度，--lb-high 管内圈那道光环的亮度
     （镲片一闪，内圈亮一下）——两个变量都已在 stop 清理名单里，不用改名单。 */
registerLyricBackground({
  id: 'focus',
  label: '集中线',
  preset: true,
  mount(el) {
    el.classList.add('lb-focus');
    return {
      destroy() { el.classList.remove('lb-focus'); }
    };
  },
  update(el, info) {
    el.style.setProperty('--lb-energy', info.energy.toFixed(3));
    el.style.setProperty('--lb-high', info.high.toFixed(3));
  }
});

/* ── 预制背景之六：水玉（v2.5.8，借 JIZURA 的「水玉」背景部件）────
   两层大小不同的波点，各朝一个方向慢慢漂（transform 平移，合成层）。
   大点用主光色、小点用副光色 —— 沿用 v2.5.7 那套「主/副两束光」的
   颜色来源（--lb-rgb / --lb-rgb2），换主题自动跟随。
   ★ 频谱耦合：--lb-energy 管亮度，--lb-low 管点的缩放
     （鼓点一来点圈微微胀一下）。都在清理名单里。 */
registerLyricBackground({
  id: 'dots',
  label: '水玉',
  preset: true,
  mount(el) {
    el.classList.add('lb-dots');
    return {
      destroy() { el.classList.remove('lb-dots'); }
    };
  },
  update(el, info) {
    el.style.setProperty('--lb-energy', info.energy.toFixed(3));
    el.style.setProperty('--lb-low', info.low.toFixed(3));
  }
});

/* ── 预制背景之九：青海波（v2.5.8，借 JIZURA 的「青海波」部件）────
   日式传统纹样：一排排半圆鱼鳞纹，两层错半格叠出纵深感。
   ★ 纯 CSS：radial-gradient 平铺 + 两层 background-position 错半格 ——
     经典画法，不需要 canvas。动画只动 transform（整层缓漂），合成层。
   ★ 频谱耦合：--lb-energy 管亮度、--lb-mid 管漂速
     （人声进来波纹漂得更明显）。都在清理名单里。 */
registerLyricBackground({
  id: 'seigaiha',
  label: '青海波',
  preset: true,
  mount(el) {
    el.classList.add('lb-seigaiha');
    return {
      destroy() { el.classList.remove('lb-seigaiha'); }
    };
  },
  update(el, info) {
    el.style.setProperty('--lb-energy', info.energy.toFixed(3));
    el.style.setProperty('--lb-mid', info.mid.toFixed(3));
  }
});

/* ── 预制背景之十：等高线（v2.5.8，借 JIZURA 的「等高線」部件）────
   地形图那种一圈套一圈的细环。两个环系分别从两个对角发出，
   相交的地方自然出现「地形叠加」的观感 —— 比单一中心耐看。
   ★ 纯 CSS：repeating-radial-gradient × 2（各自一个伪元素、各自的圆心），
     各自极慢地反向旋转 —— 环心在角落，旋转看起来像地形在极缓慢地隆起。
   ★ 频谱耦合：--lb-energy 管亮度、--lb-high 管其中一层的清晰度。 */
registerLyricBackground({
  id: 'contour',
  label: '等高线',
  preset: true,
  mount(el) {
    el.classList.add('lb-contour');
    return {
      destroy() { el.classList.remove('lb-contour'); }
    };
  },
  update(el, info) {
    el.style.setProperty('--lb-energy', info.energy.toFixed(3));
    el.style.setProperty('--lb-high', info.high.toFixed(3));
  }
});

/* ── 生命周期 ────────────────────────────────────────────── */

/* v2.5.7：主/副两束光一次写全。主光 --lb-rgb 照旧；
   副光 --lb-rgb2 = duoRgb(--accent)，无彩色主题退回 accent-hi。
   ★ 为什么读 _host 而不是 documentElement：--accent 挂在 :root 上，
     但 computed style 会继承自定义属性，从宿主读到的就是当前主题的值。 */
function writeAccentPair() {
  if (!_host) return;
  _host.style.setProperty('--lb-rgb', readAccentRgb());
  const duo = duoRgb(getComputedStyle(_host).getPropertyValue('--accent').trim());
  _host.style.setProperty('--lb-rgb2', duo || readAccentHiRgb());
}

function frame(t) {
  _raf = 0;
  if (!_host || !_active) return;
  /* ★ selfDriven：canvas 皮肤自己管 rAF（它要连续画，不能靠这里推）。
     这里就不能再跑一遍 —— 两套 rAF 同时跑等于双倍开销，
     而且 canvas 皮肤读的是自己的频谱，不吃这里的 info。 */
  const def0 = registry.get(_active);
  if (def0 && def0.selfDriven) { _lastT = 0; return; }
  const dt = _lastT ? Math.min(0.1, (t - _lastT) / 1000) : 0.016;
  _lastT = t;

  /* 频谱优先；接不上就合成一条"假的"呼吸线，保证动画不停。
     这不是假装有频谱 —— 降级路径有独立的降级视觉。 */
  let info = readBands();
  if (!info) {
    const p = (t % 2400) / 2400;
    info = { low: 0.18 + 0.10 * Math.sin(p * 6.283), mid: 0.14, high: 0.10, energy: 0.16 };
  }
  writeAccentPair();
  const def = registry.get(_active);
  if (def && typeof def.update === 'function') {
    try { def.update(_host, info); } catch (e) { /* 一个背景炸了不能带倒整页 */ }
  }
  /* 只要还在播放就继续跑；停了就停在最后一帧（省 CPU），
     重新播放时 _lastT 会被清掉，节奏自然接上。 */
  const a = _audio;
  if (a && !a.paused && !a.ended) {
    _raf = requestAnimationFrame(frame);
  } else {
    _lastT = 0;
  }
  _stopAt = dt;
}

function ensureRaf() {
  if (!_raf) { _lastT = 0; _raf = requestAnimationFrame(frame); }
}

/**
 * 启动歌词面板背景。
 * @param {HTMLElement} host   背景容器（放在歌词面板底层）
 * @param {HTMLAudioElement} audio 播放器的音频元素
 * @param {string} id         背景 id
 * @returns {string} 实际生效的 id（请求的不可用时退回第一个预制）
 */
export function startLyricBackground(host, audio, id) {
  if (!host) return '';
  if (_active) stopLyricBackground();
  _host = host;
  _audio = audio || null;
  /* 频谱链归 audio-graph.js。这里只是**请求**它建起来 ——
     建不建得成不由本文件决定，接不上就走下面的降级（见 frame）。 */
  ensureAudioChain(_audio);
  resumeAudioChain();

  const want = String(id || '');
  const ok = registry.has(want) ? want
    : (registry.keys().next().value || '');
  if (!ok) return '';
  _active = ok;
  _host.classList.add('lb-on');
  /* 中央柔化罩：加在 **#lyrics** 上（不是 .ly-bg 上）。
     ★ 位置是算出来的，不是碰巧对：
       .ly-bg 的 z-index 是 0，内容层 .ly-head/.ly-body 是 1，
       而 #lyrics.lb-dim::after 的 z-index 也是 0 —— 它在 .ly-bg **之后**
       的 DOM 位置，所以正好夹在「皮肤」与「歌词」之间：压得住皮肤，
       压不住歌词。
     ★ 生命周期铁律：起的时候加了什么，停的时候必须还什么。 */
  _dimHost = _host.closest ? _host.closest('#lyrics') : null;
  if (_dimHost) _dimHost.classList.add('lb-dim');
  /* v2.5.7：主/副两束光的颜色要在 mount **之前**写好 ——
     canvas 皮肤是 selfDriven，frame() 对它直接早退，
     起步这一笔是它拿到 --lb-rgb / --lb-rgb2 的唯一来源。 */
  writeAccentPair();
  const def = registry.get(ok);
  try { _handle = def.mount(_host, readAccentRgb()); } catch (e) { _handle = null; }
  ensureRaf();
  return ok;
}

export function stopLyricBackground() {
  if (_raf) { cancelAnimationFrame(_raf); _raf = 0; }
  const def = _active && registry.get(_active);
  if (def) {
    try { if (typeof def.unmount === 'function') def.unmount(_host); } catch (e) { /* noop */ }
    try { if (_handle && typeof _handle.destroy === 'function') _handle.destroy(); } catch (e) { /* noop */ }
  }
  if (_host) {
    _host.classList.remove('lb-on');
    /* ★ 「起」加了什么，「停」必须还什么 —— 柔化罩同理。
       加/删成对写在 start/stop 里，而不是每套皮肤的 mount/destroy 里：
       这样新皮肤不用记得加这一条，也不会漏。 */
    if (_dimHost) _dimHost.classList.remove('lb-dim');
    /* 变量要清：换背景时不能把上一套的 --lb-* 留在元素上。 */
    ['--lb-pulse', '--lb-sway', '--lb-blob-scale', '--lb-low', '--lb-mid',
      '--lb-high', '--lb-energy', '--lb-rgb', '--lb-rgb2'].forEach((k) => _host.style.removeProperty(k));
  }
  _handle = null;
  _host = null;
  _dimHost = null;
  _active = '';
  _lastT = 0;
}

/** 播放状态变了要调：暂停时停掉 rAF，省 CPU。 */
export function syncLyricBackground() {
  if (!_active) return;
  const a = _audio;
  if (a && !a.paused && !a.ended) { resumeAudioChain(); ensureRaf(); }
  else if (_raf) { cancelAnimationFrame(_raf); _raf = 0; _lastT = 0; }
}

export function currentLyricBackground() { return _active; }
