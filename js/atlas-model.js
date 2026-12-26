// Local-only music relationships. A node is always grounded in an existing
// track. No pairwise graph is built or persisted for a large library.
import { splitArtists } from './library.js';
import { catalogueTags } from './music-memory.js';
import { LANGUAGE_TAGS } from './music-tags.js';
import { isUnknownAlbum, isUnknownArtist } from './unknown-art.js';

export const LENSES = { song: '歌曲', album: '专辑', artist: '艺人' };
export const MOODS = { balance: '交错', known: '偏熟悉', fresh: '多探索' };
export const MINUTES = [15, 30, 45, 60];
export const ROUTE_LIMIT = 40;
const validDuration = n => Number.isFinite(n) && n > 0;
const keyOf = value => String(value || '').trim().toLowerCase();

export async function indexAtlas(lib, {
  cancelled = () => false, yieldFrame = () => new Promise(resolve => setTimeout(resolve, 0))
} = {}) {
  const readTags = catalogueTags(), byId = new Map();
  let started = performance.now();
  for (const track of lib.tracks.values()) {
    const artist = lib.displayArtist(track);
    const artists = splitArtists(artist).filter(n => !isUnknownArtist(n)).map(keyOf);
    const album = isUnknownAlbum(track.album) ? '' : lib.albumKeyOf(track);
    const year = Number.parseInt(track.year, 10);
    const tags = readTags(track);
    byId.set(track.id, {
      id: track.id, artist, artists, album, tags,
      year: year >= 1000 && year < 3000 ? year : 0,
      cost: validDuration(track.duration) ? Math.ceil(track.duration) : 210
    });
    if (byId.size % 128 === 0 && performance.now() - started >= 9) {
      await yieldFrame();
      if (cancelled()) return null;
      started = performance.now();
    }
  }
  return cancelled() ? null : byId;
}

function common(a, b) {
  for (const item of a) if (b.includes(item)) return item;
  return '';
}

// Weaker evidence can enrich a match, but a familiar language alone never
// outranks a shared artist. Unknown fields do not count as matches.
function affinity(a, b) {
  let score = 0;
  if (a.album && a.album === b.album) score += 12;
  if (common(a.artists, b.artists)) score += 9;
  for (const tag of a.tags) {
    if (b.tags.includes(tag)) score += LANGUAGE_TAGS.has(tag) ? 2 : 6;
  }
  if (a.year && b.year && Math.abs(a.year - b.year) <= 3) score += 2;
  return score;
}

export function relation(a, b, lib) {
  if (a.album && a.album === b.album) return '同一专辑';
  if (common(a.artists, b.artists)) return '同一艺人';
  let language = '';
  for (const tag of a.tags) {
    if (!b.tags.includes(tag)) continue;
    if (LANGUAGE_TAGS.has(tag)) language = tag;
    else return tag;
  }
  if (language) return language;
  if (a.year && b.year && Math.abs(a.year - b.year) <= 3) return b.year + ' 年';
  if (!lib.playCount(b.id) && !lib.lastPlayedAt(b.id)) return '未听过';
  return '曲库漫游';
}

function groupKey(row, lens) {
  if (lens === 'album') return row.album;
  if (lens === 'artist') return row.artists.length ? keyOf(row.artist) : '';
  return row.id;
}

// The strongest representative of each group goes into the orbit. Retain
// different artists before using up all six spots on the same record.
export function orbit(index, seed, lens, lib, random = Math.random) {
  const home = index.get(seed);
  if (!home) return [];
  const own = groupKey(home, lens);
  const groups = new Map();
  for (const row of index.values()) {
    const key = groupKey(row, lens);
    if (!key || key === own) continue;
    const score = affinity(home, row) + random() * 3;
    const old = groups.get(key);
    if (!old || score > old.score) groups.set(key, { row, score });
  }
  const results = [], artists = new Set(), skipped = [];
  for (const { row } of [...groups.values()].sort((a, b) => b.score - a.score)) {
    const key = row.artists[0] || row.id;
    if (artists.has(key)) { skipped.push(row); continue; }
    artists.add(key);
    results.push(row);
    if (results.length === 6) break;
  }
  return results.concat(skipped.slice(0, 6 - results.length)).map(row => ({
    id: row.id, reason: relation(home, row, lib)
  }));
}

function candidates(index, home, lib, random, previous = []) {
  const liked = new Set(lib.getPlaylistByName('我喜欢的')?.trackIds || []);
  const avoid = new Set(previous);
  const pool = [];
  // Reservoir sampling per score band keeps both familiar and new choices
  // available, even if a folder contains tens of thousands of similar files.
  const bins = new Map();
  for (const row of index.values()) {
    if (home === row) continue;
    const plays = lib.playCount(row.id);
    const known = !!(plays || lib.lastPlayedAt(row.id) || liked.has(row.id));
    const base = Math.min(24, affinity(home, row));
    const band = Math.floor(base / 4) * 2 + Number(known);
    let bucket = bins.get(band);
    if (!bucket) bins.set(band, bucket = { count: 0, rows: [] });
    const n = bucket.count++;
    const slot = n < 64 ? n : Math.floor(random() * (n + 1));
    if (slot < 64) bucket.rows[slot] = { row, known, base, last: avoid.has(row.id),
      favorite: liked.has(row.id) ? 4 : Math.min(3, plays * .4) };
    if (!bucket.short || row.cost < bucket.short.cost) bucket.short = row;
  }
  for (const bucket of bins.values()) {
    pool.push(...bucket.rows);
    const row = bucket.short;
    if (!bucket.rows.some(item => item.row === row)) {
      pool.push({ row, known: !!(lib.playCount(row.id) || lib.lastPlayedAt(row.id) || liked.has(row.id)),
        base: affinity(home, row), last: avoid.has(row.id), favorite: 0 });
    }
  }
  return pool;
}

function choose(pool, used, prev, next, remaining, preferKnown, artists, random) {
  let best = null, high = -Infinity;
  for (const item of pool) {
    const { row, base, known } = item;
    if (used.has(row.id) || row.cost > remaining) continue;
    const same = common(row.artists, prev.artists);
    const repeated = artists.get(row.artists[0]) || 0;
    const fit = remaining - row.cost;
    const score = Math.min(18, affinity(prev, row)) * .58 + base * .39 +
      (next ? Math.min(14, affinity(next, row)) * .3 : 0) +
      (known === preferKnown ? 15 : 0) + (preferKnown ? item.favorite : 0) -
      (same ? 9 : 0) - repeated * 4 - (item.last ? 13 : 0) +
      (fit < 20 ? 6 : 0) + random() * 8;
    if (score > high) { high = score; best = row; }
  }
  return best;
}

function preferKnown(mood, i) {
  return mood === 'known' || (mood !== 'fresh' && i % 2 === 0);
}

function addArtist(artists, row) {
  const key = row.artists[0];
  if (key) artists.set(key, (artists.get(key) || 0) + 1);
}

export function buildJourney(index, seed, lib, {
  minutes = 30, mood = 'balance', previous = [], random = Math.random
} = {}) {
  const home = index.get(seed);
  if (!home) return [];
  const budget = (MINUTES.includes(minutes) ? minutes : 30) * 60;
  let remaining = budget - home.cost;
  if (remaining <= 0) return [seed];
  const pool = candidates(index, home, lib, random, previous);
  const used = new Set([seed]), artists = new Map();
  addArtist(artists, home);
  let prev = home;
  while (remaining > 0 && used.size < ROUTE_LIMIT) {
    const best = choose(pool, used, prev, null, remaining, preferKnown(mood, used.size), artists, random);
    if (!best) break;
    used.add(best.id);
    addArtist(artists, best);
    remaining -= best.cost;
    prev = best;
  }
  return [...used];
}

export function swapStop(index, route, pos, lib, {
  minutes = 30, mood = 'balance', random = Math.random
} = {}) {
  if (!Number.isInteger(pos) || pos <= 0 || pos >= route.length || route.some(id => !index.has(id))) return null;
  const artists = new Map(), used = new Set(route);
  let remaining = minutes * 60;
  for (let i = 0; i < route.length; i++) {
    if (i === pos) continue;
    const row = index.get(route[i]);
    addArtist(artists, row);
    remaining -= row.cost;
  }
  const pool = candidates(index, index.get(route[0]), lib, random);
  const next = choose(pool, used, index.get(route[pos - 1]), index.get(route[pos + 1]),
    remaining, preferKnown(mood, pos), artists, random);
  if (!next) return null;
  return route.map((id, i) => i === pos ? next.id : id);
}
