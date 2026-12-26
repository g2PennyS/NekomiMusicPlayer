import { SoundBookmarks, lyricCue } from './sound-bookmarks.js';
import { SHELVES, shelfAlbums, createDeskRenderer, bookmarkIcon, recordTint } from './listening-desk.js';
import { trackKey, trackMatchScore } from './library.js';
import { findLyricIndex } from './lyric-timing.js';
import { observeAlbumArtwork } from './album-artwork.js';
import { editSoundBookmark } from './bookmark-editor.js';

export function createDeskControls({ lib, player, ui, tokens, artwork, trackThumbs,
  renderView, playTracks, gotoView, toggleLyrics, toast, openMenu, setViewQuery }) {
  const { I, fmtTime, segmentLabel } = tokens;
  const { renderBookmarks, renderDesk, renderHero, renderRecent, markName, markTime } = createDeskRenderer({ ...tokens, lib });
  const store = new SoundBookmarks(localStorage);
  const view = document.getElementById('view');
  const $ = selector => view.querySelector(selector);
  const current = () => lib.get(player.currentId);
  const canSave = () => current() && player.mediaReady;
  let stopArtwork, rackObserver, scene, rack, selectedId;
  let shelf = 'latest', randomKeys = null, shelfScroll = 0, newest = true, shown = 80;
  let keyIndex = null, indexedTracks = null;
  const getTrack = item => {
    if (!keyIndex || indexedTracks !== lib.tracks || keyIndex.size !== lib.size) {
      indexedTracks = lib.tracks;
      keyIndex = new Map();
      for (const track of lib.tracks.values()) keyIndex.set(trackKey(track), track);
    }
    return keyIndex.get(item.key);
  };

  function rows(q = ui.query.trim().toLowerCase(), filter = ui.bookmarkFilter) {
    const key = trackKey(current());
    const matches = [];
    for (const item of store.items) {
      if (filter === 'loop' && item.end == null || filter === 'point' && item.end != null ||
          filter === 'current' && item.key !== key) continue;
      const track = getTrack(item);
      if (q && ![item.name, item.lyric, item.title, item.artist, markTime(item)].some(s => s.toLowerCase().includes(q))
          && (!track || trackMatchScore(track, q, lib) < 0)) continue;
      matches.push({ item, track });
    }
    if (!newest) {
      matches.sort((a,b) => (a.track?.title || a.item.title).localeCompare(b.track?.title || b.item.title, 'zh-CN')
        || a.item.key.localeCompare(b.item.key) || a.item.start - b.item.start);
    }
    return matches;
  }

  function syncCount() {
    document.getElementById('bookmarkCount').textContent = store.items.length || '';
  }

  function syncPins() {
    const key = trackKey(current()), duration = player.audio.duration;
    const markers = document.getElementById('seekBookmarks');
    markers.replaceChildren();
    if (!canSave()) return;
    const occupied = new Set();
    for (const item of store.items) {
      if (item.key !== key || item.start >= duration) continue;
      // Merge visually indistinguishable ticks, even on a track with hundreds of notes.
      const slot = Math.round(item.start * 400 / duration);
      if (occupied.has(slot)) continue;
      occupied.add(slot);
      const dot = document.createElement('i');
      dot.style.left = item.start * 100 / duration + '%';
      markers.appendChild(dot);
    }
  }

  function syncTime() {
    if (!scene) return;
    const ready = canSave(), audio = player.audio;
    const slider = scene.querySelector('.desk-scale input');
    const time = !ready ? 0 : slider.dataset.preview ? slider.valueAsNumber : audio.currentTime;
    const duration = ready ? audio.duration : lib.get(scene.dataset.track)?.duration || 0;
    const ratio = duration ? Math.min(1, time / duration) : 0;
    if (slider.disabled === !!ready) slider.disabled = !ready;
    if (ready && !slider.dataset.preview) {
      if (Number(slider.max) !== duration) slider.max = String(duration);
      if (Math.abs(slider.valueAsNumber - time) >= .05) slider.valueAsNumber = time;
    }
    const setText = (key, value) => {
      const label = scene.querySelector(key);
      if (label.textContent !== value) label.textContent = value;
    };
    const timeText = fmtTime(time);
    if (slider.getAttribute('aria-valuetext') !== timeText) slider.setAttribute('aria-valuetext', timeText);
    setText('[data-desk-time]', timeText);
    setText('[data-desk-duration]', fmtTime(duration));
    const tick = Math.round(ratio * 1000);
    if (scene.dataset.tick !== String(tick)) {
      scene.dataset.tick = tick;
      scene.style.setProperty('--position', tick / 10 + '%');
      scene.style.setProperty('--arm-angle', -35 - tick * .017 + 'deg');
    }
  }

  function sync() {
    if (scene) {
      const playing = player.playing && !!current();
      scene.classList.toggle('spinning', playing);
      scene.querySelector('[data-desk-status]').textContent = playing ? '正在播放' : current() ? '已暂停'
        : lib.lastPlayedAt(scene.dataset.track) ? '上次播放' : '最近入库';
      scene.querySelector('.desk-counter').textContent = current() && player.cursor >= 0
        ? String(player.cursor + 1).padStart(2, '0') + ' / ' + String(player.order.length).padStart(2, '0') : '';
      const btn = scene.querySelector('.desk-listen');
      const label = playing ? '暂停播放' : current() ? '继续播放' : '开始播放';
      if (btn.textContent !== label) btn.innerHTML = (playing ? I.pause : I.play) + `<span>${label}</span>`;
      scene.querySelector('[data-action="desk-lyrics"]').disabled = !current();
      syncTime();
    }
    if (scene || ui.view === 'bookmarks') {
      const button = $('[data-action="bookmark-save"]');
      if (button) button.disabled = !canSave();
      for (const row of view.querySelectorAll('.sound-mark')) {
        const on = row.dataset.markId === selectedId;
        if (on !== row.classList.contains('selected')) row.classList.toggle('selected', on);
      }
    }
    const lyricButton = document.querySelector('[data-action="bookmark-line"]');
    if (lyricButton) lyricButton.disabled = !canSave();
  }

  function syncTrack() {
    selectedId = null;
    if (scene) {
      const track = current() || fallbackTrack();
      if (track && scene.dataset.track !== track.id) {
        const focus = scene.contains(document.activeElement) ? document.activeElement.dataset.action : null;
        scene.outerHTML = renderHero(track, lib.settings.startPage === 'desk');
        scene = $('.turntable-scene');
        if (focus) scene.querySelector(`[data-action="${focus}"]`)?.focus({ preventScroll: true });
      }
      $('.recent-roll').innerHTML = renderRecent(lib.recent(3));
      trackThumbs.watch(view);
      setCover(player.currentId, ui.currentCoverUrl);
    } else if (ui.view === 'bookmarks' && ui.bookmarkFilter === 'current') renderView();
    syncPins();
    sync();
  }

  // A song may borrow another track's artwork from the same album. Follow
  // the bottom bar's resolution without starting a second cover lookup.
  function setCover(id, url) {
    if (!scene || scene.dataset.track !== id || !url) return;
    const sleeve = scene.querySelector('.deck-label .track-sleeve');
    if (sleeve.firstElementChild?.getAttribute('src') === url) return;
    const image = new Image();
    image.alt = '';
    image.draggable = false;
    image.onerror = () => image.remove();
    image.src = url;
    sleeve.replaceChildren(image);
  }

  function syncPager() {
    const pager = $('.rack-pager');
    if (!pager) return;
    const extra = rack ? rack.scrollWidth - rack.clientWidth : 0;
    pager.hidden = extra < 2;
    if (rack) {
      pager.firstElementChild.disabled = rack.scrollLeft < 2;
      pager.lastElementChild.disabled = rack.scrollLeft > extra - 2;
    }
  }

  function disconnect() {
    if (rack) shelfScroll = rack.scrollLeft;
    stopArtwork?.();
    rackObserver?.disconnect();
    stopArtwork = rackObserver = scene = rack = null;
  }

  function fallbackTrack() {
    return lib.recent(1)[0] || lib.recentlyAdded(1)[0];
  }

  function render() {
    if (ui.view === 'bookmarks') {
      const list = rows();
      view.innerHTML = renderBookmarks(list, {
        filter: ui.bookmarkFilter, query: ui.query.trim(), total: store.items.length, limit: shown, newest, canSave: canSave()
      });
      trackThumbs.watch(view);
      sync();
      return true;
    }
    if (ui.view !== 'desk' || !lib.size || ui.query.trim()) return false;
    const albums = shelfAlbums(lib, shelf, randomKeys);
    if (shelf === 'random') randomKeys = albums.map(album => album.key);
    const recent = lib.recent(3);
    const marks = store.items.slice(0, 3).map(item => ({ item, track: getTrack(item) }));
    view.innerHTML = renderDesk(current() || recent[0] || fallbackTrack(), albums, shelf, recent, marks);
    scene = $('.turntable-scene');
    rack = $('.rack-roll');
    if (rack) {
      rack.scrollLeft = shelfScroll;
      rack.addEventListener('scroll', syncPager, { passive: true });
      rackObserver = new ResizeObserver(syncPager);
      rackObserver.observe(rack);
      stopArtwork = observeAlbumArtwork(view, albums, artwork);
    }
    trackThumbs.watch(view);
    setCover(player.currentId, ui.currentCoverUrl);
    syncPager();
    sync();
    return true;
  }

  function refreshMarks() {
    syncCount();
    syncPins();
    if (ui.view === 'bookmarks' || scene) renderView();
  }

  function mutate(write) {
    try { write(); }
    catch (e) {
      toast(store.readOnly || e instanceof RangeError ? e.message : '书签保存失败，请检查本地存储空间', 'warn', 3200);
      return false;
    }
    refreshMarks();
    return true;
  }

  function lineAt(time) {
    if (ui.lyricTrackId !== player.currentId) return null;
    const line = lyricCue(ui.lyrics, findLyricIndex(ui.lyrics, time), player.audio.duration);
    return line?.end != null && line.end <= time ? null : line;
  }

  function save(cue) {
    if (!canSave()) { toast('播放一首歌后就能添加书签', 'info'); return; }
    const track = current();
    const range = cue || (player.segment?.end != null ? player.segment : { start: player.audio.currentTime });
    if (range.start >= player.audio.duration || range.end > player.audio.duration) {
      toast('这个位置已超出歌曲时长', 'warn'); return;
    }
    let result;
    if (!mutate(() => {
      result = store.add({
        key: trackKey(track), title: track.title, artist: lib.displayArtist(track),
        start: range.start, end: range.end, lyric: range.lyric || lineAt(range.start)?.lyric || ''
      });
    })) return;
    const { item, duplicate } = result;
    const message = duplicate ? '这里已有书签' : item.end != null ? '已收藏片段' : '已添加声音书签';
    toast(message + ' · ' + markTime(item), 'ok', 3200, { label: '编辑', fn: () => edit(item) });
  }

  function playMark(item, once = false) {
    const track = getTrack(item);
    if (!track) { toast('歌曲不在曲库，重新添加原文件后即可播放', 'info'); return; }
    player.playCue(track.id, item.start, once ? null : item.end);
  }

  function edit(item) {
    const track = getTrack(item);
    editSoundBookmark({
      item, track, artist: track ? lib.displayArtist(track) : '', esc: tokens.esc,
      duration: track && track.id === player.currentId && canSave() ? player.audio.duration : track?.duration,
      commit(values, listen) {
        const updated = store.edit(item.id, values);
        if (selectedId === item.id && (item.start !== updated.start || item.end !== updated.end)) selectedId = null;
        refreshMarks();
        if (listen) playMark(updated);
        else toast('书签已保存', 'ok', 1400);
      }
    });
  }

  function menu(item, el) {
    const track = getTrack(item);
    const items = [{ label: markTime(item) }];
    if (track) {
      if (item.end != null) items.push({ text: '从起点播放，不循环', icon: I.play, fn: () => playMark(item, true) });
      items.push({ text: '查看所在专辑', icon: I.music, fn: () => gotoView('albums', lib.albumKeyOf(track)) });
    }
    items.push({ text: '制作歌词明信片', icon: I.postcard, fn: () => postcard(item, track) });
    items.push({ text: '编辑名称和时间', icon: I.edit, fn: () => edit(item) });
    items.push({ text: '删除书签', danger: true, icon: I.trash, fn: () => {
      let undo;
      if (mutate(() => { undo = store.remove(item.id); }) && undo) {
        toast('已删除书签', 'info', 4800, { label: '撤销', fn: () => mutate(undo) });
      }
    } });
    const r = el.getBoundingClientRect();
    openMenu(r.right - 168, r.bottom + 4, items, el);
  }

  function start(skip = 0) {
    const track = lib.get(scene?.dataset.track);
    if (!track) return;
    const tracks = lib.all();
    const index = Math.max(0, tracks.findIndex(t => t.id === track.id));
    playTracks(tracks, (index + skip) % tracks.length);
  }

  async function postcard(cue, track) {
    const song = track ? { ...track } : null;
    const art = song && song.id === player.currentId ? ui.currentCoverUrl : '';
    try {
      const { openPostcard } = await import('./postcard.js');
      openPostcard({
        title: song?.title || cue.title || song?.fileName || '此刻',
        artist: song ? lib.displayArtist(song) : cue.artist || '',
        album: song?.album || '', text: cue.lyric || cue.name || '',
        start: cue.start, end: cue.end, duration: song?.duration,
        cover: () => art || (song && artwork.resolve(song)), toast
      });
    } catch (error) {
      console.error('[postcard]', error);
      toast('明信片未能打开，请重试', 'warn');
    }
  }

  function action(key, arg, el) {
    switch (key) {
      case 'desk-toggle': current() ? player.toggle() : start(); break;
      case 'desk-next': current() ? player.next({ user: true }) : start(1); break;
      case 'desk-lyrics': toggleLyrics(true); break;
      case 'desk-recent': if (lib.get(arg)) player.playId(arg); break;
      case 'desk-album': {
        const tracks = lib.albumTracks(arg);
        if (tracks.length) playTracks(tracks);
        break;
      }
      case 'desk-shelf': {
        if (!Object.hasOwn(SHELVES, arg)) return;
        shelf = arg;
        if (shelf === 'random') randomKeys = null;
        disconnect();
        shelfScroll = 0;
        renderView();
        $(`[data-action="desk-shelf"][data-arg="${arg}"]`)?.focus({ preventScroll: true });
        break;
      }
      case 'desk-page': {
        if (!rack) break;
        const step = rack.firstElementChild.getBoundingClientRect().width + parseFloat(getComputedStyle(rack).columnGap);
        rack.scrollBy({ left: Number(arg) * step * Math.round(rack.clientWidth / step),
          behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
        break;
      }
      case 'desk-pin': {
        const pinned = lib.settings.startPage !== 'desk';
        lib.settings.startPage = pinned ? 'desk' : 'library';
        lib.saveSettings();
        el.setAttribute('aria-pressed', String(pinned));
        el.title = pinned ? '恢复从全部音乐启动' : '启动时打开唱片台';
        toast(pinned ? '下次启动时打开唱片台' : '下次启动时打开全部音乐', 'ok');
        break;
      }
      case 'bookmark-save': save(); break;
      case 'bookmark-line': save(lineAt(player.audio.currentTime) || { start: player.audio.currentTime }); break;
      case 'bookmark-card': {
        if (!canSave()) return toast('请先播放一首歌','info');
        const range = player.segment?.end != null ? player.segment : null;
        const cue = lineAt(range?.start ?? player.audio.currentTime);
        return postcard({ ...cue, ...(range || {}), start: range?.start ?? cue?.start ?? player.audio.currentTime },current());
      }
      case 'bookmark-reset': ui.bookmarkFilter = 'all'; setViewQuery(''); break;
      case 'bookmark-filter':
        ui.bookmarkFilter = arg;
        shown = 80;
        view.scrollTop = 0;
        renderView();
        $(`[data-action="bookmark-filter"][data-arg="${arg}"]`)?.focus({ preventScroll: true });
        break;
      case 'bookmark-sort': newest = !newest; renderView(); $('.mark-sort')?.focus({ preventScroll: true }); break;
      case 'bookmark-load': shown += 80; renderView(); break;
      case 'bookmark-more':
      case 'bookmark-play': {
        const item = store.items.find(mark => mark.id === arg);
        if (item) key === 'bookmark-more' ? menu(item, el) : playMark(item);
        break;
      }
    }
  }

  function bind() {
    view.addEventListener('load', event => {
      const img = event.target;
      if (!scene || !img.matches('.deck-label img') || !scene.contains(img)) return;
      const color = recordTint(img);
      if (color) scene.style.setProperty('--cover-light', color);
      else scene.style.removeProperty('--cover-light');
    }, true);
    view.addEventListener('input', event => {
      if (!event.target.matches('.desk-scale input')) return;
      event.target.dataset.preview = '1';
      syncTime();
    });
    view.addEventListener('change', event => {
      if (!event.target.matches('.desk-scale input')) return;
      delete event.target.dataset.preview;
      if (canSave() && scene?.dataset.track === player.currentId) player.seek(event.target.valueAsNumber);
      syncTime();
    });
    for (const event of ['pointercancel', 'focusout']) view.addEventListener(event, e => {
      if (!e.target.matches('.desk-scale input[data-preview]')) return;
      delete e.target.dataset.preview;
      syncTime();
    });
    player.on('track', syncTrack);
    player.on('stop', syncTrack);
    player.on('queue', sync);
    player.on('state', sync);
    player.on('time', syncTime);
    player.on('duration', () => { syncPins(); sync(); });
    player.on('cue-invalid', () => toast('这首歌的时长已改变，书签超出了播放范围', 'warn', 3000));
    player.on('cue', ({ start, end }) => {
      const key = trackKey(current());
      selectedId = store.items.find(item => item.key === key && item.start === start && item.end === end)?.id;
      sync();
      if (end != null) toast('正在循环书签片段', 'ok', 2400, { label: '取消循环', fn: () => player.clearSegment() });
    });
    player.on('segment', range => {
      if (!range && selectedId) { selectedId = null; sync(); }
    });
    document.getElementById('lyScroll').addEventListener('contextmenu', e => {
      const target = e.target.closest('[data-lyric]');
      if (!target || !canSave() || ui.lyricTrackId !== player.currentId) return;
      const cue = lyricCue(ui.lyrics, Number(target.dataset.lyric), player.audio.duration);
      if (!cue) return;
      e.preventDefault();
      const id = player.currentId;
      const items = [
        { label: markTime(cue) },
        { text: '收藏这句歌词', icon: bookmarkIcon, fn: () => { if (player.currentId === id) save(cue); } },
        { text: '制作歌词明信片', icon: I.postcard, fn: () => { if (player.currentId === id) postcard(cue,current()); } },
        { text: '从这里播放', icon: I.play, fn: () => { if (player.currentId === id) player.playCue(id, cue.start); } }
      ];
      if (cue.end != null) items.push({ text: '循环这一句歌词', icon: I.music, fn: () => {
        if (player.currentId === id) player.playCue(id, cue.start, cue.end);
      } });
      openMenu(e.clientX, e.clientY, items, target);
    });
  }

  return { bind, render, disconnect, action, save, lineAt, syncCount, syncTrack, setCover,
    markCount() {
      const key = trackKey(current());
      return store.items.filter(item => item.key === key).length;
    },
    openCurrent() {
      gotoView('bookmarks');
      ui.bookmarkFilter = 'current';
      setViewQuery('');
    },
    invalidate() { keyIndex = null; },
    bookmarkHits(q) {
      return rows(q, 'all').filter(row => row.track).map(({ item, track }) => ({
        key: item.id, name: markName(item), info: [track.title, lib.displayArtist(track)].filter(Boolean).join(' · '),
        thumb: track, time: markTime(item)
      }));
    },
    tracks() { return [...new Set(rows().map(row => row.track).filter(Boolean))]; },
    summary() { return rows().length + ' 条书签 · ' + (newest ? '最近保存优先' : '按曲名与时间'); },
    playFirst() { const row = rows().find(r => r.track); if (row) playMark(row.item); },
    start, bookmarkIcon
  };
}
