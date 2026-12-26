import { splitArtists } from './library.js';
import { indexAtlas, orbit, buildJourney, swapStop, LENSES, MOODS, MINUTES, ROUTE_LIMIT } from './atlas-model.js';
import { atlasIcon, createAtlasView } from './atlas-view.js';

const STORAGE = 'anplayer.atlas.v1';
const HISTORY_LIMIT = 32;
const root = () => document.querySelector('#view');
const same = (a,b) => a.length === b.length && a.every((id,i) => b[i] === id);

function readDraft() {
  let draft;
  try { draft = JSON.parse(localStorage.getItem(STORAGE)); } catch {}
  return {
    mood: Object.hasOwn(MOODS, draft?.mood) ? draft.mood : 'balance',
    lens: Object.hasOwn(LENSES, draft?.lens) ? draft.lens : 'song',
    minutes: MINUTES.includes(draft?.minutes) ? draft.minutes : 30,
    ids: Array.isArray(draft?.ids) ? [...new Set(draft.ids.filter(id => typeof id === 'string'))].slice(0, ROUTE_LIMIT) : [],
    neighbors: null
  };
}

export function createAtlas({
  lib, player, ui, artwork, trackThumbs, gotoView, setViewQuery, playTracks, renderQueue, trackMenu, queueNextTrack,
  askText, openMenu, uniquePlaylistName, toast, tokens
}) {
  const { I } = tokens;
  const view = createAtlasView(lib, tokens);
  let state = null, index = null, source = null, requested = '', generation = 0;
  let matches = [], limit = 50;
  const past = [], future = [], edits = [];
  const active = () => ui.view === 'atlas' && !ui.query.trim() && lib.size;
  const ready = () => active() && index && state?.ids.length;
  const snapshot = () => ({ ...state });
  const remember = stack => { stack.push(snapshot()); if (stack.length > HISTORY_LIMIT) stack.shift(); };
  const alert = text => toast(text, 'info', 2100);

  function persist() {
    const { ids, mood, lens, minutes } = state;
    try { localStorage.setItem(STORAGE, JSON.stringify({ ids, mood, lens, minutes })); }
    catch { alert('空间不足，旅程仅在本次运行保留'); }
  }

  function sync() {
    if (!ready()) return;
    const map = root().querySelector('.atlas-map');
    if (!map) return;
    const seed = state.ids[0], playing = seed === player.currentId && player.playing;
    map.classList.toggle('at-playing', playing);
    for (const btn of map.querySelectorAll('[data-action="atlas-play"]')) {
      const label = (playing ? '暂停' : '播放') + ' · ' + (lib.get(seed)?.title || '起点曲目');
      if (btn.title === label) continue;
      btn.title = label;
      btn.setAttribute('aria-label', label);
      (btn.querySelector('.at-glyph') || btn).innerHTML = playing ? I.pause : I.play;
    }
    map.querySelector('[data-action="atlas-locate"]').disabled = !lib.get(player.currentId) || player.currentId === seed;
    for (const row of root().querySelectorAll('.at-stops [data-track]')) {
      const current = player.currentId === row.dataset.track;
      row.classList.toggle('is-current', current);
      row.classList.toggle('is-playing', current && player.playing);
    }
    const next = root().querySelector('[data-action="atlas-next"]');
    if (next) next.disabled = !player.currentId || !state.ids.some(id => id !== player.currentId);
  }

  function focus(action, arg) {
    if (!action) return;
    const target = root().querySelector(`[data-action="atlas-${action}"]` + (arg != null ? `[data-arg="${CSS.escape(String(arg))}"]` : ''));
    if (target && !target.disabled) target.focus({ preventScroll: true });
  }

  function paint(part = 'both', focusKey, arg) {
    if (!ready()) return;
    let screen = root().querySelector('.atlas-screen');
    if (!screen) {
      root().innerHTML = '<div class="atlas-screen"></div>';
      screen = root().firstElementChild;
      part = 'both';
    }
    if (part !== 'route') {
      state.neighbors ??= orbit(index, state.ids[0], state.lens, lib);
      screen.querySelector('.atlas-map')?.remove();
      screen.insertAdjacentHTML('afterbegin', view.scene(state, past.length, future.length));
      const map = screen.firstElementChild;
      for (const btn of map.querySelectorAll('.atlas-star')) {
        const beam = map.querySelector(`[data-beam="${btn.dataset.idx}"]`);
        for (const event of ['pointerenter','focus']) btn.addEventListener(event, () => beam.classList.add('lit'));
        for (const event of ['pointerleave','blur']) btn.addEventListener(event, () => beam.classList.remove('lit'));
      }
      // Resolve the central sleeve's local sidecar only, never the entire library.
      const t = lib.get(state.ids[0]);
      if (!artwork.peek(t)) artwork.resolve(t).then(url => {
        if (map.isConnected && url) trackThumbs.update(t.id, artwork.peek(t) || url);
      }).catch(() => {});
    }
    if (part !== 'map') {
      const old = screen.querySelector('.atlas-route');
      const scroll = part === 'route' ? old?.querySelector('.at-stops')?.scrollTop : 0;
      old?.remove();
      screen.insertAdjacentHTML('beforeend', view.itinerary(state, index, edits.length));
      if (scroll) screen.querySelector('.at-stops').scrollTop = scroll;
    }
    trackThumbs.watch(screen);
    sync();
    focus(focusKey, arg);
  }

  function replaceHome(id) {
    state.ids = buildJourney(index, id, lib, state);
    state.neighbors = null;
    edits.length = 0;
    persist();
  }

  function visit(id, focusKey) {
    if (!ready() || !index.has(id)) return;
    if (id !== state.ids[0]) {
      const origin = root().querySelector(`.atlas-star[data-arg="${CSS.escape(id)}"] .at-planet`)?.getBoundingClientRect();
      remember(past);
      future.length = 0;
      replaceHome(id);
      paint('both', focusKey || 'play');
      if (origin && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const sun = root().querySelector('.at-sun'), target = sun.getBoundingClientRect();
        const dx = origin.x - target.x + (origin.width-target.width)/2;
        const dy = origin.y - target.y + (origin.height-target.height)/2;
        sun.animate([
          { transform: `translate(${dx}px,${dy}px) scale(${origin.width/target.width})` },
          { transform: 'none' }
        ], {duration:360, easing:'cubic-bezier(.2,.8,.2,1)'});
      }
    }
    root().scrollTop = 0;
  }

  function restore(stack, other, action) {
    let target;
    while (stack.length) {
      const row = stack.pop();
      if (row.ids.every(id => index.has(id))) { target = row; break; }
    }
    if (!target) return;
    remember(other);
    state = target;
    edits.length = 0;
    persist();
    paint('both', action);
  }

  function edit(change, action, arg) {
    if (!change) return alert('在剩余时长内没有其他合适的歌曲');
    if (change.ids && same(state.ids, change.ids) && !change.minutes && !change.mood) return alert('没有其他合适的组合');
    remember(edits);
    Object.assign(state, change);
    persist();
    paint('route', action, arg);
  }

  function changeMix(patch, action, arg) {
    const options = { ...state, ...patch };
    if (!Object.keys(patch).length) options.previous = state.ids;
    const ids = buildJourney(index, state.ids[0], lib, options);
    edit({ ...patch, ids }, action, arg);
    const list = root().querySelector('.at-stops');
    if (list) list.scrollTop = 0;
  }

  function editStop(pos, el) {
    const ids = state.ids, id = ids[pos];
    if (!id) return;
    const items = [{ text: '下一首播放', icon: I.list, fn: () => queueNextTrack(id) }];
    const move = delta => {
      const copy = ids.slice();
      [copy[pos], copy[pos+delta]] = [copy[pos+delta], copy[pos]];
      edit({ids:copy},'edit',pos+delta);
      root().querySelector(`[data-stop="${pos+delta}"]`)?.scrollIntoView({block:'nearest'});
    };
    if (pos) {
      items.push({ text: '以这首为新起点', icon: atlasIcon, fn: () => visit(id) });
      if (pos > 1) items.push({ text: '上移一位', fn: () => move(-1) });
      if (pos < ids.length - 1) items.push({ text: '下移一位', fn: () => move(1) });
      items.push({ text: '从旅程移除', icon: I.trash, fn: () => edit({ids:ids.filter(t => t !== id)},'undo') });
    } else items.push({ text: '更换旅程起点', icon: I.window, fn: search });
    openMenu(0,0,items,el);
  }

  async function save() {
    const ids = state.ids.slice();
    const name = await askText({
      title: '将旅程存为歌单', label: `按预览顺序保存 ${ids.length} 首歌曲`,
      value: uniquePlaylistName('星图 · ' + (lib.get(ids[0])?.title || '听歌旅程')), ok:'保存'
    });
    if (!name?.trim()) return;
    const playlist = lib.createPlaylist(name.trim(), ids);
    if (!playlist) return toast('歌单未保存，请重试', 'warn');
    toast(`已保存歌单「${playlist.name}」`,'ok',3500, {label:'查看',fn:()=>gotoView('playlist', playlist.id)});
  }

  function search() {
    const input = document.querySelector('#searchInput');
    input.focus(); input.select();
  }

  function pick(id) {
    if (!lib.get(id)) return;
    requested = id;
    if (ui.view !== 'atlas') gotoView('atlas');
    else setViewQuery('');
  }

  function action(action, arg, el) {
    const key = action.slice(6);
    if (key === 'open') return pick(arg || player.currentId);
    if (key === 'pick') return pick(arg);
    if (key === 'cancel') return setViewQuery('');
    if (key === 'more-results') {
      const prev = limit;
      limit += 50;
      root().innerHTML = view.results(matches, limit);
      trackThumbs.watch(root());
      root().querySelectorAll('.at-track')[prev]?.focus();
      return;
    }
    if (!ready()) return;
    const seed = state.ids[0];
    switch (key) {
      case 'jump': {
        const route = root().querySelector('.atlas-route');
        route.scrollIntoView({block:'start'});
        focus('top');
        return;
      }
      case 'top': root().scrollTop = 0; return focus('jump');
      case 'search': return search();
      case 'visit': return visit(arg);
      case 'locate': return visit(player.currentId);
      case 'dice': {
        const all = [...index.keys()].filter(id => id !== seed);
        return visit(all[Math.floor(Math.random() * all.length)], key);
      }
      case 'back': return restore(past, future, key);
      case 'forward': return restore(future, past, key);
      case 'more': return trackMenu(seed, 0, 0, el);
      case 'artist': {
        const artists = splitArtists(lib.displayArtist(lib.get(seed)));
        const go = name => gotoView('artists', lib.artistKeyOf(name));
        if (artists.length > 1) return openMenu(0,0,artists.map(name => ({ text: name, fn: () => go(name) })),el);
        return go(artists[0]);
      }
      case 'album': return gotoView('albums',lib.albumKeyOf(lib.get(seed)));
      case 'lens':
        if (!Object.hasOwn(LENSES,arg) || arg === state.lens) return;
        state.lens = arg;
        state.neighbors = null;
        persist();
        return paint('map', key, arg);
      case 'play':
        if (!lib.get(arg)) return;
        if (player.currentId === arg) player.toggle();
        else player.playId(arg);
        return;
      case 'start': return start();
      case 'next': {
        if (!player.currentId) return;
        const n = player.queueNextMany(state.ids);
        renderQueue();
        if (n) toast(`已将 ${n} 首排在当前歌曲之后`,'ok',2000);
        return;
      }
      case 'edit': return editStop(Number(arg),el);
      case 'swap': {
        const ids = swapStop(index, state.ids, Number(arg), lib, state);
        return edit(ids && {ids}, key, arg);
      }
      case 'undo': {
        if (!edits.length) return;
        const { ids, minutes, mood } = edits.pop();
        Object.assign(state, {ids, minutes, mood});
        persist();
        return paint('route',key);
      }
      case 'minutes':
        if (MINUTES.includes(+arg) && state.minutes !== +arg) changeMix({ minutes: +arg },key,arg);
        return;
      case 'mood':
        if (Object.hasOwn(MOODS,arg) && state.mood !== arg) changeMix({ mood:arg },key,arg);
        return;
      case 'reroll': return changeMix({},key);
      case 'save': return save();
    }
  }

  function start() {
    if (!ready()) return;
    playTracks(state.ids.map(id => lib.get(id)).filter(Boolean), 0, { ordered:true });
  }

  function disconnect() {
    generation++;
    matches = [];
  }

  function invalidate() {
    index = null;
    if (state) state.neighbors = null;
    for (const item of [...past, ...future]) item.neighbors = null;
    edits.length = 0;
  }

  async function prepare() {
    const run = ++generation;
    const stale = () => run !== generation || !active();
    if (!index || source !== lib.tracks || index.size !== lib.size) {
      invalidate();
      root().innerHTML = '<div class="atlas-loading" role="status">正在整理本地曲目的关系…</div>';
      const data = await indexAtlas(lib, { cancelled:stale });
      if (!data || stale()) return;
      index = data;
      source = lib.tracks;
    }
    state ??= readDraft();
    const target = requested;
    requested = '';
    if (!state.ids.length || !state.ids.every(id => index.has(id))) {
      replaceHome([target, state.ids[0], player.currentId, lib.recent(1)[0]?.id].find(id => index.has(id)) || index.keys().next().value);
    } else if (target && index.has(target) && target !== state.ids[0]) {
      remember(past);
      future.length = 0;
      replaceHome(target);
    }
    paint('both',target ? 'play' : '');
  }

  function render(tracks) {
    if (ui.view !== 'atlas' || !lib.size) return false;
    if (ui.query.trim()) {
      matches = tracks;
      limit = 50;
      root().innerHTML = view.results(matches,limit);
      trackThumbs.watch(root());
    } else {
      prepare().catch(err => {
        console.error('[atlas]',err);
        if (active()) root().innerHTML = '<p class="atlas-loading">星图未能加载，请重新扫描曲库。</p>';
      });
    }
    return true;
  }
  return { render, disconnect, invalidate, action, sync, start, pick, icon:atlasIcon,
    pickFirst: () => pick(matches[0]?.id) };
}
