/**
 * lyric-skin-chips.js · 歌词面板里那个「皮肤」切换器（v2.5.1）
 * ============================================================
 *
 * 用户原话：
 *   「看看 workb 里面还有个歌词皮肤的项目，对接到主界面的歌词里面，
 *     要能切换的那种」
 *
 * 背景（别重复造）：
 *   那两套可视化（`2026-10-24-13-57-17/outputs` 的 spectrum / float）
 *   **v2.4.5 就接进来了**，改造成 `js/lyric-bg-visual.js` 的两套 canvas 皮肤，
 *   注册进 `js/lyric-bg.js` 的注册表。但那时候**唯一的切换入口藏在设置页**
 *   （设置 → 封面与歌词 → 歌词动态背景）。用户要的是「在歌词面板里直接切」。
 *
 * 这里只放**纯逻辑**：给定注册表里的皮肤 id、它们的中文名、以及
 * **此刻实际生效**的 id，算出这一排 chip 各自该不该高亮。
 * 不碰 DOM、不碰设置、不碰 canvas —— 判据（judge-lyric-skins.mjs）
 * 直接 import 本文件喂真值，不用起浏览器。
 *
 * ── 为什么「关」也算一颗 chip ────────────────────────────────
 *   改之前根本没有"关掉动态背景"这条路：`startLyricBackground` 收到
 *   空 id 会**回退到第一套**，所以设置里选什么都不可能没有背景。
 *   既然要做一个「能切换」的切换器，不能关就等于半个功能 ——
 *   用户想安静看词的时候没地方点。
 *
 * ── 为什么高亮要看「实际生效」而不是「设置里存的」─────────────
 *   `startLyricBackground` 对**不认识的 id 会悄悄回退**到第一套
 *   （注册表里那套被删掉、或者设置是别的版本写的，都会走到这条）。
 *   拿设置里的值来点亮，会出现「设置说漂浮、其实在跑极光」——
 *   用户点了半天不知道自己在看哪一套。所以调用方传进来的是
 *   `currentLyricBackground()`，也就是**真的在跑**的那一套。
 */

/** 「关」这一颗的 id。为什么不用空串：空串在设置里表示「跟随默认（第一套）」 */
export const SKIN_OFF = 'off';
export const SKIN_OFF_LABEL = '关';

/**
 * 把设置里存的值归一。
 * - `off` / `none` / `关` / `关闭` / `无` → `'off'`
 * - 其他原样（去掉首尾空白）；**空串保持空串** —— 那是「跟随默认第一套」，
 *   和「关」是两件事，不能合并（合并了老用户的背景会突然消失）。
 * @param {*} v
 * @returns {string}
 */
export function normalizeSkin(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  const k = s.toLowerCase();
  if (k === 'off' || k === 'none' || s === '关' || s === '关闭' || s === '无') return SKIN_OFF;
  return s;
}

/**
 * 算出切换器里那一排 chip。
 *
 * @param {object} o
 * @param {string[]} o.ids    注册表里的皮肤 id（顺序即展示顺序）
 * @param {object} [o.labels] id → 中文名
 * @param {string} o.active   **实际生效**的 id（没在跑就传空串）
 * @returns {Array<{id:string,label:string,on:boolean}>}
 */
export function skinChips({ ids, labels, active } = {}) {
  const list = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string' && x) : [];
  const lb = labels || {};
  const act = normalizeSkin(active);
  /* 「关」永远排第一、永远存在：哪怕注册表空了，用户也得能把背景关掉。 */
  const out = [{ id: SKIN_OFF, label: SKIN_OFF_LABEL, on: !act }];
  for (const id of list) {
    /* 名字缺了就退回 id —— 画成 `undefined` 比画成英文 id 难看得多，
       而"某套皮肤没写 label"是以后加皮肤时最可能漏的一步。 */
    out.push({ id, label: String(lb[id] || id), on: act === id });
  }
  /* ★ 注意：`act` 不在列表里时（比如那套皮肤被删了），
     「关」也**不会**亮 —— 一颗都不亮才是诚实的：
     已经没有任何一套在跑了，但设置里还指着一个不存在的东西。
     这种情况要用户自己点一下才会落到确定状态。 */
  return out;
}

/**
 * 设置页那个下拉里，「关」这一项该不该被选中。
 * 单独一条是有原因的：`''`（跟随默认第一套）**不能**被算成「关」，
 * 否则老用户一打开设置页就看到"关"被选中，而背景明明在跑。
 */
export function isOffSelected(cur) {
  return normalizeSkin(cur) === SKIN_OFF;
}
