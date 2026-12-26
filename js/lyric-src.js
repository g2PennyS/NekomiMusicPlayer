/* ============================================================
   lyric-src.js · 歌词「换前 / 换后」怎么选
   ============================================================

   一首歌可能同时有两份歌词：
     · **换前**（orig）—— 文件里内嵌的，或同目录的 .lrc。是用户自己带进来的。
     · **换后**（net） —— 联网补回来的那份（也可能用户手动指定过）。

   以前是「有内嵌就用内嵌，内嵌没有才用补回来的」这条固定顺序，
   面板右上角只是个**说明标签**（"补回来的歌词"），用户没法自己选。
   现在那个标签变成一个**切换器**，两份都在时可以直接换。

   ── 为什么单独一个模块 ─────────────────────────────────────
   "两份都在时默认用哪一份""用户切过之后记不记住""只有一份时该显示什么"
   这三件事全是**返回值**，静态断言答不了（MEMORY 失效模式 24）。
   判据 tools/dev/judge-meta-replace.mjs 直接 import 这个文件跑真值。

   ── 默认口径（刻意保持和 v2.4.9 之前一致）───────────────────
   没切过的时候：**换前优先**。也就是说这个功能是"多一个选择"，
   不是"偷偷换掉用户原来的歌词"。用户说过「有内嵌的别乱动」，
   这条默认值就是那句话的代码版。
   ============================================================ */

export const SRC_ORIG = 'orig';
export const SRC_NET = 'net';

/** 两份来源各自的默认说法（只有一份时，标签仍按这个显示，信息不丢） */
export const SRC_LABEL = {
  [SRC_ORIG]: '原词',
  [SRC_NET]: '补回来的'
};

/** 把存在 localStorage 里的偏好洗成合法值。认不出来就当"没切过"（空串）。 */
export function normalizePref(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === SRC_ORIG || s === 'orig' || s === 'before' || s === '换前') return SRC_ORIG;
  if (s === SRC_NET || s === 'net' || s === 'after' || s === '换后') return SRC_NET;
  return '';
}

/**
 * 这一首该显示哪一份。
 *
 * @param {{hasOrig:boolean, hasNet:boolean, pref?:string}} p
 * @returns {'orig'|'net'|''}  空串 = 两份都没有
 */
export function pickSource({ hasOrig, hasNet, pref } = {}) {
  const o = !!hasOrig;
  const n = !!hasNet;
  const want = normalizePref(pref);
  /* 切过：按用户的选择走；但他选的那份这一首没有 → 回落到另一份
     （而不是给他一片空白 —— "没有"和"我不想要"是两件事）。 */
  if (want === SRC_NET) return n ? SRC_NET : (o ? SRC_ORIG : '');
  if (want === SRC_ORIG) return o ? SRC_ORIG : (n ? SRC_NET : '');
  /* 没切过：换前优先（保持既有行为） */
  if (o) return SRC_ORIG;
  if (n) return SRC_NET;
  return '';
}

/**
 * 右上角该画哪几个档。
 *
 * 两份都在 → 两颗可点的 chip；
 * 只有一份 → 一颗（**不可点**，但照样显示，保留"这份是从哪来的"这个信息）；
 * 都没有 → 空数组（调用方画"未找到"）。
 *
 * @returns {Array<{src:string, label:string, on:boolean, canSwitch:boolean}>}
 */
export function chipsFor({ hasOrig, hasNet, active } = {}) {
  const o = !!hasOrig;
  const n = !!hasNet;
  const act = active || pickSource({ hasOrig: o, hasNet: n });
  const both = o && n;
  const out = [];
  if (o) out.push({ src: SRC_ORIG, label: SRC_LABEL[SRC_ORIG], on: act === SRC_ORIG, canSwitch: both });
  if (n) out.push({ src: SRC_NET, label: SRC_LABEL[SRC_NET], on: act === SRC_NET, canSwitch: both });
  return out;
}

/**
 * 切换时该记什么。只有"两份都在"才需要记 ——
 * 只有一份的时候点它没有意义，记下来反而会在以后那份出现时
 * 莫名其妙地把默认值改掉。
 */
export function prefAfterSwitch({ hasOrig, hasNet, src } = {}) {
  if (!hasOrig || !hasNet) return '';
  const s = normalizePref(src);
  return s || '';
}
