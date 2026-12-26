import { LENSES, MOODS, MINUTES, relation } from './atlas-model.js';
import { mixTiming } from './listening-mix.js';
import { isUnknownAlbum, isUnknownArtist } from './unknown-art.js';

const icon = path => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round">${path}</svg>`;
export const atlasIcon = icon('<ellipse cx="12" cy="12" rx="11" ry="5" transform="rotate(-33 12 12)"/><circle cx="12" cy="12" r="6.5"/><path d="M5 3v4M3 5h4m11 13v3m-1.5-1.5h3"/>');
const back = icon('<path d="m15 6-6 6 6 6"/>');
const forward = icon('<path d="m9 6 6 6-6 6"/>');
const locate = icon('<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/>');
const dice = icon('<rect x="3.5" y="3.5" width="17" height="17" rx="4" transform="rotate(12 12 12)"/><path d="M9.2 7.7h.3M12 12h.3m2.6 4.3h.3" stroke-width="2.9"/>');
const next = icon('<path d="M3 5h16M3 11h9M3 17h7M18 12v9m-4.5-4.5h9"/>');
const save = icon('<path d="M4 5a2 2 0 0 1 2-2h10l5 5v11a2 2 0 0 1-2 2H5a1 1 0 0 1-1-1zM8 3v6h8V3M8 21v-7h9v7"/>');
const undo = icon('<path d="m8 5-5 5 5 5M4 10h10a6 6 0 0 1 0 12h-2"/>');
const route = icon('<circle cx="5" cy="18" r="2.5"/><circle cx="19" cy="6" r="2.5"/><path d="M7.5 18H17a3 3 0 0 0 0-6H7a3 3 0 0 1 0-6h9.5"/>');
const slots = [[26,17],[74,17],[85,50],[74,83],[26,83],[15,50]];
const layout = [[], [2], [5,2], [0,2,4], [0,1,3,4], [0,1,2,4,5], [0,1,2,3,4,5]];

function links(positions) {
  const rings = [21,33,44,58].map((r, i) =>
    `<ellipse cx="50" cy="50" rx="${r*1.13}" ry="${r*.94}" class="ring-${i}" vector-effect="non-scaling-stroke"/>`).join('');
  const paths = positions.map(([x,y], i) => {
    const d = `M50 50Q${(x+50)/2+(y-50)*.26} ${(y+50)/2-(x-50)*.24} ${x} ${y}`;
    return `<path data-beam="${i}" d="${d}" vector-effect="non-scaling-stroke"/>`;
  }).join('');
  return `<svg aria-hidden="true" class="atlas-beams" viewBox="0 0 100 100" preserveAspectRatio="none">${rings}${paths}</svg>`;
}

export function createAtlasView(lib, { I, esc, trackSleeve, fmtTime }) {
  const name = t => t.title || t.fileName || '未命名歌曲';
  const button = (action, svg, label, disabled = false, arg = '') =>
    `<button type="button" class="at-icon" data-action="atlas-${action}" data-arg="${esc(arg)}" title="${esc(label)}" aria-label="${esc(label)}"${disabled ? ' disabled' : ''}>${svg}</button>`;
  const tabs = (options, value, action, label) =>
    `<div class="at-${action}" role="group" aria-label="${label}">${Object.entries(options).map(([key,text]) =>
      `<button type="button" data-action="atlas-${action}" data-arg="${key}" aria-pressed="${String(value) === key}">${text}</button>`).join('')}</div>`;

  function scene({ ids, lens, neighbors }, canBack, canForward) {
    const t = lib.get(ids[0]);
    const positions = layout[neighbors.length].map(i => slots[i]);
    const nodes = neighbors.map(({id,reason}, i) => {
      const [x,y] = positions[i], item = lib.get(id);
      const title = lens === 'album' ? lib.displayAlbum(item) : lens === 'artist' ? lib.displayArtist(item) : name(item);
      const detail = `${title} · ${lib.displayArtist(item)} · ${reason}，从「${name(item)}」出发`;
      return `<button type="button" class="atlas-star" data-idx="${i}" data-action="atlas-visit" data-arg="${esc(id)}"
          style="--at-x:${x}%;--at-y:${y}%" title="${esc(detail)}" aria-label="${esc(detail)}">
        <span class="at-planet" data-form="${lens}">${trackSleeve(item)}</span>
        <b>${esc(title)}</b><small>${esc(reason)}</small>
      </button>`;
    }).join('');
    const author = lib.displayArtist(t), album = lib.displayAlbum(t);
    const meta = (value, kind, unknown) => unknown(value) ? `<span>${esc(value)}</span>` :
      `<button data-action="atlas-${kind}" title="查看${kind === 'album' ? '专辑' : '艺人'} · ${esc(value)}">${esc(value)}</button>`;
    return `<section class="atlas-map" aria-label="音乐星图">
      <div class="at-tools">
        ${tabs(LENSES,lens,'lens','按类型探索')}
        <button class="at-to-route" data-action="atlas-jump">旅程 ${forward}</button>
        <div class="at-compass">
          ${button('back',back,'上一个起点',!canBack)}${button('forward',forward,'下一个起点',!canForward)}
          <i></i>${button('locate',locate,'以正在播放的歌为起点')}${button('dice',dice,'随机找一个起点',lib.size < 2)}
        </div>
      </div>
      <div class="atlas-plane">
        ${links(positions)}
        <div class="atlas-core">
          <button type="button" class="at-sun" data-action="atlas-play" data-arg="${esc(t.id)}" aria-label="播放起点曲目">
            <span class="at-ticks"></span><span class="at-dial"></span>
            ${trackSleeve(t)}<span class="at-glyph">${I.play}</span>
          </button>
          <strong title="${esc(name(t))}">${esc(name(t))}</strong><small>${esc(author)}</small>
        </div>
        ${nodes || `<div class="at-quiet">${lib.size === 1 ? '添加更多音乐，探索歌曲之间的联系' : '没有其他已标注的' + LENSES[lens] + '，试试切换分类'}</div>`}
      </div>
      <div class="at-focus">
        <div class="at-credits">
          <span class="at-caption">${atlasIcon} 旅程起点</span>
          <strong title="${esc(name(t))}">${esc(name(t))}</strong>
          <div>${meta(author,'artist',isUnknownArtist)}<i>·</i>${meta(album,'album',isUnknownAlbum)}</div>
        </div>
        ${button('search',I.window,'搜索曲库，选择起点（Ctrl+F）')}
        ${button('more',I.more,'更多歌曲操作',false,t.id)}
        <button class="at-main-play" data-action="atlas-play" data-arg="${esc(t.id)}" title="播放起点曲目" aria-label="播放起点曲目">${I.play}</button>
      </div>
    </section>`;
  }

  function itinerary({ ids, mood, minutes }, index, canUndo) {
    const tracks = ids.map(id => lib.get(id));
    const { total, estimated } = mixTiming(tracks);
    const duration = (estimated ? '约 ' : '') + fmtTime(total);
    const subtitle = total > minutes*60 ? '起点已超过目标时长' : tracks.length === 1 && lib.size > 1 ? '余下时长放不进其他歌曲' : '';
    const rows = tracks.map((t,i) => {
      const reason = i ? relation(index.get(ids[i-1]),index.get(t.id),lib) : '起点';
      return `<li data-stop="${i}" data-track="${esc(t.id)}">
        <button class="at-track" data-action="atlas-play" data-arg="${esc(t.id)}" title="播放 · ${esc(name(t))} · ${esc(lib.displayArtist(t))}">
          <span class="at-index">${String(i+1).padStart(2,'0')}</span>
          ${trackSleeve(t)}
          <span class="at-meta"><b>${esc(name(t))}</b><small>${esc(lib.displayArtist(t))} <i>·</i> ${esc(reason)}</small></span>
          <time>${fmtTime(t.duration)}</time>
        </button>
        ${i ? button('swap', I.refresh, '只换这首 · '+name(t),false,i) : ''}
        ${button('edit',I.more,'调整曲序或移除 · '+name(t),false,i)}
      </li>`;
    }).join('');
    return `<section class="atlas-route" aria-label="听歌旅程">
      <div class="at-top">
        <h2>${route} 听歌旅程</h2>
        <button class="at-to-map" data-action="atlas-top" title="回到星图" aria-label="回到星图">${atlasIcon}</button>
        ${button('undo',undo,'撤销上次修改',!canUndo)}
        ${button('reroll',I.refresh,'保留起点，重新选歌',lib.size < 2)}
        ${button('save',save,'按顺序存为歌单')}
      </div>
      ${tabs(MOODS,mood,'mood','熟悉度偏好')}
      ${tabs(Object.fromEntries(MINUTES.map(n=>[n,n+' 分'])),minutes,'minutes','目标时长')}
      <div class="at-total" aria-live="polite"><span>${tracks.length} 首 · ${duration}</span><span title="按原速估算，无时长的歌曲按 3 分 30 秒计算">${subtitle || (estimated ? '含估计时长' : '按原速计算')}</span></div>
      <ol class="at-stops" tabindex="0" aria-label="旅程曲序">${rows}</ol>
      <div class="at-launch">
        <button type="button" data-action="atlas-start" title="按预览顺序替换队列并播放">${I.play} 播放旅程</button>
        <button type="button" data-action="atlas-next" title="将旅程按顺序排在当前歌曲之后，保留其他歌曲">${next} 接着播</button>
      </div>
    </section>`;
  }

  function results(tracks, limit) {
    return `<section class="atlas-results">
      <div class="at-top"><h2>为星图选择起点</h2><button data-action="atlas-cancel">返回星图 ${forward}</button></div>
      ${tracks.length ? tracks.slice(0, limit).map(t => `<button class="at-track" data-action="atlas-pick" data-arg="${esc(t.id)}">
        ${trackSleeve(t)}<span class="at-meta"><b>${esc(name(t))}</b><small>${esc(lib.displayArtist(t))} · ${esc(lib.displayAlbum(t))}</small></span>
        <time>${fmtTime(t.duration)}</time>${atlasIcon}
      </button>`).join('') : '<p>没有匹配的歌曲，试试歌名、艺人或标签。</p>'}
      ${tracks.length > limit ? `<button class="btn" data-action="atlas-more-results">显示更多 · 还剩 ${tracks.length - limit} 首</button>` : ''}
    </section>`;
  }
  return { scene, itinerary, results };
}
