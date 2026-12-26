/* ============================================================
   metadata-net.js · 封面 / 歌词的联网补全（网易云明文 Web API）

   主进程模块（CommonJS），被 electron-main.js require。
   之所以独立成文件而不是塞进 electron-main.js，是为了**能被真跑一遍**：
   createMetaStore({ dir }) 允许把落盘目录指到临时目录，
   于是 tools/probe-netease.mjs 可以在纯 Node 下拿真接口、
   拿真曲目信息跑完整条链路，不需要启动 Electron。

   ── 为什么网络必须在主进程发 ────────────────────────────────
   1) 页面挂在 http://127.0.0.1:18742 上，CSP 的 connect-src 只放行 'self'；
   2) 这套老接口**只走明文 http（80 端口）**，从页面发出去会被当混合内容拦掉；
   3) 顺带绕开 CORS。

   ── 接口（实测复现自 RPlayer 抓包报告第 7 节）────────────────
   ① POST http://music.163.com/api/cloudsearch/pc/
      body: offset=0&s=<关键词>&type=1&limit=<n>
      → result.songs[]：id / name / ar[].name / al.picUrl / al.name / dt(毫秒)
   ② POST http://music.163.com/api/song/lyric/?os=linux&lv=-1&kv=-1&tv=-1&id=<id>
      → lrc.lyric（原文）/ tlyric.lyric（翻译）/ klyric.lyric（罗马音）
   ③ GET  <al.picUrl>?param=1000y1000  → 1000×1000 方形 jpg（实测约 98 KB）

   ── 补全范围 ──────────────────────────────────────────────
   封面 + 歌词 + **歌曲信息**（专辑名 / 艺人 / 发行年份）共用同一次搜索，
   所以「顺手把缺的标签补上」不需要多发一个请求。信息只填**本地为空**
   的字段（见 tagPatch）：用户自己校正过的值不能被我们改回去。
   流派和音轨号这套接口不给，就空着 —— 猜出来的比没有更糟。

   ── 两条设计底线 ────────────────────────────────────────────
   · **宁可不下，也不能下错。** 错封面比没封面糟糕得多，而且可能很久才被
     发现。所以搜索结果一律本地重新按「歌名 + 艺人 + 时长」打分，
     不达标就报 nomatch，绝不将就。
   · **默认不写进用户的音乐文件夹。** 在别人的曲库里凭空多出
     <歌名>.lrc / cover.jpg 是不可逆的惊讶。默认全部落进应用数据目录；
     歌词额外给一个「写进歌曲旁边」的选项（图片不开这个口子 —— 往曲库
     丢图片的风险更大）。
   ============================================================ */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
/* 乱码判定和渲染进程共用同一份（charset.js 是双模：CJS 下 module.exports，
   浏览器下挂 globalThis）。搜之前先看看艺人字段是不是乱码 ——
   乱码艺人塞进关键词，两边都是零候选，整首歌就永远补不上了。 */
const CS = require('./charset.js');

/**
 * 「这个字段等于没有」的占位符名单。
 *
 * ★★ 为什么必须有这一份（v2.4.8，用户报「人名+曲名 认不出元数据」的根因之一）：
 *   UI 层在没有艺人时**不会留空**，而是写「未知艺人」（js/library.js 的
 *   `displayArtist`：`t.artist || t.albumArtist || '未知艺人'` —— 那句话是
 *   给**显示**用的）。而旧的补全流程把 displayArtist 的结果当成艺人发过来，
 *   于是「未知艺人」一路进到这里，被 `matchOk` / `kugouOk` 当成**真艺人**
 *   去和候选的真歌手比对：
 *
 *     ta = '未知艺人'，候选艺人 = '张敬轩' → 对不上
 *     → 代码落到「同名不同歌才放行」那一支：`return ns === nt`
 *     → 要求候选歌名**完全等于本地标题**
 *       （'樱花树下' === '张敬轩樱花树下'）→ 永远为假 → 全灭。
 *
 *   实测同一个候选（樱花树下 / 张敬轩 / 252s）：
 *     artist:''          → matchOk = true
 *     artist:'未知艺人'   → matchOk = false，kugouOk = false
 *   —— 这一份名单让哨兵回到「等于没有」，判定层不再拿它当名字用。
 *   它和「js/app.js 不再发 displayArtist」是**两道独立的闸**：
 *   只修上游，任何别处（脚本、旧存档、将来的新入口）再送一次哨兵就又坏；
 *   只修这里，关键词里仍然会多一个「未知艺人」的噪声词。
 *
 * ⚠ 只认**明确的占位符**，不猜真名：「未知」开头的都算，
 *   「无名氏」这种可能是乐队的真名，所以只收单字「无名」和「佚名」。
 * ⚠ 空串**不在此列**（valueUnusable 对空返回 false）—— 调用方靠
 *   `ta && ...` 判空，两个语义不能混（空 ≠ 脏）。
 */
const SENTINEL = /^(?:未知|未知艺人|未知歌手|未知艺术家|未知专辑|未知作者|未知名字|未知歌手\/艺术家|无名|佚名|不详|未命名|群星|合辑|多位艺人|unknown|unknown\s*(?:artist|singer|album|title)|no\s*artist|various\s*artists|n\/?a|none|null|nil|undefined)$/i;

/** 这个值像不像「人写的」？空值不算脏。 */
function valueUnusable(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return false;
  if (SENTINEL.test(s)) return true;
  if (CS && CS.looksGarbled && CS.looksGarbled(s)) return true;
  if (CS && CS.looksLikeMash && CS.looksLikeMash(s)) return true;
  return false;
}

/**
 * 从「艺人 - 歌名」这种整串标题里，把**两段分别**当作可能的歌名。
 *
 * ★★ 为什么这件事必须做（v2.4.8，用户原话：
 *   「为什么有些人名+曲名/曲名+人名便无法正确识别歌曲元数据」）：
 *
 *   曲库里这两种命名同时存在，而且**没有任何可靠信息能区分**：
 *     张敬轩 - 樱花树下.mp3      → 人 - 歌
 *     一人之境 - 林家谦.mp3      → 歌 - 人
 *   所以扫描层**故意不拆**（js/library.js 的 titleFromFileName 有长注释），
 *   整串当了标题、艺人留空。这是对的 —— 猜错就是把歌名和艺人调个个儿。
 *
 *   但整串进搜索词是有代价的：多出来的那个词会把召回排序带偏。
 *   实测「周杰伦 - 晴天」前 10 条**全是**翻唱 / 钢琴版 / DJ 版
 *   （唯一的原唱在 limit=30 的第 30 位），配上 5 秒时长闸 = 全灭。
 *
 * ★ 解法不是「猜哪个是歌名」，而是**两段都当歌名各试一次**：
 *   不猜就不会猜错，而纯歌名一定在这两段里 —— 无论原始顺序是哪种。
 *   命中之后仍然要过 matchOk / kugouOk（歌名 + 时长 + 艺人），
 *   所以多试一档不会带来错配，只会多一次请求。
 *   调用方是顺序 for，前面档位命中就 break，所以这档**只在前面都不中时**才发。
 *
 * ⚠ 只认「横线类」分隔符，且只拆**第一处**：
 *   英文歌名里常有 '-'（如 'Love - Hate'），全拆会把歌名切碎；
 *   而按第一处拆、两段都试，切碎的那一段最多搜不到，不会误配。
 * ⚠ 两段都要 ≥2 字符：'01 - 樱花树下' 剥完音轨号后本来就不该出现 '01'；
 *   留着这条下限是防「A - B」这种真的只有单字母的脏标题。
 * ⚠ 长度上限 60：整段歌词被塞进标题时（tagValueUnusable 会拦，但这里也不该拆）。
 */
function splitCandidates(title) {
  const s = String(title == null ? '' : title).trim();
  if (!s || s.length > 120) return [];
  /* 分隔符两侧的空格可有可无：'A - B' / 'A-B' / 'A – B' / 'A－B' 都要认。
     但 'A-B' 这种无空格的只在**两段都够长**时才拆（见下面 filter），
     否则 'R&B'（含 & 不在此列）、'24-7' 之类会被误拆成两段。 */
  const m = s.match(/^(.{1,60}?)\s*[-–—－]\s*(.{1,60})$/);
  if (!m) return [];
  const a = m[1].trim();
  const b = m[2].trim();
  /* 无空格的那种 'A-B' 更容易是歌名本身（'Love-Hate'），
     给它更严的门槛：两段都得 ≥3 字符，且不能是纯数字。 */
  const tight = !/\s[-–—－]|[-–—－]\s/.test(s);
  const good = (x) => x.length >= (tight ? 3 : 2) && !/^\d+$/.test(x);
  return [a, b].filter(good).filter((x) => x !== s);
}

/**
 * 搜索关键词的**降级序列**。
 *
 * 第一档「歌名 + 艺人」召回最准；一旦艺人字段不可用（乱码 / 占位符 / 没有），
 * 这一档就不该发 —— 所以第二档是「只有标题」。
 * 第三、四档（v2.4.8）是「标题里那两段各自当歌名」：
 * 标题本身可能是「艺人 - 歌名」整串，此时前两档都带着艺人名当噪声。
 * 只按歌名搜会多出同名歌，但时长那道关卡还在，不会因此补错。
 */
function kwVariants(track) {
  const t = String((track && track.title) || '').trim();
  const a = mainArtist((track && track.artist) || '');
  const out = [];
  if (t && a && !valueUnusable(a)) out.push(t + ' ' + a);
  if (t) out.push(t);
  /* ★ v2.4.8：整串标题的降级档。注释里那句「第二档退回只有歌名」
     以前**没有真的做到** —— 艺人不可用时第二档就是整串本身，
     纯歌名从头到尾没进过关键词。这就是「人名+曲名认不出」的第二个原因。 */
  for (const part of splitCandidates(t)) out.push(part);
  return out.filter((x, i) => x && out.indexOf(x) === i);
}

const NETEASE = {
  lyricNew: 'https://music.163.com/api/song/lyric/v1',
  search: 'http://music.163.com/api/cloudsearch/pc/',
  lyric: 'http://music.163.com/api/song/lyric/?os=linux&lv=-1&kv=-1&tv=-1&id=',
  referer: 'http://music.163.com/',
  ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  coverParam: '?param=1000y1000',
  limit: 10,
  /* ── 艺人头像（v2.3.0）────────────────────────────────────
     走的是**同一个** cloudsearch，只是把 type 从 1（歌曲）换成 100（艺人）。
     实测（2026-10-04）：`result.artists[]` 里直接带 `img1v1Url`（头像）和
     `picUrl`（艺人大图），**不需要 appId / RSA_SHA256 签名 / accessToken**。

     ★ 为什么不用官方开放平台那套
       （/openapi/music/basic/artist/list/get，字段叫 coverImgUrl）：
       它要 appId + signType=RSA_SHA256 + timestamp + sign + accessToken，
       全是**申请开发者资质**才拿得到的东西，项目里没有、也不该有用户凭证。
       而它返回的 coverImgUrl 和这里 `type=100` 拿到的 `picUrl` **是同一批 URL**
       （实测艾辰：文档示例 Z8INxYTBaP_ZuOI1walJMQ==/109951165665947698.jpg
         与接口返回逐字一致）→ 同一个数据源，一条签名都不用签。

     ★ img1v1Url 才是「头像」
       它和 picUrl 是**两张不同的图**（艾辰实测：头像 109951168705870886.jpg
       vs 大图 109951165665947698.jpg）。要头像就用 img1v1Url，
       实在没有才退回 picUrl（有的老艺人两个字段指向同一张默认图）。 */
  artistType: 100,
  artistAvatarParam: '?param=300y300',
  artistLimit: 3
};

/* ── 酷狗歌词（第二条链路，歌词优先用它）────────────────────
   来自 RPlayer 的抓包实证（见 RPlayer_歌词封面分析.md 第 8 节）：
     ① GET lyrics.kugou.com/search?ver=1&man=yes&client=pc
              &keyword=<标题 歌手>&duration=<毫秒>&hash=
     ② GET lyrics.kugou.com/download?ver=1&client=pc
              &id=<candidates[0].id>&accesskey=<key>&fmt=lrc&charset=utf8
        返回 content 是 base64，解码即 LRC。

   为什么歌词要先问它：它把**时长（毫秒）**一起发过去做精确匹配，
   网易云只按关键词搜，同名歌一多就会命中翻唱 / 现场版 / 伴奏 ——
   实测「稻香」在网易云命中「稻香(深情版)」，酷狗才命中录音室原版。
   时长差 > 8 秒一律不采纳（那条和封面同一条底线：宁可不补，不能补错）。 */
const KUGOU = {
  search: 'http://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=',
  download: 'http://lyrics.kugou.com/download?ver=1&client=pc&fmt=lrc&charset=utf8&id=',
  ua: 'okhttp/4.12.0',
  /* 时长容差（毫秒）：
     ≤2 秒  当作同一录音；≤5 秒  可能是母带/平台差异，仍接受；
     >8 秒  基本就是翻唱或现场版，直接放弃。 */
  tol: 8000
};

const TIMEOUT_MS = 12000;
const COVER_MAX_BYTES = 8 * 1024 * 1024;

/* 时长容差（秒）—— 两档。
 *
 * 歌词 / 封面 5 秒：这两个错了顶多是「图不对、词不对」，用户一眼能看出来，
 *   宽松一点能换来明显更高的补全率。
 *
 * 歌曲信息 4 秒（用户定的数）：专辑名 / 艺人 / 发行年份是**写进曲库**的，
 *   会参与专辑聚类、显示在列表里，错了很不容易发现，而且会和已有的
 *   手改值混在一起。所以这一档更严：差 4 秒以上宁可不填。
 *   （同一套接口给不出流派和音轨号，那两样本来就不补。） */
const DT_TOL = 5;
const DT_TOL_TAGS = 4;

/* ── v2.4.9：本地**没有艺人**时的收紧档 ────────────────────────
   有艺人时，歌名 + 艺人 + 时长是三条独立证据，5 秒那档够用。
   没艺人时只剩「歌名 + 时长」两条，而歌名这东西同名不同歌满地都是
   （翻唱、现场版、remix、同名不同曲），时长就成了唯一的证人 ——
   所以这一档压到 2 秒。

   ★ 为什么不能直接一刀切 2 秒
     实测《樱花树下》：本地 250 秒，网易云原版 253 秒（母带/平台差异，
     不是翻唱）。一刀切 2 秒会把这首**对**的歌挡在外面，永远补不上。
     解决办法不是把标尺松回去，而是给一条**可证的窄门**（见 pickBest）：
     5 秒内的候选如果彼此时长一致（差值 ≤ DT_TOL_CONSIST），
     说明世上只有一种录音，那 3 秒差就是母带差异，可以放行；
     如果 5 秒内混着好几种不同的时长，那是真的分不清，宁可不补。 */
const DT_TOL_NOARTIST = 2;
const DT_TOL_CONSIST = 1;

/* ── v2.4.9：合集 / 精选集 ────────────────────────────────────
   本地没艺人时，搜索常常先撞上一大堆「情歌集」「精选」「Greatest Hits」：
   里面的录音确实就是原版（时长几乎一致），但**专辑名和年份是那张合集的**，
   不是这首歌的。写进曲库会平白多出一张「春日樱花情歌集」,
   而且年份会变成合集的发行年（实测 2024，原曲 2008）。
   所以：排序时降权（有原专辑就优先原专辑），
   真只有合集可选时，只拿它补艺人，不写专辑名和年份。 */
const COMPILATION_RE = /精选|合辑|合集|集锦|金曲|情歌集|大全|套装|纪念特辑|珍藏|珍藏版|best\s*of|greatest\s*hits|compilation|anthology|playlist|collection|hits\s*\d|the\s*hits/i;
const COMPILATION_PENALTY = 35;

/** 专辑名看起来是不是「合集 / 精选集」。空名不算（没有证据就别猜）。 */
function isCompilationAlbum(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s) return false;
  return COMPILATION_RE.test(s);
}

/** 候选和本地这首歌的时长差（秒）。两边任一没时长就返回 null（= 不作数）。 */
function durationDiffSec(track, s) {
  const ms = durationMsOf(s);
  if (!track || !track.duration || !ms) return null;
  return Math.abs(ms / 1000 - track.duration);
}

/* ══════════════ 纯函数（可单独测） ══════════════ */

/** 文本归一化：把「同一首歌的不同写法」认成同一首。
 *  《2026，我们在一起》/《2026,我们在一起》/《2026 我们在一起》要等价。 */
function normName(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[\s\u3000]/g, '')
    .replace(/[，,。.、·・「」『』【】\[\]（）()《》<>"'’“”!！?？~～\-—_]/g, '');
}

/** 艺人字段按分隔符拆开，取第一个当主艺人 */
function mainArtist(s) {
  return String(s == null ? '' : s).split(/[\/／,，&;；、]|\sfeat\.?\s|\sft\.?\s/i)[0].trim();
}

/** 「歌手 - 歌名（官方MV）」这类没拆干净的标题，搜之前先削一遍。
 *  削的是**搜索关键词**，不是本地标题 —— 本地显示不动。 */
function cleanSearchTitle(title) {
  return String(title == null ? '' : title)
    .replace(/^\s*\d{1,3}[\s._-]+(?=\D)/, '')   // 开头的音轨号
    .replace(/\s*[[(（【][^)\]）】]*(official|mv|hq|hd|live|cover|remix|伴奏|纯音乐|完整版|高清)[^)\]）】]*[)\]）】]\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function artistsOf(s) {
  const raw = s.ar || s.artists || [];
  return (Array.isArray(raw) ? raw : []).map((a) => (a && a.name ? a.name : '')).filter(Boolean);
}

function aliasesOf(s) {
  const raw = s.alia || s.alias || [];
  return (Array.isArray(raw) ? raw : []).map(normName).filter(Boolean);
}

function durationMsOf(s) {
  const d = s.dt || s.duration || 0;
  const n = Number(d) || 0;
  // 网易云是毫秒；万一换成秒（<1000 的整数）也不至于把 5 分钟算成 0 秒
  return n > 0 && n < 1000 ? n * 1000 : n;
}

/**
 * 打分。分数只用于**排序**；能不能采纳看 matchOk。
 * 时长单位：网易云 dt 是毫秒，本地 duration 是秒。
 */
function scoreMatch(track, s) {
  const nt = normName(track.title);
  const ns = normName(s.name);
  const alias = aliasesOf(s);
  const artists = artistsOf(s).map(normName);
  const ta = normName(mainArtist(track.artist));

  let score = 0;
  if (!nt) score += 0;
  else if (ns === nt) score += 100;
  else if (ns.includes(nt) || nt.includes(ns)) score += 60;
  else if (alias.includes(nt)) score += 55;

  if (ta && artists.includes(ta)) score += 50;
  else if (ta && artists.some((a) => a && (a.includes(ta) || ta.includes(a)))) score += 25;

  const ms = durationMsOf(s);
  if (track.duration && ms) {
    const diff = Math.abs(ms / 1000 - track.duration);
    if (diff <= 2) score += 60;
    else if (diff <= DT_TOL) score += 30;
    else if (diff > 20) score -= 50;
  }

  /* v2.4.9：合集 / 精选集降权 —— **只影响排序，不影响能不能采纳**。
     降权分（35）刻意小于「歌名完全一致 + 艺人命中」（150）的量级：
     原专辑只要也是同一首歌，一定排到合集前面；
     但要是候选里只有合集，它照样会被选中（宁可补上，只是不写专辑名）。 */
  if (isCompilationAlbum((s.al && s.al.name) || s.album)) score -= COMPILATION_PENALTY;

  return score;
}

/**
 * 采纳判定（严格）。不满足就当作「没匹配上」。
 * 歌名必须对得上；两边都有时长时差值不能超过 tol 秒 ——
 * 这条是拦「翻唱 / 现场版 / 伴奏」的关键，它们歌名完全一样。
 *
 * tol **不传**时按「本地有没有艺人」自动分档（v2.4.9）：
 *   有艺人 → 5 秒（DT_TOL）；没艺人 → 2 秒（DT_TOL_NOARTIST）。
 *   显式传值就按传的来 —— pickBest 那条窄门靠这个放宽。
 */
function matchOk(track, s, tol) {
  const nt = normName(track.title);
  const ns = normName(s.name);
  if (!nt) return false;
  const nameOk = ns === nt || ns.includes(nt) || nt.includes(ns) || aliasesOf(s).includes(nt);
  if (!nameOk) return false;

  const ta = normName(mainArtist(track && track.artist));
  const artists = artistsOf(s).map(normName).filter(Boolean);
  /* 「艺人这一道能不能站出来作证」——空、占位符、乱码都算不能。 */
  const noArtist = !ta || valueUnusable(track && track.artist);
  const lim = tol == null ? (noArtist ? DT_TOL_NOARTIST : DT_TOL) : tol;

  const ms = durationMsOf(s);
  if (track.duration && ms && Math.abs(ms / 1000 - track.duration) > lim) return false;

  // 两边都有艺人、却一个都对不上 → 可能只是同名不同歌。
  // 但歌名完全一致时放行：不少曲库的艺人字段本身就是脏的。
  /* 本地艺人是乱码时干脆不比 —— 拿乱码去比必然对不上，
     这首歌就永远补不上了（上面时长已经把关）。 */
  if (valueUnusable(track.artist)) return true;
  if (ta && artists.length && !artists.some((a) => a === ta || a.includes(ta) || ta.includes(a))) {
    return ns === nt;
  }
  return true;
}

/**
 * 一条搜索结果能挖出来的**歌曲信息**。
 *
 * 只挖这三个：专辑名、艺人、发行年份。这套接口不给流派、也不给音轨号，
 * 那就空着 —— 猜出来的流派（比如把「流行」贴到每首歌上）比没有更糟，
 * 而且用户根本无从判断它是怎么来的。
 *
 * 年份来自 al.publishTime：多数时候是毫秒时间戳，偶尔是秒。
 * 1970 或 2100 之外的一律不信（脏数据会给 0 或一个很大的数）。
 */
function yearOfSong(s) {
  const al = (s && s.al) || {};
  const raw = Number(al.publishTime || s.publishTime || 0);
  if (!raw || !Number.isFinite(raw)) return '';
  const ms = raw < 1e12 ? raw * 1000 : raw;
  const y = new Date(ms).getUTCFullYear();
  return (y >= 1900 && y <= 2100) ? String(y) : '';
}

function tagsFromSong(s) {
  const artists = artistsOf(s);
  const al = (s && s.al) || {};
  const out = {};
  const album = String(al.name || '').trim();
  if (album) out.album = album;
  if (artists.length) {
    out.artist = artists.join(' / ');       // 多个艺人用斜杠，和本地拆分的写法一致
    out.albumArtist = artists[0];
  }
  const y = yearOfSong(s);
  if (y) out.year = y;
  return out;
}

/**
 * 这一条候选**能写进曲库**的歌曲信息。
 *
 * v2.4.9：命中的是合集 / 精选集时，只借它的**艺人**。
 *   专辑名和年份属于那张合集（实测《樱花树下》会被写成
 *   「春日樱花情歌集 / 2024」，原曲是 2008 年的《Urban Emotions》），
 *   写进曲库等于替用户伪造了一张专辑；而合集里的艺人是对的，照写。
 */
function writeableTags(song, compilation) {
  const all = tagsFromSong(song);
  if (!compilation) return all;
  return { artist: all.artist, albumArtist: all.albumArtist };
}

/** 只留本地**还缺**的字段：have 里给真值的一律不动。
 *  补全的底线是「只填空、不改写」—— 用户自己校正过的专辑名不能被我们改回去。
 *  唯一例外是**乱码**：它占着位置，但那不是「用户校正过的值」，
 *  而是转码工具留下的垃圾。视同缺失，才修得掉。 */
function tagPatch(all, have) {
  const h = have || {};
  const out = {};
  for (const k of ['album', 'artist', 'albumArtist', 'year']) {
    if (all[k] && (!h[k] || valueUnusable(h[k]))) out[k] = all[k];
  }
  return out;
}

/** 一批候选里时长最散的那两头差多少秒（只算有时长的；没有就返回 0） */
function durationSpreadSec(songs) {
  const ds = (songs || []).map(durationMsOf).filter((x) => x > 0);
  if (ds.length < 2) return 0;
  return (Math.max(...ds) - Math.min(...ds)) / 1000;
}

/** 从一批已经过了 matchOk 的候选里按分数取最高的 */
function bestOf(track, list) {
  let best = null;
  let bestScore = -Infinity;
  for (const s of list || []) {
    const sc = scoreMatch(track, s);
    if (sc > bestScore) { bestScore = sc; best = s; }
  }
  return best ? { song: best, score: bestScore } : null;
}

/**
 * 从候选里挑一条；一条都不达标就返回 null。
 *
 * v2.4.9：本地没有艺人时走**两段式**（见 DT_TOL_NOARTIST 的注释）：
 *   ① 先按 2 秒那一档找 —— 严格档，命中就是它；
 *   ② 一条都没有，才放宽到 5 秒，且**必须**满足「5 秒内这些候选彼此时长
 *      一致（差值 ≤ DT_TOL_CONSIST）」才放行：
 *      时长一致说明世上只有一种录音，那点差是母带/平台差异；
 *      时长不一致说明混着原版和翻唱/现场，分不清，宁可不补。
 * 有艺人的歌不受影响，还是原来那条路。
 */
function pickBest(track, songs) {
  const all = (songs || []).filter(Boolean);
  const ta = normName(mainArtist(track && track.artist));
  const noArtist = !ta || valueUnusable(track && track.artist);

  let picked = bestOf(track, all.filter((s) => matchOk(track, s)));   // 严格档
  if (!picked && noArtist) {
    const loose = all.filter((s) => matchOk(track, s, DT_TOL));       // 显式放宽
    /* **必须两条以上**：单独一条差 3 秒的候选，很可能就是翻唱；
       两条以上彼此一致才说明「这首录音客观就是那么长，是我们本地文件差了一点」。
       一条候选的「彼此一致」是空话，不构成证据。 */
    if (loose.length >= 2 && durationSpreadSec(loose) <= DT_TOL_CONSIST) picked = bestOf(track, loose);
  }
  if (!picked) return null;

  const best = picked.song;
  const album = (best.al && best.al.name) || '';
  return {
    song: best,
    score: picked.score,
    meta: {
      id: best.id,
      name: best.name,
      artists: artistsOf(best),
      album,
      duration: Math.round(durationMsOf(best) / 1000),
      year: yearOfSong(best),
      picUrl: (best.al && best.al.picUrl) || '',
      /* 这张图/这段词还能用，但专辑名和年份是那张合集的 —— 别写进曲库 */
      compilation: isCompilationAlbum(album)
    }
  };
}

/** 文件名用的短哈希：中文名、冒号、超长路径都不能直接进文件名 */
function metaHash(key) {
  return crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 16);
}

/* ══════════════ 艺人头像 ══════════════ */

/**
 * 查一个歌手的头像。返回 { id, name, avatarUrl } 或 null。
 * 永不出错（网络问题一律 null，由调用方决定显示成什么）。
 *
 * 关键词降级复用 kwVariants 的思路但**只取歌名那一档的等价物**：
 * 这里传进来的是艺人名，本来就是单个词，不需要「艺人 + 什么」的组合。
 * 但仍保留「乱码就别去搜」这道闸 —— 拿乱码搜艺人必然零结果，
 * 白等一个超时。
 */
async function fetchArtistAvatar(name) {
  const nm = String(name == null ? '' : name).trim();
  if (!nm || valueUnusable(nm)) return null;
  const j = await postJson(
    NETEASE.search,
    `offset=0&s=${encodeURIComponent(nm)}&type=${NETEASE.artistType}&limit=${NETEASE.artistLimit}`
  );
  const list = (j && j.result && j.result.artists) || [];
  if (!Array.isArray(list) || !list.length) return null;
  return pickArtist(nm, list);
}

/**
 * 从 type=100 的搜索结果里挑一个艺人。
 *
 * 采纳标准比歌曲宽松，但**只有一条**：名字必须对得上。
 * 头像错配比没有头像糟糕得多 —— 一张陌生人的脸挂在卡片上，
 * 用户不会觉得「没找到」，只会觉得「这应用乱配图」，而且很难自己纠正。
 * 所以宁可空着（UI 会退回字母头像），也不将就。
 *
 * 名字比对用 normName（去空格标点）→ 「周杰伦」与「周杰倫」这类差异
 * 仍认不出（那是繁简，不该由我们猜），但「周杰倫 feat.」这类噪声能抹掉。
 */
function artistMatchOk(name, a) {
  if (!a || typeof a !== 'object') return false;
  const want = normName(name);
  if (!want) return false;
  if (normName(a.name) === want) return true;
  const al = Array.isArray(a.alias) ? a.alias : (Array.isArray(a.trans) ? a.trans : []);
  if (al.some((x) => normName(x) === want)) return true;
  const got = normName(a.name);
  return !!got && (got.includes(want) || want.includes(got));
}

/** 从候选里挑一个，返回 { id, name, avatarUrl } 或 null */
function pickArtist(name, list) {
  for (const a of list || []) {
    if (!artistMatchOk(name, a)) continue;
    /* 头像优先 img1v1Url：它是「头像」尺寸的图；picUrl 是艺人主页那张大图，
       裁成圆形会切掉头顶。两者都空 → 这个艺人当作没资料，
       继续看下一个候选（同名艺人里可能有别的有图）。 */
    const avatarUrl = String(a.img1v1Url || a.picUrl || '').trim();
    if (!avatarUrl) continue;
    return { id: a.id || 0, name: String(a.name || ''), avatarUrl };
  }
  return null;
}

/** 艺人头像尺寸。300 够清晰（卡片上的圆头像实际只有 ~90px），体积也小。 */
const ARTIST_AVATAR_PARAM = '?param=300y300';

/* ══════════════ 酷狗歌词 ══════════════ */

/**
 * 酷狗候选能不能采纳。
 * 歌名必须对得上；**两边都有时长**时差不能超过 KUGOU.tol ——
 * 这条是它比网易云准的地方，也是唯一能拦住翻唱的手段。
 * 本地时长为 0（解析不出时长）时只按歌名 + 歌手判，不因为缺时长就一律拒绝
 * —— 那会让「标签读不出时长」的歌永远补不上歌词。
 */
function kugouOk(track, c) {
  if (!c || typeof c !== 'object') return false;
  const nt = normName(track.title);
  const ns = normName(c.song);
  if (!nt || !ns) return false;
  if (!(ns === nt || ns.includes(nt) || nt.includes(ns))) return false;

  const ms = Number(c.duration) || 0;
  const local = Number(track.duration || 0) * 1000;
  const ta = normName(mainArtist(track.artist));
  const sa = normName(mainArtist(c.singer));
  /* v2.4.9：本地没有艺人时，酷狗这条也跟着收紧到 2 秒 ——
     歌名没有艺人撑腰，8 秒容差足以放进来一整段翻唱的歌词。 */
  const noArtist = !ta || valueUnusable(track && track.artist);
  const tol = noArtist ? DT_TOL_NOARTIST * 1000 : KUGOU.tol;
  if (local > 0 && ms > 0 && Math.abs(ms - local) > tol) return false;

  /* 本地艺人本身就是乱码时**不比艺人** —— 拿一堆乱码去比必然对不上，
     结果就是这首歌永远补不上（时长已经把关了，不会因此认错歌）。 */
  if (valueUnusable(track.artist)) return true;
  // 两边都有艺人却完全对不上 → 同名不同歌；但歌名完全一致时放行
  if (ta && sa && !(sa === ta || sa.includes(ta) || ta.includes(sa)) && ns !== nt) return false;
  return true;
}

/** 打分（只用于排序）。时长越接近分越高 —— 这是选酷狗的意义所在。 */
function kugouScore(track, c) {
  const nt = normName(track.title);
  const ns = normName(c.song);
  let score = 0;
  if (ns === nt) score += 100;
  else if (ns.includes(nt) || nt.includes(ns)) score += 60;

  const ta = normName(mainArtist(track.artist));
  const sa = normName(mainArtist(c.singer));
  if (ta && sa && (sa === ta || sa.includes(ta) || ta.includes(sa))) score += 40;

  const ms = Number(c.duration) || 0;
  const local = Number(track.duration || 0) * 1000;
  if (local > 0 && ms > 0) {
    const d = Math.abs(ms - local);
    if (d <= 2000) score += 60;
    else if (d <= 5000) score += 20;
    else score -= 40;
  }
  return score;
}

/** 从酷狗候选里挑一条；一条都不达标返回 null */
function pickKugou(track, list) {
  let best = null, bestScore = -Infinity;
  for (const c of list || []) {
    if (!kugouOk(track, c)) continue;
    const s = kugouScore(track, c);
    if (s > bestScore) { bestScore = s; best = c; }
  }
  if (!best) return null;
  return {
    cand: best,
    score: bestScore,
    meta: {
      source: 'kugou',
      id: best.id || '',
      name: best.song || '',
      artists: String(best.singer || '').split(/[、,，&]/).map((x) => x.trim()).filter(Boolean),
      duration: Math.round((Number(best.duration) || 0) / 1000)
    }
  };
}

/** 一次 GET → JSON。超时 / 非 200 / 非 JSON 一律 null。 */
async function getJson(url, timeoutMs) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': KUGOU.ua },
      signal: AbortSignal.timeout(timeoutMs || TIMEOUT_MS)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  }
}

/**
 * 走一遍酷狗：搜索 → 下载 → base64 解码。
 * 返回 { text, meta, score } 或 null。永不出错（网络问题一律当没找到）。
 */
async function kugouLyric(track) {
  const dur = Math.round((Number(track.duration) || 0) * 1000);
  // 关键词降级：先「歌名 艺人」，不行再「只有歌名」（艺人可能是乱码）
  for (const kw of kwVariants(track)) {
    const j = await getJson(
      KUGOU.search + encodeURIComponent(kw) + '&duration=' + dur + '&hash='
    );
    if (!j || !Array.isArray(j.candidates) || !j.candidates.length) continue;

    const picked = pickKugou(track, j.candidates);
    if (!picked) continue;

    const id = picked.cand.id;
    const key = picked.cand.accesskey;
    if (!id || !key) continue;

    const d = await getJson(KUGOU.download + encodeURIComponent(id) + '&accesskey=' + encodeURIComponent(key));
    if (!d || typeof d.content !== 'string' || !d.content) continue;

    let text = '';
    try { text = Buffer.from(d.content, 'base64').toString('utf8'); } catch (_) { continue; }
    if (!text.trim()) continue;
    return { text, meta: picked.meta, score: picked.score, kw };
  }
  return null;
}

/* ══════════════ 网络 ══════════════ */

/** 一次 POST → JSON。超时 / 非 200 / 非 JSON 一律 null，由调用方决定怎么说。 */
async function postJson(target, body, timeoutMs) {
  try {
    const res = await fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: NETEASE.referer,
        'User-Agent': NETEASE.ua
      },
      body: body || '',
      signal: AbortSignal.timeout(timeoutMs || TIMEOUT_MS)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

/** 下载一张图。认魔术字节 —— 别把一张 HTML 错误页当封面存下来。 */
async function downloadImage(imgUrl, timeoutMs) {
  try {
    const res = await fetch(imgUrl, {
      headers: { Referer: NETEASE.referer, 'User-Agent': NETEASE.ua },
      signal: AbortSignal.timeout((timeoutMs || TIMEOUT_MS) * 2)
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > COVER_MAX_BYTES) return null;
    const jpg = buf[0] === 0xFF && buf[1] === 0xD8;
    const png = buf[0] === 0x89 && buf[1] === 0x50;
    if (!jpg && !png) return null;
    return { buf, ext: jpg ? 'jpg' : 'png' };
  } catch (_) {
    return null;
  }
}

/* ══════════════ 主体：带账本的补全器 ══════════════ */

/**
 * @param {object} opts
 * @param {string} opts.dir  落盘根目录（主进程传 <userData>/media-cache；测试传临时目录）
 */
function createMetaStore({ dir }) {
  const baseDir = dir;
  const indexPath = path.join(baseDir, 'index.json');
  let index = null;
  let indexLoad;
  let pendingSave = Promise.resolve();
  const lyricWrites = new Map();

  const subDir = (what) => path.join(baseDir, what);

  /* 艺人头像的账本**独立于** index.json。
     理由：index.json 的键是 trackKey（每首歌一个），
     而头像是**按艺人名**缓存的 —— 同一个歌手的 200 首歌不该存 200 份头像，
     也不该让「这一首补到了」决定「那个歌手有没有头像」。
     两套键混在一张表里，迟早出现「删了 A 的缓存，B 的头像跟着消失」。 */
  const artistIndexPath = path.join(baseDir, 'artists.json');
  let artistIndex = null;
  const artistHash = (name) =>
    crypto.createHash('sha1').update('artist:' + normName(name)).digest('hex').slice(0, 16);

  async function loadArtists() {
    if (artistIndex) return artistIndex;
    try {
      artistIndex = JSON.parse(await fsp.readFile(artistIndexPath, 'utf8')) || {};
    } catch (_) { artistIndex = {}; }
    return artistIndex;
  }
  async function saveArtists() {
    try {
      await fsp.mkdir(baseDir, { recursive: true });
      await fsp.writeFile(artistIndexPath, JSON.stringify(artistIndex || {}), 'utf8');
      return true;
    } catch (_) { return false; }
  }

  /* index.json = 「哪首歌已经补过东西」的唯一账本。
     键是 trackKey（相对路径），不是运行时 id —— 运行时 id 里含 mtime，
     改一次标签就换一个，账本会全丢。 */
  async function load() {
    if (index) return index;
    indexLoad ||= fsp.readFile(indexPath, 'utf8')
      .then(text => JSON.parse(text) || {}).catch(() => ({}))
      .then(value => { index = value; return value; });
    return indexLoad;
  }

  function save() {
    pendingSave = pendingSave.then(async () => {
      const tmp = indexPath + '.tmp';
      try {
        await fsp.mkdir(baseDir, { recursive: true });
        await fsp.writeFile(tmp, JSON.stringify(index || {}), 'utf8');
        await fsp.rename(tmp, indexPath);
        return true;
      } catch (_) {
        await fsp.unlink(tmp).catch(() => {});
        return false;
      }
    });
    return pendingSave;
  }

  async function writeLyricFor(key, write) {
    const current = (lyricWrites.get(key) || Promise.resolve()).catch(() => {}).then(write);
    lyricWrites.set(key, current);
    try { return await current; }
    finally { if (lyricWrites.get(key) === current) lyricWrites.delete(key); }
  }

  /**
   * 补一首歌。一次搜索同时服务歌词和封面 —— 这正是「封面+歌词」做成
   * 一个选项、而不是两个选项的意义（搜索请求只发一次）。
   *
   * 永远 resolve，用 ok / reason 表达失败，别让批量任务被一首歌带崩。
   * reason: badreq | nothing | net | nomatch | error
   */
  async function autoFetch(req) {
    const r = req || {};
    const track = {
      title: cleanSearchTitle(r.title),
      artist: r.artist || '',
      duration: Number(r.duration) || 0
    };
    const saveMode = r.save === 'sidecar' ? 'sidecar' : 'cache';
    const key = String(r.key || '');
    const out = { ok: false, key, reason: 'nomatch', match: null, lyric: null, cover: null };

    if (!key || !track.title) { out.reason = 'badreq'; return out; }

    /* ── 「用户自己给过的」不许被联网结果顶掉 ──
       手动指定的歌词、自己换的封面、手改的歌曲信息，一律标记为 manual；
       自动补全见到就绕开。要改只有一条路：右键「重新找」——
       那条路会先 clear 掉这一整条，manual 标记随之消失。
       （以前没有这道闸，用户自己导入的歌词会在下一次播放时被
         联网搜回来的版本顶掉，看着就像「改了没用」。） */
    await load();
    const prior = index[key] || {};
    const priorSrc = prior.src || {};
    const need = {
      lyric: !!(r.need && r.need.lyric) && priorSrc.lyric !== 'manual',
      cover: !!(r.need && r.need.cover) && priorSrc.cover !== 'manual',
      tags: !!(r.need && r.need.tags) && priorSrc.tags !== 'manual'
    };
    out.skipped = {
      lyric: !!(r.need && r.need.lyric) && !need.lyric,
      cover: !!(r.need && r.need.cover) && !need.cover
    };

    if (!need.lyric && !need.cover && !need.tags) { out.reason = 'nothing'; return out; }

    /* ── 歌词：酷狗优先（它带时长精确匹配），网易云兜底 ──
       酷狗命中时，如果这一首只要歌词（不缺封面、不缺信息），
       网易云那次搜索就**不发** —— 少一个请求是一回事，
       更重要的是别让它有机会把翻唱版的封面塞进来。 */
    const kg = need.lyric ? await kugouLyric(track) : null;

    /* ── 网易云搜索 ──
       封面和歌曲信息只有它给得出；歌词在酷狗没命中时也要靠它兜底。 */
    let picked = null;
    let searched = false;
    let searchFailed = false;
    if (need.cover || need.tags || need.lyric) {
      // 关键词降级：先「歌名 艺人」，没命中再「只有歌名」。
      // 网易云对「歌名 歌手」这种组合召回最好，所以先试它。
      for (const kw of kwVariants(track)) {
        const search = await postJson(
          NETEASE.search,
          `offset=0&s=${encodeURIComponent(kw)}&type=1&limit=${NETEASE.limit}`
        );
        searched = true;
        if (!search) { searchFailed = true; continue; }
        const songs = (search.result && search.result.songs) || [];
        picked = pickBest(track, songs);
        if (picked) break;
      }
    }

    if (!picked && !kg) {
      // 两边都没命中：发过请求但没回来 → 网络；发回来了但没对上 → 没匹配
      out.reason = (searched && searchFailed && !kg) ? 'net' : 'nomatch';
      return out;
    }
    /* 命中来源说清楚：封面/信息只可能来自网易云，歌词可能来自酷狗。 */
    out.match = picked ? picked.meta : kg.meta;
    out.source = { lyric: kg ? 'kugou' : (picked ? 'netease' : ''), cover: picked ? 'netease' : '' };

    await load();
    const h = metaHash(key);
    const entry = (index[key] ||= {});
    const id = picked ? picked.song.id : 0;

    /* —— 歌词 ——
       酷狗带时长精确匹配，命中就信它；它没命中再回落到网易云。
       两条链路都拿不到才当没补上。 */
    if (need.lyric) {
      let text = '';
      let src = '';
      if (id) {
        const j = await postJson(NETEASE.lyricNew, `id=${id}&cp=false&lv=0&tv=0&rv=0&kv=0&yv=0&ytv=0&yrv=0`);
        text = require('./lyric-provider.js').yrcToLrc(j?.yrc?.lyric);
        if (text) src = 'netease-yrc';
      }
      if (!r.timedOnly && !text && kg && kg.text && kg.text.trim()) { text = kg.text; src = 'kugou'; }
      if (!r.timedOnly && !text && id) {
        const j = await postJson(NETEASE.lyric + id, '');
        const t = j && j.lrc && typeof j.lrc.lyric === 'string' ? j.lrc.lyric : '';
        if (t.trim()) { text = t; src = 'netease'; }
      }
      out.source.lyric = src;
      if (text.trim()) {
        try {
          await writeLyricFor(key, async () => {
            if (entry.src?.lyric === 'manual') { out.skipped.lyric = true; return; }
            let lrcPath;
            if (saveMode === 'sidecar' && r.path) {
              lrcPath = String(r.path).replace(/\.[^.\\/]+$/, '') + '.lrc';
            } else {
              await fsp.mkdir(subDir('lyrics'), { recursive: true });
              lrcPath = path.join(subDir('lyrics'), h + '.lrc');
            }
            await fsp.writeFile(lrcPath, text, 'utf8');
            entry.lrc = lrcPath;
            entry.src = Object.assign({}, entry.src, { lyric: 'net' });
            out.lyric = { path: lrcPath, chars: text.length, src };
          });
        } catch (e) {
          out.lyricError = String((e && e.message) || e);
        }
      }
    }

    /* —— 封面 —— */
    if (need.cover && picked && picked.meta.picUrl) {
      const got = await downloadImage(picked.meta.picUrl + NETEASE.coverParam);
      if (got) {
        try {
          await fsp.mkdir(subDir('covers'), { recursive: true });
          const coverPath = path.join(subDir('covers'), h + '.' + got.ext);
          await fsp.writeFile(coverPath, got.buf);
          entry.cover = coverPath;
          entry.src = Object.assign({}, entry.src, { cover: 'net' });
          out.cover = { path: coverPath, bytes: got.buf.length };
        } catch (e) {
          out.coverError = String((e && e.message) || e);
        }
      }
    }

    /* —— 歌曲信息（专辑 / 艺人 / 年份）——
       和封面歌词共用同一次搜索，所以这里不发新请求。
       只补本地缺的字段：have 由调用方给出（本地现有的值）。 */
    if (need.tags && picked) {
      /* 歌曲信息用**更严**的那一档时长容差（4 秒）：
         专辑名/年份要写进曲库、参与聚类，错了不容易被发现。
         歌词封面照旧按 5 秒那档走 —— 它们错了用户一眼能看出来。
         差得太多就只补歌词封面，信息这一项留空，不猜。 */
      const d = durationDiffSec(track, picked.song);
      if (d != null && d > DT_TOL_TAGS) {
        out.tagsSkipped = { diff: Math.round(d * 10) / 10, tol: DT_TOL_TAGS };
      } else {
        const compilation = !!(picked.meta && picked.meta.compilation);
        if (compilation) out.tagsSkipped = { compilation: (picked.meta && picked.meta.album) || '' };
        const patch = tagPatch(writeableTags(picked.song, compilation), r.have);
        if (Object.keys(patch).length) {
          out.tags = patch;
          entry.tags = patch;
          entry.src = Object.assign({}, entry.src, { tags: 'net' });
        }
      }
    }

    if (out.lyric || out.cover || out.tags) {
      if (id) entry.id = id;
      entry.name = out.match ? out.match.name : '';
      entry.at = Date.now();
      index[key] = entry;
      await save();
      out.ok = true;
      out.reason = '';
    }
    return out;
  }

  /**
   * 存**用户自己给的东西**：手动指定的歌词、自己换的封面、手改的歌曲信息。
   *
   * 为什么必须和「联网补回来的」分开记来源：
   * 用户自己导入的歌词被联网搜回来的版本顶掉，是最让人崩溃的一类
   * 问题 —— 他会以为「改了没用」，实际上是被后台悄悄改回去了。
   * 记成 manual 之后，自动补全见到就绕开；只有右键「重新找」
   * （它走 clear()，会把整条连同 manual 标记一起删掉）才能覆盖。
   *
   * 封面走的是**复制**而不是引用：用户选完就把原图删了 / 挪走了也照样在，
   * cache 目录里这份才是播放器认的那份。
   *
   * @returns {Promise<{ok:boolean, lrc?:string, cover?:string}>} 落盘的绝对路径
   */
  async function putManual(req) {
    const r = req || {};
    const key = String(r.key || '');
    if (!key) return { ok: false, error: 'nokey' };
    await load();
    const h = metaHash(key);
    const entry = (index[key] ||= {});
    const out = { ok: false };
    let replacedLyric;

    if (r.lyricText && String(r.lyricText).trim()) {
      try {
        await writeLyricFor(key, async () => {
          const dir = subDir('lyrics');
          const ext = r.lyricFormat === 'ttml' ? '.ttml' : '.lrc';
          const p = path.join(dir, h + ext);
          const tmp = p + '.tmp';
          await fsp.mkdir(dir, { recursive: true });
          try {
            await fsp.writeFile(tmp, String(r.lyricText), 'utf8');
            await fsp.rename(tmp, p);
          } finally { await fsp.unlink(tmp).catch(() => {}); }
          const alternate = path.join(dir, h + (ext === '.ttml' ? '.lrc' : '.ttml'));
          if (entry.lrc === alternate) replacedLyric = alternate;
          entry.lrc = p;
          entry.src = Object.assign({}, entry.src, { lyric: 'manual' });
          out.lrc = p;
          out.ok = true;
        });
      } catch (e) { out.lyricError = String((e && e.message) || e); }
    }

    /* coverPath：用户在「编辑歌曲信息」里选的那张图的路径。
       它是 data URL 时（老的 localStorage 数据迁移过来的）直接写成文件。 */
    const srcCover = r.coverPath || '';
    if (srcCover) {
      try {
        await fsp.mkdir(subDir('covers'), { recursive: true });
        let buf = null;
        let ext = String(path.extname(srcCover).toLowerCase() || '').replace('.', '');
        if (srcCover.indexOf('data:image') === 0) {
          const m = /^data:image\/([a-z0-9+.-]+);base64,([\s\S]*)$/i.exec(srcCover);
          if (!m) throw new Error('不是能认的图片 data URL');
          buf = Buffer.from(m[2], 'base64');
          ext = ({ 'jpeg': 'jpg', 'png': 'png', 'gif': 'gif', 'webp': 'webp', 'bmp': 'bmp' })[m[1].toLowerCase()] || 'jpg';
        } else {
          buf = await fsp.readFile(srcCover);
          if (!['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'].includes(ext)) ext = guessImageExt(buf);
        }
        if (!buf || !buf.length) throw new Error('图是空的');
        if (buf.length > COVER_MAX_BYTES) throw new Error('图太大了');
        if (ext === 'jpeg') ext = 'jpg';
        const p = path.join(subDir('covers'), h + '.' + ext);
        await fsp.writeFile(p, buf);
        entry.cover = p;
        entry.src = Object.assign({}, entry.src, { cover: 'manual' });
        out.cover = p;
        out.ok = true;
      } catch (e) { out.coverError = String((e && e.message) || e); }
    }

    if (r.tags && Object.keys(r.tags).length) {
      entry.tags = Object.assign({}, entry.tags, r.tags);
      entry.src = Object.assign({}, entry.src, { tags: 'manual' });
      out.tags = r.tags;
      out.ok = true;
    }

    if (out.ok) {
      entry.at = Date.now();
      index[key] = entry;
      const persisted = await save();
      if (!persisted && out.lrc) { delete out.lrc; out.ok = !!(out.cover || out.tags); }
      if (persisted && replacedLyric) {
        await writeLyricFor(key, async () => {
          if (entry.lrc !== replacedLyric) await fsp.unlink(replacedLyric).catch(() => {});
        });
      }
    }
    return out;
  }

  /** 认魔术字节 —— 只信文件开头那两个字节，不信扩展名（扩展名说谎太常见） */
  function guessImageExt(buf) {
    if (buf[0] === 0xFF && buf[1] === 0xD8) return 'jpg';
    if (buf[0] === 0x89 && buf[1] === 0x50) return 'png';
    if (buf[0] === 0x47 && buf[1] === 0x49) return 'gif';
    if (buf[0] === 0x42 && buf[1] === 0x4D) return 'bmp';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46) return 'webp';
    return 'jpg';
  }

  /** 已下载清单。值是绝对路径 —— 渲染进程拿到后 artUrl() 直接显示、
   *  readTextFile() 直接读，不必为这两种内容再各开一条 IPC。 */
  async function list() {
    const idx = await load();
    const items = {};
    for (const [k, v] of Object.entries(idx)) {
      if (!v) continue;
      items[k] = {
        lrc: v.lrc && fs.existsSync(v.lrc) ? v.lrc : '',
        cover: v.cover && fs.existsSync(v.cover) ? v.cover : '',
        name: v.name || '',
        id: v.id || 0,
        at: v.at || 0,
        /* 来源：manual = 用户自己给的（自动补全不许动），net = 联网补的 */
        src: v.src || {},
        tags: v.tags || null
      };
    }
    return { ok: true, items, dir: baseDir };
  }

  /** 清缓存。key 给了清那一首（两样一起清，收回来本来也是一次搜索），
   *  不给就全清。清完必须改账本，否则下次启动会「清单说有、文件却不在」。
   *  ★ 艺人头像**也一起清**：它是另一张账本（artists.json），
   *   漏了它就留下一个 artists/ 目录 + 几十张没人认领的图。 */
  async function clear(key) {
    const idx = await load();
    const kill = async (p) => { try { if (p) await fsp.unlink(p); } catch (_) {} };
    const keys = key ? [String(key)] : Object.keys(idx);
    let removed = 0;
    for (const k of keys) {
      const v = idx[k];
      if (!v) continue;
      await kill(v.lrc);
      await kill(v.cover);
      delete idx[k];
      removed++;
    }
    await save();
    // 有 key 时只清那一首，艺人头像留着（它不按歌分）；
    // 全清时连它一起走。
    if (!key) await clearArtists();
    return { ok: true, removed };
  }

  /* ══════════ 艺人头像（v2.3.0）══════════

     艺人卡片以前借用「这个歌手第一首歌的封面」—— 那张图是**专辑封面**，
     方形、还可能是合辑或另一张碟的图。改成歌手自己的头像。

     三条底线（和封面那条一致）：
     · **名字必须对得上**才采纳（artistMatchOk），绝不将就。
     · **没有就返回空**，UI 退回字母头像 —— 空白比错图诚实。
     · **手动指定的封面不被动**（与单曲封面同一道闸，见 putManual）。 */

  /**
   * 取某个歌手的头像，落盘到 <dir>/artists/<hash>.jpg。
   * @returns {Promise<{ok:boolean, path?:string, name?:string, reason?:string}>}
   *   reason: badname | notfound | net | error
   */
  async function artistAvatar(name) {
    const nm = String(name == null ? '' : name).trim();
    if (!nm) return { ok: false, reason: 'badname' };

    await loadArtists();
    const h = artistHash(nm);
    const hit = artistIndex[nm] || null;

    // 已有且文件还在 → 直接给，不发请求
    if (hit && hit.path && fs.existsSync(hit.path)) {
      return { ok: true, path: hit.path, name: hit.name || nm, cached: true };
    }

    const found = await fetchArtistAvatar(nm);
    if (!found) {
      // 查不到**也记一笔**（负缓存）：否则每次渲染艺人页都要重发一次请求，
      // 离线时会把启动拖慢一整轮超时。记 7 天，足够覆盖「临时网络抽风」。
      if (hit && hit.at && (Date.now() - hit.at) < 7 * 24 * 3600 * 1000) {
        return { ok: false, reason: 'notfound', cached: true };
      }
      artistIndex[nm] = { at: Date.now(), path: '', name: nm };
      await saveArtists();
      return { ok: false, reason: 'notfound' };
    }

    const got = await downloadImage(found.avatarUrl + ARTIST_AVATAR_PARAM);
    if (!got) return { ok: false, reason: 'net' };
    try {
      await fsp.mkdir(subDir('artists'), { recursive: true });
      const p = path.join(subDir('artists'), h + '.' + got.ext);
      await fsp.writeFile(p, got.buf);
      artistIndex[nm] = { at: Date.now(), path: p, name: found.name || nm, id: found.id || 0 };
      await saveArtists();
      return { ok: true, path: p, name: found.name || nm };
    } catch (e) {
      return { ok: false, reason: 'error', error: String((e && e.message) || e) };
    }
  }

  /** 已有的头像清单（渲染进程启动时拉一次，艺人卡片直接读它） */
  async function listArtists() {
    await loadArtists();
    const items = {};
    for (const [k, v] of Object.entries(artistIndex)) {
      if (!v) continue;
      // 文件不在了（用户清了缓存目录）→ 顺手把这条账删掉，
      // 否则它会永远占着一个查不到文件的键，每次渲染都去 stat 一遍。
      if (!v.path || !fs.existsSync(v.path)) { delete artistIndex[k]; continue; }
      items[k] = { path: v.path, name: v.name || k };
    }
    if (Object.keys(artistIndex).length !== Object.keys(items).length) await saveArtists();
    return { ok: true, items };
  }

  /** 清某个歌手的头像缓存（不给就全清）。 */
  async function clearArtists(name) {
    await loadArtists();
    const keys = name ? [String(name)] : Object.keys(artistIndex);
    let removed = 0;
    for (const k of keys) {
      const v = artistIndex[k];
      if (!v) continue;
      if (v.path) { try { await fsp.unlink(v.path); } catch (_) {} }
      delete artistIndex[k];
      removed++;
    }
    await saveArtists();
    return { ok: true, removed };
  }

  async function stats() {    const idx = await load();
    let lrc = 0, cover = 0, bytes = 0, songs = 0;
    for (const v of Object.values(idx)) {
      if (!v) continue;
      songs++;
      if (v.lrc && fs.existsSync(v.lrc)) { lrc++; bytes += safeSize(v.lrc); }
      if (v.cover && fs.existsSync(v.cover)) { cover++; bytes += safeSize(v.cover); }
    }
    return { ok: true, songs, lrc, cover, bytes, dir: baseDir };
  }

  return {
    autoFetch, putManual, list, clear, stats,
    artistAvatar, listArtists, clearArtists,
    indexPath, artistIndexPath, dir: baseDir
  };
}

function safeSize(p) {
  try { return fs.statSync(p).size; } catch (_) { return 0; }
}

module.exports = {
  createMetaStore,
  NETEASE,
  KUGOU,
  kwVariants,
  valueUnusable,
  /* 纯函数单独导出，方便单测和静态校验 */
  normName,
  mainArtist,
  cleanSearchTitle,
  /* v2.4.8：整串标题的拆分（「艺人 - 歌名」降级搜纯歌名要用，也单独测） */
  splitCandidates,
  scoreMatch,
  matchOk,
  pickBest,
  metaHash,
  artistsOf,
  durationMsOf,
  durationDiffSec,
  yearOfSong,
  tagsFromSong,
  tagPatch,
  /* v2.4.9：合集只借艺人，专辑名/年份不写 */
  writeableTags,
  kugouOk,
  kugouScore,
  pickKugou,
  /* v2.4.9：无艺人时的收紧档 + 合集识别（判据要能单独喂） */
  isCompilationAlbum,
  durationSpreadSec,
  /* 艺人头像（v2.3.0） */
  artistMatchOk,
  pickArtist,
  fetchArtistAvatar,
  ARTIST_AVATAR_PARAM,
  DT_TOL,
  DT_TOL_TAGS,
  DT_TOL_NOARTIST,
  DT_TOL_CONSIST,
  COMPILATION_PENALTY
};
