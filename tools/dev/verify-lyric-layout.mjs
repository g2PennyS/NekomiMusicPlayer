import assert from 'node:assert/strict';
import {layoutLyricGlyphs} from '../../js/lyric-layout.js';
import {lyricGlyphs} from '../../js/lyric-timing.js';
let measurements=0;
const ctx={font:'',measureText(text){measurements++;return {width:[...text].reduce((n,c)=>n+(/\s/u.test(c)?300:/[\x00-\x7F]/u.test(c)?600:1000),0)};}};
const texts=['一句普通的歌词','这是一个在较窄的窗口中也必须完整显示并且保持可读的超长歌词句子','作词：Somebody / 作曲：Someone Else / Produced by NekomiMusicPlayer','听见（风的声音），然后继续前行。','A song about wonderful moments and tomorrow','星空🌟与我们👩‍👩‍👧‍👦一起'];
let checks=0;
for(const text of texts)for(const width of [220,380,800])for(const height of [90,250]){
  const cues=lyricGlyphs(text).map(text=>({text}));
  const before=measurements;
  const result=layoutLyricGlyphs(ctx,cues,{maxWidth:width,maxHeight:height,preferredSize:78,family:'sans-serif'});
  assert.equal(result.cells.length,cues.length);
  assert.ok(result.rows<=3);
  assert.ok(result.width<=width+.02);
  assert.ok(result.height<=height+.02);
  assert.ok(result.cells.every(c=>Object.values(c).every(Number.isFinite)));
  assert.ok(measurements-before<=new Set(cues.map(c=>c.text)).size,'Binary fitting reuses measured glyph advances');
  checks++;
}
const cues=lyricGlyphs('长句长句长句长句长句长句长句长句长句长句').map(text=>({text}));
const weighted=layoutLyricGlyphs(ctx,cues,{maxWidth:300,maxHeight:180,preferredSize:90,family:'sans-serif',factors:cues.map((_,i)=>i%3?1:1.65)});
assert.ok(weighted.height<=180.02&&weighted.width<=300.02);
assert.ok(weighted.rows>1);
const prose='Produced by Nightfall, composed tomorrow.';
const tokens=lyricGlyphs(prose).map(text=>({text}));
const typeset=layoutLyricGlyphs(ctx,tokens,{maxWidth:260,maxHeight:240,preferredSize:60,family:'sans-serif'});
for(const word of [...prose.matchAll(/[A-Za-z]+[,.]?/g)]){
  const used=typeset.cells.slice(word.index,word.index+word[0].length);
  if(used.reduce((sum,c)=>sum+c.width,0)<=260)assert.equal(new Set(used.map(c=>c.row)).size,1,'Latin word and trailing punctuation stay together');
}
const orphan=layoutLyricGlyphs(ctx,lyricGlyphs('直到地平线染上一点微光').map(text=>({text})),{maxWidth:840,maxHeight:300,preferredSize:78,family:'sans-serif'});
const rowSizes=Array.from({length:orphan.rows},(_,row)=>orphan.cells.filter(cell=>cell.row===row).length);
assert.ok(orphan.rows>1&&Math.max(...rowSizes)-Math.min(...rowSizes)<=1,'Chinese rows are balanced without an orphan final glyph');
let seed=28718;
const random=()=>((seed=Math.imul(seed,1664525)+1013904223)>>>0)/4294967296;
const pool=['夜','风','光','hello','world','é','🌟','👩‍👧',' ','，','。','（','）','[',']',','];
for(let iteration=0;iteration<300;iteration++){
  let text='';for(let i=0,count=5+Math.floor(random()*80);i<count;i++)text+=pool[Math.floor(random()*pool.length)];
  const sequence=lyricGlyphs(text).map(text=>({text}));
  const maxWidth=80+random()*1000,maxHeight=40+random()*500;
  const result=layoutLyricGlyphs(ctx,sequence,{maxWidth,maxHeight,preferredSize:20+random()*180,family:'sans-serif',maxRows:1+Math.floor(random()*4)});
  assert.equal(result.cells.length,sequence.length);
  assert.ok(result.width<=maxWidth+.05&&result.height<=maxHeight+.05,'Fuzz layout stays inside its viewport');
  assert.ok(result.cells.every(cell=>Object.values(cell).every(Number.isFinite)),'Fuzz layout yields finite glyph geometry');
}
console.log(`PASS ${checks} viewport/text layouts + 300 deterministic fuzz cases, complete cue order, bounded dimensions, Unicode, weighted typography, balanced rows and cached measurements`);
