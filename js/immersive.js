import { readSpectrum } from './audio-graph.js';
import { recordTint } from './listening-desk.js';
import { findLyricIndex } from './lyric-timing.js';
import { atlasIcon } from './atlas-view.js';
import { canvasArtwork, createThumbnailObserver } from './album-artwork.js';

export const IMMERSIVE_TONES = { cover: '随封面', dusk: '暮色', tide: '潮汐', ink: '墨黑' };
export const lyricLayout = value => ['scroll','immersive'].includes(value) ? value : 'stage';

// The bars show instantaneous, live levels. Horizontal position is playback
// time. No second decoder, whole-file analysis or new AudioContext is needed.
function createMeter({ player, ui, fmtTime, enabled }) {
  const canvas = document.getElementById('imLevels');
  const slider = document.getElementById('imPosition');
  const elapsed = document.getElementById('imElapsed');
  const total = document.getElementById('imTotal');
  const hint = document.getElementById('imHint');
  const ctx = canvas.getContext('2d');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const levels = new Float32Array(56);
  let frame = 0, last = 0, preview = null, ratio = 0, lastRatio = -1;
  let foreground = '#fff', width = 0, height = 0, timelineId = null;
  const running = () => enabled() && player.playing && !document.hidden && !reduce.matches;

  function fit() {
    if (!enabled()) return;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil(height * scale);
    ctx.setTransform(scale,0,0,scale,0,0);
    foreground = getComputedStyle(canvas).color;
    draw(false);
  }

  function draw(live) {
    if (!width || !height) return;
    const signal = live ? readSpectrum(levels.length) : null;
    const step = width / levels.length;
    ctx.clearRect(0,0,width,height);
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1, Math.min(step * .53, 4));
    ctx.strokeStyle = foreground;
    lastRatio = ratio;
    for (let i = 0; i < levels.length; i++) {
      if (signal) levels[i] = Math.max(signal[i], levels[i] * .82);
      const x = (i + .5) * step;
      const cursor = Math.min(levels.length-1, Math.floor(ratio * levels.length)) === i;
      const ampl = cursor ? .46 : Math.max(.018, levels[i] * .44);
      ctx.globalAlpha = cursor ? 1 : x / width <= ratio ? .95 : .38;
      ctx.beginPath();
      ctx.moveTo(x, height * (.5-ampl));
      ctx.lineTo(x, height * (.5+ampl));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  function tick(now) {
    frame = 0;
    if (!running()) return;
    if (now-last >= 40) { last = now; draw(true); }
    frame = requestAnimationFrame(tick);
  }
  function refresh() {
    if (!running()) {
      cancelAnimationFrame(frame);
      frame = 0;
      if (reduce.matches) levels.fill(0);
      if (enabled()) draw(false);
    } else if (!frame) frame = requestAnimationFrame(tick);
  }
  function time() {
    if (!enabled()) return;
    if (timelineId !== player.currentId) {
      timelineId = player.currentId;
      cancelPreview();
      levels.fill(0);
      lastRatio = -1;
    }
    const audio = player.audio;
    const duration = player.mediaReady && Number.isFinite(audio.duration) ? audio.duration : 0;
    const position = preview?.time ?? (duration ? audio.currentTime : 0);
    if (slider.disabled !== !duration) slider.disabled = !duration;
    if (Number(slider.max) !== (duration || 1)) slider.max = String(duration || 1);
    if (!preview) slider.value = String(position);
    const a = fmtTime(position), b = fmtTime(duration);
    if (elapsed.textContent !== a || total.textContent !== b) {
      elapsed.textContent = a;
      total.textContent = b;
      slider.setAttribute('aria-valuetext', a + ' / ' + b);
    }
    ratio = duration ? Math.min(1, position / duration) : 0;
    if (ratio !== lastRatio && !frame) draw(false);
  }
  function cancelPreview() {
    preview = null;
    hint.hidden = true;
  }
  function showHint(pos) {
    const index = findLyricIndex(ui.lyrics, pos);
    const text = ui.lyricTrackId === player.currentId ? ui.lyrics[index]?.text : '';
    hint.textContent = fmtTime(pos) + (text ? '  ' + text : '');
    hint.hidden = false;
  }
  slider.addEventListener('input', () => {
    preview = { time: slider.valueAsNumber, id: player.currentId };
    showHint(preview.time); time();
  });
  slider.addEventListener('change', () => {
    const point = preview;
    cancelPreview();
    if (enabled() && player.mediaReady && point?.id === player.currentId) player.seek(point.time);
    time();
  });
  slider.addEventListener('pointermove', e => {
    if (!enabled() || slider.disabled || preview || e.buttons) return;
    const rect = slider.getBoundingClientRect();
    showHint(Math.min(1, Math.max(0,(e.clientX - rect.left)/rect.width)) * Number(slider.max));
  });
  slider.addEventListener('pointerleave', () => { if (!preview) hint.hidden = true; });
  slider.addEventListener('pointercancel', () => { cancelPreview(); time(); });
  slider.addEventListener('blur', cancelPreview);
  slider.addEventListener('keydown', e => {
    if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)) e.stopPropagation();
  });
  const ro = new ResizeObserver(fit);
  ro.observe(canvas);
  reduce.addEventListener('change',refresh);
  document.addEventListener('visibilitychange',refresh);
  player.on('time',time);
  player.on('duration',time);
  return { refresh, fit, time, cancelPreview };
}

export function createImmersive({ lib, player, ui, artwork, currentCover, centerLyric, lyricBrowsing, tokens }) {
  const { I, esc, fmtTime, trackSleeve, colorOf, avatarText } = tokens;
  const panel = document.getElementById('lyrics');
  const $ = query => panel.querySelector(query);
  const control = key => $(`[data-action="im-${key}"]`);
  const art = $('#imArtwork'), wash = $('#imWash'), queue = $('#imQueue');
  const thumbs = createThumbnailObserver(lib, artwork);
  const scroll = $('#lyScroll');
  let active = false, coverId = null, source = '', revision = 0, queued = '';
  const meter = createMeter({ player, ui, fmtTime, enabled: () => active });
  control('atlas').innerHTML = atlasIcon;

  function setCover(id, url) {
    if (!active || id !== player.currentId || (id === coverId && url === source)) return;
    const track = lib.get(id);
    if (!track) return;
    coverId = id;
    source = url;
    const current = ++revision;
    const label = track.album || track.title || track.fileName;
    const fallback = colorOf(label);
    panel.style.setProperty('--im-tint',fallback);
    art.textContent = avatarText(label);
    art.classList.remove('im-ready');
    wash.hidden = true;
    if (!url) return;
    const img = new Image();
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    img.onload = () => {
      if (current !== revision || id !== player.currentId || !active) return;
      art.replaceChildren(img);
      art.classList.add('im-ready');
      const tint = recordTint(img);
      if (tint) panel.style.setProperty('--im-tint',tint);
      try {
        // Only this small downsample is blurred. Never animate a full-res photo.
        const ctx = wash.getContext('2d');
        ctx.clearRect(0,0,36,36);
        ctx.drawImage(img,0,0,36,36);
        wash.hidden = false;
      } catch { wash.hidden = true; }
    };
    canvasArtwork(url).then(local => {
      if (current === revision && active) img.src = local || url;
    });
  }

  function previewQueue(force = false) {
    if (!active || !scroll.querySelector('.ly-empty')) return;
    const ids = player.upcoming(3);
    const key = JSON.stringify([player.currentId, player.sleepMode, player.repeat, player.segment?.end, ...ids]);
    if (!force && queued === key) return;
    queued = key;
    const items = ids.map(id => lib.get(id)).filter(Boolean);
    const repeat = player.segment?.end != null ? '片段循环中' : '单曲循环中';
    queue.innerHTML = items.map(t => `<button type="button" data-action="im-pick" data-arg="${esc(t.id)}">
      ${trackSleeve(t)}<span><b>${esc(t.title || t.fileName)}</b>
      <small>${esc(t.id === player.currentId && items.length === 1 && (player.repeat === 'one' || player.segment?.end != null) ? repeat : lib.displayArtist(t))}</small></span>
      <time>${fmtTime(t.duration)}</time>${I.play}</button>`).join('') ||
      `<p>${player.sleepMode === 'track' ? '这首播完后暂停' : '已是队列最后一首'}</p>`;
    thumbs.watch(queue);
  }

  function updateButtons() {
    if (!active) return;
    const playing = player.playing, liked = lib.isLiked(player.currentId);
    const key = playing ? '暂停' : '播放';
    const play = control('play'), fav = control('fav');
    if (play.title !== key || !play.firstElementChild) {
      play.title = key;
      play.setAttribute('aria-label',key);
      play.innerHTML = playing ? I.pause : I.play;
    }
    if (fav.getAttribute('aria-pressed') !== String(liked)) {
      fav.setAttribute('aria-pressed',String(liked));
      fav.innerHTML = liked ? I.heartFill : I.heart;
    }
    control('next').disabled = player.order.length < 2;
    control('prev').disabled = player.order.length < 2;
    meter.time();
    meter.refresh();
    previewQueue();
  }

  function trackInfo() {
    if (!active) return;
    const t = lib.get(player.currentId);
    if (!t) return;
    const title = t.title || t.fileName || '未命名曲目';
    $('#imTitle').textContent = $('#imTitle').title = title;
    $('#imArtist').textContent = $('#imArtist').title = [lib.displayArtist(t),t.album].filter(Boolean).join('  ·  ');
    const ext = String(t.path || '').match(/\.([a-z0-9]{1,7})$/i)?.[1];
    $('#imFormat').textContent = ext?.toUpperCase() || '本地音乐';
    $('#imYear').textContent = t.year || '';
    setCover(t.id, artwork.peek(t) || currentCover(t.id) || '');
    updateButtons();
  }

  function sync() {
    const on = panel.dataset.lyLayout === 'immersive';
    control('toggle').setAttribute('aria-pressed', String(on));
    panel.dataset.imTone = Object.hasOwn(IMMERSIVE_TONES,lib.settings.immersiveTone) ? lib.settings.immersiveTone : 'cover';
    const show = !!(on && panel.classList.contains('open') && lib.get(player.currentId));
    if (show === active) {
      if (active && coverId !== player.currentId) trackInfo();
      return;
    }
    active = show;
    panel.classList.toggle('im-active',active);
    if (active) {
      trackInfo();
      meter.fit();
      previewQueue(true);
    } else {
      revision++;
      meter.cancelPreview();
      meter.refresh();
      thumbs.clear();
      queue.replaceChildren();
      art.replaceChildren();
      wash.hidden = true;
      coverId = null;
      source = queued = '';
    }
  }
  new MutationObserver(() => {
    if (!active) return;
    if (scroll.querySelector('.ly-empty')) previewQueue(true);
    else if (queued) { queued = ''; thumbs.clear(); queue.replaceChildren(); }
  }).observe(scroll, { childList:true });
  new ResizeObserver(() => {
    if (active && ui.lyrics.length && !lyricBrowsing()) centerLyric(ui.lyricIndex,'auto');
  }).observe(scroll);
  for (const event of ['state','queue','sleep','segment']) player.on(event, updateButtons);
  lib.addEventListener('playlists',updateButtons);
  return { setCover, sync, trackInfo };
}
