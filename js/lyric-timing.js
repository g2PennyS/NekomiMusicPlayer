const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
export const lyricGlyphs = text => segmenter ? [...segmenter.segment(text)].map(x => x.segment) : Array.from(text);
export const isCreditLine = text => /[：:]/u.test(String(text || ''));

export function inlineLyric(text) {
  const re = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;
  const tags = [...text.matchAll(re)];
  if (!tags.length) return { text, words: null };
  const words = tags.map((m, i) => ({
    t: Number(m[1]) * 60 + Number(m[2]) + Number(`0.${m[3] || '0'}`),
    text: text.slice(m.index + m[0].length, tags[i + 1]?.index ?? text.length)
  })).filter(w => w.text);
  if (tags[0].index > 0) words.unshift({ t:null, text:text.slice(0,tags[0].index) });
  return { text: text.replace(re, ''), words };
}

// Sentence boundaries follow the audio clock exactly; animation is a short burst.
export function findLyricIndex(lines, time) {
  let lo=0, hi=lines.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(lines[mid].t<=time)lo=mid+1;else hi=mid;}
  return lo-1;
}

// One source line is one stage cue, regardless of spaces or inline word timing.
export function buildSentenceTimeline(lines, audioDuration) {
  const cues = [];
  for (const [sourceIndex, line] of lines.entries()) {
    const text = String(line.text ?? '');
    if (!text.trim()) continue;
    const cue = { ...line, t: Number(line.t) || 0, text, sourceIndex, atomic: isCreditLine(text) };
    // Match the player's last-line selection when timestamps are identical.
    if (cues.at(-1)?.t === cue.t) cues[cues.length - 1] = cue;
    else cues.push(cue);
  }
  for (const [index, cue] of cues.entries()) {
    const next = cues[index + 1];
    cue.end = next?.t ?? (Number.isFinite(audioDuration) && audioDuration > cue.t ? audioDuration : cue.t + 6);
  }
  return cues;
}

export function lyricLineDuration(line, next, audioDuration) {
  const start = Number.isFinite(line.t) ? line.t : 0;
  const end = line.end > start ? line.end : next?.t > start ? next.t : Number.isFinite(audioDuration) && audioDuration > start ? audioDuration : start+6;
  return Math.max(.02, end - start);
}

function rawHighlightStarts(line) {
  if (line.atomic || isCreditLine(line.text)) return [];
  if (line.timedStarts) return line.timedStarts.some(Number.isFinite) ? line.timedStarts : [];
  if (!line.words?.some(word => Number.isFinite(word.t))) return [];
  let wordIndex = 0;
  let wordOffset = 0;
  let offset = 0;
  return lyricGlyphs(line.text).map(glyph => {
    while (wordIndex < line.words.length - 1 && offset >= wordOffset + line.words[wordIndex].text.length) {
      wordOffset += line.words[wordIndex++].text.length;
    }
    const word = line.words[wordIndex];
    const time = Number.isFinite(word.t) && offset < wordOffset + word.text.length
      ? word.t - line.t
      : null;
    offset += glyph.length;
    return time;
  });
}

export function lyricHighlightStarts(line) {
  const starts = rawHighlightStarts(line);
  return starts.length === lyricGlyphs(line.text).length && starts.every(t=>Number.isFinite(t)&&t>=0) &&
    starts.every((t, i) => !i || t >= starts[i - 1]) && (new Set(starts).size > 1 || (line.timing==='word'&&line.end>line.t)) ? starts : [];
}

export function createCuePlan(line, next, audioDuration, appearanceMs = 800, wordEnabled = false) {
  appearanceMs = Math.max(0, Math.min(2400, Number.isFinite(Number(appearanceMs)) ? Number(appearanceMs) : 800));
  const duration = lyricLineDuration(line, next, audioDuration);
  const glyphs=lyricGlyphs(line.text);
  const candidates = wordEnabled ? lyricHighlightStarts(line) : [];
  const starts=candidates.every(t=>t<duration)?candidates:[];
  const atomic=line.atomic||isCreditLine(line.text)||!starts.length;
  const revealDuration=isCreditLine(line.text)?0:appearanceMs/1000;
  if(atomic){
    const enterDuration=.001;
    const cues=glyphs.map(text=>({text,start:0,end:enterDuration}));
    return {duration,enterDuration,cues,atomic:true,revealDuration,groups:[]};
  }
  // Identical onsets form one continuous colour sweep across the entire group.
  const wordEnds = new Map();
  for (const word of line.words || []) {
    if (Number.isFinite(word.end) && word.end > word.t) {
      const start = word.t - line.t;
      wordEnds.set(start, Math.max(wordEnds.get(start) || 0, word.end - line.t));
    }
  }
  const groups=[];
  for(let first=0;first<starts.length;){
    let last=first+1;while(last<starts.length&&starts[last]===starts[first])last++;
    const next = last < starts.length ? starts[last] : duration;
    groups.push({first,last,start:starts[first],end:Math.min(next, wordEnds.get(starts[first]) ?? next)});first=last;
  }
  const cues=glyphs.map((text,i)=>({text,start:starts[i],end:groups.find(g=>i>=g.first&&i<g.last).end}));
  return {duration,enterDuration:0,cues,atomic:false,revealDuration,groups};
}

const unit=value=>Math.max(0,Math.min(1,value));
function fillRange(fills,widths,first,last,progress){
  if(progress<=0){for(let i=first;i<last;i++)fills[i]=0;return;}
  if(progress>=1){for(let i=first;i<last;i++)fills[i]=1;return;}
  let total=0;for(let i=first;i<last;i++)total+=Math.max(.01,widths[i]||0);
  let cursor=unit(progress)*total;
  for(let i=first;i<last;i++){const width=Math.max(.01,widths[i]||0);fills[i]=unit(cursor/width);cursor-=width;}
}
export function lyricRevealFills(plan,elapsed,widths,reduced=false){
  const fills=new Array(widths.length).fill(0);
  fillRange(fills,widths,0,widths.length,reduced||plan.revealDuration<=0?1:elapsed/plan.revealDuration);
  return fills;
}
// Interpolate paint coverage between supplied anchors, never invent glyph timestamps.
export function lyricSweepFills(plan,elapsed,widths){
  const fills=new Array(widths.length).fill(0);
  for(const group of plan.groups)fillRange(fills,widths,group.first,group.last,(elapsed-group.start)/Math.max(.001,group.end-group.start));
  return fills;
}
