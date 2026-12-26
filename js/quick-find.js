import { trackMatchScore, splitArtists } from './library.js';
import { initialsOf } from './pinyin.js';
import { musicTagMatcher } from './music-memory.js';
import { createThumbnailObserver } from './album-artwork.js';

const labels = { all: '全部', song: '歌曲', album: '专辑', artist: '艺人', playlist: '歌单', bookmark: '书签' };
const destinations = [
  ['desk', '唱片台'], ['mix', '随心听'], ['bookmarks', '声音书签'], ['liked', '我喜欢的'],
  ['recent', '最近播放'], ['library', '全部音乐'], ['albums', '专辑'], ['artists', '艺人'], ['folders', '文件夹']
];
const yieldTask = () => new Promise(resolve => setTimeout(resolve, 0));
const byScore = (a, b) => b.score - a.score;

function scoreName(row, needle) {
  const name = row.name.toLowerCase();
  if (name === needle) return 4;
  if (name.startsWith(needle)) return 3;
  if (name.includes(needle)) return 2;
  if (row.artist?.toLowerCase().includes(needle)) return 1;
  if (/^[a-z]{2,}$/.test(needle)) {
    row.initials ??= initialsOf(row.name);
    if (row.initials?.startsWith(needle)) return 1;
  }
  return -1;
}

// One short-lived index per dialog. Avoid sorting every album and building
// every artist's track list on every keystroke. An obsolete query can abort
// between slices, including when a user closes the dialog mid-search.
export function createQuickIndex(lib, bookmarkHits) {
  let groups;
  async function buildGroups(cancelled) {
    const album = new Map(), artist = new Map();
    let n = 0, last = performance.now();
    for (const t of lib.tracks.values()) {
      const key = lib.albumKeyOf(t);
      const artistName = lib.displayArtist(t);
      if (!album.has(key)) album.set(key, { key, name: lib.displayAlbum(t), artist: t.albumArtist || artistName, thumb: t, count: 0 });
      const group = album.get(key);
      if (!group.thumb.hasCover && t.hasCover) group.thumb = t;
      group.count++;
      for (const name of splitArtists(artistName)) {
        const id = lib.artistKeyOf(name);
        if (!artist.has(id)) artist.set(id, { key: id, name, count: 0 });
        artist.get(id).count++;
      }
      if (++n % 256 === 0 && performance.now() - last > 7) {
        await yieldTask();
        if (cancelled()) return;
        last = performance.now();
      }
    }
    groups = { album, artist };
  }

  async function find(query, tab = 'all', cancelled = () => false) {
    const needle = query.trim().toLowerCase();
    const all = tab === 'all', home = !needle && all;
    const result = [];
    const group = (kind, rows, title) => {
      if (rows.length) result.push({ kind, title: title || labels[kind], rows });
    };
    let n = 0, last = performance.now();
    if (tab === 'song' || all) {
      const matchesTag = needle && musicTagMatcher(needle);
      const hits = [];
      for (const t of home ? lib.recent(4) : lib.tracks.values()) {
        const score = needle ? trackMatchScore(t, needle, lib, matchesTag) : 0;
        if (score >= 0) hits.push({ score, key: t.id, name: t.title, thumb: t });
        if (++n % 256 === 0 && performance.now() - last > 7) {
          await yieldTask();
          if (cancelled()) return [];
          last = performance.now();
        }
      }
      group('song', needle ? hits.sort(byScore) : hits, home ? '最近播放' : '');
    }
    if (!home && (all || tab === 'album' || tab === 'artist')) {
      if (!groups) await buildGroups(cancelled);
      if (cancelled()) return [];
      for (const kind of ['album', 'artist']) {
        if (!all && tab !== kind) continue;
        const hits = [];
        for (const row of groups[kind].values()) {
          const score = scoreName(row, needle);
          if (score >= 0) hits.push({ ...row, score });
          if (++n % 256 === 0 && performance.now() - last > 7) {
            await yieldTask();
            if (cancelled()) return [];
            last = performance.now();
          }
        }
        group(kind, hits.sort(byScore));
      }
    }
    if (!home && (all || tab === 'playlist')) {
      const hits = [];
      for (const list of lib.playlists) {
        const row = { key: list.id, name: list.name, info: list.rules ? '智能歌单' : list.trackIds.length + ' 首' };
        row.score = scoreName(row, needle);
        if (row.score >= 0) hits.push(row);
      }
      group('playlist', hits.sort(byScore));
    }
    if (all || tab === 'bookmark') {
      const hits = bookmarkHits(needle);
      group('bookmark', home ? hits.slice(0, 3) : hits, home ? '最近收藏的书签' : '');
    }
    if (all) {
      const pages = destinations.map(([key, name]) => ({ key, name, info: '打开页面' }));
      group('page', home ? pages.slice(0, 4) : pages.filter(p => scoreName(p, needle) >= 0), '快速前往');
    }
    return result;
  }
  return { find };
}

export function createQuickFind({ lib, player, artwork, desk, gotoView, queueNextTrack, closeMenu, tokens }) {
  const { I, esc, fmtTime, trackSleeve } = tokens;
  const icon = { artist: I.music, page: I.grid, playlist: I.list, bookmark: desk.bookmarkIcon };
  const thumbs = createThumbnailObserver(lib, artwork);
  const dialog = document.createElement('dialog');
  dialog.id = 'quickFind';
  dialog.setAttribute('aria-label', '全局查找');
  dialog.innerHTML = `<div class="qf-inner">
    <div class="qf-bar">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
      <input id="qfQuery" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="qfList" aria-label="全库搜索"
        placeholder="搜歌曲、专辑、艺人、歌单或书签" autocomplete="off" spellcheck="false" autofocus>
      <button class="qf-close" aria-label="关闭全局查找" title="关闭">Esc</button>
    </div>
    <div class="qf-tabs" role="group" aria-label="搜索范围">
      ${Object.entries(labels).map(([key, name]) => `<button data-qf-tab="${key}">${name}</button>`).join('')}
    </div>
    <div id="qfList" role="listbox" aria-label="搜索结果"></div>
    <div class="qf-foot">
      <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
      <span><kbd>Enter</kbd> <span class="qf-verb"></span></span>
      <span class="qf-queue"><kbd>Ctrl</kbd><kbd>Enter</kbd> 下一首</span>
      <span class="qf-count" role="status"></span>
    </div>
  </div>`;
  document.body.appendChild(dialog);
  const $ = selector => dialog.querySelector(selector);
  const input = $('#qfQuery'), list = $('#qfList');
  let index, tab, rows, selected, groups, timer, revision = 0, busy, activateWhenReady;
  let limit = 50;

  function select(i, scroll = false) {
    if (selected !== undefined) list.querySelector('#qf-' + selected)?.setAttribute('aria-selected', 'false');
    selected = i;
    const row = rows[i], el = list.querySelector('#qf-' + i);
    if (row && el) {
      el.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', el.id);
      if (scroll) el.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
    $('.qf-verb').textContent = ['song', 'bookmark'].includes(row?.kind) ? '播放' : '打开';
    $('.qf-queue').hidden = row?.kind !== 'song' || row.key === player.currentId;
  }

  function activate(i, next = false) {
    if (busy) { activateWhenReady = { next }; return; }
    const row = rows[i];
    if (!row) return;
    if (row.more) {
      if (row.kind === tab) {
        limit += 50;
        paint(i);
      } else changeTab(row.kind);
      input.focus({ preventScroll: true });
      return;
    }
    dialog.close();
    if (row.kind === 'song') {
      if (lib.get(row.key)) next ? queueNextTrack(row.key) : player.playId(row.key);
    } else if (row.kind === 'bookmark') {
      desk.action('bookmark-play', row.key);
    } else if (row.kind === 'page') gotoView(row.key);
    else gotoView({ album: 'albums', artist: 'artists', playlist: 'playlist' }[row.kind], row.key);
  }

  function entry(row, kind) {
    const i = rows.push({ ...row, kind }) - 1;
    if (row.more) return `<button class="qf-more" id="qf-${i}" role="option" data-qf-item="${i}">${row.more}</button>`;
    let meta = row.info;
    if (kind === 'song') meta = [lib.displayArtist(row.thumb), lib.displayAlbum(row.thumb)].filter(Boolean).join(' · ');
    if (kind === 'album' || kind === 'artist') meta = (row.artist ? row.artist + ' · ' : '') + row.count + ' 首';
    const title = esc(row.name);
    return `<div class="qf-item" id="qf-${i}" role="option" data-qf-item="${i}" aria-selected="false">
      ${row.thumb ? trackSleeve(row.thumb) : `<span class="qf-icon">${icon[kind]}</span>`}
      <span class="qf-copy"><b title="${title}">${title}</b><small>${esc(meta || '')}</small></span>
      ${kind === 'song' ? `<span class="qf-time">${row.key === player.currentId ? '当前' : fmtTime(row.thumb.duration)}</span>
        ${row.key !== player.currentId ? `<button data-qf-next title="下一首播放（Ctrl+Enter）" aria-label="下一首播放 ${title}">${I.plus}下一首</button>` : ''}`
      : kind === 'bookmark' ? `<span class="qf-time">${esc(row.time)}</span>` : ''}
      <span class="qf-enter">${['song','bookmark'].includes(kind) ? I.play : '↵'}</span>
    </div>`;
  }

  function paint(focusIndex = 0) {
    rows = [];
    let count = 0;
    const oldScroll = focusIndex ? list.scrollTop : 0;
    list.innerHTML = groups.map(group => {
      const max = tab === 'all' ? (group.kind === 'song' ? 5 : 4) : limit;
      count += group.rows.length;
      const results = group.rows.slice(0, max).map(row => entry(row, group.kind)).join('');
      const remaining = group.rows.length - max;
      const more = remaining <= 0 ? '' : entry({ more: tab === 'all' ? '查看全部 ' + group.rows.length + ' 项' : '显示更多（还剩 ' + remaining + ' 项）' }, group.kind);
      return `<section role="group" aria-label="${group.title}"><h3>${group.title}</h3>${results}${more}</section>`;
    }).join('') || `<div class="qf-none">${I.music}<b>${input.value.trim() ? '没有找到匹配项' : '这里还是空的'}</b>
      <span>${tab === 'all' ? '试试曲名、歌手、标签或拼音首字母' : '可以切回「全部」查找其他内容'}</span></div>`;
    list.scrollTop = oldScroll;
    $('.qf-count').textContent = tab === 'all' && !input.value.trim() ? '全局查找' : count + ' 项结果';
    list.removeAttribute('aria-busy');
    thumbs.watch(list);
    select(focusIndex, focusIndex > 0);
  }

  function search(defer = false) {
    const token = ++revision;
    const cancelled = () => revision !== token || !dialog.open;
    clearTimeout(timer);
    busy = true;
    activateWhenReady = null;
    list.setAttribute('aria-busy', 'true');
    const lookup = async () => {
      const result = await index.find(input.value, tab, cancelled);
      if (cancelled()) return;
      groups = result;
      busy = false;
      paint();
      if (activateWhenReady) activate(0, activateWhenReady.next);
    };
    if (defer) timer = setTimeout(lookup, 65);
    else lookup();
  }

  function changeTab(key) {
    tab = key;
    limit = 50;
    for (const btn of dialog.querySelectorAll('[data-qf-tab]')) {
      btn.setAttribute('aria-pressed', String(key === btn.dataset.qfTab));
    }
    input.focus({ preventScroll: true });
    search();
  }

  function open(query = '') {
    if (dialog.open || document.querySelector('dialog[open], #ask.open, #tinfo.open')) return;
    closeMenu();
    index = createQuickIndex(lib, desk.bookmarkHits);
    input.value = query;
    dialog.showModal();
    changeTab('all');
    input.select();
  }

  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    clearTimeout(timer);
    revision++;
    thumbs.clear();
    list.replaceChildren();
    groups = rows = index = null;
    input.value = '';
  });
  input.addEventListener('input', e => {
    if (e.isComposing) return;
    limit = 50;
    search(true);
  });
  input.addEventListener('compositionend', () => search(true));
  dialog.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault(); dialog.close(); return;
    }
    if (e.key === 'Tab' && e.target === input && !e.shiftKey) {
      e.preventDefault();
      const keys = Object.keys(labels);
      changeTab(keys[(keys.indexOf(tab) + 1) % keys.length]);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!busy && rows.length) {
        input.focus({ preventScroll: true });
        select((selected + (e.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length, true);
      }
    } else if (e.key === 'Enter' && e.target === input) {
      e.preventDefault();
      activate(selected, e.ctrlKey || e.metaKey);
    }
  });
  list.addEventListener('pointermove', e => {
    const hit = e.target.closest('[data-qf-item]');
    if (!busy && hit && (e.movementX || e.movementY) && selected !== Number(hit.dataset.qfItem)) select(Number(hit.dataset.qfItem));
  });
  dialog.addEventListener('click', e => {
    const hit = e.target.closest('[data-qf-item]'), filter = e.target.closest('[data-qf-tab]');
    if (e.target === dialog || e.target.closest('.qf-close')) dialog.close();
    else if (filter) changeTab(filter.dataset.qfTab);
    else if (hit && !busy) activate(Number(hit.dataset.qfItem), !!e.target.closest('[data-qf-next]'));
  });
  return { open };
}
