// Preserve supplied YRC onsets as enhanced LRC; never invent word timestamps.
const stamp = ms => {
  const value = Math.max(0, Math.round(ms));
  return `${String(Math.floor(value / 60000)).padStart(2, '0')}:${String(Math.floor(value / 1000) % 60).padStart(2, '0')}.${String(value % 1000).padStart(3, '0')}`;
};
function yrcToLrc(raw) {
  const rows = []; let timed = false;
  for (const line of String(raw || '').split(/\r?\n/)) {
    if(line.startsWith('{')){
      try{
        const item=JSON.parse(line),text=item.c?.map(c=>c.tx||'').join('');
        if(Number.isFinite(item.t)&&text)rows.push(`[${stamp(item.t)}]${text}`);
      }catch{}
      continue;
    }
    const match = /^\[(\d+),(\d+)\](.*)$/.exec(line);
    if (!match) continue;
    const words = [...match[3].matchAll(/\((\d+),(\d+),\d+\)([\s\S]*?)(?=\(\d+,\d+,\d+\)|$)/g)];
    if (!words.length) continue;
    const starts = words.map(w => Number(w[1]));
    if (starts.some((v, i) => v < Number(match[1]) || (i && v < starts[i - 1]))) continue;
    if (new Set(starts).size > 1) timed = true;
    rows.push(`[${stamp(Number(match[1]))}]` + words.map(w => `<${stamp(Number(w[1]))}>${w[3]}`).join(''));
  }
  return timed ? rows.join('\n') : '';
}
module.exports = { yrcToLrc };
