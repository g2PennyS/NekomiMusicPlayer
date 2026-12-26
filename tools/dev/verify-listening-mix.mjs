import assert from 'node:assert/strict';
import { buildListeningMix, mixTiming, MIX_LENGTHS } from '../../js/listening-mix.js';

const day = 86400000;
const now = 18200 * day;
const song = (id, duration, artist = id) => ({ id, duration, artist });
const library = tracks => ({
  tracks: new Map(tracks.map(t => [t.id, t])),
  getPlaylistByName: name => name === '我喜欢的' ? { trackIds: ['a', 'd'] } : null,
  playCount: id => id === 'f' ? 2 : 0,
  lastPlayedAt: id => ({ b: now - 7 * day, c: now - 31 * day, d: now - 30 * day })[id] || 0
});
let seed = 42;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
const lib = library(['a', 'b', 'c', 'd', 'e', 'f'].map(id => song(id, 160)));
const pick = mode => buildListeningMix(lib, { mode, now, random }).map(t => t.id).sort();
assert.deepEqual(pick('new'), ['a', 'e']);
assert.deepEqual(pick('return'), ['c']);
assert.deepEqual(pick('liked'), ['a', 'd']);
assert.deepEqual(pick('roam'), ['a', 'b', 'c', 'd', 'e', 'f']);
assert.deepEqual(buildListeningMix(library([])), []);
assert.equal(buildListeningMix(library([song('long', 4000), song('shorter', 2200)]))[0].id, 'shorter');
assert.deepEqual(mixTiming([song('one', 10), song('two', 0)]), { total: 220, estimated: true });
const large = Array.from({ length: 10000 }, (_, i) => song(String(i), 110 + i % 218 + .4, i % 70));
const big = library(large);
for (const minutes of MIX_LENGTHS) {
  const batch = buildListeningMix(big, { minutes, random });
  const result = mixTiming(batch);
  assert.ok(result.total <= minutes * 60 && minutes * 60 - result.total < 60);
  assert.equal(result.estimated, false);
  assert.equal(new Set(batch.map(t => t.id)).size, batch.length);
  assert.ok(batch.every((t, i) => i === 0 || t.artist !== batch[i - 1].artist));
  const previous = batch.map(t => t.id);
  const again = buildListeningMix(big, { previous, minutes, random });
  assert.ok(again.every(t => !previous.includes(t.id)));
  assert.deepEqual([...big.tracks.values()], large);
}
const clips = library([song('short', 420.3), song('medium', 479.8), song('best', 899.6)]);
assert.ok(mixTiming(buildListeningMix(clips, { minutes: 15, random })).total <= 900);
console.log('OK 随心听时长、选曲范围、去重、未知时长、空列表、万首曲库');
