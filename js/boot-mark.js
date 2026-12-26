/* ============================================================
   js/boot-mark.js · 启动打点：首帧时刻（v2.5.4）

   为什么单独一个文件，而不在 index.html 里内联 <script>：
   index.html 的 CSP 是 `script-src 'self'` —— **内联脚本一律被挡**。
   第一版把它写成内联，结果 first-paint 那个点**从来没上报过**，
   探针只能量到 boot-done —— ③ 段整个是空的。
   → 「自成一文件」不是洁癖，是 CSP 的硬要求。

   为什么这个文件必须排在 app.js 之前、且是**普通 script** 不是 module：
     · type="module" 的脚本是 defer 的，要等依赖图解析完才执行 ——
       那时候布局已经开始，量到的是「开始干活」不是「画出来了」。
     · 普通 <script>（无 async/defer）是**解析到就执行**，
       正好卡在 DOM 刚解析完、第一帧还没画的那一刻。

   这个点记的是「浏览器准备画这一帧」的时刻，
   与用户真正看到内容的时间差在一帧（16ms）以内。
   ============================================================ */
(function () {
  /* 不等 DOMContentLoaded —— 那时候布局已经开始了，量晚了。
     requestAnimationFrame 的回调在**下一帧绘制之前**执行，
     所以它记的是「即将把这一帧画出来」，正是我们要的那一刻。 */
  try {
    requestAnimationFrame(function () {
      try { window.anp.bootMark('first-paint'); } catch (e) { /* noop */ }
    });
  } catch (e) { /* noop */ }

  /* ★ v2.5.4：骨架屏的「撤掉」通知端。
     为什么通知端在这里而不是 app.js：
       app.js 要等整个模块图解析完才跑（那正是骨架要填的空窗），
       而这个文件是**首屏最早执行的脚本** ——
       正好顺手把这件事准备好，等 app.js 一就位就能接上。

     ★ 事件名带 anp 前缀：这是页面内的自定义事件，
       用一个不容易撞名的名字（别用 'ready' / 'done' 这种通用词）。
     ★ 派发时机：DOMContentLoaded 之后 —— 那时 #skeleton 一定存在。
       提前派发的话 app.js 还没挂监听，会漏掉。

     ⚠️ 派发的是「**可以撤了**」而不是「**该撤了**」——
       真正决定何时撤的是 app.js（它知道内容什么时候就位）。
       这里只负责把「骨架已就绪」这件事告诉它。 */
  function fireSkeletonReady() {
    try {
      window.dispatchEvent(new CustomEvent('anp:skeleton-ready'));
    } catch (e) { /* noop */ }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', fireSkeletonReady, { once: true });
  } else {
    fireSkeletonReady();
  }
})();
