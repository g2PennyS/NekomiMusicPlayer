const KEY='anplayer.lyric-repairs.v1';
export function shiftTimedLyrics(lines,seconds){
  const delta=Number(seconds);if(!Number.isFinite(delta))throw Error('无效的时间移位');
  const shift = time => Math.max(0, Math.round((time + delta) * 1000) / 1000);
  return lines.map(line => ({
    ...line, t: shift(line.t),
    ...(Number.isFinite(line.end) ? { end: shift(line.end) } : {}),
    words: line.words?.map(word => ({
      ...word, t: Number.isFinite(word.t) ? shift(word.t) : null,
      ...(Number.isFinite(word.end) ? { end: shift(word.end) } : {})
    }))
  }));
}
function stamp(time,open='[',close=']'){const ms=Math.max(0,Math.round(time*1000)),min=Math.floor(ms/60000),sec=Math.floor(ms%60000/1000);return `${open}${String(min).padStart(2,'0')}:${String(sec).padStart(2,'0')}.${String(ms%1000).padStart(3,'0')}${close}`;}
export function serializeTimedLyrics(lines){return lines.map(line=>stamp(line.t)+(line.words?.length?line.words.map(w=>(Number.isFinite(w.t)?stamp(w.t,'<','>'):'')+w.text).join(''):line.text)).join('\n');}
function read(storage){try{return JSON.parse(storage.getItem(KEY)||'{}');}catch{return {};}}
export function repairedLyric(key, storage = localStorage) {
  const record = read(storage)[key];
  return Array.isArray(record?.lines) && record.lines.length ? record.lines : record?.lrc || '';
}
export function saveLyricRepair(key, lines, storage = localStorage) {
  const records = read(storage);
  const content = lines.some(line => line.format === 'ttml') ? { lines } : { lrc: serializeTimedLyrics(lines) };
  records[key] = { ...content, updatedAt: Date.now() };
  storage.setItem(KEY, JSON.stringify(records));
}
export function removeLyricRepair(key,storage=localStorage){const records=read(storage);delete records[key];storage.setItem(KEY,JSON.stringify(records));}
