// Offline invariants for the star map, journey editor and queue. No user state.
import assert from 'node:assert/strict';
import { Library } from '../../js/library.js';
import { Player, Repeat } from '../../js/player.js';
import { saveManualTrackTags } from '../../js/music-memory.js';
import { indexAtlas, buildJourney, swapStop, orbit, relation, MINUTES, MOODS, ROUTE_LIMIT } from '../../js/atlas-model.js';
import { lyricLineDuration } from '../../js/lyric-timing.js';

const memory = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable:true, value:{
  getItem: key => memory.get(key) ?? null,
  setItem: (key,v) => memory.set(key,v)
}});
let seed = 1249642;
const random = () => (seed = (Math.imul(seed,1664525)+1013904223)>>>0)/4294967296;
const lib = new Library();
const add = (id, props = {}) => lib.tracks.set(id,{ id, path:'D:/fixtures/'+id+'.flac', title:'City '+id, duration:210, ...props });
const empty = await indexAtlas(lib);
assert.deepEqual(buildJourney(empty,'none',lib), []);
add('a',{album:'Cloud',artist:'A / B',genre:'jazz',duration:923});
const single = await indexAtlas(lib);
assert.deepEqual(buildJourney(single,'a',lib,{minutes:15}),['a']);
assert.deepEqual(orbit(single,'a','song',lib),[]);
add('b',{album:'Cloud',artist:'A / B'});
add('c',{album:'Cloud',artist:'C',genre:'爵士'});
add('d',{artist:'B',duration:0});
add('e',{artist:'未知艺人',album:'未知专辑'});
add('f',{artist:'Unknown Artist',album:'Unknown Album'});
add('g',{artist:'G'});
assert.ok(saveManualTrackTags(lib.get('g'),'爵士').ok);
const small = await indexAtlas(lib);
const why = (x,y) => relation(small.get(x),small.get(y),lib);
assert.equal(why('a','b'),'同一专辑');
assert.equal(why('a','c'),'爵士');
assert.equal(why('a','d'),'同一艺人');
assert.equal(why('a','g'),'爵士');
assert.equal(why('e','f'),'未听过');
assert.equal(small.get('d').cost,210);
assert.deepEqual(orbit(small,'a','album',lib,random).map(node=>node.id),['c']);
assert.ok(orbit(small,'a','artist',lib,random).every(node => !['a','b','e','f'].includes(node.id)));
assert.equal(swapStop(small,['c','d'],0,lib),null);
assert.equal(swapStop(small,[...small.keys()],2,lib),null);
assert.equal(await indexAtlas(lib,{cancelled:()=>true}),null);
console.log('OK 空库、单曲超时、未知元数据、多人合作、同名专辑、本地标签、取消索引');

lib.tracks.clear();
for (let i=0;i<10000;i++) {
  const id = 't'+i;
  add(id,{artist:'艺人'+(i%91),album:'专辑'+(i%363),duration:i%23 ? random()*260+100 : 0,
    genre:['jazz','rock','folk'][i%3],year:1990+i%32,language:i%3 ? 'eng':'zh'});
  if (i%2) lib.stats[id] = {plays:i%12+1,lastPlayed:Date.now()-i*7};
}
const tick = performance.now();
const index = await indexAtlas(lib);
const built = performance.now();
const neighbors = orbit(index,'t0','song',lib,random);
assert.equal(neighbors.length,6);
assert.equal(new Set(neighbors.map(x=>index.get(x.id).artist)).size,6);
const initial = buildJourney(index,'t0',lib,{random});
const elapsed = performance.now();
console.log('10k tracks · index',Math.round(built-tick),'ms · orbit + journey',Math.round(elapsed-built),'ms');
for (const mood of Object.keys(MOODS)) for (const minutes of MINUTES) {
  const opts = { minutes, mood, random };
  const ids = buildJourney(index,'t0',lib,opts);
  const cost = values => values.reduce((n,id) => n + index.get(id).cost,0);
  assert.equal(ids[0],'t0');
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length<=ROUTE_LIMIT && cost(ids)<=minutes*60);
  assert.ok(cost(ids) > minutes*60 - 135);
  const changed = swapStop(index,ids,1,lib,opts);
  assert.ok(changed && ids[1] !== changed[1] && cost(changed)<=minutes*60);
  assert.deepEqual(changed.slice(2),ids.slice(2));
  assert.equal(new Set(changed).size,changed.length);
  const familiarity = ids.slice(1).filter(id=>lib.playCount(id)).length / (ids.length-1);
  if (mood==='known') assert.ok(familiarity >= .66);
  if (mood==='fresh') assert.ok(familiarity <= .34);
}
assert.notDeepEqual(buildJourney(index,'t0',lib,{random,previous:initial}),initial);
console.log('OK 一万首、三种偏好、四档时长、逐首替换、去重、重选');

globalThis.Audio = class {
  constructor() { this.currentTime=17.8; }
  addEventListener() {}
  set src(_) { assert.fail('队列编辑不应重新打开音频'); }
};
const p = new Player();
p.currentId = 'c';
p.replaceOrder(['d','a','c','b','e'],0);
assert.equal(p.cursor,2);
let events=0;
p.on('queue',()=>events++);
assert.equal(p.queueNextMany(['c','f','a','f','g']),3);
assert.equal(events,1);
assert.deepEqual(p.order,['d','c','f','a','g','b','e']);
assert.deepEqual(p.upcoming(),['f','a','g']);
p.setShuffle(true);
const original = p._ensureShuffle().slice();
assert.equal(p.queueNextMany(['b','a','e']),3);
assert.deepEqual(p.upcoming(),['b','a','e']);
const excluded = ['b','a','e'];
assert.deepEqual(p._ensureShuffle().filter(x=>!excluded.includes(x)),original.filter(x=>!excluded.includes(x)));
p.replaceOrder(['c','z','a','b'],0,true);
assert.equal(p.shuffle,true);
assert.deepEqual(p.upcoming(),['z','a','b']);
assert.equal(p.audio.currentTime,17.8);
p.currentId='b';
assert.deepEqual(p.upcoming(),[]);
p.setRepeat(Repeat.ALL);
assert.deepEqual(p.upcoming(),['c','z','a']);
p.setRepeat(Repeat.ONE);
assert.deepEqual(p.upcoming(),['b']);
p.sleepMode='track';
assert.deepEqual(p.upcoming(),[]);
assert.equal(lyricLineDuration({t:3},{t:7.25},40),4.25);
assert.equal(lyricLineDuration({t:3,end:6},{t:7.25},40),3);
assert.equal(lyricLineDuration({t:3},undefined,8.5),5.5);
console.log('OK 队列批量移动不重载、随机余序、手动顺序、循环、睡眠定时和句长');
