// Exercise pure data paths in isolation. Never open a player's real storage.
import assert from 'node:assert/strict';
import { SoundBookmarks, cueClock, parseCueClock, lyricCue } from '../../js/sound-bookmarks.js';
import { shelfAlbums } from '../../js/listening-desk.js';
import { createQuickIndex } from '../../js/quick-find.js';
import { Library, trackKey, trackMatchScore } from '../../js/library.js';
import { saveManualTrackTags, musicTagMatcher } from '../../js/music-memory.js';
import { pinyinAvailable } from '../../js/pinyin.js';

const data = new Map();
const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
const marks = new SoundBookmarks(storage);
const key = trackKey({ path: 'D:/Music/Morning.wav', mtime: 1 });
assert.equal(key, trackKey({ path: 'd:\\music\\morning.wav', mtime: 2 }));
const point = marks.add({ key, start: 0 });
const range = marks.add({ key, start: .9, end: 1.4, lyric: '第一句' });
assert.equal(marks.add({ key, start: 1, end: 1.5 }).duplicate, true);
assert.equal(marks.items.length, 2);
assert.throws(() => marks.edit(range.item.id, { start: .1, end: null }), /已有书签/);
assert.throws(() => marks.edit(point.item.id, { start: -1 }), RangeError);
const undo = marks.remove(point.item.id);
marks.add({ key, start: 4 });
undo(); undo();
assert.deepEqual(new SoundBookmarks(storage).items.map(item => item.start), [4, .9, 0]);
const full = new SoundBookmarks({ ...storage, setItem: () => { throw Error('quota'); } });
assert.throws(() => full.remove(point.item.id), /quota/);
assert.equal(full.items.length, 3);
const corrupt = new SoundBookmarks({ getItem: () => '{', setItem: () => assert.fail('overwriting corrupt data') });
assert.throws(() => corrupt.add({ key, start: 1 }), /原记录已保留/);
console.log('OK 书签路径、重复判断、半秒边界、撤销和写入失败保护');

for (const seconds of [0, .1, 1.25, 59.999, 60, 123.012, 3600, 9750.235]) {
  assert.equal(parseCueClock(cueClock(seconds)), seconds);
}
assert.equal(parseCueClock('1：02：03，5'), 3723.5);
for (const invalid of ['', '1:60', '1:99.0', '00:83:12', '-1', 'Infinity', 'NaN']) {
  assert.equal(Number.isNaN(parseCueClock(invalid)), true);
}
const lines = [{ t: 2, text: '第一句', end: 4 }, { t: 5, text: '下一句' }, { t: 5.3, text: '尾声' }];
assert.equal(lyricCue(lines, 0, 8).end, 4);
assert.equal(lyricCue(lines, 1, 8).end, null);
assert.equal(lyricCue(lines, 2, 8).end, 8);
assert.equal(lyricCue(lines, -1, 8), null);
console.log('OK 时间格式、TTML 留白、短句和末句处理');

const t = { id: 'single', title: '海岸', artist: '林间', album: '拂晓', genre: 'rock', languages: ['eng'] };
assert.equal(musicTagMatcher('摇滚')(t), true);
t.genre = 'jazz';
assert.equal(musicTagMatcher('摇滚')(t), false);
assert.equal(musicTagMatcher('爵士')(t), true);
assert.equal(musicTagMatcher('英语')(t), true);
t.languages[0] = 'jpn';
assert.equal(musicTagMatcher('英语')(t), false);
assert.equal(musicTagMatcher('日语')(t), true);
assert.equal(saveManualTrackTags(t, '通勤，粤语').ok, true);
assert.equal(musicTagMatcher('通勤')(t), true);
assert.equal(musicTagMatcher('日语')(t), false);
assert.equal(saveManualTrackTags(t, '').ok, true);
assert.equal(musicTagMatcher('通勤')(t), false);
if (pinyinAvailable()) {
  assert.ok(trackMatchScore(t, 'ha') > 0);
  t.title = '长夜';
  assert.equal(trackMatchScore(t, 'ha'), -1);
}
console.log('OK 音乐标签、语言数组、手动标签和拼音在原位编辑后即时更新');

const lib = new Library();
for (let i = 0; i < 10000; i++) {
  const id = 'local-' + i;
  lib.tracks.set(id, { id, title: '曲目' + i, artist: '艺人' + (i%50), album: '专辑' + (i%500),
    genre: i%3 ? 'pop' : 'jazz', duration: 200, addedAt: i });
}
const index = createQuickIndex(lib, () => []);
assert.deepEqual((await index.find('爵士')).map(group => group.rows.length), [3334]);
assert.deepEqual((await index.find('曲目70', 'song'))[0].rows[0].key, 'local-70');
assert.equal((await index.find('艺人1', 'artist'))[0].rows[0].name, '艺人1');
assert.equal((await index.find('专辑1', 'album'))[0].rows[0].count, 20);
assert.equal(shelfAlbums(lib, 'latest')[0].name, '专辑499');
assert.equal(shelfAlbums(lib, 'favorite').length, 0);
lib.stats['local-3'] = { plays: 9, lastPlayed: 1234 };
assert.equal(shelfAlbums(lib, 'favorite')[0].name, '专辑3');
const playlist = shelfAlbums(lib, 'random').map(album => album.key);
assert.equal(new Set(playlist).size, 18);
assert.deepEqual(shelfAlbums(lib, 'random', playlist).map(album => album.key), playlist);
console.log('OK 万首曲库搜索、首项相关性、专辑分组、常听和随机唱片架');
