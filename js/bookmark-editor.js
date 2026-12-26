import { cueClock, parseCueClock } from './sound-bookmarks.js';

export function editSoundBookmark({ item, track, artist, duration, esc, commit }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'cue-editor';
  dialog.setAttribute('aria-labelledby', 'cueEditTitle');
  const hasDuration = Number.isFinite(duration) && duration > 0;
  const endpoint = item.end ?? Math.min(item.start + 10, hasDuration ? duration : Infinity);
  const clock = (key, label, seconds) => `<div class="cue-clock">
    <label for="cue-${key}">${label}</label>
    <div>
      <button type="button" data-nudge="-.1" title="提前 0.1 秒" aria-label="${label}提前 0.1 秒">−</button>
      <input id="cue-${key}" value="${cueClock(seconds)}" maxlength="22" spellcheck="false" autocomplete="off">
      <button type="button" data-nudge=".1" title="延后 0.1 秒" aria-label="${label}延后 0.1 秒">+</button>
    </div>
  </div>`;
  dialog.innerHTML = `<form>
    <h2 id="cueEditTitle">编辑声音书签</h2>
    <p class="cue-source">${esc([track?.title || item.title, artist || item.artist].filter(Boolean).join(' · '))}</p>
    <label class="cue-name">书签名称<input name="title" maxlength="120" class="ask-input"
      value="${esc(item.name)}" placeholder="${esc(item.lyric || '例如，第二段副歌')}" autocomplete="off" autofocus></label>
    <div class="cue-types" role="group" aria-label="书签类型">
      <button type="button" data-type="point">时间点</button><button type="button" data-type="loop">循环片段</button>
    </div>
    <div class="cue-clocks">${clock('start','起点',item.start)}${clock('end','终点',endpoint)}</div>
    <p class="cue-feedback" role="status"></p>
    <div class="ask-foot">
      <button type="button" class="btn" data-cancel>取消</button>
      <span class="ask-sp"></span>
      ${track ? '<button type="submit" class="btn" data-listen>保存并播放</button>' : ''}
      <button type="submit" class="btn primary">保存</button>
    </div>
  </form>`;
  const $ = selector => dialog.querySelector(selector);
  let loop = item.end != null;
  const start = $('#cue-start'), end = $('#cue-end');
  const feedback = $('.cue-feedback');
  function validate() {
    const a = parseCueClock(start.value), b = loop ? parseCueClock(end.value) : null;
    let error = '';
    if (!Number.isFinite(a) || (loop && !Number.isFinite(b))) error = '请输入秒数或分:秒，例如 1:24.5';
    else if (hasDuration && (a >= duration || b > duration + .0005)) error = '书签超出歌曲时长 ' + cueClock(duration);
    else if (loop && Math.round((b - a) * 1000) < 500) error = '终点需比起点晚至少 0.5 秒';
    feedback.classList.toggle('invalid', !!error);
    feedback.textContent = error || [
      loop ? '片段 ' + cueClock(b - a) : '从这个位置播放',
      hasDuration && '全曲 ' + cueClock(duration)
    ].filter(Boolean).join(' · ');
    for (const btn of dialog.querySelectorAll('[type=submit]')) btn.disabled = !!error;
    if (!error) return { start: a, end: b, name: $('[name=title]').value };
  }
  function showType() {
    for (const btn of dialog.querySelectorAll('[data-type]')) {
      btn.setAttribute('aria-pressed', String((btn.dataset.type === 'loop') === loop));
    }
    end.closest('.cue-clock').hidden = !loop;
    validate();
  }
  function adjust(input, delta) {
    const before = parseCueClock(input.value);
    if (!Number.isFinite(before)) return;
    input.value = cueClock(Math.min(hasDuration ? duration : Infinity, Math.max(0, before + delta)));
    validate();
  }
  dialog.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Enter' && e.target.matches('input')) {
      e.preventDefault();
      $('button.primary').click();
    }
    if ((e.target === start || e.target === end) && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      adjust(e.target, (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 1 : .1));
    }
  });
  dialog.addEventListener('click', event => {
    const el = event.target;
    if (el === dialog || el.matches('[data-cancel]')) { dialog.close(); return; }
    if (el.dataset.type) { loop = el.dataset.type === 'loop'; showType(); }
    if (el.dataset.nudge) adjust(el.parentElement.querySelector('input'), Number(el.dataset.nudge));
  });
  dialog.addEventListener('input', validate);
  dialog.addEventListener('submit', e => {
    e.preventDefault();
    const values = validate();
    if (!values) return;
    try {
      commit(values, e.submitter?.hasAttribute('data-listen'));
      dialog.close();
    } catch (error) {
      feedback.classList.add('invalid');
      feedback.textContent = error instanceof RangeError ? error.message : '保存失败，请检查本地存储空间';
    }
  });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  showType();
  dialog.showModal();
}
