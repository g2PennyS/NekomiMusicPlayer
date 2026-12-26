const TTML = 'http://www.w3.org/ns/ttml';
const METADATA = TTML + '#metadata';
const STYLING = TTML + '#styling';
const ITUNES = 'http://music.apple.com/lyric-ttml-internal';

function parseTime(value) {
  const time = value?.trim();
  if (!time) return null;
  const clock = /^(?:(\d+):)?(\d+):([0-5]?\d(?:\.\d+)?)$/.exec(time);
  if (clock) return Number(clock[1] || 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  const offset = /^(\d+(?:\.\d+)?|\.\d+)(ms|s|m|h)?$/.exec(time);
  return offset ? Number(offset[1]) * ({ ms: .001, s: 1, m: 60, h: 3600 }[offset[2]] ?? 1) : null;
}

function interval(element, parent, absolute) {
  const begin = parseTime(element.getAttribute('begin'));
  const end = parseTime(element.getAttribute('end'));
  const duration = parseTime(element.getAttribute('dur'));
  const base = absolute ? 0 : parent.start;
  const start = begin === null ? parent.start : base + begin;
  const stop = Math.min(end === null ? Infinity : base + end,
    duration === null ? Infinity : start + duration, parent.end);
  if (!Number.isFinite(start) || stop <= start) return null;
  return { start, end: stop, explicitBegin: begin !== null, explicitEnd: end !== null || duration !== null,
    timed: parent.timed || begin !== null };
}

function appendUnique(list, value) {
  if (value && !list.includes(value)) list.push(value);
}

function parseLine(element, parent, absolute, sidecar) {
  const lineTime = interval(element, parent, absolute);
  if (!lineTime) return null;
  const translations = [], romanizations = [], background = [], words = [];
  const roles = new Map([['x-translation', translations], ['x-roman', romanizations], ['x-bg', background]]);

  function read(node, timing, activeWord = null, extra = null) {
    if (node.nodeType === 3 || node.nodeType === 4) {
      const raw = node.nodeValue;
      if (/^\s*$/.test(raw) && /[\r\n]/.test(raw)) return;
      const text = raw.replace(/[\r\n\t]+/g, ' ');
      if (extra) extra.push(text);
      else if (text) words.push({ text, t: activeWord?.start ?? null, end: activeWord?.explicitEnd ? activeWord.end : undefined });
      return;
    }
    if (node.nodeType !== 1 || node.namespaceURI !== element.namespaceURI) return;
    const ruby = node.getAttributeNS(STYLING, 'ruby');
    if (ruby === 'text' || ruby === 'textContainer' || ruby === 'delimiter') return;
    const role = roles.get(node.getAttributeNS(METADATA, 'role') || node.getAttribute('role'));
    const parts = role ? [] : extra;
    if (node.localName === 'br') {
      if (parts) parts.push(' ');
      else words.push({ text: ' ', t: activeWord?.start ?? null });
      return;
    }
    const range = interval(node, timing, absolute);
    if (!range) return;
    const word = node.localName === 'span' && range.explicitBegin ? range : activeWord;
    for (const child of node.childNodes) read(child, range, word, parts);
    if (role) appendUnique(role, parts.join('').trim());
  }
  for (const child of element.childNodes) read(child, lineTime);

  if (!words.some(word => word.text.trim())) return null;
  if (!words[0].text.trim()) words.splice(0, words.findIndex(word => word.text.trim()));
  while (words.length && !words.at(-1).text.trim()) words.pop();
  words[0].text = words[0].text.trimStart();
  words.at(-1).text = words.at(-1).text.trimEnd();
  let firstWord = Infinity;
  let lastWord = 0;
  let lastEnd = 0;
  for (const word of words) {
    if (Number.isFinite(word.t)) {
      firstWord = Math.min(firstWord, word.t);
      lastWord = Math.max(lastWord, word.t);
    }
    if (Number.isFinite(word.end)) lastEnd = Math.max(lastEnd, word.end);
  }
  const hasWordTime = Number.isFinite(firstWord);
  if (!lineTime.timed && !hasWordTime) return null;
  const t = lineTime.explicitBegin || !hasWordTime ? lineTime.start : firstWord;
  const end = lineTime.explicitEnd || lastEnd <= lastWord ? lineTime.end : lastEnd;

  if (hasWordTime) {
    let preceding = t;
    for (const word of words) {
      // Spaces or punctuation outside spans stay attached to the preceding word.
      word.t = Number.isFinite(word.t) ? Math.max(t, word.t) : preceding;
      preceding = word.t;
      if (!Number.isFinite(word.end) || word.end <= word.t) delete word.end;
    }
  }
  const match = sidecar.get(element.getAttributeNS(ITUNES, 'key') || element.getAttribute('key'));
  for (const text of match?.translations || []) appendUnique(translations, text);
  for (const text of match?.romanizations || []) appendUnique(romanizations, text);
  return {
    format: 'ttml', t, text: words.map(word => word.text).join(''),
    ...(Number.isFinite(end) && end > t ? { end } : {}),
    ...(hasWordTime ? { timing: 'word', words } : {}),
    agent: element.getAttributeNS(METADATA, 'agent') || parent.agent || '',
    translations, romanizations, background
  };
}

function readSidecar(root) {
  const values = new Map();
  for (const element of root.getElementsByTagNameNS(ITUNES, 'text')) {
    const key = element.getAttribute('for');
    const group = element.parentElement?.parentElement?.localName;
    if (!key || (group !== 'translations' && group !== 'transliterations')) continue;
    const kind = group === 'translations' ? 'translations' : 'romanizations';
    const value = values.get(key) || { translations: [], romanizations: [] };
    appendUnique(value[kind], element.textContent.trim());
    values.set(key, value);
  }
  return values;
}

export function parseTTML(text) {
  // Lyrics need no DTD, external entities or XML stylesheet.
  if (!text || /<!DOCTYPE|<!ENTITY/i.test(text)) return [];
  const xml = new DOMParser().parseFromString(text, 'application/xml');
  const root = xml.documentElement;
  if (root?.localName !== 'tt' || (root.namespaceURI && root.namespaceURI !== TTML) ||
      xml.getElementsByTagName('parsererror').length) return [];
  const namespace = root.namespaceURI;
  const body = [...root.children].find(element => element.localName === 'body' && element.namespaceURI === namespace);
  if (!body) return [];
  // Apple Music and AMLL lyric timestamps are media positions. Generic TTML uses
  // its enclosing time container as the origin.
  const absolute = [...root.attributes].some(attr => attr.namespaceURI === ITUNES || attr.value === ITUNES);
  const sidecar = readSidecar(root);
  const lines = [];
  function visit(container, parent) {
    const range = interval(container, parent, absolute);
    if (!range) return;
    range.agent = container.getAttributeNS(METADATA, 'agent') || parent.agent;
    for (const element of container.children) {
      if (element.namespaceURI !== namespace) continue;
      if (element.localName === 'div') visit(element, range);
      if (element.localName === 'p') {
        const line = parseLine(element, range, absolute, sidecar);
        if (line) lines.push(line);
      }
    }
  }
  visit(body, { start: 0, end: Infinity, timed: false, agent: '' });
  return lines.sort((a, b) => a.t - b.t);
}
