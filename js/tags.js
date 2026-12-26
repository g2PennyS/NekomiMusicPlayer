import { inlineLyric } from './lyric-timing.js';
import { parseTTML } from './lyric-ttml.js';
/* ============================================================
   tags.js · 纯前端音频标签解析器
   不依赖任何 Node 模块 —— 通过 window.anp.readSlice 按需读取
   文件的字节区间，在渲染进程里把 ID3v2 / ID3v1 / FLAC / Ogg /
   MP4 / WAV 的元数据解析出来。

   关键取舍：
   • 只读「头部 + 起始 512KB」和「尾部 256KB」，不整文件读入。
     一首 10MB 的 MP3 通常只需读 ~700KB 就能拿到标题、封面、
     码率（通过 Xing 帧数拿到精确时长）。
   • 封面的图片数据不在这里读，只记下偏移和长度；
     真正需要显示时再由 library 单独读那一段。
   ============================================================ */

const HEAD_INITIAL = 512 * 1024;   // 先读这么多做第一轮解析
const HEAD_MAX = 4 * 1024 * 1024;  // 极少数封面很大时再扩到这么多
/* MP3 扩读时在标签结束后再多带这么多：够放下几个音频帧和 Xing/Info 头，
   又不至于为了一个 700KB 的标签去读 4MB。 */
const MP3_PROBE = 64 * 1024;
const TAIL = 256 * 1024;

/* 编码嗅探：和主进程读 .lrc 用的是**同一份实现**（charset.js）。
   以前这里和 electron-main.js 各写一套，同一首歌在 dev 和打包后可能解出
   两种结果。charset.js 是 UMD，主进程 require、渲染进程靠副效应导入。 */
import '../charset.js';
const CS = globalThis.AnpCharset;

const AUDIO_EXT = new Set([
  'mp3', 'm4a', 'm4b', 'mp4', 'aac', 'flac', 'wav', 'wave',
  'ogg', 'oga', 'opus', 'wma', 'aiff', 'aif', 'ape', 'wv', 'mka', 'weba'
]);

export function isAudioExt(ext) { return AUDIO_EXT.has(String(ext || '').toLowerCase()); }

/** 采样率表（MPEG-1 / MPEG-2 / MPEG-2.5） */
const SR = {
  1: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  25: [11025, 12000, 8000]
};
const BITRATE_V1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATE_V2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const BITRATE_V1L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
const BITRATE_V2L2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const BITRATE_V1L1 = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448];

const GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop',
  'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock',
  'Techno', 'Industrial', 'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack',
  'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion', 'Trance',
  'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise',
  'Alt. Rock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop',
  'Instrumental Rock', 'Ethnic', 'Gothic', 'Darkwave', 'Techno-Industrial', 'Electronic',
  'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta', 'Top 40',
  'Christian Rap', 'Pop/Funk', 'Jungle', 'Native US', 'Cabaret', 'New Wave', 'Psychedelic',
  'Rave', 'Showtunes', 'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka',
  'Retro', 'Musical', 'Rock & Roll', 'Hard Rock'
];

/* ───────────────── 基础读工具 ───────────────── */

function ascii(b, o, n) {
  let s = '';
  for (let i = o; i < o + n && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

/**
 * 同步 ID3 文本解码器。
 * enc 字节的含义由 ID3v2 规范定义：0=ISO-8859-1 1=UTF-16+BOM 2=UTF-16BE 3=UTF-8。
 *
 * 但**规范说的是「应该」，真实文件说的是「实际」**，两个坑都得堵：
 *  • enc=1 却没写 BOM，而且内容是 BE —— 规范说必须有 BOM，可现实里一堆
 *    国产打标软件就是这么写的。以前无 BOM 一律按 LE 解，整段歌词变生僻字。
 *    现在无 BOM 时按 NUL 的奇偶分布嗅探字节序（charset.js 提供）。
 *  • enc=0（ISO-8859-1）却在里面塞 GBK / Big5 中文 —— 老中文 mp3 的祖传写法。
 *    只要出现高位字节就交给编码嗅探器重新判定。
 */
function decodeText(bytes, enc) {
  if (!bytes || !bytes.length) return '';
  switch (enc) {
    case 0: { // ISO-8859-1（声明如此，但很可能其实是 GBK/Big5）
      let hasHigh = false;
      for (let i = 0; i < bytes.length; i++) if (bytes[i] >= 0x80) { hasHigh = true; break; }
      if (hasHigh && CS) {
        const r = CS.decodeBuffer(bytes);
        if (r && r.confident && r.text) return r.text;
      }
      return latin1ish(bytes);
    }
    case 1: { // UTF-16 with BOM（没 BOM 就得自己看字节序）
      const o = utf16Order(bytes);
      if (o) return utf16(bytes, o.off, o.le);
      return utf16(bytes, 0, true);
    }
    case 2: { // UTF-16BE（同样可能被写错，先看 BOM / 嗅探）
      const o = utf16Order(bytes);
      if (o) return utf16(bytes, o.off, o.le);
      return utf16(bytes, 0, false);
    }
    case 3: { // UTF-8
      try { return new TextDecoder('utf-8', { fatal: false }).decode(bytes); }
      catch (_) { return latin1ish(bytes); }
    }
    default:
      if (CS) {
        const r = CS.decodeBuffer(bytes);
        if (r && r.confident && r.text) return r.text;
      }
      return latin1ish(bytes);
  }
}

/** 判断一段 UTF-16 字节的字节序：BOM 优先 → NUL 奇偶嗅探 → 认不出来返回 null */
function utf16Order(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) return { off: 2, le: true };
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) return { off: 2, le: false };
  const sn = CS && CS.sniffUtf16Order ? CS.sniffUtf16Order(bytes) : null;
  if (sn === 'utf-16be') return { off: 0, le: false };
  if (sn === 'utf-16le') return { off: 0, le: true };
  return null;
}

function utf16(b, off, le, stopAtNul = true) {
  let s = '';
  for (let i = off; i + 1 < b.length; i += 2) {
    const code = le ? (b[i] | (b[i + 1] << 8)) : ((b[i] << 8) | b[i + 1]);
    if (code === 0 && stopAtNul) break;
    s += String.fromCharCode(code);
  }
  return s;
}

function latin1ish(b) {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

/** 去掉尾部 0 字节 */
function trimNul(b) {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return b.subarray(0, end);
}

/* ───────────────── ID3v2 里的 v1 文本帧解析 ───────────────── */
/* 这里处理的是「已经去掉帧头、拿到了帧体」的字节 */

function parseV1Frame(body) {
  if (!body.length) return '';
  const enc = body[0];
  let data = body.subarray(1);
  // 若声明是 UTF-16 但体里没有 BOM，补一个 LE BOM 以便下面统一走 utf16
  if (enc === 1 && data.length >= 2 && data[0] !== 0xFF && data[0] !== 0xFE) {
    const tmp = new Uint8Array(data.length + 2);
    tmp[0] = 0xFF; tmp[1] = 0xFE;
    tmp.set(data, 2);
    data = tmp;
  }
  return decodeText(data, enc).replace(/\0+$/, '').trim();
}

/** 用给定编码把字符串编码成字节 */
function encodeText(str, enc) {
  if (enc === 0) {
    const b = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) b[i] = str.charCodeAt(i) & 0xFF;
    return b;
  }
  if (enc === 1 || enc === 2) {
    const le = enc !== 2;
    const b = new Uint8Array(str.length * 2 + (enc === 1 ? 2 : 0));
    let o = 0;
    if (enc === 1) { b[o++] = 0xFF; b[o++] = 0xFE; }
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (le) { b[o++] = c & 0xFF; b[o++] = c >> 8; }
      else { b[o++] = c >> 8; b[o++] = c & 0xFF; }
    }
    return b;
  }
  return new TextEncoder().encode(str);
}

/**
 * 解析 ID3v2.4 的文本帧。
 * v2.4 的帧体里「编码字节之后的第一个 0 就是分隔符」；
 * 关键点：UTF-16 是双字节，绝不能单字节遍历，否则一遇到 0x00 就提前截断。
 */
function splitNullStrings(body) {
  if (!body.length) return [];
  const enc = body[0];
  const data = body.subarray(1);
  const out = [];
  if (enc === 1 || enc === 2) {
    const size = enc === 1 ? 2 : 2;
    let start = 0;
    for (let i = 0; i + size <= data.length; i += 2) {
      const isNul = enc === 1
        ? (data[i] === 0 && data[i + 1] === 0)
        : (data[i] === 0 && data[i + 1] === 0);
      if (isNul) {
        out.push(decodeText(data.subarray(start, i), enc).trim());
        start = i + size;
      }
    }
    out.push(decodeText(data.subarray(start), enc).trim());
  } else {
    let start = 0;
    for (let i = 0; i < data.length; i++) {
      if (data[i] === 0) {
        out.push(decodeText(data.subarray(start, i), enc).trim());
        start = i + 1;
      }
    }
    out.push(decodeText(data.subarray(start), enc).trim());
  }
  return out.filter((x, i) => x || i === 0);
}

/**
 * USLT（无同步歌词）帧体 = 编码字节(1) + 语言码(3) + 内容描述(以 0 结尾) + 歌词正文
 *
 * 以前这里是把 body 丢给 splitNullStrings 切完再取第 4 段，被两件事一起坑了：
 *  ① 描述字段占 4 字节（BOM 2 + 终止符 2），导致后面按 2 字节步长扫描时错位半格；
 *  ② 中文歌词里「一」(U+4E00)、全角空格(U+3000) 这类字的**低字节也是 0x00**，
 *     与下一个字的低字节凑成 00 00 被当成分隔符 —— 整段歌词被切成好几截。
 * 结果就是「只把最后一截当歌词，而且是错位解码的生僻字」。
 * 正确做法是按指针走：先把描述整段跳过去，剩下的**整段**都是正文。
 */
function readUnsynchronizedLyrics(body) {
  if (!body.length) return '';
  const enc = body[0];
  let q = 4;                                   // 跳过 编码字节 + 语言码
  if (enc === 1 || enc === 2) {
    const order = utf16Order(body.subarray(q));
    if (order && order.off === 2) q += 2;      // 描述自带 BOM 时先跨过它
    while (q + 1 < body.length && !(body[q] === 0 && body[q + 1] === 0)) q += 2;
    q += 2;                                    // 跨过描述的终止符
  } else {
    while (q < body.length && body[q] !== 0) q++;
    q++;
  }
  /* 正文交给 decodeText —— BOM 与字节序嗅探都在那里统一处理。
     尾部补齐的 0 字节要去掉，但不能用「遇到第一个 0 就停」的写法。 */
  return decodeText(body.subarray(q), enc).replace(/\0+$/, '');
}

/* ───────────────── ID3v2.3 / v2.4 帧遍历 ───────────────── */

const V23 = {
  TIT2: 'title', TPE1: 'artist', TPE2: 'albumArtist', TALB: 'album',
  TCON: 'genre', TCO: 'genre', TLAN: 'language', TLA: 'language', TYER: 'year', TRCK: 'trackNo', TPOS: 'discNo',
  TCOM: 'composer', TBPM: 'bpm', TDRC: 'year', TDRL: 'year',
  TSOT: 'titleSort', TSOA: 'artistSort', USLT: 'lyrics', SYLT: 'lyrics',
  TCOP: 'copyright', TPUB: 'publisher', TENC: 'encodedBy'
};

function parseID3v2Frames(view, base, tagSize, version, out) {
  const frames = {};
  let p = base;
  const end = base + tagSize;
  let guard = 0;

  while (p + (version >= 3 ? 10 : 6) <= end && guard++ < 2000) {
    let id, size, hdrLen;

    if (version >= 3) {
      id = ascii(view, p, 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      hdrLen = 10;
      if (version === 4) size = syncsafe32(view, p + 4);
      else size = readU32(view, p + 4);
    } else {
      id = ascii(view, p, 3);
      if (!/^[A-Z0-9]{3}$/.test(id)) break;
      hdrLen = 6;
      size = (view[p + 3] << 16) | (view[p + 4] << 8) | view[p + 5];
    }

    if (size <= 0 || p + hdrLen + size > view.byteLength) break;
    const body = new Uint8Array(view.buffer, view.byteOffset + p + hdrLen, size);

    // 帧体在读取缓冲里的绝对起点。APIC/PIC 算出来的图片偏移是
    // 「相对帧体」的，必须加上这个基准才是文件内真实字节偏移。
    const bodyAt = p + hdrLen;

    try {
      if (id === 'APIC') {
        if (!out.cover) {
          parseAPIC(body, version, out);
          if (out.coverAbsOffset) out.coverAbsOffset += bodyAt;
        }
      } else if (id === 'PIC' && !out.cover) {
        parsePIC(body, out);
        if (out.coverAbsOffset) out.coverAbsOffset += bodyAt;
      } else if (id === 'USLT') {
        const text = readUnsynchronizedLyrics(body);
        if (text.trim()) out.lyrics = text.trim();
      } else if (id[0] === 'T' && V23[id]) {
        const bodyStr = parseV1Frame(body);
        if (bodyStr) frames[V23[id]] = bodyStr;
      } else if (id[0] === 'T' && !frames.misc) {
        // 未识别但仍是文本帧，留着做兜底（如 TXXX 之外的说明）
        const v = parseV1Frame(body);
        if (v) (frames.misc = frames.misc || {})[id] = v;
      }
    } catch (e) { /* 单帧坏了不影响整体 */ }

    p += hdrLen + size;
  }

  return frames;
}

function syncsafe32(view, off) {
  return ((view[off] & 0x7F) << 21) | ((view[off + 1] & 0x7F) << 14) |
         ((view[off + 2] & 0x7F) << 7) | (view[off + 3] & 0x7F);
}
function readU32(view, off) {
  return ((view[off] << 24) | (view[off + 1] << 16) | (view[off + 2] << 8) | view[off + 3]) >>> 0;
}

/** ID3v2.2 的 PIC 帧（图片格式固定 3 字节） */
function parsePIC(body, out) {
  const enc = body[0];
  const fmt = ascii(body, 1, 3).toUpperCase();
  let i = 4;
  if (enc === 1 || enc === 2) { while (i + 1 < body.length && !(body[i] === 0 && body[i + 1] === 0)) i += 2; i += 2; }
  else { while (i < body.length && body[i] !== 0) i++; i += 1; }
  out.coverExt = { JPG: 'jpg', PNG: 'png', GIF: 'gif', WEBP: 'webp', BMP: 'bmp' }[fmt] || 'jpg';
  out.coverAbsOffset = i;
  out.coverSize = body.length - i;
  out.hasCover = out.coverSize > 0;
}

/**
 * 解析 APIC 帧。
 * 注意：MIME 用 LATIN-1 编码、描述串用帧编码，两者不能混。
 */
function parseAPIC(body, version, out) {
  const enc = body[0];
  let i = 1;
  let mime = '';
  while (i < body.length && body[i] !== 0) { mime += String.fromCharCode(body[i]); i++; }
  i++;                    // 跳过 MIME 结尾的 0
  if (i >= body.length) return;
  i++;                    // 跳过 picture type
  if (enc === 1 || enc === 2) { while (i + 1 < body.length && !(body[i] === 0 && body[i + 1] === 0)) i += 2; i += 2; }
  else { while (i < body.length && body[i] !== 0) i++; i++; }
  if (i >= body.length) return;
  const size = body.length - i;
  if (size <= 0) return;
  const ext = mimeToExt(mime);
  out.coverExt = ext;
  out.coverAbsOffset = i;
  out.coverSize = size;
  out.hasCover = true;
  out.coverMime = mime;
}

function mimeToExt(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('bmp')) return 'bmp';
  return 'jpg';
}

/** 解析 ID3v2 头，返回 {version, size, flags, endOffset}；-1 表示没有标签 */
function parseID3v2Header(view) {
  if (view.byteLength < 10) return null;
  if (ascii(view, 0, 3) !== 'ID3') return null;
  const vMajor = view[3], vRev = view[4];
  const flags = view[5];
  const size = syncsafe32(view, 6);
  return { version: vMajor, rev: vRev, flags, size, end: 10 + size, footer: !!(flags & 0x10) };
}

/* ───────────────── MPEG 音频帧：码率 / 采样率 / 精确时长 ───────────────── */

/** 从 offset 开始逐字节找一个合法的 MPEG 帧头 */
function findFrameHeader(view, start, end) {
  for (let i = start; i < end - 4; i++) {
    if (view[i] !== 0xFF) continue;
    const b1 = view[i + 1];
    if ((b1 & 0xE0) !== 0xE0) continue;
    const verBits = (b1 >> 3) & 3;
    const layerBits = (b1 >> 1) & 3;
    if (verBits === 1) continue;       // reserved
    if (layerBits === 0) continue;     // reserved
    const brIdx = (view[i + 2] >> 4) & 0xF;
    const srIdx = (view[i + 2] >> 2) & 3;
    if (brIdx === 0 || brIdx === 15) continue;
    if (srIdx === 3) continue;
    return {
      off: i,
      version: verBits === 3 ? 1 : (verBits === 2 ? 2 : 25),
      layer: 4 - layerBits,            // layerBits 3→1, 2→2, 1→3
      bitrateIdx: brIdx,
      sampleRateIdx: srIdx,
      padding: (view[i + 2] >> 1) & 1,
      channelMode: (view[i + 3] >> 6) & 3
    };
  }
  return null;
}

function frameInfo(f) {
  const sr = SR[f.version][f.sampleRateIdx];
  let table;
  if (f.version === 1) {
    table = f.layer === 1 ? BITRATE_V1L1 : (f.layer === 2 ? BITRATE_V1L2 : BITRATE_V1L3);
  } else {
    table = f.layer === 1 ? BITRATE_V1L1 : (f.layer === 2 ? BITRATE_V2L2 : BITRATE_V2L3);
  }
  const bitrate = table[f.bitrateIdx] * 1000;
  const samplesPerFrame = f.layer === 1 ? 384 : (f.layer === 2 ? 1152 : (f.version === 1 ? 1152 : 576));
  const frameLen = f.layer === 1
    ? Math.floor(12 * bitrate / sr + f.padding) * 4
    : Math.floor(samplesPerFrame / 8 * bitrate / sr) + f.padding;
  return { sr, bitrate, samplesPerFrame, frameLen, channelMode: f.channelMode };
}

/** Xing / Info / VBRI 头 —— 用它拿到总帧数即可算出精确时长 */
function findXing(view, frameOff, info) {
  const side = info.channelMode === 3 ? 17 : 32;
  const base = frameOff + 4 + side;
  if (base + 8 > view.byteLength) return null;
  const tag = ascii(view, base, 4);
  if (tag !== 'Xing' && tag !== 'Info') {
    // VBRI 在帧头后固定 32 字节处
    if (base - 4 + 36 + 4 <= view.byteLength && ascii(view, frameOff + 36, 4) === 'VBRI') {
      const frames = readU32(view, frameOff + 36 + 14);
      const bytes = readU32(view, frameOff + 36 + 10);
      if (frames > 0) return { frames, bytes };
    }
    return null;
  }
  const flags = readU32(view, base + 4);
  let p = base + 8;
  let frames = 0, bytes = 0;
  if (flags & 1) { frames = readU32(view, p); p += 4; }
  if (flags & 2) { bytes = readU32(view, p); p += 4; }
  return frames > 0 ? { frames, bytes } : null;
}

/**
 * 找一个「站得住脚」的 MPEG 帧头。
 *
 * findFrameHeader 只看 4 个字节就认，压缩过的图片等二进制数据里很容易撞出
 * 假同步字。本机就有一例：一个 mp3 叠了两个 ID3v2 标签，第二个标签里的字节
 * 被当成帧头，码率读成 160kbps（实际 320），时长整整算成 2 倍。
 *
 * 这里加一道交叉验证：候选帧之后按帧长跳过去，还必须落在一个
 * 「同 MPEG 版本 / 同层 / 同采样率」的合法帧上，才算数。
 */
function findValidatedFrame(view, start, end) {
  let from = start;
  for (let guard = 0; guard < 64; guard++) {
    const f = findFrameHeader(view, from, end);
    if (!f) return null;
    const info = frameInfo(f);
    const nxt = f.off + info.frameLen;
    if (nxt + 4 <= view.byteLength) {
      const f2 = findFrameHeader(view, nxt, nxt + 8);
      if (f2 && f2.version === f.version && f2.layer === f.layer && f2.sampleRateIdx === f.sampleRateIdx) {
        return f;
      }
    }
    from = f.off + 1;
  }
  return null;
}

/**
 * 分析 MP3：码率、采样率、声道、时长。
 * @param view       已读入的字节，**从音频起点开始**
 * @param audioStart 音频数据在文件里的起始偏移（用于按字节估算时长）
 * @param out
 */
function analyzeMp3(view, audioStart, out) {
  const f = findValidatedFrame(view, 0, Math.min(view.byteLength, 512 * 1024));
  if (!f) return out;

  const info = frameInfo(f);
  out.bitrate = Math.round(info.bitrate / 1000);
  out.sampleRate = info.sr;
  out.channels = info.channelMode === 3 ? 1 : 2;
  out.codec = 'MP3';
  out.lossless = false;

  const xing = findXing(view, f.off, info);
  if (xing && info.sr) {
    out.duration = xing.frames * info.samplesPerFrame / info.sr;
  } else if (out.fileSize && info.bitrate) {
    // CBR 估算：音频字节数 = 文件总长 − 音频起点 − 尾部 ID3v1(128)
    // 注意别把 tagEnd 减两次（旧代码 fileOffset 与 tagEnd 传的是同一个值，
    // 等于减了两遍，结果偏短）。
    const trailing = out._hasId3v1 ? 128 : 0;
    const audioBytes = Math.max(0, out.fileSize - audioStart - trailing);
    out.duration = audioBytes * 8 / info.bitrate;
    out.durationEstimated = true;
  }
  return out;
}

/* ───────────────── FLAC ───────────────── */

function parseFlacBlock(view, base, len, blockType, out, absBase) {
  const p = base;
  if (blockType === 0) {                       // STREAMINFO
    if (len < 34) return;
    let pos = p + 10;
    const b = (n) => view[pos + n];
    const sr = (b(0) << 12) | (b(1) << 4) | (b(2) >> 4);
    out.sampleRate = sr;
    const ch = ((b(2) >> 1) & 0x7) + 1;
    out.channels = ch;
    const bps = (((b(2) & 1) << 4) | (b(3) >> 4)) + 1;
    out.bitsPerSample = bps;
    let total = ((b(3) & 0x0F) * 4294967296) + (b(4) * 16777216) + (b(5) * 65536) + (b(6) * 256) + b(7);
    if (sr > 0) out.duration = total / sr;
    out.lossless = true;
    out.codec = 'FLAC';
    if (info_block_avg_bitrate(out, len)) { /* noop */ }
  } else if (blockType === 4) {                // VORBIS_COMMENT
    parseVorbisCommentOn(view, p, len, out);
  } else if (blockType === 6) {                // PICTURE
    // 布局： type(4) mimeLen(4) mime descLen(4) desc width(4) height(4)
    //        depth(4) colors(4) dataLen(4) data
    let i = p;
    const u32 = () => { const v = readU32(view, i); i += 4; return v; };
    u32();                                     // picture type
    const mimeLen = u32();                     // ← 这里必须先读 4 字节长度，再读 MIME
    const mime = ascii(view, i, mimeLen); i += mimeLen;
    const descLen = u32();
    i += descLen;
    const w = u32();
    const h = u32();
    u32();                                     // color depth
    u32();                                     // number of colors
    const dataLen = u32();
    if (dataLen > 0 && i + dataLen <= view.byteLength) {
      if (!out.cover || (w * h) > (out.coverW || 0) * (out.coverH || 0)) {
        out.hasCover = true;
        out.coverExt = mimeToExt(mime);
        out.coverAbsOffset = i;
        out.coverSize = dataLen;
        out.coverW = w; out.coverH = h;
        out.coverMime = mime;
      }
    }
  }
}

function info_block_avg_bitrate(out, streamInfoLen) {
  if (out.fileSize && out.duration > 0) {
    out.bitrate = Math.round((out.fileSize * 8) / out.duration / 1000);
  }
  return true;
}

function parseVorbisCommentOn(view, base, len, out) {
  parseVorbisCommentRaw(view, base, out, len);
}

function applyComment(key, val, out) {
  switch (key) {
    case 'TITLE': out.title = val; break;
    case 'ARTIST': out.artist = out.artist ? out.artist : val; break;
    case 'ALBUM': out.album = val; break;
    case 'ALBUMARTIST': case 'ALBUM ARTIST': out.albumArtist = val; break;
    case 'GENRE': case 'STYLE': out.genre = out.genre ? out.genre + ';' + val : val; break;
    case 'LANGUAGE': out.language = out.language ? out.language + ';' + val : val; break;
    case 'DATE': out.year = val.slice(0, 4); break;
    case 'YEAR': if (!out.year) out.year = val.slice(0, 4); break;
    case 'TRACKNUMBER': out.trackNo = parseInt(val, 10) || 0; break;
    case 'DISCNUMBER': out.discNo = parseInt(val, 10) || 0; break;
    case 'LYRICS': case 'UNSYNCEDLYRICS': if (!out.lyrics) out.lyrics = val; break;
    default: break;
  }
}

function parseFlac(view, out, base) {
  if (ascii(view, base, 4) !== 'fLaC') return false;
  let p = base + 4;
  let guard = 0;
  const audioStart = { v: 0 };
  while (p + 4 <= view.byteLength && guard++ < 200) {
    const h = view[p];
    const last = h & 0x80;
    const type = h & 0x7F;
    const len = (view[p + 1] << 16) | (view[p + 2] << 8) | view[p + 3];
    const body = p + 4;
    if (body + len > view.byteLength) {
      if (type === 6 || type === 4) {
        // 数据被截断：记录下来稍后扩读
        out._needMore = Math.max(out._needMore || 0, body + len);
      }
      break;
    }
    parseFlacBlock(view, body, len, type, out, base);
    p = body + len;
    if (last) { audioStart.v = p; break; }
  }
  out.audioStart = audioStart.v || p;
  // bitrate（平均）
  if (!out.bitrate && out.duration > 0 && out.fileSize) {
    out.bitrate = Math.round((out.fileSize * 8) / out.duration / 1000);
  }
  return true;
}

/* ───────────────── Ogg / Opus / Vorbis ───────────────── */

function parseOgg(view, out, base) {
  if (ascii(view, base, 4) !== 'OggS') return false;
  let p = base;
  let guard = 0;
  let lastGranule = 0;
  let sawGranule = false;
  let audioStart = 0;

  while (p + 27 <= view.byteLength && guard++ < 2000) {
    if (ascii(view, p, 4) !== 'OggS') break;
    const segCount = view[p + 26];
    if (p + 27 + segCount > view.byteLength) break;
    let bodyLen = 0;
    for (let i = 0; i < segCount; i++) bodyLen += view[p + 27 + i];
    const body = p + 27 + segCount;
    if (body + bodyLen > view.byteLength) break;   // 读到半页，交给外层读尾部

    const granule = Number(
      BigInt(readU32LE(view, p + 6)) | (BigInt(readU32LE(view, p + 10)) << 32n)
    );

    // 注意：Vorbis 头/注释头的包以「类型字节 + 'vorbis'」开头，共 7 字节；
    // 早先写成 ascii(view, body, 6) 会截成 '\x01vorbi'，永远匹配不上。
    const magic7 = ascii(view, body, 7);
    if (magic7 === '\x01vorbis') {                 // Vorbis 识别头
      audioStart = audioStart || body;
      out.lossless = false;
      out.codec = 'Vorbis';
      out.channels = view[body + 11];
      out.sampleRate = readU32LE(view, body + 12);
      const nominal = readU32LE(view, body + 20);
      if (nominal) out.bitrate = Math.round(nominal / 1000);
    } else if (ascii(view, body, 8) === 'OpusHead') {
      audioStart = audioStart || body;
      out.codec = 'Opus';
      out.channels = view[body + 9];
      out.preskip = readU16LE(view, body + 10);
      out.sampleRate = readU32LE(view, body + 12) || 48000;
      out.lossless = false;
    } else if (magic7 === '\x03vorbis') {          // Vorbis 注释头
      parseVorbisCommentRaw(view, body + 7, out);
      out.audioStart = out.audioStart || audioStart;
    } else if (ascii(view, body, 8) === 'OpusTags') {
      parseVorbisCommentRaw(view, body + 8, out);
      out.audioStart = out.audioStart || audioStart;
    }

    if (granule > 0) { lastGranule = granule; sawGranule = true; }
    p = body + bodyLen;
  }

  // 时长：最后一页的 granule 就是总样本数
  if (sawGranule && out.sampleRate > 0) {
    out.duration = lastGranule / out.sampleRate;
    if (out.codec === 'Opus') out.duration = (lastGranule - (out.preskip || 0)) / 48000;
  } else if (!out.duration && out.fileSize && out.bitrate) {
    out.duration = (out.fileSize * 8) / (out.bitrate * 1000);
  }
  out.audioStart = out.audioStart || audioStart || base;
  if (!out.bitrate && out.duration > 0 && out.fileSize) {
    out.bitrate = Math.round((out.fileSize * 8) / out.duration / 1000);
  }
  return true;
}

/**
 * Vorbis 注释块：vendorLen + vendor + count + n×(len + "K=V")
 * 注意所有长度字段都是 **小端** —— 这是最容易写错的地方。
 * @param {number} [len] 可选的块体长度上限（FLAC 里由块头给出）
 */
function parseVorbisCommentRaw(view, base, out, len) {
  const limit = len ? Math.min(view.byteLength, base + len) : view.byteLength;
  let i = base;
  if (i + 4 > limit) return;
  const vlen = readU32LE(view, i); i += 4;
  if (vlen > limit - i) return;
  i += vlen;
  if (i + 4 > limit) return;
  const count = readU32LE(view, i); i += 4;
  if (count > 8192) return;
  /* Vorbis 规范要求值是 UTF-8，但「要求」和「现实」差得远：
     FLAC 里的歌词字段（LYRICS= / UNSYNCEDLYRICS=）被 GBK / Big5 写进去的
     一抓一大把。合法 UTF-8 会立刻赢，不合法的才轮到嗅探。 */
  for (let n = 0; n < count; n++) {
    if (i + 4 > limit) break;
    const clen = readU32LE(view, i); i += 4;
    if (clen > limit - i) break;
    const raw = decodeLooseText(new Uint8Array(view.buffer, view.byteOffset + i, clen));
    i += clen;
    const eq = raw.indexOf('=');
    if (eq > 0) applyComment(raw.slice(0, eq).toUpperCase(), raw.slice(eq + 1).trim(), out);
  }
}

function readU32LE(view, off) {
  return (view[off] | (view[off + 1] << 8) | (view[off + 2] << 16) | (view[off + 3] << 24)) >>> 0;
}
function readU16LE(view, off) { return view[off] | (view[off + 1] << 8); }

/* ───────────────── MP4 / M4A ───────────────── */

function parseMp4(view, base, out, fileOffset) {
  // 从 base 找到 moov
  let moov = -1, moovLen = 0;
  let p = base;
  let guard = 0;
  let audioStart = base;
  while (p + 8 <= view.byteLength && guard++ < 64) {
    const size = readU32(view, p);
    const type = ascii(view, p + 4, 4);
    if (size < 8) break;
    if (type === 'moov') { moov = p; moovLen = size; break; }
    if (type === 'mdat' && audioStart === base) audioStart = p;
    p += size;
  }
  out.audioStart = audioStart;
  if (moov < 0) {
    // mdat 在前、moov 在后的文件：交给外层再读尾部重试
    out._needTail = true;
    return false;
  }
  parseMp4Atoms(view, moov + 8, moov + moovLen, out, fileOffset);
  if (!out.codec) out.codec = 'AAC';
  return true;
}

function parseMp4Atoms(view, start, end, out, fileOffset) {
  let p = start;
  let guard = 0;
  while (p + 8 <= end && guard++ < 500) {
    const size = readU32(view, p);
    const type = ascii(view, p + 4, 4);
    if (size < 8 || p + size > end + 8) break;
    const body = p + 8;
    const bodyEnd = Math.min(p + size, end);

    switch (type) {
      case 'mvhd': {
        // version 0: timescale @12, duration @16 (相对 body)
        const ver = view[body];
        if (ver === 0) {
          const ts = readU32(view, body + 12);
          const dur = readU32(view, body + 16);
          if (ts > 0) out.duration = dur / ts;
        } else {
          const ts = readU32(view, body + 20);
          const dur = Number(BigInt(readU32(view, body + 24)) | (BigInt(readU32(view, body + 28)) << 32n));
          if (ts > 0) out.duration = dur / ts;
        }
        break;
      }
      case 'trak': case 'mdia': case 'minf': case 'stbl':
        parseMp4Atoms(view, body, bodyEnd, out, fileOffset);
        break;
      case 'mdhd': {
        const ver = view[body];
        if (ver === 0 && body + 20 <= view.byteLength) {
          out.sampleRate = readU32(view, body + 12);
          const ch = readU16BE(view, body + 18);      // language(2) + pre_defined(2)，声道在 sample entry 里
          if (ch > 0 && ch <= 8) out.channels = ch;
        } else if (body + 32 <= view.byteLength) {
          out.sampleRate = readU32(view, body + 20);
          const ch = readU16BE(view, body + 30);
          if (ch > 0 && ch <= 8) out.channels = ch;
        }
        break;
      }
      case 'stsd':
        parseStsd(view, body + 8, bodyEnd, out);
        break;
      case 'meta':
        // meta 前有 4 字节 version/flags
        parseMp4Atoms(view, body + 4, bodyEnd, out, fileOffset);
        break;
      case 'ilst':
        parseIlst(view, body, bodyEnd, out);
        break;
      default:
        // 容器型 atom 递归
        if (type === 'udta' || type === 'moov') parseMp4Atoms(view, body, bodyEnd, out, fileOffset);
        break;
    }
    p += size;
  }
}

function parseStsd(view, start, end, out) {
  if (start + 8 > end) return;
  const n = readU32(view, start + 4);
  if (n < 1) return;
  const p = start + 8;                 // 第一个 sample entry 的起点
  const fmt = ascii(view, p + 4, 4);   // size(4) + format(4)
  if (/mp4a|alac|ac-3|ec-3|opus|samr|twos|sowt|lpcm|fl32/.test(fmt)) {
    out.codec = fmt === 'alac' ? 'ALAC' : (fmt === 'mp4a' ? 'AAC' : fmt.toUpperCase());
    out.lossless = (fmt === 'alac');
  }
  // AudioSampleEntry： 6+2(索引) + 8(保留) + 2(声道) + 2(位深) + 2+2 + 4(采样率 16.16)
  // 采样率/声道以 mdhd 为准，这里只作兜底，且必须做范围校验
  if (p + 28 <= end) {
    const ch = readU16BE(view, p + 16);
    const sr = readU32(view, p + 24) >>> 16;
    if ((!out.channels || out.channels > 8) && ch > 0 && ch <= 8) out.channels = ch;
    if ((!out.sampleRate) && sr > 4000 && sr <= 384000) out.sampleRate = sr;
  }
  // esds 里的平均码率（子 atom 从 p + 28 + 进入，实际从 sample entry 尺寸里找更稳）
  const entrySize = readU32(view, p);
  const esds = findAtom(view, p + 28, Math.min(p + (entrySize > 0 ? entrySize : (end - p)), end), 'esds');
  if (esds) {
    // esds 的 payload 前 4 字节是 version+flags，descriptor 从其后开始
    const br = readEsdsBitrate(view, esds.body + 4, esds.end);
    if (br) out.bitrate = br;
  }
}

function readEsdsBitrate(view, start, end) {
  /* MPEG-4 ESDS 是一串「descriptor」：
       tag(1) + 变长 length(1..4, 每字节高位=是否还有后续) + payload
     我们只关心 0x04 DecoderConfigDescriptor 里 5..8 字节的 avgBitrate。

     注意两个坑：
     1. 0x03 ES_Descriptor 的 payload 前 3 字节是 ES_ID/标志，必须跳过，
        否则下一步会把 0x00 当成 tag 而中断；
     2. 不能一遇到不认识就 return 0 —— 有些文件 0x03 在 0x04 之前，
        要按声明长度继续往后走。
  */
  let p = start;
  let guard = 0;
  while (p < end && guard++ < 64) {
    const tag = view[p];
    let q = p + 1;
    // 变长长度：最多 4 字节，最高位为 1 表示还有下一字节
    let len = 0;
    for (let i = 0; i < 4 && q < end; i++) {
      const b = view[q++];
      len = (len << 7) | (b & 0x7F);
      if (!(b & 0x80)) break;
    }

    if (tag === 0x04) {
      // DecoderConfig: objectType(1) streamType(1) bufferSize(3) max(4) avg(4)
      if (q + 13 <= end) {
        const avg = readU32(view, q + 9);
        if (avg > 0 && avg < 100 * 1000 * 1000) return Math.round(avg / 1000);
      }
      // 再往里就是 DecSpecificInfo，既不是码率也没别的要用，直接收工
      return 0;
    }
    if (tag === 0x03) {
      p = q + 3;            // 跳过 ES_ID(2) + flags(1)，进到下一个 descriptor
      continue;
    }
    if (tag === 0x05 || tag === 0x06) {
      p = q + len;          // 按声明长度跳过
      continue;
    }
    // 认不出的 tag：若长度可信就跳过去继续找，否则收工
    if (len > 0 && q + len <= end) { p = q + len; continue; }
    break;
  }
  return 0;
}

function findAtom(view, start, end, name) {
  let p = start;
  let guard = 0;
  while (p + 8 <= end && guard++ < 200) {
    const size = readU32(view, p);
    const type = ascii(view, p + 4, 4);
    if (size < 8 || p + size > end + 8) return null;
    if (type === name) return { body: p + (name === 'meta' ? 12 : 8), end: p + size, size };
    p += size;
  }
  return null;
}

function parseIlst(view, start, end, out) {
  let p = start;
  let guard = 0;
  while (p + 8 <= end && guard++ < 500) {
    const size = readU32(view, p);
    const key = ascii(view, p + 4, 4);
    if (size < 8 || p + size > end + 8) break;
    const body = p + 8;

    if (key === '----') {
      // iTunes freeform language/style tags; never treat metadata language as audio inference.
      let at=body, domain='', name='', value='';
      while(at+12<=p+size){
        const n=readU32(view,at),kind=ascii(view,at+4,4);
        if(n<12||at+n>p+size)break;
        const skip=kind==='data'?16:12;
        if(n>=skip){
          const txt=decodeLooseText(new Uint8Array(view.buffer,view.byteOffset+at+skip,n-skip)).trim();
          if(kind==='mean')domain=txt;else if(kind==='name')name=txt;else if(kind==='data')value=txt;
        }
        at+=n;
      }
      if(domain.toLowerCase()==='com.apple.itunes'&&['LANGUAGE','STYLE'].includes(name.toUpperCase()))applyComment(name.toUpperCase(),value,out);
    } else if (key === 'covr') {
      // data atom: size(4) 'data'(4) type(4) locale(4) payload
      const dsz = readU32(view, body);
      const dtype = readU32(view, body + 8);
      const dataOff = body + 16;
      const dataLen = dsz - 16;
      if (dataLen > 0 && dataOff + dataLen <= view.byteLength) {
        if (!out.hasCover) {
          out.hasCover = true;
          out.coverAbsOffset = dataOff;
          out.coverSize = dataLen;
          out.coverExt = dtype === 14 ? 'png' : 'jpg';
          out.coverMime = dtype === 14 ? 'image/png' : 'image/jpeg';
        }
      }
    } else {
      // 文本： data atom 里规范上是 UTF-8（但 GBK 写进去的也不少，走宽松解码）
      const dsz = readU32(view, body);
      if (dsz >= 16 && body + dsz <= view.byteLength) {
        const dataOff = body + 16;
        const len = dsz - 16;
        const txt = decodeLooseText(new Uint8Array(view.buffer, view.byteOffset + dataOff, len)).trim();
        if (txt) {
          if (key === '\xa9nam') out.title = out.title || txt;
          else if (key === '\xa9ART') out.artist = out.artist || txt;
          else if (key === 'aART') out.albumArtist = out.albumArtist || txt;
          else if (key === '\xa9alb') out.album = out.album || txt;
          else if (key === '\xa9gen' || key === 'gnre') out.genre = out.genre || txt;
          else if (key === '\xa9day') out.year = out.year || txt.slice(0, 4);
          else if (key === '\xa9lyr') out.lyrics = out.lyrics || txt;
          else if (key === 'trkn') {
            const n = readU16BE(view, dataOff + 2);
            if (n) out.trackNo = n;
          } else if (key === 'disk') {
            const n = readU16BE(view, dataOff + 2);
            if (n) out.discNo = n;
          }
        }
      }
    }
    p += size;
  }
}
function readU16BE(view, off) { return (view[off] << 8) | view[off + 1]; }

/* ───────────────── WAV ───────────────── */

function parseWav(view, base, out) {
  if (ascii(view, base, 4) !== 'RIFF' || ascii(view, base + 8, 4) !== 'WAVE') return false;
  let p = base + 12;
  let guard = 0;
  while (p + 8 <= view.byteLength && guard++ < 200) {
    const id = ascii(view, p, 4);
    const size = readU32LE(view, p + 4);
    const body = p + 8;
    if (id === 'fmt ' && body + 16 <= view.byteLength) {
      const fmt = readU16LE(view, body);
      out.channels = readU16LE(view, body + 2);
      out.sampleRate = readU32LE(view, body + 4);
      out.bitrate = Math.round(readU32LE(view, body + 8) / 1000);
      out.codec = fmt === 1 ? 'PCM' : (fmt === 3 ? 'IEEE Float' : (fmt === 6 ? 'A-law' : (fmt === 7 ? 'µ-law' : 'WAV/' + fmt)));
      out.lossless = fmt === 1 || fmt === 3;
      out.bitsPerSample = readU16LE(view, body + 14);
    } else if (id === 'data') {
      out.audioStart = body;
      if (out.sampleRate && out.channels) {
        const bytesPerSample = (out.bitsPerSample || 16) / 8;
        out.duration = size / (out.sampleRate * out.channels * bytesPerSample);
      }
      break;
    } else if (id === 'LIST') {
      parseRiffInfo(view, body, body + size, out);
    }
    p = body + size + (size % 2);
  }
  if (!out.codec) out.codec = 'PCM';
  if (out.fileSize && out.duration > 0 && !out.bitrate) {
    out.bitrate = Math.round((out.fileSize * 8) / out.duration / 1000);
  }
  return true;
}

/** RIFF 里的 INFO 块（有些 WAV 把标签放这里）。
 *  规范没规定字符集，实践中 UTF-8 最常见，也有 GBK / Latin-1 的。
 *  先严格试 UTF-8，含替换字符就退到 GBK，再不行才当 Latin-1。
 */
function parseRiffInfo(view, start, end, out) {
  let p = start;
  if (ascii(view, p, 4) === 'INFO') p += 4;
  let guard = 0;
  while (p + 8 <= end && p + 8 <= view.byteLength && guard++ < 64) {
    const id = ascii(view, p, 4);
    const size = readU32LE(view, p + 4);
    const body = p + 8;
    if (size <= 0 || body + size > view.byteLength) break;
    // 文本以 0 结尾，且长度包含终结符；只取到第一个 0 为止
    let n = size;
    for (let i = 0; i < size; i++) { if (view[body + i] === 0) { n = i; break; } }
    const bytes = new Uint8Array(view.buffer, view.byteOffset + body, Math.min(n, 1024));
    const txt = decodeLooseText(bytes).trim();
    if (txt) {
      if (id === 'INAM') out.title = out.title || txt;
      else if (id === 'IART') out.artist = out.artist || txt;
      else if (id === 'IPRD') out.album = out.album || txt;
      else if (id === 'IGNR') out.genre = out.genre || txt;
      else if (id === 'ILNG') out.language = out.language || txt;
      else if (id === 'ICRD') out.year = out.year || txt.slice(0, 4);
      else if (id === 'ITRK') out.trackNo = out.trackNo || (parseInt(txt, 10) || 0);
    }
    p = body + size + (size % 2);
  }
}

/** 宽松文本解码：统一交给 charset.js 的嗅探
 *  （BOM → 无 BOM 的 UTF-16 → 严格 UTF-8 → GBK/Big5/Shift_JIS 打分选优）。
 *  以前这里是「严格 UTF-8 不行就一律 GBK」，于是 Shift_JIS / Big5 写的
 *  日文、繁体歌词会被 GBK 解得满屏生僻字。 */
function decodeLooseText(bytes) {
  if (!bytes || !bytes.length) return '';
  if (CS) return CS.decodeBuffer(bytes).text;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (_) { return latin1ish(bytes); }
}

/* ───────────────── ID3v1 ───────────────── */

function parseID3v1(view, base, out) {
  if (ascii(view, base, 3) !== 'TAG') return false;
  const readFixed = (o, n) => {
    const bytes = trimNul(new Uint8Array(view.buffer, view.byteOffset + o, n));
    return latin1ish(bytes).replace(/\0/g, '').trim();
  };
  const tryGbk = (s) => {
    // latin1 解出来的中文在 GBK 下才是对的；这里只在含高位字节时补一次尝试
    let hasHigh = false;
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) { hasHigh = true; break; }
    if (!hasHigh) return s;
    try {
      const bytes = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xFF;
      return decodeGbkViaTable(bytes);
    } catch (_) { return s; }
  };

  const title = tryGbk(readFixed(base + 3, 30));
  const artist = tryGbk(readFixed(base + 33, 30));
  const album = tryGbk(readFixed(base + 63, 30));
  const year = readFixed(base + 93, 4);
  out.title = out.title || title;
  out.artist = out.artist || artist;
  out.album = out.album || album;
  out.year = out.year || year;
  const genreIdx = view[base + 127];
  if (!out.genre && GENRES[genreIdx]) out.genre = GENRES[genreIdx];
  // ID3v1.1 的 track：注释末两字节是 0x00 + track
  if (!out.trackNo && view[base + 125] === 0 && view[base + 126] !== 0) {
    out.trackNo = view[base + 126];
  }
  return true;
}

/**
 * 非 UTF-8 文本的兜底解码。
 * 历史上这里是「GBK 专用」，现在统一交给 charset.js ——
 * 因为「除了 UTF-8 就是 GBK」这个假设本身就不成立：繁中歌词是 Big5，
 * 日文歌词是 Shift_JIS，还有没写 BOM 的 UTF-16。
 * 名字保留是为了不动 ID3v1 那边的调用点。
 */
function decodeGbkViaTable(bytes) {
  if (CS) return CS.decodeBuffer(bytes).text;
  try {
    const d = new TextDecoder('gbk', { fatal: false });
    const s = d.decode(bytes);
    if (s && !s.includes('\uFFFD')) return s;
  } catch (_) { /* 不支持就往下走 */ }
  return latin1ish(bytes);
}

/* ───────────────── 主入口 ───────────────── */

/**
 * @param {object} anp  preload 暴露的桥（readSlice / readRange）
 * @param {string} filePath
 * @param {number} fileSize
 */
export async function parseFile(anp, filePath, fileSize) {
  const t0 = performance.now();
  const ext = (filePath.split('.').pop() || '').toLowerCase();
  const out = {
    fileName: filePath.split(/[\\/]/).pop() || '',
    ext,
    fileSize,
    title: '', artist: '', album: '', albumArtist: '', genre: '', language: '', year: '',
    trackNo: 0, discNo: 0, duration: 0, bitrate: 0, sampleRate: 0,
    channels: 2, codec: '', lossless: false,
    hasCover: false, coverExt: '', coverAbsOffset: 0, coverSize: 0,
    lyrics: '', audioStart: 0, parseMs: 0
  };

  if (!fileSize) return out;

  let head = null;
  let headLen = Math.min(HEAD_INITIAL, fileSize);

  const readHead = async (len) => {
    const buf = await anp.readSlice(filePath, 0, len);
    if (!buf) return null;
    return new Uint8Array(buf);
  };

  head = await readHead(headLen);
  if (!head || head.byteLength < 16) {
    out.parseMs = performance.now() - t0;
    return out;
  }

  let tagEnd = 0;
  let coverOffsetBase = 0;    // 封面偏移相对哪个「读取起点」

  /* ---- 分派 ---- */
  try {
    if (ascii(head, 0, 4) === 'fLaC') {
      parseFlac(head, out, 0);
      // 封面/注释在 head 之外时需要扩读
      if (out._needMore && out._needMore > head.byteLength && out._needMore < HEAD_MAX) {
        const bigger = await readHead(Math.min(HEAD_MAX, Math.max(out._needMore + 1024, headLen * 2)));
        if (bigger && bigger.byteLength > head.byteLength) {
          const o2 = { ...out };
          parseFlac(bigger, o2, 0);
          mergeInto(out, o2);
          head = bigger;
        }
      }
      delete out._needMore;
      if (!out.duration && out.fileSize && out.bitrate) {
        out.duration = (out.fileSize * 8) / (out.bitrate * 1000);
      }
    } else if (ascii(head, 0, 4) === 'OggS') {
      // Ogg 的 granule 需要最后一页，所以还要读尾部
      parseOgg(head, out, 0);
      const tail = await readTail(anp, filePath, fileSize, TAIL);
      if (tail) {
        const o2 = { ...out };
        // 从尾部找最后一个 OggS 页，只为拿 granule
        const g = lastOggGranule(tail);
        if (g > 0 && out.sampleRate > 0) out.duration = g / out.sampleRate;
      }
      if (!out.bitrate && out.duration > 0 && fileSize) {
        out.bitrate = Math.round((fileSize * 8) / out.duration / 1000);
      }
    } else if (ascii(head, 4, 4) === 'ftyp') {
      const okMp4 = parseMp4(head, 0, out, 0);
      if (!okMp4 || out._needTail) {
        // moov 在文件尾部：读最后一段再解析
        delete out._needTail;
        const tailLen = Math.min(Math.max(TAIL, 512 * 1024), fileSize);
        const tailBuf = await anp.readSlice(filePath, Math.max(0, fileSize - tailLen), tailLen);
        if (tailBuf) {
          const tv = new Uint8Array(tailBuf);
          const abs = fileSize - tailLen;
          // 在尾部里找 moov（4 字节对齐扫）
          for (let i = 0; i + 8 < tv.byteLength; i += 4) {
            if (ascii(tv, i + 4, 4) === 'moov') {
              const msz = readU32(tv, i);
              if (msz > 8 && i + msz <= tv.byteLength) {
                parseMp4Atoms(tv, i + 8, i + msz, out, abs);
                break;
              }
            }
          }
        }
      }
      if (!out.codec) out.codec = 'AAC';
      if (!out.duration && out.fileSize && out.bitrate) {
        out.duration = (out.fileSize * 8) / (out.bitrate * 1000);
      }
    } else if (ascii(head, 0, 4) === 'RIFF') {
      parseWav(head, 0, out);
    } else if (ascii(head, 0, 3) === 'ID3') {
      /* ---------- MP3 (ID3v2) ---------- */
      /* 先看一眼标签有多长，不够就**先扩读再解析**。

         为什么必须先扩读：内嵌歌词很长的 MP3 很常见（本机实测就有
         ID3v2.3 标签 728 KB 和 900 KB 的），而首轮只读 512 KB。
         以前是「先解析、再看有没有音频帧」，此时 tagEnd 已经超出
         已读区，下面那句 `if (tagEnd < head.byteLength)` 直接不成立，
         analyzeMp3 一次都没跑 —— 结果是标题艺人读到了，
         时长 / 码率 / 采样率 / 编码全是 0（列表里那一列空着，
         联网补全也因为 duration=0 做不了时长匹配）。
         封面如果压在标签末尾同样会读不到。 */
      const h0 = parseID3v2Header(head);
      if (h0 && h0.end > 0 && h0.end + MP3_PROBE > head.byteLength && h0.end < HEAD_MAX) {
        const bigger = await readHead(Math.min(HEAD_MAX, h0.end + MP3_PROBE));
        if (bigger && bigger.byteLength > head.byteLength) {
          head = bigger;
          headLen = bigger.byteLength;
        }
      }
      const h = parseID3v2Header(head);
      if (h) {
        // 注意：parseID3v2Frames 内部已把 APIC/PIC 的图片偏移折算成
        // 「相对读取缓冲」的绝对偏移，这里不要再动它。
        const frames = parseID3v2Frames(head.subarray ? head : new Uint8Array(head), 10, h.size, h.version, out);
        applyFrames(frames, out);
        tagEnd = h.end;

        // 有些文件会叠着放好几个 ID3v2 标签。本机就有一例：
        //   @0   长 169
        //   @179 长 167
        //   真音频要到 356 才开头
        // 只跳第一个标签的话，第二个标签里的字节会被当成音频帧，撞上假同步字，
        // 码率读成 160kbps（实际 320），时长整整算成 2 倍。
        // 所以这里把连续的 ID3v2 标签一路跳干净。
        for (let guard = 0; guard < 8 && tagEnd + 10 <= head.byteLength; guard++) {
          const hx = parseID3v2Header(head.subarray(tagEnd));
          if (!hx || !(hx.end > 0)) break;
          tagEnd += hx.end;
        }
        out.audioStart = tagEnd;

        // 若尾部还有 ID3v1，用它补空字段（顺便让时长换算扣掉尾部 128 字节）
        await applyId3v1IfPossible(anp, filePath, fileSize, out);
        if (tagEnd < head.byteLength) {
          const sub = head.subarray(tagEnd);
          analyzeMp3(sub, tagEnd, out);
          // 重新在子视图里找 Xing（analyzeMp3 内部用的偏移是相对的）
          fixupMp3Offsets(out, tagEnd);
        }
      }
    } else {
      /* ---------- 裸 MP3（无 ID3v2）或未知 ---------- */
      const f = findFrameHeader(head, 0, Math.min(head.byteLength, 512 * 1024));
      if (f) {
        const info = frameInfo(f);
        out.bitrate = Math.round(info.bitrate / 1000);
        out.sampleRate = info.sr;
        out.channels = info.channelMode === 3 ? 1 : 2;
        out.codec = 'MP3';
        const xing = findXing(head, f.off, info);
        if (xing) out.duration = xing.frames * info.samplesPerFrame / info.sr;
        else if (fileSize && info.bitrate) out.duration = (fileSize * 8) / info.bitrate;
      } else {
        // 尾巴上的 ID3v1
        await applyId3v1IfPossible(anp, filePath, fileSize, out);
        const tailBuf = await readTail(anp, filePath, fileSize, Math.min(fileSize, 512 * 1024));
        if (tailBuf) {
          const tv = new Uint8Array(tailBuf);
          const f2 = findFrameHeader(tv, 0, Math.min(tv.byteLength, 256 * 1024));
          if (f2) {
            const info = frameInfo(f2);
            out.bitrate = Math.round(info.bitrate / 1000);
            out.sampleRate = info.sr;
            out.channels = info.channelMode === 3 ? 1 : 2;
            out.codec = 'MP3';
            if (fileSize && info.bitrate) out.duration = (fileSize * 8) / info.bitrate;
          }
        }
      }
    }
  } catch (e) {
    out._err = String(e && e.message || e);
  }

  /* ---- 校验：封面偏移不能越界 ---- */
  if (out.hasCover) {
    const total = out.coverAbsOffset + out.coverSize;
    if (out.coverSize <= 0 || out.coverSize > 32 * 1024 * 1024 || total > fileSize) {
      out.hasCover = false;
      out.coverSize = 0;
    }
  }
  if (!isFinite(out.duration) || out.duration < 0 || out.duration > 60 * 60 * 12) out.duration = 0;
  if (!isFinite(out.bitrate)) out.bitrate = 0;
  delete out._hasId3v1;          // 内部临时标记，别泄漏到曲库里
  out.parseMs = Math.round(performance.now() - t0);
  return out;
}

/** MP3 封面偏移修正：把「相对 tagEnd 子视图」的偏移换算回「相对文件」 */
function fixupMp3Offsets(out, tagEnd) {
  // analyzeMp3 不产生封面偏移，这里只在需要时把绝对偏移保持在文件坐标系
  // （APIC 在 v2 头里，偏移本来就是相对文件 0，所以无需调整）
}

function mergeInto(target, src) {
  for (const k of Object.keys(src)) {
    if (k.startsWith('_')) continue;
    if (k === 'coverAbsOffset' || k === 'coverSize') {
      if (src.hasCover) { target[k] = src[k]; }
      continue;
    }
    if (src[k] !== '' && src[k] !== 0 && src[k] !== false && src[k] != null) target[k] = src[k];
  }
  if (src.hasCover) target.hasCover = true;
}

function applyFrames(frames, out) {
  if (!frames) return;
  if (frames.title) out.title = frames.title;
  if (frames.artist) out.artist = frames.artist;
  if (frames.album) out.album = frames.album;
  if (frames.albumArtist) out.albumArtist = frames.albumArtist;
  if (frames.genre) out.genre = cleanGenre(frames.genre);
  if (frames.language) out.language = frames.language;
  if (frames.year) out.year = String(frames.year).slice(0, 4);
  if (frames.trackNo) out.trackNo = parseInt(String(frames.trackNo).split('/')[0], 10) || 0;
  if (frames.discNo) out.discNo = parseInt(String(frames.discNo).split('/')[0], 10) || 0;
  if (frames.lyrics) out.lyrics = frames.lyrics;
}

function cleanGenre(g) {
  let s = String(g);
  // ID3v2.3 里可能是 "(17)" 这种数字引用
  const m = s.match(/^\((\d+)\)\s*(.*)$/);
  if (m) {
    const idx = parseInt(m[1], 10);
    s = m[2] || GENRES[idx] || s;
  }
  return s.replace(/\0/g, '').trim();
}

async function readTail(anp, filePath, fileSize, len) {
  if (fileSize <= len) return null;
  try { return await anp.readSlice(filePath, fileSize - len, len); }
  catch (_) { return null; }
}

async function applyId3v1IfPossible(anp, filePath, fileSize, out) {
  if (fileSize < 128) return;
  try {
    const buf = await anp.readSlice(filePath, fileSize - 128, 128);
    if (!buf) return;
    const u8 = new Uint8Array(buf);
    // 记一笔：尾部有 ID3v1 标签时，音频字节数要扣掉这 128 字节才算得准
    if (u8[0] === 0x54 && u8[1] === 0x41 && u8[2] === 0x47) out._hasId3v1 = true;
    parseID3v1(u8, 0, out);
  } catch (_) { /* ignore */ }
}

function lastOggGranule(tail) {
  const v = new Uint8Array(tail);
  // 从后往前找最后一个 OggS
  for (let i = v.length - 27; i >= 0; i--) {
    if (v[i] === 0x4F && v[i + 1] === 0x67 && v[i + 2] === 0x67 && v[i + 3] === 0x53) {
      return Number(BigInt(readU32LE(v, i + 6)) | (BigInt(readU32LE(v, i + 10)) << 32n));
    }
  }
  return 0;
}

/* ============================================================
   LRC 歌词解析
   ============================================================ */

/** 把 .lrc 文本解析为 [{ t, text }]，按时间排序 */
export function parseLRC(text) {
  if (!text) return [];
  const lines = String(text).replace(/\r/g, '').split('\n');
  const out = [];
  const timeTags = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    // 一行里可能有多个时间标签：[00:12.34][01:20.00]歌词
    const tags = [];
    let rest = line;
    const re = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
    let m;
    while ((m = rest.match(re))) {
      const min = parseInt(m[1], 10);
      const sec = parseInt(m[2], 10);
      let frac = m[3] ? parseInt(m[3], 10) : 0;
      if (m[3] && m[3].length === 2) frac *= 10;
      else if (m[3] && m[3].length === 1) frac *= 100;
      tags.push(min * 60 + sec + frac / 1000);
      rest = rest.slice(m[0].length);
    }

    // 元数据标签
    const meta = line.match(/^\[(ti|ar|al|by|offset|re|ve):(.*)\]$/i);
    if (meta && !tags.length) {
      out._meta = out._meta || {};
      out._meta[meta[1].toLowerCase()] = meta[2].trim();
      continue;
    }

    const inline = inlineLyric(rest.trim());
    const txt = inline.text;
    if (!tags.length) {
      if (txt) out.push({ t: null, text: txt });   // 无时间轴的纯文本
      continue;
    }
    for (const t of tags) if (txt) out.push({ t, text: txt,
      ...(inline.words?.length ? { words: inline.words.map(w => ({ t: Number.isFinite(w.t) ? w.t + t - tags[0] : null, text: w.text })) } : {})
    });
  }
  // offset 补偿
  const off = out._meta && parseFloat(out._meta.offset);
  const timed = out.filter((x) => x.t != null);
  if (off && isFinite(off)) for (const x of timed) {
    x.t = Math.max(0, x.t - off / 1000);
    if (x.words) for (const w of x.words) if (Number.isFinite(w.t)) w.t = Math.max(0, w.t - off / 1000);
  }
  timed.sort((a, b) => a.t - b.t);
  return timed;
}

/** 读取时间轴歌词。扩展名可用于区分损坏的 TTML 与 LRC。 */
export function parseTimedLyrics(text, filePath = '') {
  if (/\.ttml$/i.test(filePath) || String(text || '').trimStart().startsWith('<')) {
    const lines = parseTTML(text);
    if (lines.length || /\.ttml$/i.test(filePath)) return lines;
  }
  return parseLRC(text);
}

/** 在歌曲旁查找同名歌词，损坏的时间轴文件可退回其他格式。 */
export async function findLocalLyrics(anp, track, { ttmlOnly = false } = {}) {
  if (!anp || !anp.readTextFile) return null;
  const base = track.path.replace(/\.[^.\\/]+$/, '');
  const cands = (ttmlOnly ? ['.ttml'] : ['.ttml', '.lrc', '.LRC', '.txt']).map(ext => base + ext);
  for (const p of cands) {
    try {
      const t = await anp.readTextFile(p);
      const lines = parseTimedLyrics(t, p);
      if (lines.length) return { path: p, lines };
    } catch (_) { /* 继续 */ }
  }
  return null;
}

/* 测试出口：把内部解码/切分函数暴露给探针，好让「乱码」这类只能靠真实字节
   才能复现的问题有回归测试（用真文件跑真代码，不是在测试里重写一遍算法）。 */
export const __test = {
  decodeText, splitNullStrings, utf16, utf16Order, decodeLooseText, decodeGbkViaTable,
  parseV1Frame, readUnsynchronizedLyrics, CS,
};
