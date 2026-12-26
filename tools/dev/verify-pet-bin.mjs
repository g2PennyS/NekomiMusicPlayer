/**
 * verify-pet-bin.mjs · 验桌宠素材真在 asar 里且**字节完整**。
 *
 * 为什么必须有这一步：asar 是二进制容器，**文本标记查不出它**。
 * verify-asar 跑 500+ 条 mustHave 标记全绿，也不能证明 GIF 真在里面 ——
 * 标记验的是 js/css 的内容，PNG/GIF 是二进制。
 * 反过来「条目在表里」也不等于「字节对」：条目在但内容被截零，
 * 或者GIF 少了一半帧，运行时只表现为「宠物不动 / 变空白」，零报错。
 *
 * ⚠️ 两条 API 的约定不一样（这里踩过一次）：
 *   listPackage  在 Windows 上返回**带前导分隔符**的 "\assets\pet\pet-48.png"；
 *   extractFile 要**反斜杠、且不带前导分隔符** —— "assets\pet\pet-48.png" 才认。
 *   照 listPackage 的原样传（带前导 \）会抛 "was not found"。
 *   根目录文件（"metadata-net.js"）两种写法都能过，所以斜杠差异在根目录上显不出来，
 *   第一次踩到的是**子目录里的素材**。
 *
 * 用法：node tools/dev/verify-pet-bin.mjs [构建目录]
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

const dir = process.argv[2] || require('../../package.json').build.directories.output;
const f = path.join(dir, 'win-unpacked', 'resources', 'app.asar');
if (!fs.existsSync(f)) { console.error('找不到 ' + f); process.exit(2); }

const list = asar.listPackage(f).map((p) => p.replace(/\\/g, '/').replace(/^\//, ''));

function extract(want) {
  const hit = list.find((p) => p === want || p.endsWith('/' + want));
  if (!hit) return { err: '不在 asar 条目表里' };
  try { return { buf: asar.extractFile(f, hit.replace(/\//g, '\\')) }; }
  catch (e) { return { err: 'extractFile 失败：' + e.message }; }
}

let bad = 0;

/* ── PNG：验签名 + IEND 末块 ── */
for (const w of ['assets/pet/pet-48.png', 'assets/pet/pet-96.png']) {
  const r = extract(w);
  if (r.err) { console.log('MISSING  ' + w + '  ' + r.err); bad++; continue; }
  const buf = r.buf;
  const sig = buf.subarray(0, 8).toString('hex');
  const ok = sig === '89504e470d0a1a0a';
  /* PNG 末块：长度(4) + 类型 "IEND"(4) + CRC(4)。IEND 类型字节 = 49 45 4E 44
     （ae426082 是它的 CRC，别写混 —— 写混的话这条断言恒红而没人知道为什么）。 */
  const iend = buf.subarray(-8, -4).toString('hex') === '49454e44';
  console.log((ok && iend ? 'OK  ' : 'BAD ') + w.padEnd(24) + String(buf.length).padStart(7)
    + ' bytes  签名=' + (ok ? '对' : '错(' + sig + ')')
    + '  末块=' + buf.subarray(-8, -4).toString('hex') + (iend ? '(IEND 对)' : '(不是 IEND)'));
  if (!ok || !iend) bad++;
}

/* ── GIF：验签名 + 帧数 + 总时长 ──
   为什么帧数与时长也要验：「文件在包里」不代表「动画是完整的」。
   少一半帧的 GIF 能正常显示，只是动作快了一倍 —— 用户看不出是坏了，
   而任何只看「文件存在」的检查都是绿的。 */
for (const [w, frames, ms] of [
  ['assets/pet/1x/stand.gif', 73, 2920],
  ['assets/pet/1x/drop.gif', 73, 2920],
  ['assets/pet/stand.gif', 73, 2920],
  ['assets/pet/drop.gif', 73, 2920]
]) {
  const r = extract(w);
  if (r.err) { console.log('MISSING  ' + w + '  ' + r.err); bad++; continue; }
  const buf = r.buf;
  const sig = buf.subarray(0, 3).toString('ascii');
  const g = sig === 'GIF';
  /* 逐帧走块：GIF89a 的结构是 header → 逻辑屏描述符 → [全局色表] →
     (扩展块 | 图像描述符 + [局部色表] + LZW 数据)* → trailer 0x3B。 */
  let n = 0, total = 0, p = 13, okParse = true;
  const gct = (buf[10] & 0x80) ? 3 * (1 << ((buf[10] & 0x07) + 1)) : 0;
  p += gct;
  while (p < buf.length) {
    const b = buf[p];
    if (b === 0x3b) break;                       // trailer
    if (b === 0x21) {                             // 扩展块
      if (buf[p + 1] === 0xf9) {                  // graphic control：含 delay
        total += buf[p + 4] * 10;/* delay 单位是 1/100 秒 */
      }
      p += 2;
      while (p < buf.length && buf[p] !== 0) p += buf[p] + 1;
      p += 1;
      continue;
    }
    if (b !== 0x2c) { okParse = false; break; }    // 图像描述符
    n++;
    const lct = (buf[p + 9] & 0x80) ? 3 * (1 << ((buf[p + 9] & 0x07) + 1)) : 0;
    p += 10 + lct;
    p += 1;                                        // LZW 最小码长
    while (p < buf.length && buf[p] !== 0) p += buf[p] + 1;
    p += 1;
  }
  const okG = g && okParse && n === frames && Math.abs(total - ms) <= 40;
  console.log((okG ? 'OK  ' : 'BAD ') + w.padEnd(24) + String(buf.length).padStart(7)
    + ' bytes  签名=' + (g ? 'GIF' : '错(' + sig + ')')
    + '  ' + n + ' 帧（期望 ' + frames + '）'
    + '  ' + total + 'ms（期望 ' + ms + '，容差 40）');
  if (!okG) bad++;
}

/* ── WebP：验 RIFF/VP8X 签名 + 帧数 + 总时长 ──
   ★ v2.3.9 新增。为什么要单独验 WebP：
     GIF 那段验的是「兜底格式」，而**主格式是 WebP**（<source type="image/webp">）。
     v2.3.9 加了抗锯齿 + 抽帧（73 帧 → 37 帧、40ms → 80ms），
     而抽帧最典型的静默 bug 是「抽了帧但忘了把时长也乘 step」
     —— 那样动画会快一倍，任何「文件存在」「能显示」的检查都是绿的，
     只有盯着一段完整的呼吸循环才看得出来。
     所以这里把帧数与总时长都钉死。
   ★ 期望值的两条来源必须一致：
     帧数 = 73 / step（step 见 pet-webp.py --step）
     总时长 = 2920ms（抽帧不改变一轮的总时长，这是抽帧无损的前提）
   ── ANMF 块布局（RIFF 内部）：
       'ANMF'(4)  payload_size(4)
       frame_x(3) frame_y(3) w-1(3) h-1(3)
       duration(3)   ← ★ 每帧自己的时长，单位 ms，24bit 小端
       flags(1) + reserved(1) + ALPH/VP8/VP8L 数据
     所以帧数 = ANMF 块出现次数，总时长 = 各块 duration 之和。 */
const WEBP_EXPECT = [
  // [包内路径, 帧数, 总时长ms]
  ['assets/pet/1x/stand.webp', 37, 2960],
  ['assets/pet/1x/drop.webp', 37, 2960],
  ['assets/pet/stand.webp', 37, 2960],
  ['assets/pet/drop.webp', 37, 2960]
];
for (const [w, frames, ms] of WEBP_EXPECT) {
  const r = extract(w);
  if (r.err) { console.log('MISSING  ' + w + '  ' + r.err); bad++; continue; }
  const buf = r.buf;
  const riff = buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  let n = 0, total = 0, p = 12, okParse = true;
  while (p + 8 <= buf.length) {
    const fourcc = buf.subarray(p, p + 4).toString('ascii');
    /* 块大小是 LE32，但 WebP 块**不按字对齐**（没有 padding 字节），
       所以下一个块就在 p+8+size —— 这里加不对齐位会一路错到解析失败。 */
    const sz = buf[p + 4] | (buf[p + 5] << 8) | (buf[p + 6] << 16) | (buf[p + 7] << 24);
    if (fourcc === 'ANMF') {
      n++;
      /* duration 在块内偏移 20..22（8 头 + 4×3 坐标尺寸 = 20） */
      total += (buf[p + 20] | (buf[p + 21] << 8) | (buf[p + 22] << 16));
    }
    p += 8 + sz;
    if (sz <= 0) { okParse = false; break; }
  }
  /* 容差 40ms：GIF 那段也是 40 —— 帧长换算有舍入，不要卡成必须精确相等 */
  const okW = riff && okParse && n === frames && Math.abs(total - ms) <= 40;
  console.log((okW ? 'OK  ' : 'BAD ') + w.padEnd(24) + String(buf.length).padStart(7)
    + ' bytes  签名=' + (riff ? 'RIFF/WEBP' : '错(' + buf.subarray(0, 4).toString('ascii') + ')')
    + '  ' + n + ' 帧（期望 ' + frames + '）'
    + '  ' + total + 'ms（期望 ' + ms + '，容差 40）');
  if (!okW) bad++;
}

console.log(bad ? '\n★ ' + bad + ' 项不对'
  : '\n桌宠素材（4 GIF + 4 WebP + 2 PNG）都在包里且字节完整');
process.exit(bad ? 1 : 0);
