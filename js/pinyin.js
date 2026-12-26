/**
 * NekomiMusicPlayer · 汉字拼音首字母
 *
 * 干什么：把「此去半生」变成 "cqbs"，让用户在搜索框里敲 cqbs 就能找到它。
 *
 * ── 为什么不用一张「汉字 → 拼音」大表 ──
 * 常见做法是内嵌 3755 字的对照表：20KB 起，而且是一份抄来的、没人能验证的数据。
 * 抄错一个字的表现是「某一首歌怎么搜都搜不到」，排查时没人会往那张表上想。
 *
 * ── 这里用什么代替 ──
 * Intl.Collator('zh-Hans-CN-u-co-pinyin') 的排序。Electron/Node 自带完整 ICU，
 * 它按「拼音 → 声调 → 部首笔画」给汉字排序（这是逐字实测出来的，见下），
 * 于是拿 23 个字当界碑二分一下，就知道某个字落在哪个声母组。
 *
 * ── 界碑为什么不是「音序表第一个字」 ──
 * 因为同音字之间还有一级「声调 → 部首笔画」，而这一级**不受 sensitivity 影响**：
 * 实测 sensitivity:'base' / 'accent' / 默认三者分类结果完全一样（都是 0 处不同），
 * 连不带 -u-co-pinyin 扩展的裸 'zh' 也一样。既然同音字之间是可比的，
 * 界碑就必须取每个声母组在 collator 序下的**最小元**，否则组内比界碑小的同音字
 * （比如「栖」比当时用的界碑「期」笔画少）会整片漏进上一组，
 * 表现成「七里香」的首字母算成 plx 而不是 qlx。
 * 所以界碑看起来才这么怪：
 *   阿八擦搭讹发嘎哈讥咖垃妈拿哦趴七然撒他挖夕丫匝
 * 它们不是各组最常见的字，是各组「最小」的字：
 *   阿(7画) < 啊(10画) / 讹(é) < 厄(è) / 撒(sā) < 洒(sǎ) / 八(2画) < 芭(7画)
 *
 * ── 界碑是怎么标定出来的 ──
 * 靠一条机器可验的事实：GB2312 一级字库（0xB0A1–0xD7F9）本身就是按拼音排的，
 * 所以按顺序走一遍，声母必须**单调不减**。tools/dev/pinyin-calibrate.mjs 用「音序表组首字」
 * 把字库切成 23 段，用「上一段真最大值 / 下一段真最小值」双向夹逼迭代出界碑，
 * 迭代两次收敛。产物就是下面这个数组，之后由 tools/dev/probe-pinyin.mjs 长期守着：
 * 单调性一破就是界碑或 ICU 变了，立刻红。
 *
 * ── 为什么还要在运行时自检 ──
 * 界碑是在这台机器的 ICU 上标定的。万一哪天 Electron 换了 ICU 行为，
 * 界碑会静默错位 —— 而错位的表现是「敲 cqbs 搜不到此去半生」，
 * 一个没人会怀疑到排序规则上的症状。所以 getCollator() 里当场验 45 次比较，
 * 验不过就整个降级成「没有首字母搜索」：宁可少一个功能，不要给错的结果。
 *
 * ── 已知边界（写清楚，免得下次有人当成 bug 来修）──
 *   · 多音字只能取 ICU 给的那一个读音：「长」→ z（长大），不区分「长城」/「长大」
 *   · 生僻字（二级字库、扩展 A/B 区）落在凑合的位置，可能判错，也可能判不出
 *   · 只有首字母，没有全拼 —— 想支持「ciqubansheng」得另外加数据表
 *   这三条都不影响「敲声母能搜到」这个主用例。
 */

/**
 * 每个声母组在 collator 序下的最小元，与 HEAD_LETTERS 一一对应，必须严格递增。
 * 改动前先跑 tools/dev/pinyin-calibrate.mjs 重新标定，改完跑 probe-pinyin.mjs 验。
 */
export const HEAD_CHARS = [
  '阿', '八', '擦', '搭', '讹', '发', '嘎', '哈', '讥', '咖', '垃', '妈',
  '拿', '哦', '趴', '七', '然', '撒', '他', '挖', '夕', '丫', '匝',
];

/** 和 HEAD_CHARS 一一对应的声母（i / u / v 不作声母，所以没有） */
export const HEAD_LETTERS = [
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'q', 'r', 's', 't', 'w', 'x', 'y', 'z',
];

let collator = null;
let collatorTried = false;

/** 单字判组。不含自检，也不进缓存 —— 只给 getCollator 的界碑自检和 initialOfChar 用。 */
function rawInitial(c, ch) {
  const code = ch.codePointAt(0);
  /* 只认汉字：ASCII 不进首字母串，这样 "七里香 (Live)" 是 qlx 而不是 qlxlive，
     敲 qlx 不会被 "(Live)" 里的 l 干扰；扩展区（>0x9FFF）一律不猜。 */
  if (code < 0x3400 || code > 0x9fff) return '';
  /* 界碑是升序的，所以二分：找最后一个 <= ch 的界碑。
     （线性找也行，但一首歌名十来个字、几千首歌就是几十万次比较，
     二分把它从 23 次降到 5 次。） */
  let lo = 0, hi = HEAD_CHARS.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (c.compare(HEAD_CHARS[mid], ch) <= 0) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found < 0 ? '' : HEAD_LETTERS[found];
}

/**
 * 拿到按拼音排序的 collator，并当场把 23 个界碑验一遍。验不过返回 null。
 *
 * 验两件事，都是 45 次比较以内：
 *   ① 每个界碑判回自己那一组（界碑被挪动 → 立刻发现）
 *   ② 23 个界碑严格递增（数组被误排成 Unicode 序 / ICU 换行为 → 立刻发现）
 * 拿不到 collator（老内核没有拼音排序）同样返回 null。
 *
 * 调用方一律把 null 降级成「没有首字母」，绝不让搜索功能因为一个 Intl 特性缺失就整个坏掉。
 */
function getCollator() {
  if (collatorTried) return collator;
  collatorTried = true;
  try {
    const c = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { usage: 'sort', sensitivity: 'base' });
    for (let i = 0; i < HEAD_CHARS.length; i++) {
      if (rawInitial(c, HEAD_CHARS[i]) !== HEAD_LETTERS[i]) return null;
      if (i && c.compare(HEAD_CHARS[i - 1], HEAD_CHARS[i]) >= 0) return null;
    }
    collator = c;
  } catch (_) { collator = null; }
  return collator;
}

/** 单字缓存。一首歌名里重复的字很多，曲库几千首时这一步省下的是几十万次比较 */
const charCache = new Map();

/** 一个字的声母。非汉字 / 拿不到 → 返回 '' */
export function initialOfChar(ch) {
  if (!ch) return '';
  const hit = charCache.get(ch);
  if (hit !== undefined) return hit;
  const c = getCollator();
  const out = c ? rawInitial(c, ch) : '';
  if (charCache.size > 6000) charCache.clear();
  charCache.set(ch, out);
  return out;
}

/** 一整串的拼音首字母。没有汉字 → 返回 ''（不是原串，见 rawInitial 的说明） */
export function initialsOf(s) {
  const str = String(s == null ? '' : s);
  let out = '';
  for (const ch of str) {
    const c = initialOfChar(ch);
    if (c) out += c;
  }
  return out;
}

/**
 * 给回归和自检用的入口：确认这个环境拿得到拼音 collator，且界碑全部验过。
 * 返回 false 不算错误（只是没首字母搜索），但回归里要把这件事说出来 ——
 * 免得「探针悄悄跳过」被当成「全绿」。
 */
export function pinyinAvailable() {
  return !!getCollator();
}
