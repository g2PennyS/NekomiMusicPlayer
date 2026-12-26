/* ============================================================
   player.js · 音频引擎
   把 <audio> 包成一个可观察的对象：状态、队列、进度、
   音量（含增益补偿）、循环 / 随机 / 单曲、跨曲淡入淡出。
   对外只暴露事件与命令，不碰任何 DOM 结构。
   ============================================================ */

export const Repeat = { OFF: 'off', ALL: 'all', ONE: 'one' };

/* —— 极小事件发射器 —— */
class Emitter {
  constructor() { this._m = new Map(); }
  on(ev, fn) {
    if (!this._m.has(ev)) this._m.set(ev, new Set());
    this._m.get(ev).add(fn);
    return () => this.off(ev, fn);
  }
  off(ev, fn) { const s = this._m.get(ev); if (s) s.delete(fn); }
  emit(ev, payload) {
    const s = this._m.get(ev);
    if (!s) return;
    for (const fn of Array.from(s)) {
      try { fn(payload); } catch (e) { console.error('[player] listener error', ev, e); }
    }
  }
}

/* —— 洗牌：Fisher–Yates —— */
function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export class Player extends Emitter {
  /**
   * @param {object} opts
   *   urlFor(id)  -> string   把曲目 id 映射成可播放的 URL
   *   onEndedWhenEmpty()      队列播完时的回调（用于「补货」电台）
   */
  constructor(opts = {}) {
    super();
    this.urlFor = opts.urlFor || ((id) => id);

    const audio = new Audio();
    // Must precede every src assignment, including a saved queue restored on boot.
    audio.crossOrigin = 'anonymous';
    audio.preload = 'auto';
    audio.volume = 1;
    this.audio = audio;

    /** @type {string[]} 队列里的曲目 id，按播放顺序 */
    this.order = [];
    /** 正在播放的曲目 id（= 队列中某个位置） */
    this.currentId = null;
    /** 队列光标 */
    this.cursor = -1;
    /** 随机模式的已洗牌顺序 */
    this._shuffleOrder = null;

    this.repeat = Repeat.OFF;
    this.shuffle = false;
    this.playing = false;

    /** 播放过的 id（顺序保留，用于历史 & 上/下一首回退） */
    this.history = [];

    /** 音量 0..1（真实音量）与增益增益补偿 */
    this._volume = 0.8;
    this.muted = false;
    /** 增益补偿（dB），用于响度不均的本地文件补正 */
    this.gainDb = 0;

    // 淡入淡出
    this._fadeMs = 0;
    this._fadeTimer = null;
    this._pendingTrackLoad = null;
    this._pendingCue = null;
    this.sleepMode = 0;
    this.sleepDeadline = 0;
    this._sleepTimer = null;
    this._sleepFading = false;
    this.segment = null;
    this._segmentTimer = null;
    this._pendingSegmentStart = null;

    // 播放失败连跳保护
    this._errStreak = 0;

    this._bind();
  }

  /* ───────────────── 内部：音频事件 ───────────────── */

  _bind() {
    const a = this.audio;

    a.addEventListener('play', () => {
      this.playing = true;
      this._scheduleSegment();
      this.emit('play', this.currentId);
      this.emit('state', this.state());
    });
    a.addEventListener('pause', () => {
      this.playing = false;
      clearTimeout(this._segmentTimer);
      this.emit('pause', this.currentId);
      this.emit('state', this.state());
    });
    a.addEventListener('ended', () => this._onEnded());
    a.addEventListener('seeked', () => {
      // Don't send three conflicting seeks to the decoder when B is marked
      // immediately after a scrub. Finish that seek before returning to A.
      if (this._pendingSegmentStart && this._pendingSegmentStart === this.segment && !a.seeking) {
        this.seek(this.segment.start);
      }
      this._scheduleSegment();
    });
    for (const event of ['playing', 'ratechange']) {
      a.addEventListener(event, () => this._scheduleSegment());
    }
    a.addEventListener('timeupdate', () => {
      if (!this._pendingTrackLoad && !this._sleepFading && this.sleepDeadline && Date.now() >= this.sleepDeadline) {
        this._finishSleep();
      }
      if (this.segment?.end != null && !a.paused && a.currentTime >= this.segment.end) this._scheduleSegment();
      this.emit('time', { t: a.currentTime, d: a.duration || 0 });
    });
    a.addEventListener('durationchange', () => {
      if (this.segment && a.duration && (this.segment.end ?? this.segment.start) > a.duration) this.clearSegment();
      this.emit('duration', a.duration || 0);
    });
    a.addEventListener('progress', () => {
      // 已缓冲到的位置
      let buf = 0;
      try {
        if (a.buffered.length) buf = a.buffered.end(a.buffered.length - 1);
      } catch (_) { /* 有些容器读取会抛 */ }
      this.emit('buffer', { buffered: buf, duration: a.duration || 0 });
    });
    a.addEventListener('loadedmetadata', () => {
      this._applyCue();
      this.emit('duration', a.duration || 0);
    });
    a.addEventListener('error', () => {
      if (!this.currentId) return;
      const err = a.error;
      const code = err ? err.code : 0;
      // MEDIA_ERR_ABORTED（用户主动中断）不算错误
      if (code === 1) return;
      this.emit('error', { id: this.currentId, code });
      this._skipAfterError();
    });
  }

  /** 一首播放失败时自动跳到下一首，连跳 8 次后停下（避免全盘坏文件时疯狂刷屏） */
  _skipAfterError() {
    this._errStreak++;
    if (this._errStreak >= 8) {
      this.emit('fatal', '连续多首无法播放，已停止');
      this.pause();
      this._errStreak = 0;
      return;
    }
    const idx = this._indexOf(this.currentId);
    const nxt = this._nextIndex(idx, true);
    if (nxt === -1) { this.pause(); return; }
    this._loadAt(nxt, true);
  }

  _onEnded() {
    if (this._pendingTrackLoad) return;
    this._errStreak = 0;
    if (this.sleepMode === 'track' || (this.sleepDeadline && Date.now() >= this.sleepDeadline)) {
      this.playing = false;
      this._finishSleep(false);
      this.emit('state', this.state());
      return;
    }
    if (this.segment?.end != null && !this._sleepFading) {
      this.seek(this.segment.start);
      this.play();
      return;
    }
    if (this.repeat === Repeat.ONE) {
      this.seek(0);
      this.play();
      return;
    }
    const idx = this._indexOf(this.currentId);
    let nxt = this._nextIndex(idx, false);
    if (nxt === -1) {
      // 到底了
      const refilled = this.emit('exhausted', { id: this.currentId });
      // 允许监听者同步补充 order；若没有补充则按 repeat 处理
      const later = this._indexOf(this.currentId);
      const retry = this._nextIndex(later, false);
      if (retry !== -1 && retry !== later) { this._loadAt(retry, true); return; }
      if (this.repeat === Repeat.ALL && this.order.length) {
        this._loadAt(this._firstIndex(), true);
        return;
      }
      this.playing = false;
      this.emit('finished', null);
      this.emit('state', this.state());
      return;
    }
    this._loadAt(nxt, true);
  }

  /* ───────────────── 内部：顺序计算 ───────────────── */

  _indexOf(id) { return id == null ? -1 : this.order.indexOf(id); }

  _firstIndex() {
    if (!this.order.length) return -1;
    return this.shuffle ? this.order.indexOf(this._ensureShuffle()[0]) : 0;
  }

  // Preview the actual upcoming order, without advancing the playback cursor.
  upcoming(count = 3) {
    if (!this.currentId || !this.order.length) return [];
    const order = this.shuffle ? this._ensureShuffle() : this.order;
    const at = order.indexOf(this.currentId);
    if (at < 0 || this.sleepMode === 'track') return [];
    if (this.repeat === Repeat.ONE || this.segment?.end != null) return [this.currentId];
    const tail = order.slice(at + 1, at + count + 1);
    if (this.repeat !== Repeat.ALL || tail.length === count) return tail;
    return tail.concat(order.slice(0, Math.min(at + 1, count - tail.length)));
  }

  /** 计算「下一个」在 order 里的下标；wrap=true 时允许绕回开头（只用于错误跳过） */
  _nextIndex(from, wrap) {
    if (!this.order.length) return -1;
    if (this.shuffle) {
      const so = this._ensureShuffle();
      const pos = so.indexOf(this.currentId);
      const np = pos + 1;
      if (np < so.length) return this.order.indexOf(so[np]);
      return wrap && so.length ? this.order.indexOf(so[0]) : -1;
    }
    const nx = from + 1;
    if (nx < this.order.length) return nx;
    return wrap ? 0 : -1;
  }

  _prevIndex(from, wrap) {
    if (!this.order.length) return -1;
    if (this.shuffle) {
      const so = this._ensureShuffle();
      const pos = so.indexOf(this.currentId);
      const np = pos - 1;
      if (np >= 0) return this.order.indexOf(so[np]);
      return wrap && so.length ? this.order.indexOf(so[so.length - 1]) : -1;
    }
    const pv = from - 1;
    if (pv >= 0) return pv;
    return wrap ? this.order.length - 1 : -1;
  }

  _ensureShuffle() {
    // All mutations below invalidate the cached permutation. Keep the current
    // track first so enabling shuffle cannot skip half the list by chance.
    if (!this._shuffleOrder || this._shuffleSource !== this.order || this._shuffleOrder.length !== this.order.length) {
      const order = shuffled(this.order);
      const current = order.indexOf(this.currentId);
      if (current > 0) [order[0], order[current]] = [order[current], order[0]];
      this._shuffleOrder = order;
      this._shuffleSource = this.order;
    }
    return this._shuffleOrder;
  }

  /* ───────────────── 音量与淡变 ───────────────── */

  get volume() { return this._volume; }

  setVolume(v, { silent = false } = {}) {
    this._volume = Math.max(0, Math.min(1, v));
    this._applyGain();
    if (!silent) this.emit('volume', { volume: this._volume, muted: this.muted });
  }

  setGainDb(db) {
    this.gainDb = Number(db) || 0;
    this._applyGain();
  }

  /** 真实写到 audio.volume 的值 = 用户音量 × 增益补偿 */
  _applyGain() {
    const g = Math.pow(10, this.gainDb / 20);
    let v = this._volume * g;
    v = Math.max(0, Math.min(1, v));
    if (this.muted) v = 0;
    // 淡变进行中由 _fadeTo 接管，避免互相打架
    if (this._fadeTimer) return;
    this.audio.volume = v;
  }

  setMuted(m) {
    this.muted = !!m;
    this._applyGain();
    this.emit('volume', { volume: this._volume, muted: this.muted });
  }

  toggleMute() { this.setMuted(!this.muted); }

  /** 页面是不是在后台（窗口最小化 / 收进托盘 / 切到桌面）。
   *
   *  ⚠️ 别指望它：Electron 里 window.hide() / minimize() 之后
   *  document.visibilityState **仍然是 'visible'**（实测，见
   *  tools/dev/probe-bg-throttle.cjs），所以真机上这个判断基本恒为 false。
   *  真正保证后台可用的是主窗口 webPreferences 里的 backgroundThrottling:false
   *  —— 定时器不被节流，下面那套淡变才走得完。
   *  这个判断留着是因为它**一旦为真就是对的**（比如将来在浏览器里跑），
   *  而且它是省掉一次淡变的优化，不是正确性的前提。 */
  _pageHidden() {
    try {
      return typeof document !== 'undefined' && document.visibilityState === 'hidden';
    } catch (_) { return false; }
  }

  /** 清掉淡入淡出的兜底监听。默认是空操作，_fadeTo 里会临时换成真的那个。 */
  _fadeTickOff() { /* noop */ }

  _fadeDone(cb) {
    if (this._fadeTimer) { clearInterval(this._fadeTimer); this._fadeTimer = null; }
    this._fadeTickOff();
    if (cb) cb();
  }

  /**
   * 按 fadeMs 毫秒从当前音量滑到目标音量，滑完执行 cb。
   *
   * ⚠️ 这里有个必须绕开的坑：**页面一进后台，定时器可能被节流**
   * （窗口最小化、收进托盘、切到桌面，都是这个状态）。靠定时器推进的淡入
   * 淡出会**永远走不完**，而后果远不止「没有淡入淡出的手感」：
   *
   *   · 按暂停 → 要等淡出走完才 audio.pause() → 声音根本不停；
   *   · 按播放 → 音量先被设成 0 再淡入 → 一直停在 0，变成静音播放；
   *   · 切歌也是同一条路（装载时先置 0 再淡入）。
   *
   * 也就是「在后台按媒体键没反应」—— 而后台恰恰是最需要它有用的场景。
   * 这里两道保险：
   *   ① 已经看不见了就别淡了，直接到位（后台没人看手感，正确性优先）；
   *   ② 淡到一半被切走的，用 timeupdate 补完 —— 媒体事件不受后台节流影响。
   *
   * 另外：主窗口开着 backgroundThrottling:false，正常情况下定时器压根不被节流。
   * 上面两道是兜底 —— 那个开关哪天被摘掉，这里就是唯一还站得住的那道。
   */
  _fadeTo(targetVol, ms, cb) {
    if (this._fadeTimer) { clearInterval(this._fadeTimer); this._fadeTimer = null; }
    this._fadeTickOff();
    if (!ms || ms < 20 || this._pageHidden()) {
      this.audio.volume = targetVol;
      if (cb) cb();
      return;
    }
    const from = this.audio.volume;
    const t0 = Date.now();
    const step = () => {
      const k = Math.min(1, (Date.now() - t0) / ms);
      // easeInOutQuad
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      this.audio.volume = Math.max(0, Math.min(1, from + (targetVol - from) * e));
      if (k >= 1) this._fadeDone(cb);
    };
    this._fadeTimer = setInterval(step, 16);
    /* 兜底：淡到一半被切到后台时，定时器被节流，靠 timeupdate 把它走完。
       播着歌的时候这个事件一直有，且不受后台节流影响。 */
    const tick = () => { if (this._fadeTimer) step(); };
    this.audio.addEventListener('timeupdate', tick);
    this._fadeTickOff = () => {
      try { this.audio.removeEventListener('timeupdate', tick); } catch (_) { /* noop */ }
      delete this._fadeTickOff;        // 回落到原型上那个空实现
    };
  }

  get fadeMs() { return this._fadeMs; }
  setFadeMs(ms) { this._fadeMs = Math.max(0, Number(ms) || 0); this.emit('state', this.state()); }

  setSleepTimer(mode) {
    if (mode === 'track' ? !this.currentId : (!Number.isFinite(mode) || mode < 0 || mode > 1440)) return false;
    if (mode === 'track') this.clearSegment();
    clearTimeout(this._sleepTimer);
    if (this._sleepFading) {
      this._sleepFading = false;
      this._fadeTo(this._targetVolume(), 0);
    }
    this.sleepMode = mode;
    this.sleepDeadline = typeof mode === 'number' && mode ? Date.now() + mode * 60000 : 0;
    this._sleepTimer = this.sleepDeadline ? setTimeout(() => this._finishSleep(), mode * 60000) : null;
    this.emit('sleep', mode);
    return true;
  }

  _finishSleep(fade = true) {
    clearTimeout(this._sleepTimer);
    // Let a transition already in progress finish loading its new source in a paused state.
    if (this._pendingTrackLoad) return;
    const finish = () => {
      if (this._pendingCue) this._pendingCue.autoplay = false;
      this.audio.pause();
      this.setSleepTimer(0);
      this.emit('sleep-finished');
    };
    this._sleepFading = true;
    this._fadeTo(0, fade && !this.audio.paused ? 450 : 0, finish);
  }

  /* ───────────────── 装载与播放 ───────────────── */

  _targetVolume() {
    if (this.muted) return 0;
    const g = Math.pow(10, this.gainDb / 20);
    return Math.max(0, Math.min(1, this._volume * g));
  }

  _loadAt(index, autoplay) {
    if (index < 0 || index >= this.order.length) return false;
    this._pendingCue = null;
    this.clearSegment();
    if (this.sleepMode === 'track' || this._sleepFading) this.setSleepTimer(0);
    const id = this.order[index];
    this.cursor = index;
    this.currentId = id;
    const url = this.urlFor(id);
    const tv = this._targetVolume();

    const start = (shouldPlay = autoplay) => {
      this._pendingTrackLoad = null;
      this.audio.src = url;
      this.audio.load();
      this.emit('load', id);
      const sleepDue = this.sleepDeadline && Date.now() >= this.sleepDeadline;
      if (shouldPlay && !sleepDue && !this._pendingCue) {
        if (this._fadeMs >= 40) {
          this.audio.volume = 0;
          this._fadeTo(tv, this._fadeMs, null);
        } else {
          this.audio.volume = tv;
        }
        const p = this.audio.play();
        if (p && p.catch) {
          p.catch((e) => {
            // NotAllowedError 等在自动播放策略下会出现；Electron 里一般不会
            // 真·加载失败会走 error 事件
            if (e && e.name === 'AbortError') return;
            console.warn('[player] play() rejected:', e && e.name);
          });
        }
      } else {
        this.audio.volume = tv;
        if (sleepDue) this._finishSleep(false);
      }
    };

    if (this._fadeMs >= 40 && !this.audio.paused) {
      // 淡出旧的再切
      this._pendingTrackLoad = start;
      this._fadeTo(0, Math.round(this._fadeMs * 0.6), start);
    } else {
      if (this._fadeTimer) { clearInterval(this._fadeTimer); this._fadeTimer = null; }
      start();
    }

    this.emit('track', id);
    this.emit('state', this.state());
    return true;
  }

  /** 用新队列替换现有队列并开始播放第 index 首 */
  setQueue(ids, index = 0, autoplay = true, ordered = false) {
    this.order = ids.slice();
    this._setInitialSequence(ordered);
    if (!this.order.length) {
      this.stop();
      return;
    }
    const i = Math.max(0, Math.min(this.order.length - 1, index));
    if (autoplay) this._loadAt(i, true);
    else this._loadAt(i, false);
  }

  /**
   * 只换队列，**不碰音频**。
   *
   * 用在「点到的就是正在播的那首」：重新赋一次 audio.src 就等于从 0 秒
   * 开始（还会卡一下），可用户多半只是点了一下当前这首，或者想让
   * 「下一首」跟着眼前这个列表走。队列该换还是要换，音频一律不动。
   *
   * @returns {boolean} 队列是否成立（空列表时返回 false）
   */
  replaceOrder(ids, index, ordered = false) {
    this.order = ids.slice();
    this._setInitialSequence(ordered);
    if (!this.order.length) { this.stop(); return false; }
    /* 位置优先按「当前这首在新队列里排第几」算 —— index 可能是
       从另一个排序的列表传进来的，直接信它容易指错人。 */
    let i = this.order.indexOf(this.currentId);
    if (i < 0) i = Math.max(0, Math.min(this.order.length - 1, index || 0));
    this.cursor = i;
    this.emit('queue', this.order.slice());
    this.emit('state', this.state());
    return true;
  }

  // An explicitly sequenced journey can play in order for this queue only.
  // The user's shuffle preference remains intact for the next selection.
  _setInitialSequence(ordered) {
    this._shuffleOrder = this.shuffle && ordered ? this.order.slice() : null;
    this._shuffleSource = this._shuffleOrder ? this.order : null;
  }

  /**
   * 播放一个 id：若已在队列中就跳过去，否则插到当前曲之后。
   *
   * 播放保护：点的就是正在播的那首时**不重载**（重载 = 从头开始 + 卡一下），
   * 暂停着就续播。右键「立即播放」点在自己身上时这条路最容易踩到。
   */
  playId(id, { autoplay = true } = {}) {
    if (id && id === this.currentId && this._indexOf(id) >= 0) {
      if (autoplay && !this.playing) this.play();
      return;
    }
    let i = this.order.indexOf(id);
    if (i === -1) {
      const at = this.cursor >= 0 ? this.cursor + 1 : 0;
      this.order.splice(at, 0, id);
      this._shuffleOrder = null;
      i = at;
    }
    this._loadAt(i, autoplay);
  }

  get mediaReady() {
    return !!this.currentId && !this._pendingTrackLoad && this.audio.readyState >= 1 &&
      Number.isFinite(this.audio.duration) && this.audio.duration > 0;
  }

  // A cue keeps the queue intact. When switching songs, the new source is
  // loaded paused so its intro cannot leak out before we know the duration.
  playCue(id, start, end = null) {
    if (!id || !Number.isFinite(start) || start < 0 ||
        (end != null && (!Number.isFinite(end) || end - start + 1e-9 < .5))) return false;
    this.playId(id, { autoplay: false });
    this._pendingCue = { id, start, end, autoplay: true };
    this._applyCue();
    return true;
  }

  _applyCue() {
    const cue = this._pendingCue;
    if (!cue || cue.id !== this.currentId || this._pendingTrackLoad || this.audio.readyState < 1) return;
    const d = this.audio.duration;
    this._pendingCue = null;
    if (!Number.isFinite(d) || cue.start >= d || (cue.end != null && cue.end > d + .001)) {
      this.emit('cue-invalid', cue);
      return;
    }
    this.clearSegment();
    if (cue.end == null) this.seek(cue.start);
    else if (!this.setSegment(cue.start, Math.min(d, cue.end))) {
      this.emit('cue-invalid', cue);
      return;
    }
    if (cue.autoplay && !this._sleepFading && (!this.sleepDeadline || this.sleepDeadline > Date.now())) {
      // If the user clicks during a pause fade, cancel its pending pause.
      if (this.audio.paused || this._fadeTimer) this.play();
    }
    this.emit('cue', cue);
  }

  /** 在队列里移动某首到新位置 */
  moveInQueue(from, to) {
    if (from === to || from < 0 || from >= this.order.length) return;
    const cur = this.currentId;
    const [item] = this.order.splice(from, 1);
    const t = Math.max(0, Math.min(this.order.length, to > from ? to - 1 : to));
    this.order.splice(t, 0, item);
    this._shuffleOrder = null;
    this.cursor = cur ? this.order.indexOf(cur) : -1;
    this.emit('queue', this.order.slice());
    this.emit('state', this.state());
  }

  removeFromQueue(index) {
    if (index < 0 || index >= this.order.length) return;
    const wasCurrent = index === this.cursor;
    this.order.splice(index, 1);
    this._shuffleOrder = null;
    if (!this.order.length) { this.stop(); this.emit('queue', []); return; }
    if (wasCurrent) {
      const i = Math.min(index, this.order.length - 1);
      this._loadAt(i, this.playing);
    } else if (index < this.cursor) {
      this.cursor--;
    }
    this.emit('queue', this.order.slice());
    this.emit('state', this.state());
  }

  /** Move or insert without restarting the current audio, including in shuffle. */
  queueNext(id) {
    return this.queueNextMany([id]) > 0;
  }

  // One queue update for the entire selection. Moving each song in turn would
  // reverse the order, repeatedly serialize the queue and lose the shuffle tail.
  queueNextMany(ids) {
    const chosen = new Set(ids.filter(id => id && id !== this.currentId));
    if (!chosen.size) return 0;
    const insert = list => {
      const fresh = list.filter(item => !chosen.has(item));
      const at = fresh.indexOf(this.currentId) + 1;
      return fresh.slice(0, at).concat([...chosen], fresh.slice(at));
    };
    const sequence = this.shuffle ? insert(this._ensureShuffle()) : null;
    this.order = insert(this.order);
    this._shuffleOrder = sequence;
    this._shuffleSource = sequence ? this.order : null;
    this.cursor = this.order.indexOf(this.currentId);
    this.emit('queue', this.order.slice());
    this.emit('state', this.state());
    return chosen.size;
  }

  addToQueue(ids, { next = false } = {}) {
    const list = Array.isArray(ids) ? ids : [ids];
    const existing = new Set(this.order);
    const fresh = [];
    for (const id of list) {
      if (existing.has(id)) continue;
      existing.add(id);
      fresh.push(id);
    }
    if (!fresh.length) { this.emit('queue', this.order.slice()); return 0; }
    if (next && this.cursor >= 0) {
      const at = this.cursor + 1;
      this.order = this.order.slice(0, at).concat(fresh, this.order.slice(at));
    } else this.order = this.order.concat(fresh);
    this._shuffleOrder = null;
    this.emit('queue', this.order.slice());
    this.emit('state', this.state());
    return fresh.length;
  }

  clearQueue() {
    this.order = [];
    this._shuffleOrder = null;
    this.stop();
    this.emit('queue', []);
  }

  /** 清掉「当前曲之后」的所有曲目 */
  clearUpcoming() {
    if (this.cursor < 0) return;
    this.order = this.order.slice(0, this.cursor + 1);
    this._shuffleOrder = null;
    this.emit('queue', this.order.slice());
    this.emit('state', this.state());
  }

  play() {
    if (!this.currentId) return;
    if (this._pendingCue) { this._pendingCue.autoplay = true; return; }
    if (this._sleepFading) this.setSleepTimer(0);
    if (this._pendingTrackLoad) {
      const load = this._pendingTrackLoad;
      this._fadeTo(0, 0, () => load(true));
      return;
    }
    const tv = this._targetVolume();
    if (this._fadeMs >= 40) {
      this.audio.volume = 0;
      this._fadeTo(tv, this._fadeMs, null);
    } else {
      this.audio.volume = tv;
    }
    const p = this.audio.play();
    if (p && p.catch) p.catch(() => {});
  }

  pause() {
    if (this._pendingCue) this._pendingCue.autoplay = false;
    if (this._sleepFading) { this._finishSleep(false); return; }
    if (this._pendingTrackLoad) {
      const load = this._pendingTrackLoad;
      this._fadeTo(0, 0, () => load(false));
      return;
    }
    if (this._fadeMs >= 40 && !this.audio.paused) {
      this._fadeTo(0, Math.round(this._fadeMs * 0.6), () => {
        this.audio.pause();
        this.audio.volume = this._targetVolume();
      });
    } else {
      this.audio.pause();
    }
  }

  toggle() { (this._pendingCue?.autoplay ?? this.playing) ? this.pause() : this.play(); }

  stop() {
    this.clearSegment();
    if (this._fadeTimer) { clearInterval(this._fadeTimer); this._fadeTimer = null; }
    this._fadeTickOff();
    if (this.sleepMode === 'track' || this._sleepFading) this.setSleepTimer(0);
    this._pendingTrackLoad = null;
    this._pendingCue = null;
    this.audio.pause();
    try { this.audio.removeAttribute('src'); this.audio.load(); } catch (_) { /* noop */ }
    this.currentId = null;
    this.cursor = -1;
    this.playing = false;
    this.emit('stop', null);
    this.emit('state', this.state());
  }

  next({ user = false } = {}) {
    const idx = this._indexOf(this.currentId);
    let n = this._nextIndex(idx, this.repeat === Repeat.ALL || !user);
    if (n === -1) {
      if (this.repeat === Repeat.ALL && this.order.length) n = 0;
      else {
        // 用户按下一首时允许绕回；自动结束时由 _onEnded 处理
        if (user && this.order.length) n = 0;
        else { this.emit('finished', null); return false; }
      }
    }
    return this._loadAt(n, true);
  }

  prev() {
    // 播放超过 4 秒时，「上一首」先回到本曲开头（主流播放器行为）
    if (this.audio.currentTime > 4) { this.seek(0); return true; }
    const idx = this._indexOf(this.currentId);
    let p = this._prevIndex(idx, true);
    if (p === -1) p = this.order.length - 1;
    return this._loadAt(p, true);
  }

  /** A single boundary timer follows media time, with timeupdate as a background fallback. */
  _scheduleSegment() {
    clearTimeout(this._segmentTimer);
    const range = this.segment, a = this.audio;
    if (range?.end == null || a.paused || a.ended || a.seeking || this._pendingSegmentStart || this._pendingTrackLoad || this._sleepFading) return;
    if (a.currentTime >= range.end) {
      a.currentTime = range.start;
      // A seeked event recalibrates the timer after decoding catches up.
      if (a.seeking) return;
    }
    const delay = (range.end - a.currentTime) * 1000 / (a.playbackRate || 1);
    this._segmentTimer = setTimeout(() => this._scheduleSegment(), Math.max(20, delay));
  }

  setSegment(start, end = null) {
    const duration = this.audio.duration;
    if (!this.currentId || this._pendingTrackLoad || !Number.isFinite(duration) ||
        !Number.isFinite(start) || start < 0 || start > duration - .5 ||
        (end != null && (!Number.isFinite(end) || end > duration || end - start + 1e-9 < .5))) return false;
    if (end != null && this.sleepMode === 'track') this.setSleepTimer(0);
    this.segment = { start, end };
    this._pendingSegmentStart = end != null && this.audio.seeking ? this.segment : null;
    if (end != null && !this._pendingSegmentStart) this.seek(start);
    this._scheduleSegment();
    this.emit('segment', this.segment);
    return true;
  }

  clearSegment() {
    if (!this.segment) return;
    clearTimeout(this._segmentTimer);
    this._segmentTimer = null;
    this._pendingSegmentStart = null;
    this.segment = null;
    this.emit('segment', null);
  }

  seek(sec) {
    if (!isFinite(sec)) return;
    this._pendingSegmentStart = null;
    const range = this.segment;
    if (range?.end != null && (sec < range.start || sec >= range.end)) this.clearSegment();
    const d = this.audio.duration || 0;
    this.audio.currentTime = d ? Math.max(0, Math.min(d - 0.05, sec)) : Math.max(0, sec);
    this.emit('time', { t: this.audio.currentTime, d });
  }

  seekRatio(r) {
    const d = this.audio.duration || 0;
    if (!d) return;
    this.seek(d * Math.max(0, Math.min(1, r)));
  }

  /** 微调播放速度（练习用） */
  setRate(r) {
    this.audio.playbackRate = Math.max(0.5, Math.min(2, Number(r) || 1));
    this.emit('state', this.state());
  }

  /* ───────────────── 模式切换 ───────────────── */

  setShuffle(on) {
    this.shuffle = !!on;
    this._shuffleOrder = null;
    this._shuffleSource = null;
    this.emit('state', this.state());
  }

  setRepeat(mode) {
    this.repeat = mode;
    this.emit('state', this.state());
  }

  cycleRepeat() {
    const seq = [Repeat.OFF, Repeat.ALL, Repeat.ONE];
    const i = seq.indexOf(this.repeat);
    this.setRepeat(seq[(i + 1) % seq.length]);
    return this.repeat;
  }

  /* ───────────────── 状态快照 ───────────────── */

  state() {
    const a = this.audio;
    return {
      id: this.currentId,
      playing: this.playing,
      time: a.currentTime || 0,
      duration: a.duration || 0,
      volume: this._volume,
      muted: this.muted,
      shuffle: this.shuffle,
      repeat: this.repeat,
      queueLen: this.order.length,
      cursor: this.cursor,
      rate: a.playbackRate || 1,
      fadeMs: this._fadeMs,
      gainDb: this.gainDb
    };
  }

  /** 把已播放的曲目记进历史（由上层在 track/play 时调用，避免引擎依赖业务） */
  pushHistory(id) {
    if (!id) return;
    if (this.history[this.history.length - 1] === id) return;
    this.history.push(id);
    if (this.history.length > 300) this.history.shift();
  }
}
