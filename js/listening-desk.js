// Markup only. User strings and file-derived data always pass through esc().
const icon = paths => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${paths}</svg>`;
export const bookmarkIcon = icon('<path d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-4-7 4zM9 10h6m-3-3v6"/>');
const loop = icon('<path d="M5 9V8a3 3 0 013-3h11l-3-3m3 3-3 3M19 15v1a3 3 0 01-3 3H5l3 3m-3-3 3-3"/>');
const left = icon('<path d="m14.5 6-6 6 6 6"/>');
const right = icon('<path d="m9.5 6 6 6-6 6"/>');
const forward = icon('<path d="m6 5 10 7-10 7z" fill="currentColor"/><path d="M19 5v14"/>');
const disc = icon('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12a6 6 0 0 1 6-6m6 6a6 6 0 0 1-6 6"/>');
const pin = icon('<path d="m15.5 3 5.5 5.5-2.5.5-5 6 .5 3L6 10l3 .5 6-5zM4 20l6-6"/>');
const headphones = icon('<path d="M3 16v-4a9 9 0 0118 0v4"/><rect x="3" y="12" width="5" height="8" rx="2"/><rect x="16" y="12" width="5" height="8" rx="2"/>');
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' });
export const SHELVES = { latest: '最近入库', favorite: '常听专辑', random: '随机翻看' };

// Keep the ink and background lightness fixed. Only tint the reflected light
// using a small sample of the existing, already decoded local sleeve.
export function recordTint(image) {
  if (!image?.naturalWidth) return '';
  const sample = document.createElement('canvas');
  sample.width = sample.height = 12;
  const context = sample.getContext('2d', { willReadFrequently: true });
  if (!context) return '';
  let pixels;
  try {
    context.drawImage(image, 0, 0, 12, 12);
    pixels = context.getImageData(0, 0, 12, 12).data;
  } catch { return ''; }
  let red = 0, green = 0, blue = 0, sum = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i], g = pixels[i+1], b = pixels[i+2];
    const spread = Math.max(r,g,b) - Math.min(r,g,b);
    if (spread < 20 || pixels[i+3] < 190) continue;
    const weight = spread * spread;
    red += r * weight; green += g * weight; blue += b * weight;
    sum += weight;
  }
  return sum ? `rgb(${Math.round(red/sum)} ${Math.round(green/sum)} ${Math.round(blue/sum)})` : '';
}

// Stable ties preserve the library's existing album order. Sampling is done
// separately so a pause or a new bookmark never reshuffles the visible shelf.
export function shelfAlbums(lib, mode, previous, random = Math.random) {
  const albums = lib.albums();
  const length = Math.min(18, albums.length);
  if (mode === 'random') {
    const byKey = new Map(albums.map(a => [a.key, a]));
    const kept = (previous || []).map(key => byKey.get(key)).filter(Boolean);
    if (kept.length === length) return kept;
    const pool = albums.slice();
    for (let i = 0; i < length; i++) {
      const j = i + Math.floor(random() * (pool.length - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, length);
  }
  const ranks = [];
  for (const album of albums) {
    let score = 0;
    for (const t of album.tracks) {
      score = mode === 'favorite' ? score + lib.playCount(t.id) : Math.max(score, t.addedAt || 0);
    }
    if (mode !== 'favorite' || score) ranks.push({ album, score });
  }
  return ranks.sort((a,b) => b.score - a.score).slice(0, length).map(row => row.album);
}

export function createDeskRenderer({ esc, fmtTime, segmentLabel, I, trackSleeve, colorOf, avatarText, artOf, lib }) {
  const trackTitle = track => track?.title || '未命名歌曲';
  const markName = mark => mark.name || mark.lyric || (mark.end != null ? '循环片段' : '记下这一刻');
  const markTime = mark => segmentLabel(mark.start) + (mark.end == null ? '' : ' – ' + segmentLabel(mark.end));
  const markFilters = [['all', '全部'], ['point', '时间点'], ['loop', '片段'], ['current', '当前歌曲']];

  function renderBookmark({ item, track }, compact) {
    const name = markName(item);
    const desc = [track?.title || item.title, track ? lib.displayArtist(track) : item.artist].filter(Boolean).join(' · ');
    const time = markTime(item);
    const action = item.end == null ? '从这里播放' : '循环播放';
    const id = esc(item.id);
    const duration = track?.duration;
    const progress = duration ? Math.min(100, 100 * item.start / duration) : 0;
    const span = duration && item.end ? Math.min(100 - progress, 100 * (item.end - item.start) / duration) : 0;
    return `<div class="sound-mark${track ? '' : ' unavailable'}" data-mark-id="${id}">
      <button class="mark-hit" data-action="bookmark-play" data-arg="${id}" ${track ? '' : 'disabled'}
          title="${track ? action : '曲库中找不到这首歌'} · ${esc(name)}" aria-label="${action} ${esc(name)}，${esc(desc)}，${time}">
        <span class="mark-sleeve">${track ? trackSleeve(track) : I.note}
          <span class="mark-play">${I.play}</span>
        </span>
        <span class="mark-copy">
          <strong title="${esc(name)}">${esc(name)}</strong>
          <span title="${esc(desc)}">${track ? '' : '歌曲不在曲库 · '}${esc(desc)}</span>
        </span>
        <span class="mark-time">${item.end != null ? loop : I.clock}<span>${time}</span></span>
        ${!compact && duration > 0 ? `<span class="mark-ruler" aria-hidden="true"><i style="left:${progress}%;width:${span}%"></i></span>` : ''}
        ${!compact && item.created ? `<span class="mark-date">${shortDate.format(item.created)}</span>` : ''}
      </button>
      <button class="icon-btn mark-more" data-action="bookmark-more" data-arg="${id}" title="书签操作" aria-label="操作书签 ${esc(name)}">${I.more}</button>
    </div>`;
  }

  function renderBookmarks(rows, { filter, query, total, limit, newest, canSave }) {
    const empty = total === 0;
    const actions = `<div class="mark-tools">
      <div class="desk-tabs" role="group" aria-label="筛选书签">${markFilters.map(([key, title]) =>
        `<button data-action="bookmark-filter" data-arg="${key}" aria-pressed="${filter === key}">${title}</button>`).join('')}</div>
      <button class="desk-text-btn mark-sort" data-action="bookmark-sort" title="切换排序">
        ${newest ? '最新保存' : '曲名与时间'}${icon('<path d="M4 6h9M4 11h6M4 16h3M17 5v14m-4-4 4 4 4-4"/>')}
      </button>
      <button class="btn primary mark-create" data-action="bookmark-save" title="保存当前时间点或 A–B 片段（Ctrl+D）" ${canSave ? '' : 'disabled'}>${bookmarkIcon}<span>记下此刻</span></button>
    </div>`;
    const nothing = `<div class="empty mark-empty">
      <div class="mark-paper" aria-hidden="true"><i></i><b>${bookmarkIcon}</b></div>
      <h3>${empty ? '把喜欢的一句留下来' : query ? '找不到匹配的书签' : '这里还没有书签'}</h3>
      <p>${empty ? '播放时按 <kbd>Ctrl</kbd> + <kbd>D</kbd> 记下时间点，或保存正在循环的 A–B 片段。<br>在歌词页右击一句歌词，也可以直接收藏。'
          : filter === 'current' && !query ? '播放一首歌后，按 Ctrl+D 收藏喜欢的位置。' : '试试其他关键词或查看全部书签。'}</p>
      <div class="e-actions">${empty ? '<button class="btn" data-action="goto" data-arg="library">浏览全部音乐</button>'
          : '<button class="btn" data-action="bookmark-reset">查看全部书签</button>'}</div>
    </div>`;
    return `<section class="bookmark-page">${actions}
      ${!rows.length ? nothing : `<div class="mark-list">${rows.slice(0, limit).map(row => renderBookmark(row, false)).join('')}</div>
        ${rows.length > limit ? `<button class="btn mark-load" data-action="bookmark-load">再显示 ${Math.min(80, rows.length - limit)} 条</button>` : ''}`}
    </section>`;
  }

  function renderAlbum(album) {
    const url = artOf(album.cover);
    const key = esc(album.key);
    const title = esc(album.name);
    return `<article class="rack-album" data-album-art="${key}">
      <button class="rack-open" data-action="goto-album" data-arg="${key}" title="${title} · ${esc(album.artist)}">
        <span class="rack-art" style="--rack-tint:${colorOf(album.name)}">
          ${url ? `<img src="${esc(url)}" alt="" loading="lazy" data-cover="${esc(album.cover)}">` :
              `<span class="rack-print" data-cover-need="${esc(album.cover)}">${esc(avatarText(album.name))}</span>`}
        </span>
        <b>${title}</b><span>${esc(album.artist)}</span>
      </button>
      <button class="rack-spin" data-action="desk-album" data-arg="${key}" aria-label="播放专辑 ${title}" title="播放这张专辑">${I.play}</button>
    </article>`;
  }

  function renderHero(track, pinned) {
    const title = esc(trackTitle(track));
    const artist = esc(lib.displayArtist(track));
    const album = esc(lib.displayAlbum(track));
    return `<div class="turntable-scene" data-track="${esc(track.id)}">
      <div class="desk-copy">
        <div class="desk-caption">
          <i aria-hidden="true"></i><span data-desk-status></span>
          <span class="desk-counter"></span>
        </div>
        <h2 title="${title}">${title}</h2>
        <div class="desk-credit">
          <span title="${artist}">${artist}</span><i></i>
          <button data-action="goto-album" data-arg="${esc(lib.albumKeyOf(track))}" title="查看专辑 ${album}">${album}</button>
        </div>
        <div class="desk-controls">
          <button class="desk-listen" data-action="desk-toggle">${I.play}<span>播放</span></button>
          <button data-action="desk-next" title="下一首" aria-label="下一首">${forward}</button>
          <button data-action="bookmark-save" title="记下此刻（Ctrl+D）" aria-label="记下此刻">${bookmarkIcon}</button>
          <button data-action="desk-lyrics" title="打开歌词" aria-label="打开歌词">${icon('<path d="M4 6h16M4 12h13M4 18h8"/>')}</button>
        </div>
        <div class="desk-readout"><span data-desk-time>0:00</span>
          <label class="desk-scale"><input type="range" min="0" max="1" value="0" step="0.1" aria-label="唱片播放进度" disabled></label>
          <span data-desk-duration>${fmtTime(track.duration)}</span>
        </div>
      </div>
      <button class="record-deck" data-action="desk-toggle" title="播放或暂停" aria-label="播放或暂停 ${title}">
        <span class="deck-body" aria-hidden="true">
          <span class="deck-platter"><i class="deck-grooves"></i>
            <span class="deck-label">${trackSleeve(track)}</span>
          </span>
          <span class="arm-base"></span>
          <span class="tonearm"><i></i><b></b></span>
          <span class="deck-knob"></span><span class="deck-led"></span>
          <span class="deck-brand">AN<span> / </span>33</span>
        </span>
      </button>
      <button class="desk-pin" data-action="desk-pin" aria-pressed="${pinned}" title="${pinned ? '恢复从全部音乐启动' : '启动时打开唱片台'}" aria-label="启动时打开唱片台">${pin}</button>
    </div>`;
  }

  function renderRecent(recent) {
    return recent.length ? recent.map(t => `<button class="desk-recent" data-action="desk-recent" data-arg="${esc(t.id)}">
      ${trackSleeve(t)}<span><b>${esc(trackTitle(t))}</b><span>${esc(lib.displayArtist(t))}</span></span><small>${fmtTime(t.duration)}</small>${I.play}</button>`).join('') :
      `<button class="desk-blank" data-action="goto" data-arg="mix">${headphones}<span><b>从一盘磁带开始</b>去随心听选一组音乐。</span>${right}</button>`;
  }

  function renderDesk(track, albums, mode, recent, marks) {
    const more = (key, label) => `<button class="desk-text-btn" data-action="goto" data-arg="${key}">${label}${right}</button>`;
    return `<section class="listening-desk">
      ${renderHero(track, lib.settings.startPage === 'desk')}
      <div class="rack-head">
        <h3>唱片架</h3>
        <div class="desk-tabs" role="group" aria-label="选择唱片">
          ${Object.entries(SHELVES).map(([key, label]) => `<button data-action="desk-shelf" data-arg="${key}" aria-pressed="${key === mode}">${label}${key === 'random' && key === mode ? I.refresh : ''}</button>`).join('')}
        </div>
        <span class="rack-pager"><button data-action="desk-page" data-arg="-1" title="上一排" aria-label="上一排">${left}</button><button data-action="desk-page" data-arg="1" title="下一排" aria-label="下一排">${right}</button></span>
        ${more('albums', '全部专辑')}
      </div>
      ${albums.length ? `<div class="rack-roll">${albums.map(renderAlbum).join('')}</div>` :
        `<div class="rack-blank">${disc} 播放音乐后，常听的专辑会出现在这里。</div>`}
      <div class="desk-columns">
        <section>
          <div class="desk-subhead"><h3>声音书签</h3>${more('bookmarks', '查看全部')}</div>
          ${marks.length ? marks.map(row => renderBookmark(row, true)).join('') :
            `<button class="desk-blank" data-action="goto" data-arg="bookmarks">${bookmarkIcon}<span><b>记下喜欢的一刻</b>播放时按 Ctrl+D，随时回来重听。</span>${right}</button>`}
        </section>
        <section>
          <div class="desk-subhead"><h3>最近播放</h3>${more('recent', '查看全部')}</div>
          <div class="recent-roll">${renderRecent(recent)}</div>
        </section>
      </div>
    </section>`;
  }
  return { renderBookmarks, renderDesk, renderHero, renderRecent, markName, markTime };
}
