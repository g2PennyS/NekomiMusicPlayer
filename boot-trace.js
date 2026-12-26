/* ============================================================
   boot-trace.js · 启动打点（v2.5.4）

   为什么要有它
   ------------------------------------------------------------
   「双击 → 屏幕上出现东西」不是一段，是**四段串起来**的：

     ① OS 进程孵化 + DLL 加载      150–300ms   消不掉
     ② 主进程初始化（V8/Node/主 bundle/native 模块）  100–250ms  可优化
     ③ 渲染进程创建 + Preload + 首屏绘制  300–1000ms+  可优化
     ④ 首屏数据请求与业务逻辑      300ms+      可优化

   改启动窗口之前必须先量清楚：**不测量就优化，等于凭感觉调参**。
   前几版就是吃了这个亏 —— 一直在调「什么时候关启动窗」，
   一次都没量过「什么时候出来」，结果两轮都改错了地方。

   ★ 为什么能测到第 ① 段（本进程内部量不到 OS 那部分）
     process.uptime() 在主进程里是从**浏览器进程启动**开始算的，
     不是从 Node 脚本第一行开始。所以：
       · 模块顶层取一次 uptime  → 已经过去的时间 = ①（孵化 + DLL + 读脚本）
       · 再减去「读脚本到第一行」的一点点，差值就是纯 OS 成本
     外部探针再补一个墙钟总时长，两边对得上才算数。

   ★ 零开销原则（这条比功能更重要）
     默认关闭时，全过程只有：
       · 一次 require（读一个几 KB 的文件）
       · 一次 Date.now()
       · mark() 里一句 if 直接 return —— 不分配对象、不 push、不写文件
     启动路径上多花 0.05ms，这才有资格谈「优化启动」。

   ★ 怎么开
     ANP_BOOT_TRACE=1                     打开打点
     ANP_BOOT_TRACE_FILE=<绝对路径>       打点写到这个文件（默认写 stdout）
   ============================================================ */

const fs = require('fs');
const path = require('path');

/* 基准时刻。两个都要：
   · wall  = Date.now()，跨进程可比的墙钟（探针用它对外部时间线）
   · up    = process.uptime()*1000，从**浏览器进程启动**算起 ——
              这是唯一能看见第 ① 段（OS 孵化 + DLL 加载）的尺子。 */
const T0_WALL = Date.now();
const T0_UP = typeof process.uptime === 'function' ? process.uptime() * 1000 : 0;

const marks = [];
let enabled = false;
let outFile = '';

function init() {
  if (process.env.ANP_BOOT_TRACE === '1') enabled = true;
  const f = process.env.ANP_BOOT_TRACE_FILE;
  if (f) outFile = f;
  if (!enabled) return;
  /* ★ 头行立刻写出去，不要攒到最后。
     探针跑完会用 kill 收尾进程 —— 走不到正常的退出流程，
     攒到退出再写就什么都留不下了（第一版就是这么丢的证据）。
     所以 spawnToScript 这个「第 ① 段的尺子」必须在**第一件事**就落盘。 */
  line({
    name: '__header__',
    ms: 0,
    up: 0,
    /* 从浏览器进程启动到本模块加载，已过去多少毫秒 = ① */
    spawnToScript: Math.round(T0_UP),
    t0Wall: T0_WALL
  });
}

/**
 * 打一个点。
 * @param {string} name 点名
 * @param {object} [extra] 附加信息（比如 { url: 'splash.html' }）
 */
function mark(name, extra) {
  if (!enabled) return;
  const wall = Date.now();
  const m = {
    name: String(name || ''),
    /* 相对模块加载时刻 */
    ms: wall - T0_WALL,
    /* 相对浏览器进程启动（这一项含第 ① 段：OS 孵化 + DLL 加载） */
    up: Math.round((typeof process.uptime === 'function' ? process.uptime() * 1000 : 0) - T0_UP)
  };
  if (extra && typeof extra === 'object') {
    for (const k of Object.keys(extra)) m[k] = extra[k];
  }
  marks.push(m);
  /* 立刻落一行：打点中途崩了也要留下前面的证据，
     攒到退出再写就什么都留不下了。 */
  line(m);
}

function line(m) {
  const s = JSON.stringify(m);
  if (outFile) {
    try {
      fs.appendFileSync(outFile, s + '\n');
      return;
    } catch (_) { /* 写不了就退回 stdout */ }
  }
  try { process.stdout.write('[boot] ' + s + '\n'); } catch (_) { /* noop */ }
}

/** 把全部打点落成一个 JSON 数组（写在最后一条之后，方便脚本读）。 */
function dump() {
  if (!enabled) return;
  const payload = {
    t0Wall: T0_WALL,
    t0Up: T0_UP,
    /* 从浏览器进程启动到打点模块加载，已过去多少毫秒 = ① */
    spawnToScript: Math.round(T0_UP),
    marks: marks
  };
  const s = JSON.stringify(payload, null, 2);
  if (outFile) {
    try {
      fs.appendFileSync(outFile, '\n===BOOT-DUMP===\n' + s + '\n');
      return;
    } catch (_) { /* noop */ }
  }
  try { process.stdout.write('\n===BOOT-DUMP===\n' + s + '\n'); } catch (_) { /* noop */ }
}

init();

module.exports = { mark, dump, marks, enabled: () => enabled };
