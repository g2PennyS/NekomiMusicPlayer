// Runs in the real player with the temporary library from verify-playback-extras.
export async function verifySoundBookmarks({ check, run, evaluate, waitFor, capture, send }) {
  const ready = async () => waitFor(() => run('window.__an.player.mediaReady && !window.__an.player.audio.seeking'), '播放源没有就绪');
  const reload = async () => {
    await send('Page.reload', {});
    await waitFor(() => run('!!window.__an && __an.count() === 3 && !!document.querySelector("#view > *")'), '书签存档没有重新打开');
  };
  check(await evaluate(({ $, $$, player, goto, click, action, lib, setQuery, toggleQueue }) => {
    player.setFadeMs(0);
    player.clearQueue();
    toggleQueue(false);
    setQuery('');
    goto('desk');
    if (!$('.record-deck') || $('.desk-scale input').disabled !== true || !$('.rack-open')) return false;
    click('[data-action="desk-shelf"][data-arg="random"]');
    const first = $('.rack-open').dataset.arg;
    if (!first || player.currentId) return false;
    click('[data-action="desk-shelf"][data-arg="latest"]');
    const id = $('.turntable-scene').dataset.track;
    action('desk-pin');
    action('desk-toggle');
    return player.currentId === id && player.order.length === lib.size && lib.settings.startPage === 'desk'
      && $$('#nav [aria-current="page"]').length === 1;
  }), '唱片架浏览不抢播，启动页可选，唱片台从展示的曲目起播');
  await ready();
  await waitFor(() => run('__an.player.playing && !!document.querySelector(".spinning")'), '转盘没有响应播放');
  check(await evaluate(({ $, player, click, input, ui, goto, lib }) => {
    click('.record-deck');
    const range = $('.desk-scale input');
    if (range.disabled || Number(range.max) !== player.audio.duration) return false;
    input('.desk-scale input', '3.2');
    if ($('[data-desk-time]').textContent !== '0:03' || player.audio.currentTime >= 3) return false;
    range.dispatchEvent(new Event('change', { bubbles: true }));
    if (Math.abs(player.audio.currentTime - 3.2) > .01) return false;
    ui.lyricTrackId = player.currentId;
    ui.lyrics = [{ t: 1, text: '山间小径', end: 4.1 }, { t: 5, text: '这是下一句' }];
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true }));
    click('.desk-controls [data-action="bookmark-save"]');
    if ($('#bookmarkCount').textContent !== '1' || !$('#seekBookmarks i')) return false;
    window.cueTrack = player.currentId;
    window.cueOrder = player.order.join();
    goto('bookmarks');
    return $('.mark-copy strong').textContent === '山间小径' && lib.size === 3;
  }), '播放和暂停、唱片刻度拖动、Ctrl+D 记忆歌词、去重与进度条标记');
  await ready();
  check(await evaluate(({ $, $$, action, player, click, input }) => {
    action('bookmark-more');
    $$('#menu .menu-item').find(el => el.textContent.includes('编辑名称')).click();
    click('.cue-editor [data-type="loop"]');
    input('#cue-end', '0:03.3');
    if (!$('.cue-editor .primary').disabled) return false;
    input('#cue-end', '0:65.2');
    if (!$('.cue-editor .primary').disabled) return false;
    input('#cue-end', '0:07.1');
    click('.cue-clock [data-nudge="-.1"]');
    input('.cue-name input', '副歌 <mark>');
    if ($('.cue-editor .primary').disabled || $('#cue-start').value !== '0:03.1') return false;
    click('.cue-editor [data-listen]');
    return player.segment?.start === 3.1 && player.segment?.end === 7.1 &&
      $('.mark-copy strong').textContent === '副歌 <mark>' && !$('.mark-copy mark');
  }), '书签编辑校验、步进微调、名称转义、保存并播放循环片段');
  await ready();
  check(await evaluate(({ $, $$, action, player, click, setQuery, goto }) => {
    player.pause();
    setQuery('山间小径');
    if ($$('.sound-mark').length !== 1) return false;
    setQuery('这里没有');
    if (!$('.mark-empty') || $('.sound-mark')) return false;
    action('bookmark-reset');
    action('bookmark-more');
    $$('#menu .menu-item').find(el => el.textContent.includes('删除书签')).click();
    if ($('.sound-mark') || $('#seekBookmarks i')) return false;
    $$('.t-undo').findLast(el => el.textContent === '撤销').click();
    if (!$('.sound-mark') || !$('#seekBookmarks i')) return false;
    click('[data-action="bookmark-filter"][data-arg="point"]');
    if ($('.sound-mark')) return false;
    click('[data-action="bookmark-filter"][data-arg="loop"]');
    if ($$('.sound-mark').length !== 1) return false;
    goto('desk');
    player.clearSegment();
    player.next({ user: true });
    return player.currentId !== window.cueTrack;
  }), '歌词可在改名后检索，筛选时间点和片段，误删可撤销');
  await ready();
  check(await evaluate(({ $, $$, player, goto, action, ui }) => {
    player.pause();
    player.seek(1.3);
    window.cueSecond = player.currentId;
    ui.lyrics = []; ui.lyricTrackId = player.currentId;
    action('bookmark-save');
    goto('bookmarks');
    if ($$('.sound-mark').length !== 2) return false;
    player.setFadeMs(150);
    player.play();
    $$('.mark-hit')[1].click();
    return player.currentId === window.cueTrack && player.order.join() === window.cueOrder;
  }), '切歌重听书签保留原队列');
  await ready();
  await waitFor(() => run('__an.player.playing && __an.player.segment?.start === 3.1 && __an.player.audio.currentTime >= 3.1'), '未切到指定循环点');
  check(await evaluate(({ $, $$, player, click }) => {
    if (player.segment?.end !== 7.1 || !$('.sound-mark.selected')) return false;
    $$('.mark-hit')[0].click();
    $$('.mark-hit')[1].click();
    $$('.mark-hit')[0].click();
    player.pause();
    return player.currentId === window.cueSecond;
  }), '淡入淡出期间连续切换书签，最后一次选择生效');
  await ready();
  check(await evaluate(({ player, action, $$, click }) => {
    if (!player.audio.paused || player.segment || Math.abs(player.audio.currentTime - 1.3) > .1) return false;
    click('[data-action="bookmark-filter"][data-arg="current"]');
    if ($$('.sound-mark').length !== 1) return false;
    click('[data-action="bookmark-filter"][data-arg="all"]');
    $$('.mark-more')[1].click();
    $$('#menu .menu-item').find(el => el.textContent.includes('不循环')).click();
    return true;
  }), '加载途中暂停不会被书签自动续播，当前歌曲筛选正确');
  await ready();
  check(await evaluate(({ player, goto }) => {
    const result = player.currentId === window.cueTrack && !player.segment && player.audio.currentTime >= 3.09 && player.order.join() === window.cueOrder;
    player.setFadeMs(0);
    player.pause();
    goto('desk');
    return result;
  }), '从片段起点单次播放可绕过循环');
  await capture('turntable');
  await reload();
  check(await evaluate(({ $, $$, player, action, goto, view, lib }) => {
    if (view() !== 'desk' || !$('.record-deck') || $('.desk-pin').getAttribute('aria-pressed') !== 'true') return false;
    action('desk-pin');
    goto('bookmarks');
    const retained = $$('.sound-mark').length === 2 && $$('.mark-copy strong')[1].textContent === '副歌 <mark>';
    goto('library');
    player.setFadeMs(0);
    return retained && lib.settings.startPage === 'library';
  }), '重新启动保留书签和可选唱片台，并可恢复全部音乐启动');

  check(await evaluate(async ({ $, $$, goto, player, lib, setQuery, input, click, view }) => {
    const key = (target, key, ctrlKey = false) => target.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }));
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const tracks = lib.all();
    player.setQueue(tracks.map(t => t.id), 0, false);
    goto('folders');
    setQuery('保留当前过滤条件');
    key(document.body, 'k', true);
    if (!$('#quickFind').open || $('#qfQuery').value !== '保留当前过滤条件') return false;
    input('#qfQuery', 'no-result');
    input('#qfQuery', tracks[2].title);
    click('[data-qf-tab="song"]');
    await wait(150);
    if (!$('.qf-item') || $('.qf-item b').textContent !== tracks[2].title) return false;
    key($('#qfQuery'), 'Enter', true);
    await wait(80);
    if ($('#quickFind').open || player.currentId !== tracks[0].id || player.order[1] !== tracks[2].id) return false;
    if (view() !== 'folders' || $('#searchInput').value !== '保留当前过滤条件') return false;
    click('#quickFindBtn');
    input('#qfQuery', '找不到的词');
    input('#qfQuery', '副歌');
    key($('#qfQuery'), 'Enter');
    await wait(300);
    return !$('#quickFind').open && view() === 'folders' && $('#searchInput').value === '保留当前过滤条件'
      && player.segment?.start === 3.1 && player.segment.end === 7.1;
  }), '全局查找保留原页搜索，Ctrl+Enter 下一首，快速输入后回车可直接重听书签');
  check(await evaluate(async ({ $, $$, player, lib, goto, input, click, view, goBack, setQuery }) => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    player.pause(); player.clearSegment();
    goto('library'); setQuery('');
    const q = () => $('#qfQuery');
    click('#quickFindBtn');
    click('[data-qf-tab="playlist"]');
    input('#qfQuery', '验证队列');
    await wait(180);
    if ($$('.qf-item').length !== 1) return false;
    click('.qf-item');
    if (view() !== 'playlist' || $('#viewTitle').textContent !== '验证队列') return false;
    goBack();
    await wait(50);
    click('#quickFindBtn');
    click('[data-qf-tab="song"]');
    await wait(100);
    if ($$('.qf-item').length !== lib.size) return false;
    q().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    if (q().getAttribute('aria-activedescendant') !== 'qf-2') return false;
    q().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    if (q().getAttribute('aria-activedescendant') !== 'qf-0') return false;
    click('[data-qf-tab="album"]');
    await wait(100);
    click('.qf-item');
    const ok = view() === 'albums' && $$('#view .row').length > 0;
    goto('library');
    return ok;
  }), '全局查找支持按类别切换、键盘循环导航、进入专辑和歌单');
  const snapshot = await evaluate(({ $, action, player, lib }) => {
    action('compact-nav');
    if ($('#sidebar').clientWidth > 90 || !$('#header #backBtn')) throw Error('收起侧栏后返回按钮丢失');
    player.pause();
    player.seek(5.6);
    return { id: player.currentId, order: player.order.join(), compact: lib.settings.compactNav };
  });
  await reload();
  await ready();
  const restored = await evaluate(({ $, player, lib, action }) => {
    const result = { id: player.currentId, order: player.order.join(), t: player.audio.currentTime,
      paused: player.audio.paused, compact: lib.settings.compactNav && $('#sidebar').clientWidth < 90 };
    action('compact-nav');
    result.back = !!$('.brand #backBtn');
    return result;
  });
  check(restored.id === snapshot.id && restored.order === snapshot.order && restored.paused &&
    Math.abs(restored.t - 5.6) < .05 && snapshot.compact && restored.compact && restored.back,
    '拖动进度后立即重新加载，恢复原曲、时间、队列和侧栏，不擅自播放');
}
