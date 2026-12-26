import { recordTint } from './listening-desk.js';
import { canvasArtwork } from './album-artwork.js';

// A second layout for the same player and the same (possibly virtual) list.
// This module never mutates the audio source, queue, playlist scope or volume.
const homeViews = new Set(['library', 'liked', 'recent', 'playlist']);
const $ = selector => document.querySelector(selector);
const active = (button, on) => {
  if (on) button.setAttribute('aria-current', 'page');
  else button.removeAttribute('aria-current');
};

export function createSimpleMode({ lib, ui, player, gotoView, toggleQueue, handleAction,
  openMenu, closeMenu, viewStack, capture, applyLayout, isFsMode }) {
  const body = document.body;
  const switcher = $('#modeSwitch');
  const line = $('#simpleLine');
  const bar = $('#nowbar');
  const nav = $('#simpleNav');
  const settings = $('#simpleSettings');
  const wordmark = $('.simple-brand');
  const tabs = [...nav.querySelectorAll('[data-arg], [data-action="simple-playlists"]')];
  let previous = null;
  let enabled = false;
  let artKey = '', revision = 0;

  // Derive just one accent per cover. Sidecars are decoded through the
  // thumbnail bridge, so a local file never taints the sampling canvas.
  async function tint() {
    if (!enabled) return;
    const image = $('#npArt img');
    const key = image?.src || '';
    if (key === artKey) return;
    artKey = key;
    const token = ++revision;
    bar.style.removeProperty('--cover-tint');
    if (!key) return;
    try {
      let sample = image;
      if (key.startsWith('anp-art:')) {
        const local = await canvasArtwork(key);
        if (!local || token !== revision) return;
        sample = new Image();
        sample.src = local;
      }
      await sample.decode();
      if (token !== revision || $('#npArt img')?.src !== key) return;
      const color = recordTint(sample);
      if (color) bar.style.setProperty('--cover-tint', color);
    } catch { if (token === revision) artKey = ''; }
  }

  function syncLine() {
    if (!enabled) return;
    const track = lib.get(player.currentId);
    const current = track && ui.lyricTrackId === track.id && ui.lyrics[ui.lyricIndex];
    const words = current?.text || (track ? '查看歌词' : '');
    if (line.textContent !== words) {
      line.textContent = words;
      line.title = current ? words + ' · 展开歌词' : '展开歌词';
    }
    line.disabled = !track;
  }

  function syncTrack() {
    if (!enabled) return;
    bar.toggleAttribute('data-idle', !lib.get(player.currentId));
    $('#simpleLocate').disabled = !player.currentId;
    syncLine();
  }

  function syncLayout() {
    const split = enabled && homeViews.has(ui.view) && !isFsMode() &&
      !$('#lyrics').classList.contains('open') && !$('#settings').classList.contains('open');
    body.classList.toggle('simple-split', split);
    const showingQueue = split && body.classList.contains('queue-open');
    $('#main').inert = showingQueue;
    settings.classList.toggle('active', $('#settings').classList.contains('open'));
    if (enabled) wordmark.title = split ? '全部歌曲' : '回到歌曲列表';
  }

  function update(title, sub, count, filter) {
    syncLayout();
    if (!enabled) return;
    const kind = ui.view === 'playlist' && ui.viewArg === 'pl-liked' ? 'liked' : ui.view;
    for (const item of tabs) active(item, (item.dataset.arg || 'playlist') === kind);
    const label = $('#simpleCount');
    label.textContent = label.title = ui.query ? `搜索结果 · ${count} 首`
      : kind === 'playlist' ? `${title} · ${count} 首`
      : filter ? `${filter.name} · ${count} 首` : sub.split(' · 最后播')[0];
    $('#simpleReset').hidden = !filter;
    $('#simpleShuffle').disabled = !count;
    $('#simpleLocate').disabled = !player.currentId;
  }

  function setMode(value, initial = false) {
    if (!initial && (isFsMode() || value === enabled)) return;
    if (!initial) {
      closeMenu();
      if (value) {
        previous = { page:capture(), history:viewStack.slice(), queue:body.classList.contains('queue-open') };
        viewStack.length = 0;
      }
      toggleQueue(false);
    }
    enabled = value;
    body.classList.toggle('simple-mode', enabled);
    switcher.setAttribute('aria-pressed', String(enabled));
    const label = enabled ? '完整模式' : '简洁模式';
    switcher.querySelector('span').textContent = label;
    switcher.title = '切换到' + label + '（Ctrl+Shift+M）';
    switcher.setAttribute('aria-label', '切换到' + label);
    const select = $('[data-set="simpleMode"]');
    if (select) select.value = enabled ? 'simple' : 'full';
    if (initial) {
      settings.innerHTML = $('#settingsBtn svg').outerHTML;
      new MutationObserver(tint).observe($('#npArt'), {childList:true});
      $('#searchInput').addEventListener('focus', () => {
        if (body.classList.contains('simple-split') && body.classList.contains('queue-open')) toggleQueue(false);
      });
      if (enabled) ui.view = 'library';
    } else {
      lib.settings.simpleMode = enabled;
      lib.saveSettings();
      if (enabled) {
        // Switching from a compatible list keeps even a typed query and scroll position.
        applyLayout(homeViews.has(ui.view) ? previous.page : null);
      } else if (previous) {
        viewStack.splice(0, viewStack.length, ...previous.history);
        applyLayout(previous.page);
        if (previous.queue) toggleQueue(true);
        previous = null;
      } else {
        applyLayout(capture());
      }
      switcher.focus({preventScroll:true});
    }
    syncLayout();
    syncTrack();
    if (enabled) tint();
  }

  function menu(anchor, items) {
    const rect = anchor.getBoundingClientRect();
    openMenu(rect.left, rect.bottom + 6, items, anchor);
  }

  function action(name, arg, anchor) {
    const command = (text, id, key) => ({ text, key, fn:() => handleAction(id, null, anchor) });
    const go = (view, id) => {
      toggleQueue(false);
      gotoView(view, id);
    };
    switch (name) {
      case 'simple-home': go('library'); break;
      case 'simple-tab': go(arg); break;
      case 'simple-shuffle': return handleAction('shuffle-all');
      case 'simple-locate': return handleAction('locate-track');
      case 'simple-reset': return handleAction('library-filter-clear');
      case 'simple-lyric': return handleAction('toggle-lyrics');
      case 'simple-settings':
        if (body.classList.contains('queue-open')) toggleQueue(false);
        return handleAction('settings');
      case 'simple-add':
        menu(anchor, [
          command('添加音乐目录','add-folder','Ctrl+O'),
          command('选择音频文件','pick-files'),
          {sep:true}, command('重新扫描','scan','Ctrl+R')
        ]);
        break;
      case 'simple-playlists':
        menu(anchor, [
          command('新建歌单','new-playlist'),command('新建智能歌单','new-smart-playlist'),
          ...lib.playlists.filter(p=>p.id!=='pl-liked').map(p=>({
            text:p.name, checked:ui.view==='playlist' && ui.viewArg===p.id, fn:()=>go('playlist',p.id)
          }))
        ]);
        break;
      case 'simple-more':
        menu(anchor, [
          ...[['专辑','albums'],['艺人','artists'],['文件夹','folders'],['声音书签','bookmarks'],
            ['唱片台','desk'],['音乐星图','atlas'],['随心听','mix']].map(([text,view])=>({text,fn:()=>go(view)})),
          {sep:true}, command('迷你窗','mini'),command('桌宠','pet'),
          {sep:true}, command('切换到完整模式','toggle-simple','Ctrl+Shift+M')
        ]);
        break;
    }
  }

  return {
    init: () => setMode(lib.settings.simpleMode === true, true),
    toggle: () => setMode(!enabled), setMode, update, syncLayout, syncLine, syncTrack, action
  };
}
