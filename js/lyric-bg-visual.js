/**
 * 歌词面板的第 3、4 套动态背景（canvas 皮肤）：「频谱」与「漂浮」。
 *
 * ── 为什么单独一个文件，而不是塞进 lyric-bg.js ────────────────
 *   lyric-bg.js 是**背景机制本身**（注册表、生命周期、频谱链的接缝），
 *   而这两套是**具体效果**。它们各有几百行绘制代码，
 *   塞进去会把机制文件撑成两个职责 —— 而「机制」和「效果」分开，
 *   正是那个注册接口存在的意义。
 *   lyric-bg.js 顶部的注释早就写明了这条路：
 *     「真正需要 canvas 的效果（粒子、流体），走下面的注册接口接进来即可」
 *
 * ── 素材从哪来 ──────────────────────────────────────────────
 *   今天的项目（D:/workb/2026-10-24-13-57-17）产出两个单文件可视化：
 *     · anplayer-spectrum.html     —— 频谱柱 + 中心环形波
 *     · anplayer-float-visualizer.html —— 漂浮 / diorama 场景
 *   那两个是**独立网页**：自己造频谱（Math.sin + 随机噪声）、
 *   颜色写死（#ff6b6b）、交互自己一套。
 *   这里把它们改造成产品里的歌词皮肤，改了三处：
 *     ① **频谱接真的**：不再用 Math.sin 造波形，
 *        改成读 audio-graph 的 readSpectrum（真实 AnalyserNode）。
 *     ② **颜色跟主题**：不再写死 #ff6b6b，
 *        改成读当前主题的 --accent / --accent-hi
 *        （和另两套预制一样，换主题皮肤跟着换）。
 *     ③ **中间留空**：网页版是全屏可视化，歌词面板不是 ——
 *        歌词必须能看清。所以两套皮肤都把**中央留给歌词**，
 *        可视化只画在四周/底部。
 *
 * ── 为什么自己管 rAF，而不是用注册接口的 update(el, info) ────
 *   注册接口的 update 由 lyric-bg.js 的 frame() 驱动，
 *   而 frame() **只在播放时跑 rAF**（暂停就停，省 CPU）。
 *   但「漂浮」这套的效果是氛围 —— 暂停时也该缓缓地转，
 *   突然冻住会像卡死。
 *   → 这两套皮肤在 mount 时自己起 rAF，destroy 时停。
 *     仍然遵守项目的「面板关掉就停」（destroy 由 stopLyricBackground 调）。
 *   ⚠ 自己起 rAF 之后，**不能再多建一条 Web Audio 链** ——
 *     链归 audio-graph.js 所有，这里只调它的 readSpectrum() 读数。
 *
 * ── 频谱链只有一条这件事在这里意味着什么 ──────────────────────
 *   readSpectrum() 和 readBands() 共用同一个 AnalyserNode，
 *   各自调 getByteFrequencyData 一次 —— 只是读，不改链路，
 *   所以「动态背景和 EQ 不能共存」那个老坑不会复发。
 */

import { registerLyricBackground } from './lyric-bg.js';
import { readSpectrum, readBands } from './audio-graph.js';

/* ── 工具 ────────────────────────────────────────────────────── */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
/* 小数部分。用于「相位」类计算（相位必须环绕到 0~1，否则波前会越走越远）。 */
const frac = (v) => v - Math.floor(v);

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 确定性随机：同一个种子永远给同一套场景（换歌换歌不会让背景乱跳）。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ── 主题色 ────────────────────────────────────────────────────
   跟 lyric-bg.js 的 readAccentRgb 同思路，但这里需要的是
   **十六进制**（canvas 填充色要用），不是 "r, g, b" 三元组。 */
function readThemeColors(el) {
  const cs = getComputedStyle(document.documentElement);
  const hex = (name, fb) => {
    const raw = (cs.getPropertyValue(name) || '').trim();
    return /^#?[0-9a-f]{6}$/i.test(raw) ? (raw[0] === '#' ? raw : '#' + raw) : fb;
  };
  /* v2.5.7：第二强调色（派生对偶色）—— lyric-bg.js 起背景时写在**宿主元素**
     的内联 style 上的 --lb-rgb2（"r, g, b" 三元组），:root 上没有，
     所以要用 el 读。转成 hex 是为了直接喂 rgba()。
     无彩色主题里它是 null → 调用方用 accent2 || accentHi 退回旧副光。 */
  const raw2 = el ? (el.style.getPropertyValue('--lb-rgb2') || '').trim() : '';
  const m2 = /^(\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})$/.exec(raw2);
  const accent2 = m2
    ? '#' + [1, 2, 3].map((i) => Math.min(255, +m2[i]).toString(16).padStart(2, '0')).join('')
    : null;
  return {
    accent: hex('--accent', '#2b6e6b'),
    accentHi: hex('--accent-hi', '#34827e'),
    accent2,
    accentLo: hex('--accent-lo', '#1f5451'),
    text: hex('--text', '#1c1f1e'),
    text2: hex('--text-2', '#5c6461')
  };
}

function hexToRgb(hex) {
  const h = String(hex || '').replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16) || 0;
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgba(hex, alpha) {
  const c = hexToRgb(hex);
  return `rgba(${c.r},${c.g},${c.b},${alpha})`;
}

function mixHex(a, b, t) {
  const A = hexToRgb(a); const B = hexToRgb(b);
  const h = (n) => n.toString(16).padStart(2, '0');
  return '#' + h(Math.round(lerp(A.r, B.r, t))) + h(Math.round(lerp(A.g, B.g, t))) + h(Math.round(lerp(A.b, B.b, t)));
}

/** 用户开了「减少动态效果」就画静态一帧。 */
function reducedMotion() {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch (_) { return false; }
}

/* ── canvas 皮肤的公共骨架 ──────────────────────────────────────
   两套皮肤都要：按容器尺寸 + DPR 铺开、容器变了跟着变、
   离开时把 rAF 和 DOM 收干净。这几件事只写一遍。 */
function createSkin({ id, label, draw, seedText }) {
  registerLyricBackground({
    id,
    label,
    preset: true,
    /* ★ canvas 皮肤自己管 rAF，所以告诉注册表「别再推 update、别再跑一遍」。
       lyric-bg.js 看到 selfDriven 就直接返回 —— 不然两套 rAF 同时跑，
       等于同一块面板烧两份 CPU。 */
    selfDriven: true,
    mount(el) {
      const canvas = document.createElement('canvas');
      canvas.className = 'lb-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      el.appendChild(canvas);
      /* ★ 宿主上要挂 `lb-<id>` 类名 —— 这是**皮肤身份的唯一标记**：
         自检「返回的 id 真的挂上了类」判的就是它，
         而 CSS 皮肤是靠这个类让伪元素生效的。
         canvas 皮肤没有伪元素，但类名必须一样地挂上，
         否则「切到 canvas 皮肤后宿主上什么都不挂」看起来像没生效。 */
      el.classList.add('lb-' + id);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        /* 没有 canvas 上下文 → 这套皮肤直接退场，
           不抛（抛了会连带歌词面板打不开，那才是事故）。 */
        try { el.classList.remove('lb-' + id); } catch (_) { /* noop */ }
        try { el.removeChild(canvas); } catch (_) { /* noop */ }
        return { destroy() { /* noop */ } };
      }

      let w = 0; let h = 0; let dpr = 1;
      let raf = 0; let last = 0; let alive = true;
      let colors = readThemeColors(el);
      const state = { time: 0, seed: seedText || id };
      /* ★ v2.5.8：把宿主元素和帧间隔透传给 draw。
         el —— 「巨大文字」要从宿主的 data-ly 读当前句（app.js 的
           syncLyric 换句时写）；皮肤自己不解析歌词。
         dt —— 花火/巨大文字要按真实间隔推进粒子与交叉淡化，
           不传的话只能各自估一个 0.016，窗口被节流时会走快。 */
      state.el = el;

      /* 主题变了要重取颜色（换主题时颜色写在 :root 上，
         没有事件可听，所以盯属性变化）。 */
      /* el 在闭包里 —— 主题变了宿主上的 --lb-rgb2 由 lyric-bg 的重 start 刷新，
         这里重读一遍拿最新值。 */
      const themeWatcher = new MutationObserver(() => { colors = readThemeColors(el); });
      try { themeWatcher.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] }); }
      catch (_) { /* 观察失败只是颜色不跟着变，不致命 */ }

      function resize() {
        const rect = el.getBoundingClientRect();
        const nw = Math.max(1, Math.round(rect.width));
        const nh = Math.max(1, Math.round(rect.height));
        const nd = Math.min(window.devicePixelRatio || 1, 2);
        if (nw === w && nh === h && nd === dpr) return;
        w = nw; h = nh; dpr = nd;
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = w + 'px';
        canvas.style.height = h + 'px';
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }

      const ro = typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => { resize(); })
        : null;
      if (ro) { try { ro.observe(el); } catch (_) { /* noop */ } }

      function frame(now) {
        if (!alive) { raf = 0; return; }
        const dt = last ? Math.min(0.1, (now - last) / 1000) : 0.016;
        last = now;
        state.time += dt;
        state.dt = dt;
        resize();
        try {
          ctx.clearRect(0, 0, w, h);
          draw(ctx, w, h, state, colors);
        } catch (e) {
          /* ★★ 不能完全静默：皮肤炸了 → 面板上一片空白，
             而外面只看到「切了没反应」。
             只报一次（不然每帧刷屏），但一定要报 ——
             上一轮「漂浮皮肤 0 像素」就是这么定位的。 */
          if (!state.reported) {
            state.reported = true;
            try { console.error('[lyric-bg-visual] ' + id + ' 绘制失败：', e); } catch (_) { /* noop */ }
            /* ★ 同时把错误挂到 window.__an 上 —— 探针能直接读回来。
               console 里的报错在探针里不好抓（签名/格式都可能坑人），
               而「皮肤画不出来」这件事必须能被抓到。 */
            try {
              if (window.__an) window.__an.lbSkinError = id + ': ' + ((e && e.stack) || e);
            } catch (_) { /* noop */ }
          }
        }
        raf = requestAnimationFrame(frame);
      }

      resize();
      /* ★★ mount 时**同步画第一帧**，不要等下一次 rAF。
         两个原因：
           ① 观感：刚切到这套皮肤时，下一帧之前面板是空白的
              （rAF 最快也要 16ms，但窗口不可见/被节流时可能几秒都不来）。
           ② 可测：隐藏窗里 rAF 会被节流到几秒才跑一次，
              「切过去之后有没有画上」这件事根本量不准
              （本轮就因为这个，量到「0 像素」误以为皮肤画不出来）。
         → 第一帧同步画，之后再交给 rAF 连续画。 */
      state.time = 0;
      try {
        ctx.clearRect(0, 0, w, h);
        draw(ctx, w, h, state, colors);
      } catch (e) {
        try { console.error('[lyric-bg-visual] ' + id + ' 首帧绘制失败：', e); } catch (_) { /* noop */ }
      }
      if (reducedMotion()) {
        /* 用户开了「减少动态效果」→ 只画这一帧，不转不动。 */
      } else {
        raf = requestAnimationFrame(frame);
      }

      return {
        destroy() {
          alive = false;
          if (raf) { cancelAnimationFrame(raf); raf = 0; }
          try { themeWatcher.disconnect(); } catch (_) { /* noop */ }
          try { if (ro) ro.disconnect(); } catch (_) { /* noop */ }
          /* ★ 类名和 canvas 都要摘干净。
             留着 canvas = 下次切回 CSS 皮肤时多一个透明层盖在上面
             （看不见，但挡着底下的东西）；留着类名 = 「停掉之后收干净了」那条
             自检会红，而且下次切回时两个类同时挂着，CSS 打架。 */
          try { el.classList.remove('lb-' + id); } catch (_) { /* noop */ }
          try { if (canvas.parentNode) canvas.parentNode.removeChild(canvas); } catch (_) { /* noop */ }
        }
      };
    }
  });
}

/* ══════════════════ 皮肤①：频谱 ══════════════════════════════
   底部一排频谱柱（真实频谱），柱顶带一条峰值线。
   中间和上部刻意留空 —— 那里是歌词。 */
const SPECTRUM_BINS = 48;

function drawSpectrum(ctx, w, h, state, colors) {
  const bins = readSpectrum(SPECTRUM_BINS);
  const margin = Math.max(10, Math.min(28, w * 0.03));
  const baseline = h - Math.max(14, h * 0.045);
  const maxH = Math.min(h * 0.26, 150);
  const avail = Math.max(1, w - margin * 2);
  const gap = Math.max(1, Math.min(4, avail * 0.004));
  const barW = Math.max(1, (avail - gap * (SPECTRUM_BINS - 1)) / SPECTRUM_BINS);

  /* 峰值：慢速下滑（和网页版同款手感） */
  if (!state.peaks || state.peaks.length !== SPECTRUM_BINS) {
    state.peaks = new Array(SPECTRUM_BINS).fill(0);
  }
  const dt = 1 / 60;
  for (let i = 0; i < SPECTRUM_BINS; i++) {
    const v = bins ? bins[i] : 0;
    state.peaks[i] = Math.max(v, state.peaks[i] - dt * 0.22);
  }

  const grad = ctx.createLinearGradient(margin, 0, w - margin, 0);
  grad.addColorStop(0, rgba(colors.accentHi, 0.85));
  grad.addColorStop(0.5, rgba(colors.accent, 0.85));
  grad.addColorStop(1, rgba(colors.accentLo, 0.8));

  /* 基线 */
  ctx.strokeStyle = rgba(colors.text2, 0.22);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(margin, baseline + 0.5);
  ctx.lineTo(w - margin, baseline + 0.5);
  ctx.stroke();

  for (let i = 0; i < SPECTRUM_BINS; i++) {
    const x = margin + i * (barW + gap);
    const v = bins ? bins[i] : 0;
    const bh = 3 + v * maxH;
    ctx.fillStyle = grad;
    ctx.beginPath();
    const r = Math.min(barW / 2, 2.5);
    ctx.moveTo(x + r, baseline - bh);
    ctx.lineTo(x + barW - r, baseline - bh);
    ctx.quadraticCurveTo(x + barW, baseline - bh, x + barW, baseline - bh + r);
    ctx.lineTo(x + barW, baseline);
    ctx.lineTo(x, baseline);
    ctx.lineTo(x, baseline - bh + r);
    ctx.quadraticCurveTo(x, baseline - bh, x + r, baseline - bh);
    ctx.closePath();
    ctx.fill();
  }

  /* 峰值帽 */
  ctx.fillStyle = rgba(colors.text, 0.4);
  for (let i = 0; i < SPECTRUM_BINS; i++) {
    const x = margin + i * (barW + gap);
    const py = baseline - (3 + state.peaks[i] * maxH) - 4;
    ctx.fillRect(x, py, Math.max(1, barW), 1.5);
  }

  /* 底部一层柔光，把柱子「长」在面板里而不是浮在上面 */
  const glow = ctx.createLinearGradient(0, baseline - maxH * 0.7, 0, baseline);
  glow.addColorStop(0, rgba(colors.accent, 0));
  glow.addColorStop(1, rgba(colors.accent, 0.16));
  ctx.fillStyle = glow;
  ctx.fillRect(0, baseline - maxH * 0.7, w, maxH * 0.7);
}

/* ══════════════════ 皮肤②：漂浮（diorama）═══════════════════
   大轮廓形状（ring / square / cross）分布在**四周**，
   中间一大块留白给歌词；菱形火花按频段缩放。
   机制照搬网页版的逆向结果，布局反过来用（网页版是绕着封面排，
   这里改成绕着「歌词区」排）。 */
const FLOAT_BANDS = ['treble', 'vocal', 'mid', 'treble', 'lowMid'];
const FLOAT_SHAPES = ['ring', 'square', 'cross', 'ring', 'square', 'cross'];

/** 把细分频谱折成 5 个语义频段（网页版是 5 个模拟通道）。 */
function bandLevels(bins) {
  const out = [0.3, 0.3, 0.3, 0.3, 0.3];
  if (!bins || !bins.length) return out;
  const n = bins.length;
  const avg = (a, b) => {
    let s = 0; let c = 0;
    for (let i = a; i < b && i < n; i++) { s += bins[i]; c++; }
    return c ? s / c : 0;
  };
  out[0] = avg(Math.floor(n * 0.68), n);          // treble
  out[1] = avg(Math.floor(n * 0.42), Math.floor(n * 0.68)); // vocal
  out[2] = avg(Math.floor(n * 0.18), Math.floor(n * 0.42)); // mid
  out[3] = out[0];                                 // 第二个 treble（网页版同款复用）
  out[4] = avg(Math.floor(n * 0.04), Math.floor(n * 0.18)); // lowMid
  return out;
}

/** 场景只在尺寸/种子变化时重建 —— 每一帧重建会让形状乱跳。 */
function buildFloatScene(w, h, seed) {
  const rand = mulberry32(hashString(`${seed}:${Math.round(w)}x${Math.round(h)}`));
  const base = clamp(Math.min(w, h) * 0.5, 180, 420);
  /* 中央留白：歌词区。形状尽量落在它外面。 */
  const keepOut = {
    left: w * 0.14, right: w * 0.86,
    top: h * 0.12, bottom: h * 0.82
  };
  const shapes = [];
  const count = 9;
  for (let i = 0; i < count; i++) {
    const kind = FLOAT_SHAPES[i % FLOAT_SHAPES.length];
    const size = base * lerp(0.5, 1.05, rand());
    /* 沿四周的环带取位置：先随机采点，落在留白区就推开 */
    let x = 0; let y = 0;
    for (let tries = 0; tries < 12; tries++) {
      x = rand() * w;
      y = rand() * h;
      const inKeep = x > keepOut.left - size * 0.5 && x < keepOut.right + size * 0.5
        && y > keepOut.top - size * 0.5 && y < keepOut.bottom + size * 0.5;
      if (!inKeep) break;
      /* 推出留白区：推到最近的一条边上 */
      if (x > keepOut.left && x < keepOut.right) {
        y = (rand() > 0.5 ? keepOut.top : keepOut.bottom) + (rand() > 0.5 ? -1 : 1) * size * 0.4;
      } else {
        x = (rand() > 0.5 ? keepOut.left : keepOut.right) + (rand() > 0.5 ? -1 : 1) * size * 0.4;
      }
    }
    shapes.push({
      kind,
      x: clamp(x, -size * 0.5, w + size * 0.5),
      y: clamp(y, -size * 0.5, h + size * 0.5),
      width: size,
      height: size,
      rotation: lerp(-Math.PI * 0.25, Math.PI * 0.25, rand()),
      rotationSpeed: lerp(-0.05, 0.05, rand()),
      strokeWidth: lerp(0.9, 2.4, rand()),
      opacity: lerp(0.16, 0.34, rand()),
      color: rand() > 0.5 ? 'accent' : 'text2',
      depth: rand(),
      ringGapStart: kind === 'ring' ? lerp(-Math.PI, Math.PI, rand()) : null,
      ringGapSize: kind === 'ring' ? lerp(Math.PI * 0.12, Math.PI * 0.24, rand()) : null
    });
  }

  /* 菱形火花：网格排布 + 抖动，绑频段 */
  const sparkCount = 12;
  const cols = 4; const rows = 3;
  const regionLeft = w * 0.04; const regionRight = w * 0.96;
  const regionTop = h * 0.04; const regionBottom = h * 0.96;
  const cellW = (regionRight - regionLeft) / cols;
  const cellH = (regionBottom - regionTop) / rows;
  for (let i = 0; i < sparkCount; i++) {
    const size = base * lerp(0.07, 0.16, rand());
    const col = i % cols; const row = Math.floor(i / cols);
    const jx = lerp(-0.3, 0.3, rand()) * cellW;
    const jy = lerp(-0.3, 0.3, rand()) * cellH;
    shapes.push({
      kind: 'spark',
      x: clamp(regionLeft + (col + 0.5) * cellW + jx, regionLeft, regionRight),
      y: clamp(regionTop + (row + 0.5) * cellH + jy, regionTop, regionBottom),
      width: size,
      height: size,
      rotation: lerp(-Math.PI, Math.PI, rand()),
      rotationSpeed: lerp(-0.16, 0.16, rand()),
      strokeWidth: lerp(1.0, 2.0, rand()),
      opacity: lerp(0.2, 0.42, rand()),
      color: rand() > 0.5 ? 'accent' : 'text2',
      depth: rand(),
      audioBand: FLOAT_BANDS[i % FLOAT_BANDS.length]
    });
  }
  shapes.sort((a, b) => a.depth - b.depth);
  return { shapes, keepOut };
}

function traceShape(ctx, shape) {
  ctx.beginPath();
  if (shape.kind === 'ring') {
    const start = shape.ringGapStart == null ? -Math.PI * 0.18 : shape.ringGapStart;
    const size = clamp(shape.ringGapSize == null ? Math.PI * 0.2 : shape.ringGapSize, 0.18, Math.PI * 0.6);
    ctx.lineCap = 'round';
    ctx.ellipse(0, 0, shape.width * 0.5, shape.width * 0.5, 0, start + size, start + Math.PI * 2);
    return;
  }
  const n = shape.width;
  if (shape.kind === 'square') {
    ctx.rect(-n * 0.5, -n * 0.5, n, n);
  } else if (shape.kind === 'cross') {
    const t = n * 0.3;
    ctx.moveTo(-t, -n * 0.5); ctx.lineTo(t, -n * 0.5); ctx.lineTo(t, -t);
    ctx.lineTo(n * 0.5, -t); ctx.lineTo(n * 0.5, t); ctx.lineTo(t, t);
    ctx.lineTo(t, n * 0.5); ctx.lineTo(-t, n * 0.5); ctx.lineTo(-t, t);
    ctx.lineTo(-n * 0.5, t); ctx.lineTo(-n * 0.5, -t); ctx.lineTo(-t, -t);
    ctx.closePath();
  } else {
    const t = n * 0.5; const r = n * 0.13;
    ctx.moveTo(0, -t); ctx.lineTo(r, -r); ctx.lineTo(t, 0); ctx.lineTo(r, r);
    ctx.lineTo(0, t); ctx.lineTo(-r, r); ctx.lineTo(-t, 0); ctx.lineTo(-r, -r);
    ctx.closePath();
  }
}

function drawFloat(ctx, w, h, state, colors) {
  const key = `${w}x${h}`;
  if (!state.scene || state.sceneKey !== key) {
    state.scene = buildFloatScene(w, h, state.seed);
    state.sceneKey = key;
  }
  const scene = state.scene;
  const levels = bandLevels(readSpectrum(24));
  const t = state.time;

  for (const shape of scene.shapes) {
    let scale = 1;
    let alpha = shape.opacity;
    let glow = 0;
    if (shape.audioBand) {
      const idx = FLOAT_BANDS.indexOf(shape.audioBand);
      const lv = levels[idx == null ? 0 : idx];
      scale = lerp(0.95, 1.4, clamp(lv * 1.6, 0, 1));
      alpha *= lerp(0.9, 1.35, clamp(lv * 1.6, 0, 1));
      glow = 9 * scale;
    }
    const color = shape.color === 'accent' ? colors.accent : colors.text2;
    ctx.save();
    ctx.translate(shape.x, shape.y);
    ctx.rotate(shape.rotation + t * shape.rotationSpeed);
    ctx.scale(scale, scale);
    ctx.lineWidth = shape.strokeWidth;
    if (shape.kind === 'spark') {
      ctx.strokeStyle = rgba(color, clamp(alpha, 0, 0.55));
      ctx.shadowBlur = glow;
      ctx.shadowColor = rgba(color, clamp(alpha * 0.7, 0, 0.55));
      traceShape(ctx, shape);
      ctx.stroke();
    } else {
      /* 双层描边：外层淡、内层亮 —— 网页版的质感来源 */
      const g = ctx.createLinearGradient(-shape.width * 0.55, -shape.height * 0.28,
        shape.width * 0.55, shape.height * 0.28);
      g.addColorStop(0, rgba(colors.text2, clamp(alpha, 0, 0.55) * 0.45));
      g.addColorStop(0.55, rgba(mixHex(colors.text2, colors.accent, 0.6), clamp(alpha, 0, 0.55)));
      g.addColorStop(1, rgba(colors.accent, clamp(alpha, 0, 0.55) * 0.85));
      traceShape(ctx, shape);
      ctx.strokeStyle = g;
      ctx.lineWidth = Math.max(shape.strokeWidth * 0.45, 0.6);
      ctx.stroke();
      traceShape(ctx, shape);
      ctx.strokeStyle = g;
      ctx.lineWidth = Math.max(shape.strokeWidth * 1.0, 1.1);
      ctx.stroke();
    }
    ctx.restore();
  }
}

/* ══════════════════ 皮肤③：涟漪 ══════════════════════════════
   从面板**下缘**升起的同心波前，像水面涟漪。
   ★ 波源圆心放在面板之外（h*1.08）—— 画出来的是**向上鼓的弧**，
     不是横穿歌词区的整圈。圆心角只画 π ~ 2π（向上半圈）。
   ★ 5 个波前同时存在，相位错开 i*0.2，所以看上去是一圈圈往外推。
   ★ 逐帧成本：5 次 arc() + 5 次 stroke() ≈ < 0.15ms/帧，
     比频谱那 48 根渐变柱便宜一个量级。 */
const RIPPLE_WAVES = 5;

function drawRipple(ctx, w, h, state, colors) {
  const b = readBands() || { low: 0, mid: 0, high: 0, energy: 0 };
  const t = state.time;
  /* 低频（鼓点）越强，波来得越勤：0.22 → 0.55 个相位/秒。 */
  const rate = 0.22 * (1 + b.low * 1.5);
  const cx = w / 2;
  const cy = h * 1.08;
  /* 中频（人声）进来 → 波前整体更明显。 */
  const bright = 0.62 + b.mid * 0.85;
  ctx.lineCap = 'round';
  for (let i = 0; i < RIPPLE_WAVES; i++) {
    const p = frac(t * rate + i * 0.2);
    const r = p * h * 0.85;
    /* 奇数波前用 accent（实），偶数用 accent2（v2.5.7：派生对偶色，色相差
       47°~162°，两束光分得开）；无彩色主题退回 accentHi。 */
    const primary = (i % 2) === 0;
    let a = Math.pow(1 - p, 1.6) * (primary ? 0.22 : 0.12) * bright;
    /* 线宽：镲片（高频）让边缘更锐。 */
    const lw = 1 + p * 2.6 + b.high * 1.2;
    /* 中央留白：弧线中点（弧顶）落进 keep-out 椭圆就压暗。
       —— 面板高度不同时弧线仍可能爬到歌词区，这一层是兜底。 */
    if (inKeepOut(w, h, cx, cy - r)) a *= 0.25;
    if (a <= 0.002) continue;
    ctx.beginPath();
    /* π ~ 2π = 向上半圈（canvas 的 y 向下，角度增大是顺时针）。 */
    ctx.arc(cx, cy, r, Math.PI, Math.PI * 2);
    ctx.strokeStyle = rgba(primary ? colors.accent : (colors.accent2 || colors.accentHi), a);
    ctx.lineWidth = lw;
    ctx.stroke();
  }
}

/* ══════════════════ 皮肤④：星尘 ══════════════════════════════
   一层缓慢上浮的微尘，疏密不均；有近远层次（近的大而快、远的小而慢）。
   ★ 不用三角函数：闪烁走**三角波**。Math.sin 在这个文件里是被禁的
     （见 tools/dev/v205-marks.mjs —— 那条断言的立意是「频谱必须接真的，
     不许用 sin 造假波形」；三角波是纯代数，视觉等效且不碰这条红线）。
   ★ 逐帧成本：140 次 fillRect + 1 个 radialGradient ≈ < 0.25ms/帧。 */
const STAR_COUNT = 140;

/* keep-out 椭圆：中心 50% 52%，**半轴** 34% 宽 × 22% 高
   （即整条 68% 宽 × 44% 高 —— 规格 §1.2 写的是「半轴」，
   第一版按「直径」算成了 17%/11%，留白区小了一倍）。
   —— 歌词区是「活动目标」，中央必须让开。
   ★ 与 CSS 侧 mesh 的 mask 椭圆（半径 46%/34%）不是同一个：
     那个更软、更大（mask 的全透明核心半径 0.3×46% ≈ 28% 宽，
     与这里的 34% 宽硬区基本对齐）。 */
const KEEP_RX = 0.34;
const KEEP_RY = 0.22;
const KEEP_FEATHER = 1.12;   /* 外扩 12% 的羽化带 */

function keepOutDist(w, h, x, y) {
  const rx = w * KEEP_RX;
  const ry = h * KEEP_RY;
  const dx = (x - w * 0.5) / rx;
  const dy = (y - h * 0.52) / ry;
  return Math.sqrt(dx * dx + dy * dy);
}

function inKeepOut(w, h, x, y) {
  return keepOutDist(w, h, x, y) < 1;
}

/* 场景只在尺寸/种子变化时重建 —— 每一帧重建会让星尘乱跳。 */
function buildStarField(w, h, seed) {
  const rand = mulberry32(hashString(`${seed}:star:${Math.round(w)}x${Math.round(h)}`));
  const stars = [];
  let guard = 0;
  while (stars.length < STAR_COUNT && guard < STAR_COUNT * 40) {
    guard++;
    const x = rand() * w;
    const y = rand() * h;
    const d = keepOutDist(w, h, x, y);
    /* 中央留白：椭圆内**不生成**粒子。 */
    if (d < 1) continue;
    const size = 0.4 + rand() * 1.4;
    /* 视差：尺寸大的 = 近 = 快（速度由尺寸推出来，两者不能各随机）。 */
    const speed = 4 + ((size - 0.4) / 1.4) * 14;
    const roll = rand();
    let alphaLo = 0.12; let alphaHi = 0.35; let kind = 'dust';
    if (roll > 0.97) { alphaLo = 0.30; alphaHi = 0.55; kind = 'peak'; }
    else if (roll > 0.85) { alphaLo = 0.25; alphaHi = 0.50; kind = 'bright'; }
    stars.push({
      x, y, size, speed, kind,
      alpha: alphaLo + rand() * (alphaHi - alphaLo),
      /* 靠近椭圆边缘（外扩 12% 的羽化带）的粒子压暗。 */
      dim: d < KEEP_FEATHER ? 0.25 : 1,
      phase: rand(),
      rate: 0.6 + rand() * 1.6
    });
  }
  return stars;
}

function drawStar(ctx, w, h, state, colors) {
  const key = `${w}x${h}`;
  if (!state.field || state.fieldKey !== key) {
    state.field = buildStarField(w, h, state.seed);
    state.fieldKey = key;
  }
  const b = readBands() || { low: 0, mid: 0, high: 0, energy: 0 };
  const t = state.time;
  /* reduced-motion：闪烁幅度必须为 0（否则用户看到的是一张忽明忽暗的图）。
     缓动器那边也只画静态一帧，两边合起来才是完整的降级。 */
  const reduced = state.rm === undefined ? (state.rm = reducedMotion()) : state.rm;
  /* 闪烁幅度：高频（齿音/镲片）越多，星星闪得越厉害。
     幅度 0.45 时就是规格里的 α = base*(.55 + .45*tri)。 */
  const amp = reduced ? 0 : 0.45 * (0.45 + b.high * 1.1);
  /* 整体亮度上限：总能量越高，能亮到的上限越高（安静时星尘是暗的，不是灭的）。 */
  const cap = 0.22 + b.energy * 0.58;
  /* 低频（鼓点）把尘吹起来。 */
  const lift = 1 + b.low * 1.5;
  const span = h + 40;
  for (const p of state.field) {
    /* 上浮 + 环绕（从底下回来）。 */
    const y = ((p.y - t * p.speed * lift) % span + span) % span - 20;
    /* 三角波闪烁：纯代数，不用三角函数。 */
    const tri = 1 - Math.abs(2 * frac(t * p.rate + p.phase) - 1);
    let a = p.alpha * (1 - amp + amp * tri) * p.dim;
    if (a > cap) a = cap;
    if (a <= 0.002) continue;
    const col = p.kind === 'peak' ? colors.accent
      : (p.kind === 'bright' ? (colors.accent2 || colors.accentHi) : colors.text);
    ctx.fillStyle = rgba(col, a);
    /* 微小方点比 arc() 便宜一个量级。 */
    ctx.fillRect(p.x, y, p.size, p.size);
  }
}

/* ── 花火（v2.5.8，借 JIZURA 的「花火」背景部件）───────────────
   低频（鼓点/底鼓）冲上来的一瞬，从上空打出一发烟花：
   一团粒子先炸开、再被重力拽着落下去、边落边暗。
   ★ 逐帧成本：最多 3 发 × 46 粒 ≈ 140 次 fillRect —— 和星尘同量级。
   ★ 方向向量**不用三角函数**（这个文件里 Math.sin 是被断言禁掉的，
     v205-marks「频谱必须接真的」那条守门）：在 [-1,1]² 里随机撒点、
     落在单位圆内就归一化当方向 —— 拒绝采样，纯代数。
   ★ 炸点要躲开中央留白椭圆（inKeepOut），避免炸在歌词正后方。 */
const HANABI_PARTS = 72;
const HANABI_GRAV = 120;       // px/s²，粒子被重力拽下去
const HANABI_MAX_SHELLS = 3;

function hanabiShell(w, h, rand, colors, shells) {
  /* 炸点：上空 55% 高度里随机取，落在中央留白里就往左上推出去。 */
  let x = w * (0.12 + rand() * 0.76);
  let y = h * (0.06 + rand() * 0.45);
  for (let tries = 0; tries < 10 && inKeepOut(w, h, x, y); tries++) {
    x *= 0.72; y *= 0.8;
  }
  const col = (shells.length % 2 === 0) ? colors.accent : (colors.accent2 || colors.accentHi);
  const parts = [];
  for (let i = 0; i < HANABI_PARTS; i++) {
    /* 方向：拒绝采样出一个单位向量（不出三角函数）。 */
    let dx = 0; let dy = 0; let len = 2;
    while (len > 1 || len < 0.05) {
      dx = rand() * 2 - 1; dy = rand() * 2 - 1;
      len = Math.sqrt(dx * dx + dy * dy);
    }
    const sp = 55 + rand() * 150;
    parts.push({
      x, y,
      vx: (dx / len) * sp,
      vy: (dy / len) * sp,
      life: 0,
      max: 1.4 + rand() * 1.0
    });
  }
  shells.push({ parts, col, t: 0 });
}

function drawHanabi(ctx, w, h, state, colors) {
  if (!state.shells) state.shells = [];
  if (!state.prevLow) state.prevLow = 0;
  if (!state.rand || state.randKey !== state.seed) {
    state.rand = mulberry32(hashString(`${state.seed}:hanabi`));
    state.randKey = state.seed;
  }
  const b = readBands() || { low: 0, mid: 0, high: 0, energy: 0 };
  const dt = Math.min(0.1, state.dt || 0.016);

  /* 低频冲上来的一瞬 = 发射时机（比绝对值更符合「鼓点」的体感）。 */
  if (!state.lastLaunch) state.lastLaunch = -99;   // 首帧先来一发，面板不空场
  if (b.low - state.prevLow > 0.07 && b.low > 0.28
    && state.shells.length < HANABI_MAX_SHELLS) {
    hanabiShell(w, h, state.rand, colors, state.shells);
    state.lastLaunch = state.time;
  }
  /* 氛围发射：频谱接不上（readBands 为 null）或整首歌很安静时，
     每 3.5s 自己来一发暗一点的 —— 和极光的「合成呼吸线」同一个思路：
     降级路径有独立的降级视觉，**不是熄灭**（MEMORY：探针只看像素，
     一发都不打 = 量到 0 像素 = 假红）。 */
  else if (state.shells.length < HANABI_MAX_SHELLS
    && state.time - state.lastLaunch > 3.5) {
    hanabiShell(w, h, state.rand, colors, state.shells);
    state.lastLaunch = state.time;
  }
  state.prevLow = b.low;

  const reduced = state.rm === undefined ? (state.rm = reducedMotion()) : state.rm;
  if (reduced && !state.reducedSeeded) {
    /* 降级：静态帧 —— 预先摆两发炸到一半的，不更新不新增。 */
    hanabiShell(w, h, state.rand, colors, state.shells);
    hanabiShell(w, h, state.rand, colors, state.shells);
    for (const s of state.shells) for (const p of s.parts) { p.life = p.max * 0.45; }
    state.reducedSeeded = true;
  }

  for (let si = state.shells.length - 1; si >= 0; si--) {
    const s = state.shells[si];
    let alive = 0;
    for (const p of s.parts) {
      if (!reduced) {
        p.life += dt;
        p.vy += HANABI_GRAV * dt;          // 重力
        p.vx *= (1 - 0.4 * dt);            // 空气阻力，让炸开收得干脆
        p.x += p.vx * dt;
        p.y += p.vy * dt;
      }
      if (p.life >= p.max) continue;
      alive++;
      /* 亮度和总能量挂钩：安静段落花火是暗的，不是灭的。
         ★ 起爆头 0.15s 有一段「闪芯」—— 炸开那一瞬最亮，
           之后线性衰减。没有这段，烟花看起来像一撮沙子散开。 */
      const k = 1 - p.life / p.max;
      const flash = p.life < 0.15 ? 1.6 : 1;
      const a = Math.min(0.85, (k * k) * flash * (0.38 + b.energy * 0.5));
      if (a <= 0.01) continue;
      ctx.fillStyle = rgba(s.col, Math.min(1, a));
      ctx.fillRect(p.x, p.y, 2.2, 2.2);
    }
    if (!alive) state.shells.splice(si, 1);   // 落尽了才回收
  }
}

/* ── 巨大文字（v2.5.8，借 JIZURA 的「巨大文字」背景部件）────────
   把当前句开头几个字放大成背景字，切句时新旧字交叉淡化。
   ★ 字的来源：宿主元素上的 data-ly 属性（app.js 的 syncLyric() 在
     换句时写）—— 皮肤自己不解析歌词，只消费别人递过来的当前句。
   ★ 位置：字的大部分落在面板**上缘**（基线在 30% 高度、右边被裁掉）。
     为什么不放正中：#lyrics.lb-dim 的中央柔化罩会把核心区压到 α.92，
     放正中等于白画；上缘在罩子羽化带之外，字显形得刚刚好，
     又不跟歌词正文抢位。
   ★ 成本：每帧 2 次 fillText（本体 + 一份错位色副本）—— 可忽略。 */
function drawGiant(ctx, w, h, state, colors) {
  const el = state.el;
  const raw = ((el && el.dataset.ly) || '').trim().slice(0, 8);
  const b = readBands() || { low: 0, mid: 0, high: 0, energy: 0 };
  const reduced = state.rm === undefined ? (state.rm = reducedMotion()) : state.rm;

  if (raw !== state.cur) {
    if (!reduced && state.cur) { state.prev = state.cur; state.fade = 0; }
    state.cur = raw;
  }
  if (!state.cur) return;

  /* 交叉淡化：0.7s 走完（线性就行，不缺这一个缓动的帧）。 */
  if (state.fade === undefined) state.fade = 1;
  if (!reduced && state.fade < 1) state.fade = Math.min(1, state.fade + (state.dt || 0.016) / 0.7);

  const size = Math.min(w * 0.34, h * 0.58);
  ctx.font = `900 ${size}px "Microsoft YaHei UI", "Noto Sans SC", "PingFang SC", sans-serif`;
  ctx.textBaseline = 'alphabetic';
  /* 缓慢横漂：三角波（代数，不用三角函数）。漂幅给足 14% ——
     静止的巨大字像贴图，漂起来才是「构图」。 */
  const tri = 1 - Math.abs(2 * frac(state.time / 26) - 1);
  const x = w * (0.46 + tri * 0.14);
  /* ★ 浅色主题下 α.06 级别完全看不见（上一版实测）——
     抬到 0.13 起、能量再给 0.08，同时在暗色主题也不至于糊脸：
     暗色底上 accent 本身就亮，同 α 下观感强一倍，但巨大字
     本来就该是「敢露面」的构图，这正是借 JIZURA 的原因。 */
  const baseA = (0.13 + b.energy * 0.08);

  const old = state.prev || '';
  if (old && state.fade < 1) {
    const a = baseA * (1 - state.fade);
    if (a > 0.004) {
      ctx.fillStyle = rgba(colors.accent, a);
      ctx.fillText(old, w * 0.44, h * 0.32);
    }
  }
  const a = baseA * (reduced ? 1 : state.fade);
  if (a <= 0.004) return;
  /* 错位色副本（JIZURA 的「色版ズレ」味道）：副光色往右下偏一点。 */
  const col2 = colors.accent2 || colors.accentHi;
  ctx.fillStyle = rgba(col2, a * 0.55);
  ctx.fillText(state.cur, x + size * 0.035, h * 0.32 + size * 0.025);
  /* 描边复制：JIZURA 的巨大文字常带一圈细描边，纯填充在浅底上发虚。 */
  ctx.strokeStyle = rgba(colors.accent, Math.min(1, a * 0.9));
  ctx.lineWidth = Math.max(1.5, size * 0.008);
  ctx.strokeText(state.cur, x, h * 0.32);
  ctx.fillStyle = rgba(colors.accent, a);
  ctx.fillText(state.cur, x, h * 0.32);
}

/* ── 注册 ──────────────────────────────────────────────────────
   ★ 注册顺序 = 设置页下拉里的顺序。
     头两个（极光 / 律动）在 lyric-bg.js 里注册，
     这里的两套排在后面 —— 顺序由 app.js 的 import 顺序决定。 */
createSkin({ id: 'spectrum', label: '频谱', draw: drawSpectrum, seedText: 'spectrum' });
createSkin({ id: 'float', label: '漂浮', draw: drawFloat, seedText: 'float' });
createSkin({ id: 'ripple', label: '涟漪', draw: drawRipple, seedText: 'ripple' });
createSkin({ id: 'star', label: '星尘', draw: drawStar, seedText: 'star' });
createSkin({ id: 'hanabi', label: '花火', draw: drawHanabi, seedText: 'hanabi' });
createSkin({ id: 'giant', label: '巨大文字', draw: drawGiant, seedText: 'giant' });

/* ── 雨窗（v2.5.8，借 JIZURA 的「雨の窓」背景部件）──────────────
   细雨丝从上往下落，落在「玻璃」上拖出一条条短痕。
   ★ 和星尘的区别：星尘是**向上浮的点**，雨是**向下落的线**
     （头亮尾暗的一段竖线），方向感完全不同。
   ★ 频谱耦合：总能量管雨的疏密与亮度（安静时是零星几丝，不是停了）；
     中频管落速（副歌雨下得急）。与「巨大文字」同一套数据来源惯例。
   ★ 靠近中央留白椭圆的雨丝压暗 —— 歌词后面不能太闹。 */
const RAIN_COUNT = 90;
function drawRain(ctx, w, h, state, colors) {
  const key = `${w}x${h}`;
  if (!state.rain || state.rainKey !== key) {
    const rand = mulberry32(hashString(`${state.seed}:rain:${Math.round(w)}x${Math.round(h)}`));
    state.rain = [];
    for (let i = 0; i < RAIN_COUNT; i++) {
      state.rain.push({
        x: rand() * w,
        y: rand() * h,
        len: 8 + rand() * 22,          // 痕长
        speed: 90 + rand() * 160,      // px/s
        phase: rand()
      });
    }
    state.rainKey = key;
  }
  const b = readBands() || { low: 0, mid: 0, high: 0, energy: 0 };
  const t = state.time;
  const reduced = state.rm === undefined ? (state.rm = reducedMotion()) : state.rm;
  /* 疏密与亮度跟总能量走；落速跟中频走。 */
  const nShow = reduced ? Math.floor(RAIN_COUNT * 0.35)
    : Math.floor(RAIN_COUNT * (0.30 + b.energy * 0.7));
  const boost = 1 + b.mid * 1.2;
  const cap = 0.20 + b.energy * 0.30;
  for (let i = 0; i < nShow; i++) {
    const p = state.rain[i];
    const span = h + p.len * 2;
    /* 匀速下落 + 一点点水平摆（三角波，代数不用三角函数）。 */
    const y = reduced ? p.y : ((p.y + t * p.speed * boost) % span + span) % span - p.len;
    const x = p.x + (reduced ? 0 : (tri01(t * 0.15 + p.phase) - 0.5) * 14);
    /* 痕身暗、痕头亮：一条竖线分两段画。 */
    const dim = keepOutDist(w, h, x, y) < 1.12 ? 0.35 : 1;
    const a = Math.min(cap, (0.10 + b.energy * 0.22)) * dim;
    if (a <= 0.01) continue;
    ctx.fillStyle = rgba(colors.accent, a * 0.55);
    ctx.fillRect(x, y - p.len, 1, p.len);
    ctx.fillStyle = rgba((i % 4 === 0 ? (colors.accent2 || colors.accentHi) : colors.accent), a);
    ctx.fillRect(x, y, 1.4, 2.5);
  }
}
/* 三角波 0→1→0（和 star 的 tri 同族，抽出来复用）。 */
function tri01(x) { return 1 - Math.abs(2 * frac(x) - 1); }

/* ── VHS（v2.5.8，借 JIZURA 的「VHSノイズ」+「画面効果」词汇）────
   录像带质感：横向扫描线打底 + 一条慢慢滚动的跟踪噪带 +
   高频驱动的随机噪点 + 两条错位的色版条（红/青）。
   ★ 逐帧成本：扫描线用**离屏 pattern**（一次生成 1×3px 平铺），
     一发 fillRect 铺满；噪点数量跟高频走（≤160 个小矩形）—— 都很便宜。
   ★ 频谱耦合：高频（齿音）管噪点数量、总能量管整体可见度。
     录像带的「抖」是氛围不是信息 —— reduce-motion 下只画静态
     扫描线 + 一条停住的跟踪带。 */
const VHS_PATTERN_H = 3;
function vhsScanPattern(ctx, colors) {
  /* 1×3 的横向扫描线 pattern：两行透明 + 一行暗。缓存到 ctx 上。 */
  if (!ctx._vhsPat) {
    const c = document.createElement('canvas');
    c.width = 1; c.height = VHS_PATTERN_H;
    const g = c.getContext('2d');
    g.fillStyle = 'rgba(0,0,0,0.16)';
    g.fillRect(0, VHS_PATTERN_H - 1, 1, 1);
    ctx._vhsPat = ctx.createPattern(c, 'repeat');
  }
  return ctx._vhsPat;
}
function drawVhs(ctx, w, h, state, colors) {
  const b = readBands() || { low: 0, mid: 0, high: 0, energy: 0 };
  const t = state.time;
  const reduced = state.rm === undefined ? (state.rm = reducedMotion()) : state.rm;
  const rand = state.rand && state.randKey === state.seed
    ? state.rand
    : (state.rand = mulberry32(hashString(`${state.seed}:vhs`)));
  state.randKey = state.seed;

  /* ① 扫描线打底（一发铺满）。 */
  ctx.fillStyle = vhsScanPattern(ctx, colors);
  ctx.fillRect(0, 0, w, h);

  /* ② 跟踪带：一条亮噪带从上往下慢慢滚（三角波走位，到头弹回去）。 */
  const bandY = tri01(t / 9) * (h * 1.2) - h * 0.1;
  const bandH = 14 + b.mid * 30;
  ctx.fillStyle = rgba(colors.text, 0.05);
  ctx.fillRect(0, bandY, w, bandH);
  /* 色版错位：带子上下缘各一条红/青细条（JIZURA 的「色版ズレ」）。 */
  ctx.fillStyle = 'rgba(255,64,64,0.10)';
  ctx.fillRect(0, bandY - 2, w, 2);
  ctx.fillStyle = 'rgba(64,224,255,0.10)';
  ctx.fillRect(0, bandY + bandH, w, 2);

  /* ③ 随机噪点：高频越多撒得越密（录不住的「雪」）。 */
  const n = reduced ? 12 : Math.floor(24 + b.high * 150);
  for (let i = 0; i < n; i++) {
    const x = rand() * w;
    const y = rand() * h;
    const a = 0.05 + rand() * 0.16;
    ctx.fillStyle = rgba(colors.text2, a);
    ctx.fillRect(x, y, 1 + rand() * 3, 1);
  }

  /* ④ 整体可见度：总能量压着走（安静时像旧带子搁在机器里，不是黑屏）。 */
  ctx.fillStyle = rgba(colors.accent, 0.03 + b.energy * 0.04);
  ctx.fillRect(0, 0, w, h);
}

createSkin({ id: 'rain', label: '雨窗', draw: drawRain, seedText: 'rain' });
createSkin({ id: 'vhs', label: 'VHS', draw: drawVhs, seedText: 'vhs' });
