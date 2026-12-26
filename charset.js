/**
 * charset.js · 文本编码嗅探（主进程与渲染进程共用同一份实现）
 *
 * 为什么要有这个文件：以前解码逻辑散在三处 ——
 *   ① electron-main.js 的 anp:readTextFile 用 iconv-lite（**某个构建工具的传递依赖**，
 *      打包产物里没有），拿不到就退化成 buf.toString('utf8')；
 *   ② js/tags.js 里 decodeText / decodeGbkViaTable / decodeLooseText 各一套；
 *   ③ M4A 和 Vorbis 的注释字段干脆裸用 new TextDecoder('utf-8')。
 * 于是同一首歌，dev 跑和打包跑可能解出两种结果，而中文歌词的编码在真实世界里
 * 至少有 UTF-8 / GBK / GB18030 / Big5 / Shift_JIS / 无 BOM 的 UTF-16 六种。
 *
 * 这里的做法：BOM → NUL 奇偶（无 BOM 的 UTF-16）→ 严格 UTF-8 → 候选集打分选优。
 * 「打分选优」是关键：GBK 几乎能把任意字节解成某个汉字，只判断「解得出来吗」
 * 会把一堆乱码当成功。所以必须比较「解出来的东西有多像人写的文本」。
 *
 * 加载方式（刻意不用 ESM，因为主进程是 CJS）：
 *   主进程   const CS = require('./charset.js');
 *   渲染进程 import '../charset.js';  const CS = globalThis.AnpCharset;
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AnpCharset = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FFFD = '\uFFFD';

  /* ───────── 1. 打分：这段文本有多像「人写的文本」 ─────────
     乱码的特征不是「出现某个字」，而是**大面积落在几个特定区段**：
     扩展 A 生僻字、兼容汉字、带圈字母/单位符号、数学箭头、私用区、
     替换字符、控制符 —— 这些在正常歌词里都极其罕见。
     反过来 ASCII / 常用汉字 / 假名 / 谚文 / 全角标点都算正常。
     注意：**不能重罚谚文**，否则真·韩文歌词会被判成乱码。 */
  function scoreText(s) {
    let good = 0, bad = 0, fffd = 0;
    for (const ch of s) {
      const c = ch.codePointAt(0);
      if (ch === FFFD) { fffd++; bad += 30; continue; }
      if (c === 0x0A || c === 0x0D || c === 0x09) { good += 2; continue; }
      if (c < 0x20) { bad += 40; continue; }          // 其它控制符：乱码重灾
      if (c >= 0x80 && c <= 0x9F) { bad += 20; continue; } // C1 控制符
      if (c >= 0xD800 && c <= 0xDFFF) { bad += 25; continue; } // 落单代理
      if (c >= 0xE000 && c <= 0xF8FF) { bad += 20; continue; } // 私用区
      if (c >= 0x20 && c < 0x7F) { good += 1.5; continue; }    // ASCII
      if (c >= 0x4E00 && c <= 0x9FFF) { good += 3; continue; } // 常用汉字
      if (c >= 0x3400 && c <= 0x4DBF) { bad += 6; continue; }  // 扩展 A：生僻
      if (c >= 0xF900 && c <= 0xFAFF) { bad += 6; continue; }  // 兼容汉字
      if (c >= 0x2E80 && c <= 0x2EFF) { bad += 4; continue; }  // CJK 部首
      if (c >= 0x2F00 && c <= 0x2FDF) { bad += 4; continue; }  // 康熙部首
      if (c >= 0x3000 && c <= 0x303F) { good += 2; continue; } // CJK 标点
      if (c >= 0x3040 && c <= 0x30FF) { good += 2.5; continue; } // 假名
      if (c >= 0x3130 && c <= 0x318F) { bad += 2; continue; }  // 谚文字母
      if (c >= 0xAC00 && c <= 0xD7AF) { good += 2.5; continue; } // 谚文音节
      if (c >= 0xFF00 && c <= 0xFFEF) { good += 2; continue; } // 全角
      if (c >= 0x3200 && c <= 0x33FF) { bad += 6; continue; }  // 带圈字母/单位符号
      if (c >= 0x2100 && c <= 0x2BFF) { bad += 4; continue; }  // 数学/箭头/杂符
      if (c >= 0x2000 && c <= 0x206F) { bad += 1; continue; }  // 通用标点（半好半坏）
      if (c >= 0xA1 && c <= 0x2FF) { good += 0.5; continue; }
      good += 0.5;
    }
    const n = [...s].length || 1;
    return { good, bad, fffd, n, net: (good - bad) / n };
  }

  /** 疑似乱码：坏字符占比高，或出现替换字符 */
  function looksGarbled(s) {
    if (!s || !s.trim()) return false;
    if (MOJIBAKE_KNOWN.test(s)) return true;
    if (MOJIBAKE_RUN.test(s)) return true;
    const r = scoreText(s);
    if (r.fffd > 0) return true;
    return r.bad / r.n > 0.12;
  }

  /* ───────── 1a. 经典乱码的指纹 ─────────
     打分抓的是「大面积落在生僻区段」，抓不住最常见的那一种：
     UTF-8 字节被当 Latin-1 / CP1252 读出来。中文一个字三个字节，
     于是「深」变成「æ·±」——**连续三个 U+0080–U+00FF 的重音字符**。
     真实拉丁语系文本里几乎不会出现连续三个重音字母（法语最多两个），
     所以这条既准又不会误伤 "café"、"Björk"、"Sigur Rós"。
     另外把「锟斤拷 / 烫烫烫」这类二次转码的定式串一并认掉。 */
  const MOJIBAKE_RUN = /(?:[\u0080-\u00BF\u00C0-\u00FF]\s?){3,}/;
  const MOJIBAKE_KNOWN = /锟斤拷|烫烫烫|屯屯屯|锘锘锘|å¤§|æ·±|ï¿½|â€|Ã[\u0080-\u00BF]|Â[\u00A0-\u00BF]/;

  /* ───────── 1b. 「键盘乱敲」的假词 ─────────
     真实曲库里最常见的一种脏标签：下载器 / 转码工具把艺人、专辑写成
        zsezr / dsxewtg / HITArzrzf
     这种随手敲出来的串。它们**每个字符都是合法 ASCII**，打分和指纹
     都抓不到，但正常人写的词不会长这样 ——
     判据是「罕见辅音二连」：英语（含常见罗马化）里几乎不出现的组合。
     出现 2 次以上就基本可以断定不是人写的词。

     只对**短标签字段**用（见 library.js 的 tagValueUnusable），
     绝不拿去判整段歌词 —— 长文本里偶然撞上两次的概率太高。 */
  const IMPLAUSIBLE_BIGRAM =
    /(?:zs|zr|zl|zb|zd|zg|zk|zm|zn|zp|zv|zw|rz|zf|sx|xw|xb|xc|xd|xf|xg|xm|xn|xq|xr|xv|xz|tj|hj|cj|fj|gj|jj|kj|lj|mj|pj|qj|vj|wj|xj|zj|tg|wt|wq|qw|bq|fq|kq|vq)/gi;

  function looksLikeMash(s) {
    const t = String(s == null ? '' : s).trim();
    // 只管「一个词」：真人名/专辑名绝大多数带空格或标点，先被这条挡掉
    if (t.length < 5 || t.length > 40) return false;
    if (!/^[A-Za-z0-9]+$/.test(t)) return false;
    const hits = t.toLowerCase().match(IMPLAUSIBLE_BIGRAM);
    if (!hits) return false;
    if (hits.length >= 2) return true;
    // 五六个字母里就撞上一次罕见二连，同样不像人写的（Björk/Kshmr 这类都撞不上）
    return t.length <= 6 && hits.length >= 1;
  }

  /* ───────── 2. 无 BOM 的 UTF-16：靠 NUL 的奇偶分布认 ─────────
     ASCII 与常见汉字在 UTF-16 里总有一个字节是 0x00。LE 下它落在奇数位
     （0x41 0x00），BE 下落在偶数位（0x00 0x41）。这是唯一可靠的线索 ——
     也正是「UTF-16 存的中文 .lrc 被当 GBK 读」那类乱码的成因。 */
  function sniffUtf16Order(bytes) {
    const n = Math.min(bytes.length, 4096);
    if (n < 8) return null;
    let even = 0, odd = 0;
    for (let i = 0; i < n; i++) if (bytes[i] === 0) (i % 2 === 0 ? even++ : odd++);
    const half = n / 2;
    if (even / half > 0.35 && odd / half < 0.10) return 'utf-16be';
    if (odd / half > 0.35 && even / half < 0.10) return 'utf-16le';
    return null;
  }

  /* ───────── 3. 候选编码 ─────────
     顺序即优先级：同分时先出现的赢。utf-8 由严格模式单独处理。
     GB18030 放在 GBK 前面 —— 它是 GBK 的超集，四字节序列也能解。 */
  const CANDIDATES = [
    'gb18030',   // 简体中文 .lrc / 老 ID3 的事实标准
    'big5',      // 繁体中文（港台歌词、Big5 写的 .lrc）
    'shift_jis', // 日文
    'euc-kr',    // 韩文
    'windows-1252',
  ];

  function tryDecode(label, bytes, fatal) {
    try {
      return new TextDecoder(label, { fatal: !!fatal }).decode(bytes);
    } catch (_) {
      return null;   // 这个运行时没有该编码（缺 ICU）或严格模式失败
    }
  }

  /* ───────── 4. 主入口 ─────────
     返回 { text, enc, confident }。永远返回文本，绝不抛。 */
  function decodeBuffer(bytes) {
    if (!bytes || !bytes.length) return { text: '', enc: 'empty', confident: true };
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

    /* 4.1 BOM —— 有 BOM 就没有歧义，直接照它来。
       注意 UTF-32LE 的 BOM 前两字节和 UTF-16LE 相同，必须先判 UTF-32。 */
    if (b.length >= 4 && b[0] === 0xFF && b[1] === 0xFE && b[2] === 0x00 && b[3] === 0x00) {
      const s = tryDecode('utf-32le', b.subarray(4));
      if (s !== null) return { text: s, enc: 'utf-32le', confident: true };
    }
    if (b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0xFE && b[3] === 0xFF) {
      const s = tryDecode('utf-32be', b.subarray(4));
      if (s !== null) return { text: s, enc: 'utf-32be', confident: true };
    }
    if (b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) {
      return { text: utf8Lossless(b.subarray(3)), enc: 'utf-8', confident: true };
    }
    if (b.length >= 2 && b[0] === 0xFF && b[1] === 0xFE) {
      const s = tryDecode('utf-16le', b.subarray(2));
      if (s !== null) return { text: s, enc: 'utf-16le', confident: true };
    }
    if (b.length >= 2 && b[0] === 0xFE && b[1] === 0xFF) {
      const s = tryDecode('utf-16be', b.subarray(2));
      if (s !== null) return { text: s, enc: 'utf-16be', confident: true };
    }

    /* 4.2 无 BOM 的 UTF-16 —— 先于所有单/双字节编码判断。
       这一步不做的话，UTF-16 存的 .lrc 会被 GBK 解得满屏生僻字。 */
    const order = sniffUtf16Order(b);
    if (order) {
      const s = tryDecode(order, b);
      if (s !== null && !looksGarbled(s.replace(/\0/g, ''))) {
        return { text: s.replace(/\0/g, ''), enc: order, confident: true };
      }
    }

    /* 4.3 严格 UTF-8：完全合法就一定是 UTF-8（UTF-8 的字节模式很难被别的
       编码碰巧撞上这么长的串）。 */
    const strict = tryDecode('utf-8', b, true);
    if (strict !== null) return { text: strict, enc: 'utf-8', confident: true };

    /* 4.4 候选集打分选优。UTF-8 宽松解出来的结果也放进赛道 ——
       它可能只是尾部有个坏字节，比换整个编码更靠谱。 */
    const scored = [];
    const loose = tryDecode('utf-8', b, false);
    if (loose !== null) {
      const r = scoreText(loose);
      scored.push({ text: loose, enc: 'utf-8', ...r, tie: 0 });
    }
    CANDIDATES.forEach((label, idx) => {
      const s = tryDecode(label, b, false);
      if (s === null) return;
      const r = scoreText(s);
      scored.push({ text: s, enc: label, ...r, tie: idx + 1 });
    });
    if (!scored.length) {
      return { text: utf8Lossless(b), enc: 'utf-8', confident: false };
    }
    /* 排序：先比「净分」，再比替换字符少，最后按候选顺序（GBK 优先）。 */
    scored.sort((x, y) => (y.net - x.net) || (x.fffd - y.fffd) || (x.tie - y.tie));
    const win = scored[0];
    const runnerUp = scored[1];
    /* confident：领先第二名足够明显，且自己不像乱码。 */
    const margin = runnerUp ? win.net - runnerUp.net : 1;
    return {
      text: win.text,
      enc: win.enc,
      confident: !looksGarbled(win.text) && margin > 0.05,
    };
  }

  /* 宽松 UTF-8：坏字节替换掉，但**不抛**。手写而非 TextDecoder，
     是为了在 TextDecoder 不可用的极端环境里也留一条路。 */
  function utf8Lossless(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) {
      const c = bytes[i];
      if (c < 0x80) { s += String.fromCharCode(c); continue; }
      let need = 0, cp = 0;
      if ((c & 0xE0) === 0xC0) { need = 1; cp = c & 0x1F; }
      else if ((c & 0xF0) === 0xE0) { need = 2; cp = c & 0x0F; }
      else if ((c & 0xF8) === 0xF0) { need = 3; cp = c & 0x07; }
      else { s += FFFD; continue; }
      if (i + need >= bytes.length) { s += FFFD; continue; }
      let ok = true;
      for (let k = 1; k <= need; k++) {
        const cc = bytes[i + k];
        if ((cc & 0xC0) !== 0x80) { ok = false; break; }
        cp = (cp << 6) | (cc & 0x3F);
      }
      if (!ok) { s += FFFD; continue; }
      i += need;
      if (cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) { s += FFFD; continue; }
      s += String.fromCodePoint(cp);
    }
    return s;
  }

  /** 便捷入口：直接把 ArrayBuffer / Uint8Array / Buffer 解成字符串 */
  function decodeText(bytes) {
    return decodeBuffer(bytes).text;
  }

  return {
    decodeBuffer, decodeText, looksGarbled, looksLikeMash,
    scoreText, sniffUtf16Order, CANDIDATES, utf8Lossless
  };
});
