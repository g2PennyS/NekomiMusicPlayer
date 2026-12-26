// Local evidence only. Standard field mappings follow music-metadata / Picard;
// no model call, artist-based language guess or audio upload.
export const MUSIC_TAG_VERSION = 1;
const norm = s => String(s || '').trim().toLowerCase();
const aliases = {
  '粤语':['粤语','粵語','廣東話','广东话','cantonese','yue','zh-yue','zh-hk'],
  '国语':['国语','國語','普通话','mandarin','cmn','zh-cmn'],
  '中文':['中文','汉语','漢語','chinese','zho','chi','zh','zh-cn'],
  '英语':['英语','英文','english','eng','en'], '日语':['日语','日文','japanese','jpn','ja'],
  '韩语':['韩语','韩文','korean','kor','ko'], '法语':['法语','french','fra','fre','fr'],
  '摇滚':['摇滚','rock'], '爵士':['爵士','jazz'], '流行':['流行','pop'],
  '民谣':['民谣','folk'], '电子':['电子','electronic','electronica','edm'],
  '古典':['古典','classical'], '嘻哈':['嘻哈','hip-hop','hip hop','hiphop','rap'],
  'R&B':['r&b','rnb','rhythm and blues'], '乡村':['乡村','country'],
  '粤语流行':['cantopop','canto pop','粤语流行'], '华语流行':['mandopop','华语流行']
};
export const LANGUAGE_TAGS = new Set(['粤语','国语','中文','英语','日语','韩语','法语']);
const aliasIndex = new Map();
for (const [tag, spellings] of Object.entries(aliases)) {
  for (const spelling of spellings) if (!aliasIndex.has(spelling)) aliasIndex.set(spelling, tag);
}
export function canonicalTag(value) {
  const name = norm(value);
  return aliasIndex.get(name) || name;
}
const values = v => (Array.isArray(v) ? v : [v]).flatMap(x => String(x || '').split(/[\u0000;,/、]+/)).map(x=>x.trim()).filter(Boolean);
export function localTagEvidence(track) {
  const result = [], add = (label, source, kind) => {
    const tag = canonicalTag(label);
    if (tag && tag.length <= 40 && !result.some(r => r.tag === tag)) result.push({tag, source, kind});
  };
  for (const genre of values(track.genre)) add(genre, 'file:genre', 'genre');
  for (const lang of [...values(track.language), ...values(track.languages)]) add(lang, 'file:language', 'language');
  // Only explicit edition markers, never an artist name or ordinary lyric words.
  const title = String(track.title || track.fileName || '');
  const editions = title.matchAll(/[（(【\[]([^）)】\]]{1,30})[）)】\]]/g);
  for (const [,edition] of editions) {
    const lang = edition.trim().replace(/(?:版本?|ver(?:sion)?\.?)$/i,'').trim();
    const tag = canonicalTag(lang);
    if (LANGUAGE_TAGS.has(tag)) add(tag, 'title:edition', 'language');
  }
  return result;
}
export function stampMusicTags(track) {
  track._musicTags = localTagEvidence(track);
  track._musicTagVersion = MUSIC_TAG_VERSION;
  track._musicTagFingerprint = [track.size || 0, track.mtime || 0].join(':');
  return track;
}
export function hasCurrentMusicTags(track) {
  return track._musicTagVersion === MUSIC_TAG_VERSION && track._musicTagFingerprint === [track.size || 0, track.mtime || 0].join(':');
}
export function requestedMusicTags(request) {
  const text = norm(request);
  const found = Object.keys(aliases).filter(tag => text.includes(norm(tag)));
  return found.filter(tag => !found.some(other => other !== tag && other.includes(tag)));
}
