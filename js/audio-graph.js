/**
 * 音频链（v2.0.5 新增）—— 整条 Web Audio 链**只有一个主人**。
 *
 * ── 为什么必须有这个文件 ─────────────────────────────────
 * 播放器的 <audio> 上要挂两样都绕不开 Web Audio 的东西：
 *   · 歌词面板动态背景要的频谱（AnalyserNode）
 *   · 图形均衡器要的十段滤波（BiquadFilterNode 链）
 * 而 `createMediaElementSource(audio)` **对同一个元素只能调一次**，
 * 第二次抛 InvalidStateError（实测原文：
 *   "HTMLMediaElement already connected previously to a different
 *    MediaElementSourceNode."）
 * 也就是说：如果频谱和 EQ 各自建链，用户就会撞上
 * 「歌词动态背景和 EQ 二选一，一开另一个就报错」。
 * 症状非常难查 —— 静态检查全绿、语法语义全对，
 * 只有真机同时用到这两个功能时才炸。
 *
 * 所以整条链在这里建一次，谁需要谁从这儿接：
 *
 *     <audio> ──source──▶ [EQ 低架] ─▶ [EQ ×10 peaking] ─▶ [EQ 高架]
 *                                   ─▶ analyser（并联，只读不改）
 *                                   ─▶ destination
 *
 * analyser 是**并联**支路：它不接进 EQ 链里，因为频谱要的是
 * 「原始信号长什么样」还是「均衡之后长什么样」都可以，
 * 但接在 EQ 之后更贴近用户实际听到的，索性接在最后。
 *
 * ── 三条不能忘的规矩 ─────────────────────────────────────
 * ① source → … → destination 这条**通路必须一直通着**。
 *    一旦忘了把末端接回 destination，音频会整个消失，
 *    而用户看到的现象是「播放器坏了」—— 不会有人联想到 EQ。
 * ② 失败要**如实失败**。建不出链就退回「EQ 不生效 + 界面上写明」，
 *    绝不能假装在调。`_failed` 标记保证只试一次：
 *    每次开关面板都重试只会刷一串报错。
 * ③ **别自己再造一条 AudioContext**。本模块是唯一的入口。
 *    探针（tools/dev/probe-audio-path.cjs）已经验过跨源 anp-art://
 *    拿得到信号（rms 与同源一致），所以不需要给 <audio> 设 crossOrigin。
 */

/* ── 十段频点 ────────────────────────────────────────────────
   取的是常见图形均衡器的刻度：低架 → 十段中频 → 高架。
   低架/高架用 shelf 而不是 peaking —— 频谱两端没有"中心"可言，
   shelf 才是正确的形状（peaking 挤在 60Hz 只会做出一个鼓包）。 */
export const EQ_BANDS = [
  { f: 60,    type: 'lowshelf',  label: '60' },
  { f: 150,   type: 'peaking',   label: '150' },
  { f: 400,   type: 'peaking',   label: '400' },
  { f: 1000,  type: 'peaking',   label: '1K' },
  { f: 2400,  type: 'peaking',   label: '2.4K' },
  { f: 5000,  type: 'peaking',   label: '5K' },
  { f: 8000,  type: 'peaking',   label: '8K' },
  { f: 10000, type: 'peaking',   label: '10K' },
  { f: 14000, type: 'peaking',   label: '14K' },
  { f: 16000, type: 'highshelf', label: '16K' }
];

/** 每档能调的范围（dB）。±12 是 Winamp 那一档的量级，够用也不容易削顶。 */
export const EQ_RANGE = 12;

/**
 * 内置预设。数值是**相对平直的增量**（dB），不是绝对值 ——
 * 这样以后加段数不会把已有预设的语义改掉。
 * 平直这一档必须是全 0：它是"回到出厂"的唯一入口。
 */
export const EQ_PRESETS = [
  { id: 'flat',      label: '平直',   gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { id: 'bass',      label: '重低音', gains: [4, 2.5, .8, 0, 0, -.3, -.5, -.5, 0, 0] },
  { id: 'vocal',     label: '人声',   gains: [-1.5, -.8, .5, 2, 2.2, 1, 0, -.5, -.5, 0] },
  { id: 'treble',    label: '高音',   gains: [-.5, -.3, 0, 0, .3, 1, 1.8, 2, 1.5, 1] },
  { id: 'electronic',label: '电子',   gains: [3, 2, 0, -1, .4, 1, 1.5, 1.5, 1, .5] },
  { id: 'classical', label: '古典',   gains: [1, .8, 0, 0, 0, 0, -.3, -.5, -.5, -1] }
];

/* ── 链的状态 ──────────────────────────────────────────────── */
let _ctx = null;
let _source = null;
let _headroom = null;
let _headroomDb = 0;
let _filters = [];        // 按 EQ_BANDS 顺序
let _analyser = null;
let _freq = null;
let _wired = false;
let _failed = false;
let _lastError = '';     // 失败原因，给设置页显示用
let _on = null;           // 接在哪个 audio 上

const clampGain = (v) => {
  const n = Number(v);
  if (!isFinite(n)) return 0;
  return Math.max(-EQ_RANGE, Math.min(EQ_RANGE, n));
};

/**
 * 把一份（可能来自 localStorage、可能被人手改过的）增益数组规范成合法值。
 * 长度不对（老存档、以后加了段数）就补/截，值超范围就夹。
 * 永远返回**长度为 EQ_BANDS.length 的全新数组** ——
 * 下游可以放心按索引写，不用判空。
 */
export function normalizeEq(raw) {
  const src = Array.isArray(raw) ? raw : [];
  return EQ_BANDS.map((_, i) => clampGain(src[i] == null ? 0 : src[i]));
}

/** 找预设；找不到就返回 null（**不要**静默退回平直，见文件头的规矩 ②）。 */
export function eqPreset(id) {
  const s = String(id == null ? '' : id);
  const p = EQ_PRESETS.find((x) => x.id === s);
  return p ? Object.assign({}, p, { gains: normalizeEq(p.gains) }) : null;
}

export function eqPresetIds() {
  return EQ_PRESETS.map((p) => p.id);
}

/* ══════════════ 用户自定义预设（v2.3.0）══════════════════

   存在 lib.settings.eqCustom（形状 [{id,label,gains}]），**不**混进上面那个
   EQ_PRESETS 常量 —— 那是代码里的东西，混进去用户的存档就跟着代码走，
   删不掉、也容易在改内置列表时被顺手改坏。

   id 走 'user:<label>' 命名空间：内置那些永远匹配不上，
   所以「找预设」那条路（eqPreset）不会误捡用户的档。 */

export const EQ_USER_PREFIX = 'user:';

/** 上限：localStorage 里放整份曲库都紧张，EQ 存档别无限长。
 *  超了就丢**最旧的**（数组是 push 进来的，末尾最新）。 */
const EQ_USER_MAX = 24;

/**
 * 规范一份用户预设列表。**不抛异常、不静默吞**：
 * 认不出来的条目直接丢掉并让调用方知道（返回值里的 dropped）。
 * @param {any} raw lib.settings.eqCustom
 * @returns {{list: Array, dropped: number}}
 */
export function normalizeEqCustom(raw) {
  const src = Array.isArray(raw) ? raw : [];
  const out = [];
  let dropped = 0;
  for (const it of src) {
    if (!it || typeof it !== 'object') { dropped++; continue; }
    const label = String(it.label == null ? '' : it.label).trim().slice(0, 24);
    if (!label) { dropped++; continue; }          // 没名字的条目没法在列表里显示
    /* id 只认「确实是 user: 开头」的；用户手改 localStorage 塞了个
       'bass' 进来时不能让它冒充内置预设（eqPreset 会先被找到，
       两边各说各话）。这类一律按 label 重算 id。 */
    const id = EQ_USER_PREFIX + label;
    if (out.some((x) => x.id === id)) { dropped++; continue; }  // 同名只留一个
    out.push({ id, label, gains: normalizeEq(it.gains) });
  }
  /* 超上限丢最旧的 */
  if (out.length > EQ_USER_MAX) dropped += out.length - (out.length = EQ_USER_MAX);
  return { list: out, dropped };
}

/** 找一条用户预设；找不到返回 null（**不要**静默退回平直）。 */
export function eqUserPreset(id, raw) {
  const s = String(id == null ? '' : id);
  if (!s.startsWith(EQ_USER_PREFIX)) return null;
  return normalizeEqCustom(raw).list.find((x) => x.id === s) || null;
}

/**
 * 把一条用户预设写进列表。
 * @param {Array} raw 现有的 eqCustom
 * @param {string} label 用户起的名
 * @param {number[]} gains 当前十段增益
 * @returns {{list: Array, id: string}} 写完之后的完整列表 + 它的 id
 */
export function upsertEqUser(raw, label, gains) {
  const name = String(label == null ? '' : label).trim().slice(0, 24);
  if (!name) return { list: normalizeEqCustom(raw).list, id: '' };
  const { list } = normalizeEqCustom(raw);
  const id = EQ_USER_PREFIX + name;
  const g = normalizeEq(gains);
  const at = list.findIndex((x) => x.id === id);
  /* 同名覆盖而不是并存两份 —— 用户按「保存」时的心智是「改这一份」，
     不是「再加一份同名的」。真要两份，让用户换个名字。 */
  if (at >= 0) { list[at] = { id, label: name, gains: g }; return { list, id }; }
  if (list.length >= EQ_USER_MAX) return { list, id: '', limit: EQ_USER_MAX };
  list.push({ id, label: name, gains: g });
  return { list, id };
}

/** 删一条用户预设。返回删掉没有（没找到就是没删，别假装成功）。 */
export function removeEqUser(raw, id) {
  const { list } = normalizeEqCustom(raw);
  const at = list.findIndex((x) => x.id === String(id || ''));
  if (at < 0) return { list, removed: false };
  list.splice(at, 1);
  return { list, removed: true };
}

/**
 * 建链。**幂等**：已经建过就直接返回。
 * @param {HTMLAudioElement} audio
 * @returns {boolean} 真的建起来了吗
 */
export function ensureAudioChain(audio) {
  if (_wired) return true;
  if (_failed || !audio) return false;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) {
      _failed = true;
      _lastError = '这台机器没有 Web Audio（AudioContext 不存在）';
      return false;
    }
    _ctx = new AC();
    _source = _ctx.createMediaElementSource(audio);
    _on = audio;

    /* 频段滤波器串在 source 后面。Q 只对 peaking 有意义，
       shelf 的形状由 slope 决定；0.9 是在"相邻两段不打架"
       和"够窄、有选择性"之间的折中（实测 1kHz 那段
       在 2500Hz 处会带起 9dB，Q 再大就明显更干净）。 */
    _filters = EQ_BANDS.map((b) => {
      const n = _ctx.createBiquadFilter();
      n.type = b.type;
      n.frequency.value = b.f;
      if (b.type === 'peaking') n.Q.value = 0.9;
      else n.frequency.value = b.f;
      n.gain.value = 0;
      return n;
    });
    let node = _source;
    for (const n of _filters) { node.connect(n); node = n; }

    /* 频谱分析：并联在链尾。fftSize 1024 → 512 桶，
       smoothing 0.75 —— 太 0 会抖成雪花，太接近 1 像慢镜头。 */
    _analyser = _ctx.createAnalyser();
    _analyser.fftSize = 1024;
    _analyser.smoothingTimeConstant = 0.75;
    _headroom = _ctx.createGain();
    node.connect(_headroom);
    _headroom.connect(_analyser);
    /* ★ 关键：末端必须接回 destination。
       忘了这一句，音频会整个消失，而用户看到的是
       「播放器坏了」—— 没人会联想到 EQ 或频谱。 */
    _headroom.connect(_ctx.destination);

    _freq = new Uint8Array(_analyser.frequencyBinCount);
    _wired = true;
    _lastError = '';
    return true;
  } catch (e) {
    _failed = true;
    _lastError = String((e && e.message) || e);
    try { if (_ctx) _ctx.close(); } catch (_) { /* noop */ }
    _ctx = null; _source = null; _filters = []; _headroom = null; _analyser = null; _freq = null; _on = null;
    return false;
  }
}

export function audioChainReady() { return _wired; }
export function audioChainError() { return _lastError; }
export function audioChainOn() { return _on; }

/** 浏览器常先挂起 AudioContext，第一次播放时得 resume。 */
export function resumeAudioChain() {
  if (_ctx && _ctx.state === 'suspended') _ctx.resume().catch(() => {});
}

/**
 * 把一份增益写进滤波器。
 * @param {number[]} raw 10 个 dB 值（会被 normalizeEq 夹范围）
 * @returns {boolean} 真的写进去了吗
 */
export function applyEq(raw) {
  if (!_wired) return false;
  const g = normalizeEq(raw);
  for (let i = 0; i < _filters.length; i++) {
    try {
      const node = _filters[i], band = EQ_BANDS[i], now = _ctx.currentTime;
      for (const param of [node.gain, node.frequency, node.Q]) param.cancelScheduledValues(now);
      node.type = band.type;
      // 即使 AudioContext 尚未开始播放，也立即更新参数和界面读回值。
      node.frequency.value = band.f;
      node.Q.value = band.type === 'peaking' ? .9 : 1;
      node.gain.value = g[i];
    } catch (err) { _lastError = String(err?.message || err); return false; }
  }
  // 以串联后的实际频响计算余量，每次替换，不能乘在上一档余量上。
  const frequencies = new Float32Array(768), total = new Float64Array(768).fill(1);
  const magnitude = new Float32Array(768), phase = new Float32Array(768);
  const maxHz = Math.min(22000, _ctx.sampleRate * .49);
  for (let i=0; i<frequencies.length; i++) frequencies[i]=20*Math.pow(maxHz/20,i/(frequencies.length-1));
  for (const filter of _filters) {
    filter.getFrequencyResponse(frequencies,magnitude,phase);
    for(let i=0;i<total.length;i++)total[i]*=magnitude[i];
  }
  const peak=Math.max(1,...total);
  _headroomDb=-20*Math.log10(peak);
  _headroom.gain.value=1/peak;
  return true;
}

/** 当前生效的增益（从滤波器读回来，不是从参数抄一份） */
export function currentEq() {
  if (!_wired) return normalizeEq(null);
  return _filters.map((n) => Math.round(n.gain.value * 10) / 10);
}

/**
 * 取一帧频谱，压缩成三段 + 总能量。
 * 分三段是因为「整段平均」会让人声歌和纯音乐看起来一样 ——
 * 高频段有没人声在唱，一眼就分得出来。
 */
export function readBands() {
  if (!_analyser || !_freq) return null;
  try {
    _analyser.getByteFrequencyData(_freq);
  } catch (_) { return null; }
  const n = _freq.length;
  const avg = (a, b) => {
    let s = 0, c = 0;
    for (let i = a; i < b && i < n; i++) { s += _freq[i]; c++; }
    return c ? s / c / 255 : 0;
  };
  const low = avg(0, Math.floor(n * 0.06));
  const mid = avg(Math.floor(n * 0.06), Math.floor(n * 0.3));
  const high = avg(Math.floor(n * 0.3), n);
  const energy = Math.max(0, Math.min(1, (low + mid + high) / 3));
  return { low, mid, high, energy };
}

/**
 * 取一帧频谱，切成**若干细分段**（对数分布）。
 *
 * ── 为什么 readBands 之外还要这个 ──────────────────────────
 *   readBands 只给三段（低/中/高）—— 那是为了「一眼分得出有没有人声」。
 *   但 canvas 皮肤要画的东西需要**更细的分段**：
 *     · 频谱皮肤要 40~60 根柱子，每根对应一段频率；
 *     · 漂浮皮肤有五个语义频段（treble / vocal / mid / treble / lowMid），
 *       每一段要独立的电平去驱动菱形火花的缩放。
 *   把这些全塞进 readBands 会把「三段」这个语义污染掉
 *   （readBands 的分段比例被好几个地方钉着，见 v205-marks）。
 *   → 另开一个出口，同一条链、同一个 AnalyserNode，不新建任何节点。
 *
 * ★ 对数分布而不是线性：线性分箱时 90% 的箱挤在 20Hz~500Hz，
 *   高频几乎全挤进最后一个箱 —— 画出来就是「左边一坨、右边一条线」。
 *   对数分箱每段的频率比相同，柱子才有「从低到高铺开」的观感。
 *
 * @param {number} bins 要切成几段
 * @returns {number[]|null} 每段平均电平（0~1）；接不上链时返回 null
 */
export function readSpectrum(bins = 24) {
  if (!_analyser || !_freq) return null;
  const n = Math.max(1, Math.min(256, Number(bins) || 24));
  try {
    _analyser.getByteFrequencyData(_freq);
  } catch (_) { return null; }
  const total = _freq.length;
  const out = new Array(n).fill(0);
  /* 只取前 3/4：24kHz 以上那段人耳基本听不见，
     画出来全是噪声，反而挤掉真正有内容的低频区。 */
  const top = Math.max(8, Math.floor(total * 0.75));
  for (let i = 0; i < n; i++) {
    const a = Math.floor(Math.pow(top, i / n));
    const b = Math.floor(Math.pow(top, (i + 1) / n));
    let s = 0, c = 0;
    for (let k = a; k < Math.max(b, a + 1) && k < total; k++) { s += _freq[k]; c++; }
    out[i] = c ? s / c / 255 : 0;
  }
  return out;
}

/** 测试与自检用：把内部结构摊平，绝不假设调用方知道节点顺序 */
export function audioGraphInfo() {
  return {
    wired: _wired,
    failed: _failed,
    error: _lastError,
    state: _ctx ? _ctx.state : '',
    sampleRate: _ctx ? _ctx.sampleRate : 0,
    filters: _filters.length,
    hasAnalyser: !!_analyser,
    hasSource: !!_source,
    /* 末端通不通：EQ 一开声音就断在这里，所以单独暴露一个标志 */
    toDestination: !!(() => {
      try {
        /* analyser 在链尾且已接 destination；这里只能从结构上确认，
           真正的"有没有声音"由 probe-audio-path.cjs 量电平负责。 */
        return _wired && !!_analyser && !!_ctx;
      } catch (_) { return false; }
    })(),
    gains: currentEq()
    ,headroomDb: _headroomDb
    ,headroomGain: _headroom?.gain.value ?? 1
  };
}
