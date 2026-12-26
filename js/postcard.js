import { paintPostcard } from './postcard-art.js';
import { canvasArtwork } from './album-artwork.js';
import { recordTint } from './listening-desk.js';
import { lyricGlyphs } from './lyric-timing.js';

async function loadImage(src) {
  if (!src) return null;
  const img = new Image();
  img.src = src;
  try { await img.decode(); return img; } catch { return null; }
}

export function openPostcard(snapshot) {
  if (document.querySelector('dialog[open]')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'postcard';
  dialog.setAttribute('aria-labelledby','postTitle');
  dialog.innerHTML = `<div class="post-shell">
    <div class="post-proof"><canvas width="1200" height="1500" aria-label="明信片预览"></canvas></div>
    <div class="post-tools">
      <div class="post-header"><h2 id="postTitle">歌词明信片</h2>
        <button data-post="close" aria-label="关闭" title="关闭（Esc）">×</button></div>
      <p class="post-song"></p>
      <div class="post-options" role="group" aria-label="明信片版式">
        <button data-style="record" aria-pressed="true">唱片</button>
        <button data-style="sky" aria-pressed="false">星轨</button>
        <button data-style="film" aria-pressed="false">胶片</button>
      </div>
      <label for="postText">卡片文字</label>
      <textarea id="postText" rows="4" placeholder="为这一刻写点什么…" spellcheck="false"></textarea>
      <div class="post-line"><button data-post="reset">还原原文</button><small></small></div>
      <label class="post-art"><input type="checkbox" disabled> 使用专辑封面</label>
      <p class="post-note" role="status">正在读取本地封面…</p>
      <div class="post-actions"><span>1200 × 1500</span><button class="btn primary" data-post="save" disabled>保存 PNG</button></div>
    </div>
  </div>`;
  const $ = sel => dialog.querySelector(sel);
  const canvas = $('canvas'), field = $('textarea'), useArt = $('.post-art input');
  const save = $('[data-post="save"]'), status = $('.post-note');
  const original = snapshot.text || snapshot.title;
  const song = [snapshot.title,snapshot.artist].filter(Boolean).join(' · ');
  $('.post-song').textContent = $('.post-song').title = song;
  const limit = 120;
  const trimText = () => {
    const glyphs = lyricGlyphs(field.value.slice(0, 4096));
    if (glyphs.length > limit || field.value.length > 4096) {
      const caret = field.selectionStart;
      field.value = glyphs.slice(0, limit).join('');
      field.setSelectionRange(caret, caret);
    }
  };
  const reset = () => { field.value = original; trimText(); };
  reset();
  field.addEventListener('input', e => { if (!e.isComposing) trimText(); });
  field.addEventListener('compositionend', trimText);
  let style = 'record', image, sky, color, frame = 0, saving = false;
  const render = () => {
    frame = 0;
    const result = paintPostcard(canvas, { ...snapshot, text:field.value, style, sky,
      image:useArt.checked ? image : null, tint:useArt.checked ? color : '' });
    $('.post-line small').textContent = lyricGlyphs(field.value).length + ' / ' + limit;
    status.textContent = result.clipped ? '文字较多，超出 5 行的部分以省略号显示。'
      : image ? '仅修改这张卡片，歌词和书签保持原样。' : '没有可用的封面，已改用插画。';
  };
  const update = () => { if (!frame) frame = requestAnimationFrame(render); };
  dialog.addEventListener('input', update);
  dialog.addEventListener('keydown', e => e.stopPropagation());
  dialog.addEventListener('cancel', e => { if (saving) e.preventDefault(); });
  dialog.addEventListener('close', () => { cancelAnimationFrame(frame); dialog.remove(); }, {once:true});
  dialog.addEventListener('click', async e => {
    e.stopPropagation();
    if (saving) return;
    if (e.target === dialog || e.target.closest('[data-post="close"]')) return dialog.close();
    const tab = e.target.closest('[data-style]');
    if (tab) {
      style = tab.dataset.style;
      for (const item of dialog.querySelectorAll('[data-style]')) item.setAttribute('aria-pressed',String(tab === item));
      update();
    }
    if (e.target.closest('[data-post="reset"]')) { reset(); update(); }
    if (!e.target.closest('[data-post="save"]')) return;
    saving = save.disabled = true;
    try {
      cancelAnimationFrame(frame);
      render();
      const blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
      const result = await window.anp.savePostcard(snapshot.title,new Uint8Array(await blob.arrayBuffer()));
      if (result.ok) {
        dialog.close();
        snapshot.toast('歌词明信片已保存','ok',2400);
      } else if (result.error) status.textContent = result.error;
    } catch { status.textContent = '保存失败，请重试或取消使用封面。'; }
    finally { saving = save.disabled = false; }
  });
  document.body.append(dialog);
  dialog.showModal();
  Promise.all([
    Promise.resolve().then(snapshot.cover).then(canvasArtwork).then(loadImage).catch(()=>null),
    loadImage('assets/atlas-sky.jpg')
  ]).then(images => {
    if (!dialog.open) return;
    [image,sky] = images;
    useArt.checked = !!image;
    useArt.disabled = !image;
    color = recordTint(image);
    render();
    save.disabled = false;
  });
}
