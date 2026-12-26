/* ============================================================
   cache-migrate.js · 媒体缓存的目录名 + 旧目录迁移
   ============================================================

   这一段只在**升级后的第一次启动**跑一次，但跑错的代价很实在：
   账本（index.json）没搬过来，应用就会认为「每首歌都没有封面」，
   然后逐首重新联网搜一遍 —— 用户看到的就是「重开又在重新搜封面」。
   它做的又是「复制目录 / 合并 JSON / 落盘」这种必须真在文件系统上
   验一遍才敢说对的事，所以单独成文件、依赖注入
   （userDataDir 由调用方给，fs / path 用运行时自带的）。
   探针就能在临时目录里用**真的文件**跑完整流程，和 metadata-net.js
   那套（createMetaStore({ dir })）是一个路子。

   ⚠ 目录名**不能**叫 `cache`。
   Windows 的文件系统不区分大小写，`<userData>/cache` 和 Chromium 自己的
   `<userData>/Cache`（HTTP 磁盘缓存，里面有 Cache_Data）是**同一条路径**。
   v1.7.2 起改叫 cache，实际就是把我们补回来的封面、歌词和补全账本
   index.json 全丢进了 Chromium 的地盘：
     · Chromium 按自己的策略管理那个目录 —— 缓存超限回收、
       版本变化时重置、清缓存时整个删掉；
     · 而「名字叫 Cache 的文件夹」也是系统清理工具和用户自己最爱删的目标。
   账本一没，重开应用就认为「每首歌都没有封面」→ 逐首重新联网搜。
   用户报的「退出软件再打开又要重新搜封面、不读本地缓存」就是这么来的。
   media-cache 这个名字 Chromium 不碰，也不会被当成「浏览器的缓存」删掉。
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

/** 媒体缓存的目录名。改它 = 又一次迁移，别随手改。 */
const CACHE_DIRNAME = 'media-cache';

/* 老版本把东西放在哪儿。按**从旧到新**排列，账本按时间戳合并（不是整个覆盖）：
     fetched/  = v1.7.1 及以前
     cache/    = v1.7.2 / v1.7.3（在 Windows 上就是 Chromium 的 Cache/）
   只搬我们自己的三样（covers / lyrics / index.json）——
   cache/ 底下还躺着 Chromium 的 Cache_Data，整目录搬会把它一起端走。 */
const LEGACY_CACHE_DIRS = ['fetched', 'cache'];
const MEDIA_PARTS = ['covers', 'lyrics'];

/** 媒体缓存目录的绝对路径 */
function cacheDirFor(userDataDir) {
  return path.join(userDataDir, CACHE_DIRNAME);
}

/**
 * 两份 index.json 合一份：按曲目键取并集，同一个键取 `at` 更新的那条。
 *
 * 为什么不是「后来的整个覆盖前面的」：这两个源可以**同时都有新内容** ——
 * 用户升到 v1.7.2 之后又跑过一次旧版（旧版只写 fetched/），
 * 于是 fetched/ 里有新条目、cache/ 里有另一些。直接覆盖会丢掉一半，
 * 表现就是「有几首歌的封面明明补过，重开又没了」。
 */
function mergeFetchedIndex(a, b) {
  const out = Object.assign({}, a || {});
  for (const [k, v] of Object.entries(b || {})) {
    const old = out[k];
    if (!old) { out[k] = v; continue; }
    const ta = Number(old.at) || 0;
    const tb = Number(v && v.at) || 0;
    /* 时间戳一样时按**字段并集**走：两边各补了一半（一个有封面一个有歌词、
       或者一边只有 tags）时不该互相顶掉。 */
    out[k] = tb > ta ? v : (tb === ta ? Object.assign({}, old, v) : old);
  }
  return out;
}

/**
 * 把旧目录里的东西搬到 <userData>/media-cache。搬不动也不影响使用。
 *
 * @param {string} userDataDir
 * @returns {{ok:boolean, moved:number, songs:number, from:string[]}}
 *   moved = 搬过来的条目数（目录算一项，账本算一项）；songs = 账本里的曲目数
 */
function migrateLegacyCache(userDataDir) {
  const out = { ok: false, moved: 0, songs: 0, from: [] };
  try {
    const to = cacheDirFor(userDataDir);
    // 新版已经在用了：再搬一次就是拿旧数据盖新数据
    if (fs.existsSync(path.join(to, 'index.json'))) { out.ok = true; return out; }
    fs.mkdirSync(to, { recursive: true });

    let index = {};
    for (const name of LEGACY_CACHE_DIRS) {
      const from = path.join(userDataDir, name);
      /* 源目录不存在、或者它**就是**目标目录（同名时不可能，但别想当然） */
      if (!fs.existsSync(from) || path.resolve(from) === path.resolve(to)) continue;
      out.from.push(name);
      for (const part of MEDIA_PARTS) {
        const s = path.join(from, part);
        if (!fs.existsSync(s)) continue;
        try {
          fs.cpSync(s, path.join(to, part), { recursive: true, force: true });
          out.moved++;
        } catch (_) { /* 单个目录搬不动不影响其余的，最后靠账本说话 */ }
      }
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(from, 'index.json'), 'utf8'));
        if (raw && typeof raw === 'object') index = mergeFetchedIndex(index, raw);
      } catch (_) { /* 没有 / 坏了：正常情况（源本来就是空的），不吵 */ }
    }

    out.songs = Object.keys(index).length;
    if (out.songs) {
      fs.writeFileSync(path.join(to, 'index.json'), JSON.stringify(index), 'utf8');
      out.moved++;
    }
    out.ok = true;
  } catch (_) {
    out.ok = false;
  }
  return out;
}

module.exports = {
  CACHE_DIRNAME,
  LEGACY_CACHE_DIRS,
  MEDIA_PARTS,
  cacheDirFor,
  mergeFetchedIndex,
  migrateLegacyCache
};
