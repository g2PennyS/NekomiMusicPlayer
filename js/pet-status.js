/**
 * pet-status.js · 桌宠的「状态词」（v2.5.2）
 * ============================================================
 *
 * 用户原话（2026-10-25）：
 *   「聊天窗口要把窗口大小钉死，改变大小人物ui都要移位，
 *     还有人物下方不要有说的话，改成状态，比如疑惑中，犯困中，想吃饭，无聊中等等，
 *     让api传回判断，本地有个基础库就行。
 *     桌宠ui（无聊天窗时）背景方格透明度降低，不然很难看到」
 *
 * ── 这一版把「人物下方那块」从「说的话」换成「状态」────────────────
 *   原来那块是桌宠的气泡（#petBubble）：点「聊」键冒一句本地话术、
 *   agent 回一句真话。问题是它是**一整句话**：
 *     · 桌宠窗只有 89×160，气泡又是 nowrap + ellipsis，
 *       长句只剩一行省略号；
 *     · 收起态 `.pet:not(.open) .pet-bubble{display:none}` ——
 *       所以 dock 进聊天窗时它**根本不显示**，
 *       于是「人物下方」在聊天窗里是**空的一块**；
 *     · 而「它在想什么 / 它什么状态」这件事，
 *       一句话表达不了「疑惑中」「犯困中」这种**短状态**。
 *   → 现在那块显示的是**状态词**：疑惑中 / 犯困中 / 想吃饭 / 无聊中 …
 *
 * ── 状态从哪来（两条路，缺一不可）────────────────────────────────
 *   ① **API 传回**（用户要的「让 api 传回判断」）：
 *     system prompt 末尾要求模型在回复最后另起一行写 `[状态]xx`，
 *     渲染层把那行**剥掉**（用户看的是话，不是标记），
 *     把状态词单独取出来。
 *   ② **本地基础库兜底**（用户要的「本地有个基础库就行」）：
 *     API 没给 / 给了脏数据 / 这次压根没调 API（用户只是点了颗键），
 *     就按桌宠自己的生活状态（mood / 休息 / 在不在放歌 / 几点钟）
 *     从本地词库里挑一个。
 *   ★ 两条路都写在这个文件里，是有意的：
 *     **纯逻辑、不碰 DOM**，判据（judge-pet-status.mjs）能直接 import 喂真值，
 *     不用起浏览器、不用调 API。
 *
 * ── 为什么状态词要限长、限字 ─────────────────────────────────────
 *   那块地方只有 89 宽（桌宠位）或 89 宽的聊天窗左栏，
 *   状态词超过 4~5 个字就会换行/被裁。
 *   → 统一截到 8 个字（`STATUS_MAX`），且只取第一行。
 */

/** 状态行标记。模型按这个写，我们按这个找。 */
export const STATUS_TAG = '[状态]';

/** 状态词最多几个字（超出就截断）。 */
export const STATUS_MAX = 8;

/**
 * 本地基础库。
 *
 * ★ 分组而不是一坨：兜底选词时要按场景挑（犯困的时候不能显示「想吃饭」）。
 *   每一组里的词**长度相近**（都在 3~5 字），随便挑一个都不会撑破那一小块地方。
 */
export const STATUS_BASE = {
  /* 休息 / 睡着 */
  sleepy: ['犯困中', '睡眼惺忪', '迷迷糊糊', '不想动'],
  /* 饿了 / 饭点 */
  hungry: ['想吃饭', '肚子好饿', '想吃点什么', '饿扁了'],
  /* 在放歌 */
  listening: ['在听歌', '跟着哼', '认真听着', '耳朵竖着'],
  /* 心情好 */
  happy: ['心情不错', '有点开心', '精神很好', '想蹦一下'],
  /* 无事可做 */
  idle: ['无聊中', '发呆中', '在发呆', '没什么事'],
  /* 听懂 / 有疑问 */
  thinking: ['疑惑中', '在想事情', '有点疑问', '琢磨中']
};

/** 给 API 用的清单（顺序即模型挑词的优先度）。 */
export const STATUS_LIST = [
  '疑惑中', '犯困中', '想吃饭', '无聊中',
  '发呆中', '在听歌', '认真听', '心情不错', '有点开心', '想聊天'
];

/**
 * 给模型看的输出格式说明。
 *
 * ★ 为什么单独一段、放在 prompt **最后**：
 *   ① 放最后 = 离问题最近，模型最容易照做；
 *   ② 输出格式属于「规则层」之后的**补充**，
 *      不塞进 PERSONA_RULES —— 那一层是角色的行为底线，
 *      混进「怎么写状态」会让规则层变成大杂烩；
 *   ③ 措辞里明说「这一行不是给用户看的话」——
 *      模型经常把格式标记当成内容一起说给用户听。
 */
export const STATUS_HINT =
`【状态词】
回完这句话后，另起一行，只写一行「${STATUS_TAG}状态词」，状态词从下面这些里挑一个最贴合此刻的：
${STATUS_LIST.join(' / ')}
这一行是给桌宠显示状态用的，不是说给用户听的话；不要在正文里提到它。`;

/**
 * 把任意输入收拾成一个能显示的状态词。
 *
 * @param {*} v
 * @returns {string} 空串 = 没收拾出可显示的东西
 */
export function sanitizeStatus(v) {
  let s = String(v == null ? '' : v);
  /* 只取第一行：模型可能多写了几行解释 */
  s = s.split(/\r?\n/)[0] || '';
  /* 去掉标记本身（模型可能写成「[状态] 犯困中」「【状态】：犯困中」「状态：犯困中」） */
  s = s.replace(/\[\s*状态\s*\]/g, '');
  s = s.replace(/[【（(]\s*状态\s*[】）)]\s*[:：]?/g, '');
  s = s.replace(/^\s*状态\s*[:：]\s*/, '');
  /* 去掉各种引号/括号 */
  s = s.replace(/[「」『』""''《》【】\[\]（）()]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  /* 结尾的句号/感叹号这类标点去掉 —— 状态词不带标点 */
  s = s.replace(/[。！!，,、;；]+$/u, '');
  s = s.trim();
  if (!s) return '';
  /* 长度限制。用 Array.from 切，别用 slice ——
     emoji / 生僻字是代理对，slice 会切出半个字符（显示成豆腐块）。 */
  const arr = Array.from(s);
  if (arr.length > STATUS_MAX) s = arr.slice(0, STATUS_MAX).join('');
  return s;
}

/**
 * 从一段回复里把状态行**剥出来**，正文留下干净的那部分。
 *
 * ★ 为什么要剥：那一行是给程序看的，用户看到的是话。
 *   不剥的话，聊天记录里会一截一截地堆着「[状态]犯困中」，
 *   而且下一轮它自己回放历史时也会看到这些行 → 会学着写 → 越滚越多。
 *
 * @param {string} raw
 * @returns {{text:string, status:string}}
 */
export function parseStatusReply(raw) {
  const s = String(raw == null ? '' : raw);
  if (!s.trim()) return { text: '', status: '' };
  const lines = s.split(/\r?\n/);
  let status = '';
  const kept = [];
  for (const line of lines) {
    const t = line.trim();
    /* 三种写法都认： [状态]xx / 【状态】xx / 状态：xx */
    const m = t.match(/^(?:\[\s*状态\s*\]|[【（(]\s*状态\s*[】）)]|状态\s*[:：])\s*(.*)$/);
    if (m) {
      const got = sanitizeStatus(m[1]);
      /* 第一处认到的算数；后面再出现就当正文留着（模型重复写是它的毛病，
         不该让它把正文吃掉）。 */
      if (got && !status) { status = got; continue; }
    }
    kept.push(line);
  }
  /* 剥掉之后把首尾的空行收一收（模型常在状态行前后留空行） */
  const text = kept.join('\n').replace(/^\s+/, '').replace(/\s+$/, '');
  return { text, status };
}

/**
 * 本地兜底：按桌宠此刻的生活状态挑一个状态词。
 *
 * ★ 挑选顺序是**有讲究**的：
 *   休息 > 饿 > 放歌 > 心情好 > 无聊/疑惑。
 *   犯困的时候显示「想吃饭」是错的（它刚被你按去休息）；
 *   反过来「犯困中」也不该盖掉「饿」。
 *
 * @param {object} [o]
 * @param {number} [o.mood]     心情 0~100
 * @param {boolean} [o.resting] 是否在休息
 * @param {boolean} [o.playing] 是否在放歌
 * @param {number} [o.hour]     几点（0~23）
 * @param {string}  [o.recent]  上一句显示过的状态词（别重复）
 * @param {function} [o.rand]   随机源（判据传确定性函数）
 * @returns {string}
 */
export function pickStatus(o = {}) {
  const mood = Number.isFinite(o.mood) ? o.mood : 60;
  const resting = !!o.resting;
  const playing = !!o.playing;
  const hour = Number.isFinite(o.hour) ? o.hour : new Date().getHours();
  const recent = String(o.recent || '');
  const rand = typeof o.rand === 'function' ? o.rand : Math.random;

  let group;
  if (resting) group = STATUS_BASE.sleepy;
  else if (mood < 25) group = STATUS_BASE.hungry;
  else if ((hour >= 11 && hour <= 13) || (hour >= 17 && hour <= 19)) group = STATUS_BASE.hungry;
  else if (playing) group = STATUS_BASE.listening;
  else if (mood >= 80) group = STATUS_BASE.happy;
  else if (mood >= 45) group = STATUS_BASE.thinking;
  else group = STATUS_BASE.idle;

  /* 别跟上一句一样（一直显示同一个字 = 看起来像卡住了） */
  const alt = group.filter((x) => x !== recent);
  const pool = alt.length ? alt : group;
  const i = Math.floor(rand() * pool.length) % pool.length;
  return pool[i] || pool[0] || '';
}

/**
 * 状态词 → 显示用的整句（给 aria-label / title）。
 * @param {string} st
 * @returns {string}
 */
export function statusLabel(st) {
  const s = sanitizeStatus(st);
  if (!s) return '';
  return '状态：' + s;
}
