// A listening session is a snapshot. Listening to a track or liking it must not
// silently change the rest of the tape, or the meaning of a clicked row.
export const MIX_LENGTHS = [15, 30, 45, 60];
export const MIX_MODES = [
  { id: 'roam', title: '自由漫游', hint: '从整个曲库挑选，尽量错开同一位艺人。' },
  { id: 'new', title: '初次见面', hint: '只挑还没有播放记录的歌。' },
  { id: 'return', title: '久别重逢', hint: '重听上次播放已超过 30 天的歌。' },
  { id: 'liked', title: '收藏精选', hint: '只从「我喜欢的」里选歌。' }
];

function shuffle(items, random) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}

// Favor a variety of artists before their second track. A new batch draws on
// the previous batch only when there aren't enough other songs.
function spread(items, random) {
  shuffle(items, random);
  const seen = new Set(), first = [], rest = [];
  for (const t of items) {
    const key = t.artist || t.albumArtist || t.id;
    (seen.has(key) ? rest : first).push(t);
    seen.add(key);
  }
  return first.concat(rest);
}

const seconds = t => Number.isFinite(t.duration) && t.duration > 0 ? Math.ceil(t.duration) : 210;

// One-dimensional subset sum in seconds. Round UP so known tracks fit the
// chosen duration. Bound the search even for enormous folders of tiny clips.
function fitTracks(tracks, budget) {
  const via = new Int32Array(budget + 1).fill(-1);
  via[0] = -2;
  let best = 0, shortest = tracks[0];
  for (let i = 0; i < tracks.length; i++) {
    const n = seconds(tracks[i]);
    if (n < seconds(shortest)) shortest = tracks[i];
    if (n > budget) continue;
    for (let s = Math.min(budget, best + n); s >= n; s--) {
      if (via[s] === -1 && via[s - n] !== -1) {
        via[s] = i;
        if (s > best) best = s;
      }
    }
    if (budget - best <= 12 || i >= 191) break;
  }
  if (!best) return shortest ? [shortest] : [];
  const result = [];
  while (best > 0) {
    const t = tracks[via[best]];
    result.push(t);
    best -= seconds(t);
  }
  return result.reverse();
}

export function mixTiming(tracks) {
  const estimated = tracks.some(t => !(t.duration > 0 && Number.isFinite(t.duration)));
  const total = tracks.reduce((sum, t) => sum + (Number.isFinite(t.duration) && t.duration > 0 ? t.duration : seconds(t)), 0);
  return { total, estimated };
}

export function buildListeningMix(lib, {
  mode = 'roam', minutes = 30, previous = [], random = Math.random, now = Date.now()
} = {}) {
  const budget = (MIX_LENGTHS.includes(minutes) ? minutes : 30) * 60;
  const liked = mode === 'liked' ? new Set(lib.getPlaylistByName('我喜欢的')?.trackIds) : null;
  const played = new Set(previous);
  const fresh = [], repeat = [];
  for (const track of lib.tracks.values()) {
    if (liked && !liked.has(track.id)) continue;
    if (mode === 'new' && (lib.lastPlayedAt(track.id) || lib.playCount(track.id))) continue;
    if (mode === 'return') {
      const last = lib.lastPlayedAt(track.id);
      if (!last || last >= now - 30 * 86400000) continue;
    }
    (played.has(track.id) ? repeat : fresh).push(track);
  }
  const pool = spread(fresh, random).concat(spread(repeat, random));
  const selected = fitTracks(pool, budget);
  if (selected.length > 1 && selected[0].id === previous[0]) selected.push(selected.shift());
  for (let i = 1; i < selected.length; i++) {
    const last = selected[i - 1].artist;
    if (!last || last !== selected[i].artist) continue;
    const j = selected.findIndex((t, k) => k > i && t.artist !== last);
    if (j > 0) [selected[i], selected[j]] = [selected[j], selected[i]];
  }
  return selected;
}
