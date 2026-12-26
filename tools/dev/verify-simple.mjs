// Runs in the same disposable, muted profile as verify-playback-extras.
export async function verifySimple({ check, evaluate, waitFor, capture, send, run }) {
  await evaluate(({ lib, player, goto, setQuery, toggleQueue }) => {
    toggleQueue(false);
    goto('library'); setQuery('');
    const songs=lib.all();
    songs.forEach((t,i)=>Object.assign(t, {title:['栀子花开','春风','夏末'][i],lyrics:'[00:00.00]起点\n[00:02.00]风穿过山谷\n[00:07.00]终点'}));
    player.clearSegment();player.setSleepTimer(0);player.setFadeMs(0);
    player.setQueue(songs.map(t=>t.id),0,true);
  });
  await waitFor(()=>run('__an.player.mediaReady && __an.player.playing'), '简洁模式测试音频');
  check(await evaluate(({ $, action, player, setQuery })=>{
    setQuery('栀子花开');
    const src = player.audio.currentSrc, order=player.order.join(), at=player.audio.currentTime;
    action('toggle-simple');
    return document.body.classList.contains('simple-split') && !$('#sidebar').offsetWidth &&
      $('#searchInput').value==='栀子花开' && $('#simpleNav').offsetWidth && player.playing &&
      player.audio.currentSrc===src && player.audio.currentTime>=at && player.order.join()===order;
  }), '切换简洁模式保留搜索和正在播放的曲序、位置与音源');
  await evaluate(({player})=>{ player.pause();player.seek(3); });
  await waitFor(()=>run("document.querySelector('#simpleLine').textContent==='风穿过山谷'"),'简洁模式当前歌词');
  check(await evaluate(({ $, action, click, view, player, lib })=>{
    const src=player.audio.currentSrc;
    click('#simpleNav [data-arg="liked"]');
    if(view()!=='liked'||$('#searchInput').value) return false;
    click('#simpleNav [data-arg="recent"]');
    if(view()!=='recent')return false;
    action('simple-playlists');
    const last=[...document.querySelectorAll('#menu .menu-item')].at(-1);
    const expected=lib.playlists.filter(p=>p.id!=='pl-liked').at(-1);
    if (!last || !expected || !last.textContent.includes(expected.name)) return false;
    last.click();
    if(view()!=='playlist')return false;
    action('simple-home');
    action('toggle-queue');
    if(!$('#main').inert||!$('#queue').offsetWidth)return false;
    $('#searchInput').focus();
    if($('#main').inert||$('#queue').offsetWidth)return false;
    $('#searchInput').blur();
    action('simple-lyric');
    if(!$('#lyrics.open')||document.body.classList.contains('simple-split'))return false;
    action('close-lyrics');
    return document.body.classList.contains('simple-split') && !player.playing &&
      Math.abs(player.audio.currentTime-3)<.08 && player.audio.currentSrc===src;
  }), '简洁模式喜欢、最近、歌单、队列、歌词往返保持暂停');
  check(await evaluate(({ $, action, player, view, lib })=>{
    const key=()=>document.dispatchEvent(new KeyboardEvent('keydown',{ctrlKey:true,shiftKey:true,key:'M',bubbles:true,cancelable:true}));
    key();
    if(lib.settings.simpleMode||view()!=='library'||$('#searchInput').value!=='栀子花开'||!$('#sidebar').offsetWidth)return false;
    action('compact-nav');
    const foot=[...document.querySelectorAll('.sidebar-foot button')].filter(b=>b.offsetWidth);
    const good=foot.length===1 && foot[0].id==='settingsBtn' && !$('.brand-mark');
    action('compact-nav');
    key();
    return good && lib.settings.simpleMode && !player.playing;
  }), '快捷键恢复原列表，收起侧栏只保留设置和文字品牌');
  await capture('simple');
  await send('Page.reload',{});
  await waitFor(()=>run('!!window.__an && !!document.querySelector(".simple-split #simpleNav") && __an.count()===3'),'重新打开简洁模式');
  check(await evaluate(({ $, lib, view, action, player })=>{
    if (!lib.settings.simpleMode || player.playing || view()!=='library') return false;
    action('simple-settings');
    const field=$('[data-set="simpleMode"]');
    if(!field||field.value!=='simple')return false;
    field.value='full';
    field.dispatchEvent(new Event('change',{bubbles:true}));
    return !lib.settings.simpleMode && !document.body.classList.contains('simple-mode') && !player.playing;
  }), '重载恢复简洁模式，从设置切回完整模式');
}
