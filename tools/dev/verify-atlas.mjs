// Shared by source, portable and launcher tests. The caller supplies a muted
// three-track library and a disposable Electron profile.
export async function verifyAtlas({ check, run, evaluate, waitFor, capture, send }) {
  const ready = () => waitFor(() => run('__an.player.mediaReady && !__an.player.audio.seeking'), '等待媒体就绪');
  const reload = async () => {
    await send('Page.reload',{});
    await waitFor(() => run('!!window.__an && __an.count()===3 && !!document.querySelector("#view > *")'), '星图测试重载');
  };
  const mapped = () => waitFor(() => run('document.querySelectorAll(".at-stops li").length===3'), '星图未显示三首曲目');
  await evaluate(({lib, player, goto, toggleQueue, setQuery}) => {
    toggleQueue(false); setQuery(''); goto('library');
    player.setFadeMs(0); player.setRepeat('off'); player.setShuffle(false); player.clearSegment();
    player.setSleepTimer(0);
    lib.all().forEach((t,i)=>Object.assign(t,{
      title:['潮汐 <em>','青空','海风'][i],artist:'演唱者'+i,album:'专辑'+i,genre:'jazz',
      lyrics:'[00:00.00]第一句\n[00:02.00]海岸的光\n[00:06.00]下一站'
    }));
    player.setQueue(lib.all().map(t=>t.id),0,true);
  });
  await ready();
  await evaluate(({ player }) => {
    player.pause(); player.seek(3.5);
    document.activeElement.blur();
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'g',ctrlKey:true,bubbles:true,cancelable:true}));
  });
  await mapped();
  check(await evaluate(({ $, $$, action, click, player, view })=>{
    const stops = () => $$('.at-stops li').map(e=>e.dataset.track).join();
    const first = stops(), src = player.audio.currentSrc, order = player.order.join();
    if (view()!=='atlas' || $$('.atlas-star').length!==2 || $('.atlas-core em') ||
        !$('.atlas-core strong').textContent.includes('<em>')) return false;
    click('[data-action="atlas-lens"][data-arg="artist"]');
    if ($$('.atlas-star').length!==2 || stops()!==first) return false;
    click('[data-action="atlas-lens"][data-arg="album"]');
    click('.atlas-star');
    if (stops()===first) return false;
    action('atlas-back');
    return stops()===first && player.audio.currentSrc===src && !player.playing &&
      Math.abs(player.audio.currentTime-3.5)<.08 && player.order.join()===order;
  }), 'Ctrl+G 星图三种视图、标题转义、历史回退和无干扰预览');
  check(await evaluate(({ $, $$, action, click, input, player })=>{
    input('#searchInput','海风');
    $('#searchInput').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
    if ($('.atlas-core strong')?.textContent!=='海风' || $('#searchInput').value || player.playing) return false;
    click('[data-action="atlas-mood"][data-arg="fresh"]');
    click('[data-action="atlas-minutes"][data-arg="15"]');
    const ids = () => $$('.at-stops li').map(e=>e.dataset.track);
    const before = ids();
    const edit = text => {
      click('[data-stop="1"] [data-action="atlas-edit"]');
      $$('#menu .menu-item').find(b=>b.textContent.includes(text)).click();
    };
    edit('下移');
    if (ids()[2] !== before[1]) return false;
    edit('移除');
    if (ids().length !== 2) return false;
    action('atlas-swap');
    if (ids()[1] !== before[2]) return false;
    action('atlas-undo');action('atlas-undo');action('atlas-undo');
    return before.join()===ids().join() && !player.playing;
  }), '星图搜索回车只换起点、时长偏好、移位、移除、单首替换和撤销');
  check(await evaluate(async ({ $, $$, action, click, input, lib, player })=>{
    const ids = $$('.at-stops li').map(e=>e.dataset.track);
    action('atlas-save');
    input('#ask .ask-input','星图验证歌单');
    click('#ask [data-ask="ok"]');
    await new Promise(r=>setTimeout(r,40));
    const saved = lib.getPlaylistByName('星图验证歌单');
    if (!saved?.keepOrder || saved.trackIds.join()!==ids.join()) return false;
    player.setShuffle(true);
    const active = player.currentId;
    action('atlas-next');
    return player.currentId === active && !player.playing && Math.abs(player.audio.currentTime-3.5)<.08 &&
      player.upcoming().join()===ids.filter(id=>id!==active).join();
  }), '按旅程曲序保存歌单，随机模式整段接播保留进度和暂停状态');
  await evaluate(({action})=>action('atlas-start'));
  await ready();
  check(await evaluate(({ $$, action, player })=>{
    const ids = $$('.at-stops li').map(e=>e.dataset.track);
    if (!player.shuffle || player.order.join()!==ids.join() || player.upcoming().join()!==ids.slice(1).join()) return false;
    action('next');
    return player.currentId===ids[1];
  }), '播放旅程不改随机偏好，真实下一首与预览匹配');
  await ready();
  await evaluate(({ player })=>{
    player.pause(); player.seek(3);
    document.documentElement.dataset.lyfx='karaoke';
    document.activeElement.blur();
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'i',ctrlKey:true,bubbles:true,cancelable:true}));
  });
  await waitFor(()=>run("!!document.querySelector('#lyrics.im-active .ly-line.active')"),'沉浸未显示');
  await ready();
  check(await evaluate(({ $, player })=>{
    const line=$('#lyScroll .ly-line.active');
    return $('#imTitle').textContent && line.textContent==='海岸的光' &&
      Math.abs(parseFloat(line.style.getPropertyValue('--ly-k'))-.25)<.025 &&
      !$('#imPosition').disabled && !player.playing;
  }), 'Ctrl+I 直接进入沉浸，暂停时卡拉 OK 按实际句长填色');
  check(await evaluate(({ $, input, player })=>{
    input('#imPosition','5');
    const hint=$('#imHint').textContent;
    if (!hint.includes('海岸的光') || player.audio.currentTime>3.1) return false;
    $('#imPosition').dispatchEvent(new Event('change',{bubbles:true}));
    return Math.abs(player.audio.currentTime-5)<.05 && !player.playing && $('#imHint').hidden;
  }), '频谱拖动预览歌词，松开定位且不擅自播放');
  await ready();
  check(await evaluate(({ $, action, click, player, lib })=>{
    if (Math.abs(parseFloat($('.ly-line.active').style.getPropertyValue('--ly-k'))-.75)>.025) return false;
    action('lyric-skin-menu');
    click('[data-action="im-tone"][data-arg="tide"]');
    const url=player.audio.currentSrc;
    for (const mode of ['scroll','stage','immersive']) {
      click('[data-action="lyric-layout"][data-arg="'+mode+'"]');
      if ($('#lyrics').dataset.lyLayout!==mode) return false;
    }
    action('lyric-skin-menu');
    return lib.settings.immersiveTone==='tide' && $('#lyrics').dataset.imTone==='tide' &&
      player.audio.currentSrc === url && Math.abs(player.audio.currentTime-5)<.05 && !player.playing;
  }), '同句跳转填色重算，沉浸配色及三种排版切换不重开音频');
  await capture('immersive');
  await evaluate(({ action })=>action('bookmark-card'));
  await waitFor(()=>run("!!document.querySelector('dialog.postcard[open] [data-post=save]:enabled')"),'等待明信片');
  check(await evaluate(async ({ $, click, input, player })=>{
    const field=$('#postText'), canvas=$('.post-proof canvas');
    if (field.value!=='海岸的光' || canvas.width!==1200 || canvas.height!==1500) return false;
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
    const designs=new Set();
    for (const style of ['record','film','sky']) {
      click('[data-style="'+style+'"]');
      await frame();
      designs.add(canvas.getContext('2d').getImageData(4,4,1,1).data.join());
    }
    const glyph='👩‍🎤';
    input('#postText',glyph.repeat(121));
    await frame();
    if (field.value!==glyph.repeat(120) || $('.post-line small').textContent!=='120 / 120') return false;
    click('[data-post=reset]');
    click('[data-post=close]');
    return designs.size===3 && field.value==='海岸的光' && !$('.postcard[open]') &&
      !player.playing && Math.abs(player.audio.currentTime-5)<.05 && $('.ly-line.active').textContent==='海岸的光';
  }), '明信片三种版式、组合字符计数、还原及关闭不改歌词和进度');
  await evaluate(({ player })=>{player.setRate(1.5); player.play();});
  await waitFor(()=>run('__an.player.playing && __an.player.audio.currentTime>5.1'),'倍速开始');
  check(await evaluate(({ $, player, audioGraph })=>{
    const c=$('#imLevels'), context=c.getContext('2d');
    const levels=context.getImageData(0,0,c.width,c.height).data;
    let pixels=0;
    for(let i=3;i<levels.length;i+=4) if (levels[i]>30) pixels++;
    const t=player.audio.currentTime;
    const fraction=parseFloat($('.ly-line.active').style.getPropertyValue('--ly-k'));
    player.pause();player.setRate(1);
    return audioGraph().hasAnalyser && pixels/(c.width*c.height)>.08 && t<6 && Math.abs(fraction-(t-2)/4)<.09;
  }), '真实合成音频驱动频谱，倍速填色跟随实际播放位置');
  const draft=await evaluate(({ $$, player, lib, action })=>{
    const ids=$$('.at-stops li').map(e=>e.dataset.track);
    lib.all().forEach(t=>{t.lyrics='';});
    player.setRepeat('all');
    action('im-next');
    return ids;
  });
  await ready();
  await waitFor(()=>run("!!document.querySelector('#imQueue [data-action=im-pick]')"),'空歌词没有队列');
  check(await evaluate(({ $, $$, player, action })=>{
    const items=()=>$$('#imQueue button').map(e=>e.dataset.arg).join();
    if(items()!==player.upcoming().join() || !$('#imLater').offsetWidth) return false;
    player.setSleepTimer('track');
    if(items() || !$('#imQueue').textContent.includes('暂停'))return false;
    player.setSleepTimer(0);
    player.pause();action('close-lyrics');
    return !$('#lyrics.im-active') && !$('#imArtwork img') && !$('#imQueue button');
  }), '无歌词按真实队列预告、跟随睡眠定时、关闭后释放界面资源');
  await reload();
  await evaluate(({goto})=>goto('atlas'));
  await mapped();
  const restored = await evaluate(({ $, $$, lib, player, goto })=>{
    const result = lib.settings.lyricLayout==='immersive' && lib.settings.immersiveTone==='tide' &&
      $('[data-action="atlas-minutes"][aria-pressed="true"]').dataset.arg==='15' &&
      $('[data-action="atlas-mood"][aria-pressed="true"]').dataset.arg==='fresh' &&
      !player.playing ? $$('.at-stops li').map(e=>e.dataset.track) : [];
    lib.settings.lyricLayout='stage'; goto('library');
    return result;
  });
  check(restored.join()===draft.join(), '重载恢复旅程曲序、偏好和沉浸配色，保持暂停');
}
