// Invoked on the disposable, muted WAV library from verify-playback-extras.mjs.
// All clicks use the same event delegates as a packaged app.
export async function verifyListeningDesk({ check, evaluate, waitFor, capture, send }) {
  check(await evaluate(({ $, $$, lib, player, goto, setQuery, input, click, action, goBack }) => {
    player.setFadeMs(0);
    player.setRepeat('off');
    player.setShuffle(false);
    player.setSleepTimer(0);
    const tracks = lib.all().sort((a, b) => b.duration - a.duration);
    tracks.forEach((t, i) => {
      Object.assign(t, {
        title: ['清晨微光', '独一无二', '晚风'][i], artist: '远山', album: i === 2 ? '远方' : '晨间',
        albumArtist: '远山', trackNo: 3 - i, discNo: 1
      });
    });
    setQuery('');
    goto('albums');
    setQuery('独一无二');
    if ($$('#view .card').length !== 1) return false;
    action('play-group');
    if (player.order.join() !== [tracks[1].id, tracks[0].id].join()) return false;
    click('#view .card-name');
    if ($('#searchInput').value || $$('#view .row').map(r => r.dataset.id).join() !== player.order.join()) return false;
    goBack();
    if ($('#searchInput').value !== '独一无二' || $$('#view .card').length !== 1) return false;
    goto('folders');
    setQuery('no-matches-012345');
    if (!$('#view .empty') || $('#view .card')) return false;
    goto('library');
    input('#searchInput', '晚风');
    $('#searchInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return player.order.length === 1 && player.currentId === tracks[2].id && $$('#view .row').length === 1 &&
      $$('#nav .nav-txt').filter(e => e.textContent === '我喜欢的').length === 1;
  }), '跨专辑查歌、按碟号曲序直接播放、返回恢复查询、文件夹零命中和快速回车');

  check(await evaluate(async ({ $, $$, click, action, input, lib, player, goto }) => {
    goto('mix');
    click('[data-action="mix-length"][data-arg="15"]');
    const ids = () => $$('#view .row').map(row => row.dataset.id);
    const start = ids().join();
    if (ids().length !== 3 || !start) return false;
    action('mix-play');
    if (player.order.join() !== start) return false;
    action('mix-reroll');
    const second = ids().join();
    if (start === second || player.order.join() !== start) return false;
    action('mix-save');
    input('#ask .ask-input', '磁带回归');
    click('[data-ask="ok"]');
    await Promise.resolve();
    const saved = lib.getPlaylistByName('磁带回归');
    if (!saved?.keepOrder || saved.trackIds.join() !== second) return false;
    click('[data-action="mix-mode"][data-arg="return"]');
    if (!$('#view .mix-empty') || $('#view .row')) return false;
    click('[data-action="mix-mode"][data-arg="roam"]');
    return player.order.join() === start && ids().length === 3;
  }), '随心听换组不打断、保存曲序、空选曲方式可切回');
  await capture('listening-desk');

  await evaluate(({ lib, player, toggleQueue, goto }) => {
    const ids = lib.all().map(t => t.id);
    goto('library');
    player.setQueue(ids, 0, true);
    toggleQueue(true);
  });
  await waitFor(() => evaluate(({ player }) => player.playing && player.audio.duration > 4), 'Test WAV unavailable');
  check(await evaluate(({ $, $$, player, action, click, lib, input, renderQueue }) => {
    const [a, b, c] = player.order;
    const audio = player.audio.src;
    input('#qSearch', lib.get(c).title);
    renderQueue();
    if ($$('#qBody .q-item').length !== 1 || $('#qBody .q-item').dataset.qindex !== '2') return false;
    action('queue-next');
    if (player.order.join() !== [a, c, b].join() || player.audio.src !== audio) return false;
    action('queue-locate');
    if ($('#qSearch').value || !$('#qBody .playing')) return false;
    const [one, two, three] = $$('#qBody .q-item');
    const dt = new DataTransfer();
    const dropAt = two.getBoundingClientRect().top + 1;
    const event = type => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientY: dropAt });
    if (!three.dispatchEvent(event('dragstart'))) return false;
    two.dispatchEvent(event('dragover'));
    two.dispatchEvent(event('drop'));
    if (player.order.join() !== [a, b, c].join() || player.currentId !== a || player.cursor !== 0) return false;
    player.history = [b, c, b, a];
    click('[data-qtab="history"]');
    $$('#qBody [data-act="q-remove"]')[1].click();
    if (player.history.join() !== [b, c, a].join()) return false;
    $$('#qBody .qi-meta')[1].click();
    if (player.currentId !== c || player.order.join() !== [a, b, c].join()) return false;
    action('clear-queue');
    if (!$('#ask .ask-title').textContent.includes('历史')) return false;
    click('#ask [data-ask="ok"]');
    return Promise.resolve().then(() => !player.history.length && player.currentId === c &&
      player.order.join() === [a, b, c].join() && !$('#qBody .q-item'));
  }), '队列筛选保留原位置、下一首、拖动、历史重复项移除和独立清空');

  check(await evaluate(({ player, renderQueue, click, $ }) => {
    const playing = player.currentId;
    const chosen = player.order.find(id => id !== playing);
    const src = player.audio.src;
    player.setShuffle(true);
    click('[data-qtab="queue"]');
    renderQueue();
    $('[data-action="queue-next"][data-arg="' + CSS.escape(chosen) + '"]').click();
    const next = player.order[player._nextIndex(player.cursor, false)];
    const result = next === chosen && player.order[player.cursor + 1] === chosen &&
      player.audio.src === src && player.currentId === playing && new Set(player.order).size === 3;
    player.setShuffle(false);
    return result;
  }), '随机播放尊重手动指定的下一首，不重载音频');

  await waitFor(() => evaluate(({ player, $ }) => player.playing && player.audio.duration > 4 &&
    player.audio.readyState >= 3 && player.audio.currentTime > .25 && !$('#segmentBtn').disabled), 'Segment unavailable');
  check(await evaluate(({ $, player, action, click }) => {
    player.pause();
    player.seek(1);
    action('segment-menu');
    click('#menu .menu-item');
    if (player.segment?.start !== 1 || player.segment.end != null) return false;
    if (player.setSegment(1, 1.2) || player.setSegment(2, 1)) return false;
    player.seek(1.85);
    action('segment-menu');
    document.querySelectorAll('#menu .menu-item')[1].click();
    if (!player.segment?.end || $('#seekSegment').hidden || !$('#seekSegment').classList.contains('complete')) return false;
    window.segmentRewinds = 0;
    let pastStart = false;
    player.audio.addEventListener('timeupdate', () => {
      if (player.audio.currentTime > 1.35) pastStart = true;
    });
    player.audio.addEventListener('seeked', () => {
      if (pastStart && player.audio.currentTime < 1.3 && player.playing) {
        pastStart = false;
        window.segmentRewinds++;
      }
    });
    window.segmentTrace = [];
    for (const ev of ['play', 'pause', 'seeked', 'timeupdate', 'stalled', 'waiting', 'error', 'playing']) {
      player.audio.addEventListener(ev, () => window.segmentTrace.push([ev, player.audio.currentTime, player.audio.readyState]));
    }
    player.play();
    return true;
  }), 'A–B 菜单选点、边界校验和进度条标记');
  await waitFor(() => evaluate(() => window.segmentRewinds >= 3), 'A–B did not repeat', 5500).catch(async error => {
    console.error(await evaluate(({ player }) => ({ loops: window.segmentRewinds, t: player.audio.currentTime,
      paused: player.audio.paused, playing: player.playing, duration: player.audio.duration, range: player.segment,
      ready: player.audio.readyState, seeking: player.audio.seeking, rate: player.audio.playbackRate, trace: window.segmentTrace.slice(-20) })));
    throw error;
  });
  check(await evaluate(({ $, player, ui, action, $$ }) => {
    player.pause();
    if (!player.segment || player.audio.currentTime > 1.9) return false;
    player.seek(3);
    if (player.segment || !$('#seekSegment').hidden) return false;
    ui.lyricTrackId = player.currentId;
    ui.lyrics = [{ t: 2, text: '前句' }, { t: 4, text: '后句' }];
    action('segment-menu');
    $$('#menu .menu-item').find(el => el.textContent.includes('循环这一句'))?.click();
    if (player.segment?.start !== 2 || player.segment.end !== 4) return false;
    player.setSleepTimer('track');
    if (player.segment || player.sleepMode !== 'track') return false;
    player.setSegment(.5, 2);
    if (player.sleepMode) return false;
    player.setQueue(player.order, 0, false);
    return !player.segment && $('#seekSegment').hidden;
  }), '真实音频重复回跳，句子循环、区间外跳转、睡眠定时及切歌收尾');

  await send('Emulation.setDeviceMetricsOverride', { width: 940, height: 560, mobile: false, deviceScaleFactor: 1 });
  check(await evaluate(async ({ $, $$, lib, player, goto, toggleQueue, renderQueue, action, goBack, vlInfo }) => {
    const original = lib.all()[0];
    for (let i = 0; i < 2200; i++) {
      const id = 'virtual-' + i;
      lib.tracks.set(id, { ...original, id, title: '长列表' + String(i).padStart(4, '0'), hasCover: false });
    }
    const order = lib.all().map(t => t.id);
    player.replaceOrder(order, 0);
    player.addToQueue([order[0], order[0], order[1]]);
    if (player.order.length !== order.length) return false;
    toggleQueue(true);
    renderQueue();
    goto('library');
    document.documentElement.style.setProperty('--ui-scale', '1.25');
    action('density-toggle'); action('density-toggle');
    if (!vlInfo().on || vlInfo().rows > 50 || $$('#qBody .q-item').length > 50) return false;
    const view = $('#view');
    view.scrollTop = 6070;
    view.dispatchEvent(new Event('scroll'));
    const before = view.scrollTop;
    goto('liked');
    if (vlInfo().on || vlInfo().total) return false;
    goBack();
    if (Math.abs(before - view.scrollTop) > 2) return false;
    const oldHeight = vlInfo().rowH;
    const oldIndex = vlInfo().firstIndex;
    document.documentElement.style.setProperty('--ui-scale', '1.4');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const updated = vlInfo();
    if (updated.rowH <= oldHeight || Math.abs(oldIndex - updated.firstIndex) > 1) return false;
    action('locate-track');
    const row = $('#view .row.playing');
    if (!row || row.dataset.id !== player.currentId) return false;
    const bounds = view.getBoundingClientRect();
    const pos = row.getBoundingClientRect();
    const fits = selector => {
      const el = $(selector);
      return el && el.scrollWidth <= el.clientWidth + 2;
    };
    return pos.top >= bounds.top && pos.bottom <= bounds.bottom + 1 &&
      ['.track-actions', '#nowbar', '.q-head', '.side-row'].every(fits);
  }), '最小窗口放大字体、长列表虚拟滚动、返回定位、播放栏与队列按钮无溢出');
  await capture('compact-queue');
  await send('Emulation.clearDeviceMetricsOverride', {});
}
