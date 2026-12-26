/* ============================================================
   meta-replace.js · 「一键替换曲库信息」
   ============================================================

   把联网补回来的元数据**写进曲库**（而不是只躺在缓存里），
   并且在写之前留一份**可还原的备份**。

   ── 为什么单独一个模块（而不是塞进 app.js）────────────────────
   这里全是**纯逻辑**：给一批曲目 + 补全账本，算出「哪几首要改什么」。
   不碰 DOM、不碰网络、不碰 localStorage。
   判据（tools/dev/judge-meta-replace.mjs）直接 import 本文件跑真值 ——
   这类 bug 全藏在返回值里（"该不该改标题""空字段算不算改""备份漏了哪个字段"），
   静态断言一个都答不了。

   ── 三条硬规则（每一条都对应一个会让用户骂人的场景）──────────
   ① **歌名只改「看得出是整串」的**：
      只有「标题来自文件名」或「标题里本来就带分隔符」时，才把
      「张敬轩 - 樱花树下」改成「樱花树下」。
      用户自己在标签里写的名字（哪怕跟网易云不一样）一律不动 ——
      他写的就是他要的。判据里那条「用户自定义的名字不被改」守的就是这个。
   ② **只填空，不覆盖**：艺人 / 专辑 / 年份，本地有值就不碰（空和"脏值"除外）。
      和 autoFetch 里的 tagPatch 同一个口径：补全是填空，不是改写。
   ③ **备份先于写入**：备份没写成功就一个字段都不许改（见 app.js 的调用顺序）。
      备份里只存**改前/改后的白名单字段**，不含任何音频或图片内容。
   ============================================================ */

/** 允许替换的字段。顺序就是弹窗里展示的顺序（标题最显眼，放最前）。 */
export const REPLACE_FIELDS = ['title', 'artist', 'albumArtist', 'album', 'year'];

/**
 * 手改层（track._ov）里所有字段 —— **必须和 js/library.js 的 OV_FIELDS 一致**。
 *
 * 为什么这里要单独列一份（而不是直接 import OV_FIELDS）：
 *   `setTrackInfo()` 是**整份覆盖** _ov：patch 里没给的字段会被当成
 *   "不再覆盖"而回落到文件原值。所以合并/备份/还原时，凡是不在这次替换
 *   范围内的字段（典型是 genre）**也必须带上**，否则「一键替换」会顺手
 *   抹掉用户手改过的流派 —— 一次"帮忙"变成一次数据丢失。
 */
export const OV_KEEP = ['title', 'artist', 'album', 'albumArtist', 'genre', 'year'];

/** 字段的中文名（弹窗、toast、备份文件里都用这套说法，别各写一份） */
export const FIELD_LABEL = {
  title: '歌名',
  artist: '艺人',
  albumArtist: '专辑艺人',
  album: '专辑',
  year: '年份'
};

/**
 * 艺人字段里的**占位符**——不算真艺人。
 *
 * 为什么要单独判：本地拆分拿「艺人对哪一侧」当唯一依据，
 * 而 `t.artist` 在标签读不出来时会被界面显示成「未知艺人」。
 * 拿这种假艺人去对，会把「对上一个不存在的人」当成高置信度信号，
 * 于是「Love-Hate」这种歌名里带横杠的也会被拆坏。
 * 这份名单和 library.js 的 JUNK_TAG 是同一路思路，但那边管「标签能不能用」，
 * 这边只管「能不能拿它当交叉验证的依据」——两件事，别混。
 */
const PLACEHOLDER_ARTIST = new RegExp(
  '^(?:unknown\\s*artist|untitled|no\\s*title|various\\s*artists?|va'
  + '|未知|未知艺人|未知歌手|未命名|无名|佚名|不详|群星|华语群星)$', 'i');

/** 这个艺人值能不能拿来做交叉验证（占位符/空/纯空白都不行） */
export function isUsableArtist(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return false;
  return !PLACEHOLDER_ARTIST.test(s);
}

/**
 * 本地就能把「艺人 - 歌名」整串拆成纯歌名吗？（**一次网络都不发**）
 *
 * ── 为什么需要这条路（v2.5.5）──────────────────────────────────
 *   用户报「这些曲名还是没改格式」。查下来发现两条路都堵着：
 *     ① 一键替换要求账本里有纯歌名，而纯歌名只有**联网查过**才有；
 *     ② 联网那条路要用户自己去点「扫描全库」，补完才会弹窗问要不要写。
 *   → 用户只是打开应用、放了几首歌，弹窗从来没出现过，
 *     纯歌名就一直躺在账本里，曲库显示的还是文件名那串。
 *   实测证据：账本 19 条里 16 条有纯歌名（含「樱花树下」「大哥」），
 *     而 `%APPDATA%/an-player/meta-backup/` **根本不存在**
 *     ⇒「一键替换」一次都没成功执行过。
 *
 * ── 拆分方向：中文曲库**两种约定混在一起**──────────────────────
 *   「张敬轩 - 樱花树下」是 **艺人 - 歌名**（西式约定）；
 *   「一人之境 - 林家谦」是 **歌名 - 艺人**（中文常见）。
 *   同一个曲库里两种都有，所以**不能假定哪一侧是歌名**。
 *   （GitHub 上现成的 trackparse 就是栽在这里：它对中文文件名方向是反的，
 *     实测把「一人之境 - 林家谦」拆成 title=林家谦。详见 README。）
 *
 *   唯一可靠的本地信号是曲库自带的**艺人字段**：
 *     哪一侧跟艺人对得上，那一侧就是艺人，**另一侧就是歌名**。
 *   拿真实曲库 19 条逐个验过，这条规则 100% 命中、无一例外。
 *
 * ── 三道闸（少一道就会拆坏歌）────────────────────────────────
 *   ① 形态必须像整串（looksLikeCombined）——「Love-Hate」「标准录音 10」不碰；
 *   ② 艺人字段必须可用（非空、非「未知艺人」这类占位符）；
 *   ③ **只有一侧**对得上才动手 —— 两侧都对得上或都对不上，一律不敢猜。
 *     对不上的典型就是歌名里带横杠的；两侧都对得上说明信息不足。
 *
 * @param {object} t 曲目
 * @returns {string|null} 纯歌名；没把握就返回 null（调用方必须当成「不改」）
 */
export function localSplitTitle(t, knownArtists) {
  const cur = String((t && t.title) || '').trim();
  if (!cur) return null;
  if (!looksLikeCombined(cur)) return null;
  const m = cur.match(/^(.{1,60}?)\s*[-–—－]\s*(.{1,60})$/);
  if (!m) return null;
  const a = m[1].trim();
  const b = m[2].trim();
  if (!a || !b) return null;

  /* 艺人候选 = 自己的 + 曲库里其他歌的（第二级信号，见函数注释）。
     用 Set 去重：同一个艺人会有「张敬轩」「张敬轩 」两种写法。 */
  const pool = new Set();
  for (const s of [t && t.artist, t && t.albumArtist]) {
    const v = String(s == null ? '' : s).trim();
    if (v) pool.add(v);
  }
  if (knownArtists) {
    for (const s of knownArtists) {
      const v = String(s == null ? '' : s).trim();
      if (v) pool.add(v);
    }
  }
  const arts = Array.from(pool).filter((s) => isUsableArtist(s));
  if (!arts.length) return null;

  const la = loose(a);
  const lb = loose(b);
  /* 一侧算「对得上艺人」的三种形态：
       · 完全相等            —— 「张敬轩」对「张敬轩」
       · 艺人侧以它开头      —— 「李克勤王赫野」对 albumArtist「李克勤」
                                  （一行里把两个艺人拼在一起的常见文件名）
       · 艺人侧以它结尾      —— 同上，只是顺序反过来
     要求艺人那一串至少 2 个字符：单字（「张」）太容易误命中。 */
  const hit = (side, art) => {
    const x = loose(art);
    if (x.length < 2) return false;
    return x === side || side.startsWith(x) || side.endsWith(x);
  };
  const aIsArt = arts.some((x) => hit(la, x));
  const bIsArt = arts.some((x) => hit(lb, x));
  if (aIsArt === bIsArt) return null;      // 两侧都对得上 / 都对不上 → 不猜

  const title = aIsArt ? b : a;
  if (!title || /^\d+$/.test(title)) return null;
  /* 拆出来和原来一样 → 没有改动意义，别进计划（弹窗条数才对得上） */
  if (loose(title) === loose(cur)) return null;
  return title;
}

/**
 * 从一批曲目里收集「这个曲库认识哪些艺人」。
 *
 * 只收**可用的**艺人名（占位符、空值都不要），并按 loose 归一去重 ——
 * 同一个艺人会有「张敬轩」「张敬轩 」两种写法，不去重会让候选池虚胖。
 *
 * @param {Array<object>} tracks
 * @returns {string[]} 艺人名（每种写法保留一个代表）
 */
export function collectKnownArtists(tracks) {
  const seen = new Set();
  const out = [];
  for (const t of tracks || []) {
    if (!t) continue;
    for (const s of [t.artist, t.albumArtist]) {
      const v = String(s == null ? '' : s).trim();
      if (!v || !isUsableArtist(v)) continue;
      const k = loose(v);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(v);
    }
  }
  return out;
}

/** 备份格式版本。以后改了形状就 +1，读旧备份时按版本兼容。 */
export const BACKUP_VERSION = 1;

/**
 * 宽松归一：小写、去掉空格与常见标点。
 * 只用来判「新名字是不是就包含在旧名字里」，不追求和 metadata-net 的
 * normName 完全一致 —— 那边管匹配，这边管**显示要不要动**，是两件事。
 */
export function loose(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[·・.,，。!！?？'"“”‘’()（）[\]【】<>《》_/\\|-]/g, '');
}

/** 标题里带不带「艺人 - 歌名」那种分隔符 */
export function hasSep(title) {
  return /[-–—－]/.test(String(title == null ? '' : title));
}

/**
 * 这个标题**看起来像「艺人 - 歌名」那种整串**吗？
 *
 * ── 为什么不能只看「有没有横杠」（v2.5.3）──────────────────────
 *   原来的闸是 `fromFilename || hasSep(cur)`，两个信号**任一**成立就算整串。
 *   真实曲库一量就露馅：
 *     · 「标准录音 10」  fromFilename=true，但歌名**本来就干净**（文件名里
 *       根本没有「 - 艺人」），拿它当整串 → 白查一轮网络；
 *       更糟的是查回来的 name 万一不同，就会把好名字改坏。
 *     · 「bomb-defuse(csgo)-made-with-Voicemod」 横杠在单词**内部**，
 *       不是分隔符 —— 但 hasSep 只看「有没有横杠」，照样判成整串。
 *
 * ── 所以改成看**形态**（跟 metadata-net.js 的 splitCandidates 同一套尺子）──
 *   ① 整串里只认**一处**分隔符（英文歌名里常有 '-'，全拆会把歌名切碎）；
 *   ② 分隔符两侧都要够长（带空格的那种 ≥2 字符，不带空格的 ≥3 字符
 *      —— 'R&B' / '24-7' 这类会被挡掉）；
 *   ③ 纯数字的音轨号段不算（'01 - 樱花树下' 剥完音轨号就不该出现 '01'）。
 *
 *   「大哥 - 卫兰」「不吐不快-张敬轩」「张敬轩 - 樱花树下」→ 都认；
 *   「标准录音 10」「赤伶」「Map Muzak」→ 都不认。
 */
export function looksLikeCombined(title) {
  const s = String(title == null ? '' : title).trim();
  if (!s || s.length > 120) return false;
  const m = s.match(/^(.{1,60}?)\s*[-–—－]\s*(.{1,60})$/);
  if (!m) return false;
  const a = m[1].trim();
  const b = m[2].trim();
  if (!a || !b) return false;
  /* 无空格的那种 'A-B' 更容易是歌名本身（'Love-Hate'），
     给它更严的门槛：两段都得 ≥3 字符，且不能是纯数字。 */
  const tight = !/\s[-–—－]|[-–—－]\s/.test(s);
  const good = (x) => x.length >= (tight ? 3 : 2) && !/^\d+$/.test(x);
  return good(a) && good(b);
}

/**
 * 新歌名值不值得采纳。
 *
 * @param {object} t 曲目
 * @param {string} name 补回来的歌名（网易云那条候选的 name）
 * @returns {boolean}
 */
export function shouldTakeTitle(t, name) {
  const cur = String((t && t.title) || '').trim();
  const next = String(name || '').trim();
  if (!cur || !next) return false;
  /* 名称没变（去掉空格标点后一样）→ 不算改。少一条"改了但没变"的假动作，
     弹窗里的条数才对得上。 */
  if (loose(cur) === loose(next)) return false;
  /* 只有「看得出是整串」的标题才动：
       ★ v2.5.3：判据从「fromFilename || 有横杠」收紧成「**形态**像整串」
         （looksLikeCombined）。
         原来的写法有个真实漏洞：「标准录音 10」fromFilename=true，
         可它歌名**本来就干净**（文件名里根本没有「 - 艺人」），
         拿它当整串 → 白查一轮网络，查回来的 name 万一不同还会改坏好名字。
         「大哥 - 卫兰」「张敬轩 - 樱花树下」这类形态是明确的，不受影响。 */
  const whole = looksLikeCombined(cur);
  if (!whole) return false;
  /* 而且新名字必须真的**在**旧名字里（"大哥" 在 "大哥卫兰" 里）。
     不包含就说明这是另一个名字，可能是用户自己起的 → 不动。
     这一条把「樱花树下（现场版）」这种也挡住了。 */
  return loose(cur).includes(loose(next));
}

/**
 * 这首歌**值不值得先去联网补一次**（再谈改名）。
 *
 * ── 为什么需要这个函数（v2.5.3）──────────────────────────────
 *   用户报「还是没有改歌曲名，依旧源文件名」。实测下来规则（shouldTakeTitle）
 *   本身是对的，坏的是**流程**：
 *     · 歌名要换成纯歌名，前提是账本里存着「纯歌名」；
 *     · 纯歌名只有**补全过**才会进账本（metadata-net 的 index.json）；
 *     · 没补全过的歌，账本里连条目都没有 → buildPlan 直接跳过它。
 *   于是「一键替换」只能改**已经补过的那少数几首**，其余的静默不动 ——
 *   用户点完一看「歌名还是源文件名」，完全合理。
 *
 *   真实数据实测（44 首曲库 / 16 条账本）：
 *     · 16 首在账本里 → 5 首能换成纯歌名（规则没问题）；
 *     · 28 首不在账本里 → **全部 skippedNoFetch**，其中就包括「大哥 - 卫兰」。
 *   这 28 首不是「匹配不上」，是「压根没查过」——
 *   单独跑一遍补全，28 首里有 8 首首唱全部命中（实测「大哥 - 卫兰」→「大哥」）。
 *
 * ── 所以这里的判断是 ──────────────────────────────────────────
 *   「歌名看起来是整串」 **且** 「账本里没有纯歌名」 → 需要先补全。
 *   两个条件缺一不可：
 *     · 只看「整串」→ 已经补过的会被再查一遍（白跑网络，还可能改掉用户手改的）；
 *     · 只看「账本里没有」→ 那些歌名本来就干净的（标准录音 10 / birds）也会被查。
 */
export function needsFetchBeforeReplace(t, fetched, opts = {}) {
  const keyOf = opts.keyOf || ((x) => String((x && x.path) || '').replace(/\//g, '\\').toLowerCase());
  if (!t) return false;
  const cur = String(t.title || '').trim();
  if (!cur) return false;
  /* ★ 用**同一个**形态判据（looksLikeCombined），跟 shouldTakeTitle 保持一致。
     两处口径不一样会出事：这里判「要查」、那里判「不换」，
     就是白跑一轮网络；反过来两处都宽，就会去查「标准录音 10」这种
     本来就干净的歌。 */
  if (!looksLikeCombined(cur)) return false;
  /* 账本里已经有纯歌名了 → 不用再查（查了也是浪费请求） */
  const f = (fetched || {})[keyOf(t)];
  if (f && String(f.name || '').trim()) return false;
  return true;
}

/**
 * 把曲库分成「要替换的」和「还得先去补全的」。
 *
 * @param {Array<object>} tracks
 * @param {object} fetched 补全账本
 * @param {object} [opts] { keyOf }
 * @returns {{needFetch: Array<object>, ready: Array<object>}}
 */
export function splitForReplace(tracks, fetched, opts = {}) {
  const keyOf = opts.keyOf || ((x) => String((x && x.path) || '').replace(/\//g, '\\').toLowerCase());
  const needFetch = [];
  const ready = [];
  for (const t of tracks || []) {
    if (!t) continue;
    if (needsFetchBeforeReplace(t, fetched, { keyOf })) needFetch.push(t);
    else ready.push(t);
  }
  return { needFetch, ready };
}

/** 本地字段算不算「空」。空串、纯空白算空；脏值（乱码/占位符）也算空 —— 但这里
 *  只做最保守的判断：非空且有实际字符就不算空。 */
export function isEmptyField(v) {
  return !String(v == null ? '' : v).trim();
}

/**
 * 算出一份「替换计划」。
 *
 * @param {Array<object>} tracks 曲目（Library.all() 之类）
 * @param {object} fetched 补全账本：trackKey -> { name, tags, lrc, cover, src }
 * @param {object} [opts]
 * @param {(t:object)=>string} [opts.keyOf] 取账本键（默认用同一套规则：路径小写）
 * @returns {{items: Array<object>, stats: object}}
 */
export function buildPlan(tracks, fetched, opts = {}) {
  const keyOf = opts.keyOf || ((t) => String((t && t.path) || '').replace(/\//g, '\\').toLowerCase());
  const bag = fetched || {};
  const items = [];
  /* v2.5.5 新增 local：本地拆出来的纯歌名条数（不走网络）。
     弹窗要把这条说出来 —— 用户得知道「这 N 首是不联网改的」。 */
  const stats = { scanned: 0, title: 0, local: 0, tags: 0, skippedNoFetch: 0, skippedNoChange: 0 };
  /* 「这个曲库认识哪些艺人」——本地拆分的第二级信号。
     真实曲库实测：44 首里有 3 首整串（「不吐不快-张敬轩」「大哥 - 卫兰」
     「尘埃落定-张敬轩」）**自己的艺人字段是空的**，可同一个曲库里
     另有 5 首歌写着「张敬轩」。「曲库认识张敬轩」本身就是证据。
     ★ 必须先整批收集再逐个拆：边遍历边收集会让「排在后面的歌」
       享受不到「前面的歌刚提供的证据」，结果同一批里前后不一致。 */
  const knownArtists = collectKnownArtists(tracks);

  for (const t of tracks || []) {
    if (!t) continue;
    stats.scanned++;
    const f = bag[keyOf(t)] || null;
    /* 账本里已经有纯歌名 → 以它为准（联网验证过的，优先级高于本地拆分）。
       没有才试本地拆分。两条路给出同一个结果时按账本来，避免「同一首歌
       两次替换得到不同名字」。 */
    const localTitle = (f && String(f.name || '').trim()) ? null : localSplitTitle(t, knownArtists);
    if (!f && !localTitle) { stats.skippedNoFetch++; continue; }

    const before = {};
    for (const k of REPLACE_FIELDS) before[k] = String(t[k] == null ? '' : t[k]);

    const after = Object.assign({}, before);
    const changed = [];

    if (f && f.name && shouldTakeTitle(t, f.name)) {
      after.title = String(f.name).trim();
      changed.push('title');
    } else if (localTitle) {
      after.title = localTitle;
      changed.push('title');
      stats.local++;
    }

    /* f 可能整个不存在（纯本地拆分那条路）—— 那时 tags 也没有，
       但歌名照样能改。这就是「不联网也能整理歌名」的兑现点。 */
    const tags = (f && f.tags) || {};
    for (const k of ['artist', 'albumArtist', 'album', 'year']) {
      const v = String(tags[k] == null ? '' : tags[k]).trim();
      if (v && isEmptyField(before[k])) { after[k] = v; changed.push(k); }
    }

    if (!changed.length) { stats.skippedNoChange++; continue; }

    /* 备份要记住「改之前这首歌有没有手改过」：
       有 _ov 的，还原时把那整份写回去；没有的，还原时 clearTrackInfo
       —— 不能一律写空串，那会在曲库里留下一堆空 _ov。 */
    const ov = t._ov && typeof t._ov === 'object' ? Object.assign({}, t._ov) : null;
    items.push({
      key: keyOf(t),
      path: String(t.path || ''),
      before,
      after,
      changed,
      hadOv: !!ov,
      beforeOv: ov
    });
    if (changed.includes('title')) stats.title++;
    if (changed.some((k) => k !== 'title')) stats.tags++;
  }
  return { items, stats };
}

/**
 * 把一条计划项折成 setTrackInfo 的入参。
 *
 * ★ setTrackInfo 是**整份覆盖** _ov：patch 里没给的字段会被当成"不要覆盖了"
 *   而回落到文件原值。所以这里必须把**已有的手改值**一起带上，
 *   否则「一键替换」会把用户先前手改的流派、标题一起抹掉。
 */
export function mergePatch(item, existingOv) {
  const out = {};
  /* 先把**已有的手改值**整份带上（含 genre）—— 见 OV_KEEP 的解释 */
  for (const k of OV_KEEP) {
    const v = existingOv && existingOv[k] !== undefined ? existingOv[k] : '';
    if (v) out[k] = String(v).trim();
  }
  for (const k of REPLACE_FIELDS) {
    const v = item && item.after ? item.after[k] : '';
    if (v) out[k] = String(v).trim();
  }
  return out;
}

/** 弹窗里那几行摘要。只给前 limit 条示例，其余说「还有 N 首」。 */
export function planSummary(items, limit = 4) {
  const list = Array.isArray(items) ? items : [];
  const head = list.slice(0, Math.max(0, limit)).map((it) => {
    const bits = [];
    if (it.changed.includes('title')) bits.push(`歌名 → ${it.after.title}`);
    const rest = it.changed.filter((k) => k !== 'title')
      .map((k) => `${FIELD_LABEL[k]} ${it.after[k]}`);
    if (rest.length) bits.push(rest.join(' / '));
    const from = it.before.title || it.path.split('\\').pop() || '';
    return `${from}  →  ${bits.join('；')}`;
  });
  return { head, more: Math.max(0, list.length - head.length) };
}

/**
 * 备份文件的载荷。**只写白名单字段**，不整份 dump 曲目 ——
 * 曲目对象里有内嵌歌词、偏移量、播放统计，塞进备份既大又和"还原信息"无关。
 */
export function backupDoc(items, nowIso) {
  const list = (Array.isArray(items) ? items : []).map((it) => ({
    key: String(it.key || ''),
    path: String(it.path || ''),
    before: pickFields(it.before),
    after: pickFields(it.after),
    changed: (it.changed || []).filter((k) => REPLACE_FIELDS.includes(k)),
    hadOv: !!it.hadOv,
    beforeOv: it.hadOv ? pickFields(it.beforeOv, OV_KEEP) : null
  }));
  return {
    app: 'AnPlayer',
    kind: 'meta-replace-backup',
    version: BACKUP_VERSION,
    exportedAt: String(nowIso || new Date().toISOString()),
    /* 写清楚备份里有什么、没有什么 —— 用户拿到这个文件能自己判断能不能外传 */
    contentPolicy: 'metadata-only-no-audio-no-cover',
    count: list.length,
    items: list
  };
}

function pickFields(o, fields = REPLACE_FIELDS) {
  const out = {};
  const src = o || {};
  for (const k of fields) {
    const v = src[k];
    if (v !== undefined && v !== null && String(v).trim()) out[k] = String(v).trim();
  }
  return out;
}

/**
 * 校验一份备份（还原前必须过）。
 *
 * 为什么要校验形状而不是 try/catch 兜住：
 *   备份可能被用户手工编辑过、被别的版本覆盖过。一条不合格就**整份拒绝**，
 *   宁可什么都不做，也不要"还原了一半" —— 那是最难收拾的状态。
 *
 * @returns {{ok:boolean, error?:string, items?:Array}}
 */
export function validateBackup(doc) {
  if (!doc || typeof doc !== 'object') return { ok: false, error: '备份内容不是对象' };
  if (doc.app !== 'AnPlayer' || doc.kind !== 'meta-replace-backup') {
    return { ok: false, error: '这不是本应用的替换备份' };
  }
  const v = Number(doc.version);
  if (!Number.isFinite(v) || v < 1 || v > BACKUP_VERSION) {
    return { ok: false, error: `备份版本 ${doc.version} 不认识` };
  }
  if (!Array.isArray(doc.items)) return { ok: false, error: '备份里没有条目' };
  for (const it of doc.items) {
    if (!it || typeof it !== 'object') return { ok: false, error: '条目不是对象' };
    if (!String(it.path || '').trim() && !String(it.key || '').trim()) {
      return { ok: false, error: '有条目既没有路径也没有键' };
    }
    if (it.before !== undefined && (typeof it.before !== 'object' || it.before === null)) {
      return { ok: false, error: '条目的 before 字段坏了' };
    }
  }
  return { ok: true, items: doc.items };
}

/**
 * 还原：对一条备份项，该往 setTrackInfo 里写什么。
 *
 * - 替换前**有**手改 → 把那份 _ov 原样写回去（用户自己的值要回来）
 * - 替换前**没有**手改 → 返回 null，调用方用 clearTrackInfo 彻底回落到文件标签
 *   （写空串只会在曲库里留一个空 _ov，看着像"还有手改"）
 */
export function restorePatch(item) {
  if (!item) return null;
  if (!item.hadOv) return null;
  const ov = item.beforeOv || {};
  const out = {};
  for (const k of OV_KEEP) {
    const v = ov[k];
    if (v !== undefined && v !== null && String(v).trim()) out[k] = String(v).trim();
  }
  return Object.keys(out).length ? out : null;
}
