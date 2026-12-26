// Store path keys, not scan IDs. A tag edit can change an ID without moving the song.
const KEY = 'anplayer.sound-bookmarks.v1';
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const validTime = value => Number.isFinite(value) && value >= 0;

function normalize(row) {
  if (!row || typeof row.key !== 'string' || !row.key || !validTime(row.start) ||
      (row.end != null && (!validTime(row.end) || row.end - row.start + 1e-9 < .5)) ||
      typeof row.id !== 'string' || !/^[\w-]{1,80}$/.test(row.id)) return null;
  return {
    id: row.id, key: row.key, start: row.start, end: row.end ?? null,
    title: text(row.title, 250), artist: text(row.artist, 250),
    name: text(row.name, 120), lyric: text(row.lyric, 500),
    created: validTime(row.created) && row.created <= 8640000000000000 ? row.created : 0
  };
}

function samePlace(a, b) {
  return a.key === b.key && Math.abs(a.start - b.start) < .25 &&
    (a.end == null ? b.end == null : b.end != null && Math.abs(a.end - b.end) < .25);
}

export class SoundBookmarks {
  constructor(storage) {
    this.storage = storage;
    this.items = [];
    this.readOnly = false;
    try {
      const raw = storage.getItem(KEY);
      if (raw === null) return;
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows)) throw Error('invalid bookmarks');
      const seen = new Set();
      for (const row of rows) {
        const item = normalize(row);
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        this.items.push(item);
      }
    } catch {
      // Do not silently overwrite a damaged file with an empty collection.
      this.readOnly = true;
    }
  }

  commit(next) {
    if (this.readOnly) throw Error('无法读取书签，原记录已保留');
    // Keep memory and disk in sync even when localStorage runs out of space.
    this.storage.setItem(KEY, JSON.stringify(next));
    this.items = next;
  }

  add(data) {
    const item = normalize({ ...data, id: crypto.randomUUID(), created: Date.now() });
    if (!item) throw RangeError('书签位置无效');
    const existing = this.items.find(other => samePlace(item, other));
    if (existing) return { item: existing, duplicate: true };
    this.commit([item, ...this.items]);
    return { item, duplicate: false };
  }

  edit(id, { name, start, end }) {
    const original = this.items.find(item => item.id === id);
    if (!original) throw RangeError('找不到原来的书签');
    const updated = normalize({ ...original, name, start, end });
    if (!updated) throw RangeError('书签位置无效');
    if (this.items.some(item => item.id !== id && samePlace(item, updated))) {
      throw RangeError('这里已有书签，请换一个位置');
    }
    this.commit(this.items.map(item => item === original ? updated : item));
    return updated;
  }

  remove(id) {
    const index = this.items.findIndex(item => item.id === id);
    if (index < 0) return;
    const item = this.items[index], nextId = this.items[index + 1]?.id;
    this.commit(this.items.filter(other => other !== item));
    return () => {
      if (this.items.some(other => samePlace(item, other))) return;
      const next = this.items.slice();
      const anchor = next.findIndex(other => other.id === nextId);
      next.splice(anchor < 0 ? next.length : anchor, 0, item);
      this.commit(next);
    };
  }
}

export function cueClock(seconds) {
  const milliseconds = Math.round(seconds * 1000);
  const minutes = Math.floor(milliseconds / 60000);
  const remainder = (milliseconds % 60000 / 1000).toFixed(3).padStart(6, '0');
  return minutes + ':' + remainder.replace(/0{1,2}$/, '');
}

export function parseCueClock(value) {
  const input = String(value).trim().replace(/：/g, ':').replace(/[，,。]/g, '.');
  if (!/^(?:\d+:){0,2}\d+(?:\.\d{1,3})?$/.test(input)) return NaN;
  const parts = input.split(':').map(Number);
  if (parts.slice(1).some(n => n >= 60)) return NaN;
  return parts.reduce((sum, n) => sum * 60 + n, 0);
}

// The first later timestamp is the natural end of an LRC line. TTML can also
// specify an earlier end, including silence between two lines.
export function lyricCue(lines, index, duration) {
  const line = lines[index];
  if (!line?.text || !validTime(line.t) || !validTime(duration) || line.t >= duration) return null;
  let end = line.end > line.t && Number.isFinite(line.end) ? Math.min(line.end, duration) : duration;
  for (let i = index + 1; i < lines.length; i++) {
    if (lines[i].t > line.t) { end = Math.min(end, lines[i].t); break; }
  }
  return { start: line.t, end: end - line.t + 1e-9 >= .5 ? end : null, lyric: line.text };
}
