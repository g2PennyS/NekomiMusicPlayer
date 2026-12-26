/**
 * agent-models.js · 桌宠 Agent 的「模型列表」处理（v2.4.3）
 *
 * ── 这个文件为什么单独抽出来 ──────────────────────────────────
 *   设置页那个模型下拉框要回答两个问题：
 *     ① 哪些模型**根本不该出现在列表里**（一用就报错）；
 *     ② 剩下的按什么顺序排（用户一眼看到的是最该用的那个）。
 *   这两个问题都是**纯函数**（输入模型名数组 → 输出模型名数组），
 *   所以抽成独立模块 → tools/dev/_judge-agent-models.mjs 可以
 *   **真的 import 它**跑，用**真实返回值**当判据。
 *
 *   ★ 为什么不能写成静态断言（MEMORY 失效模式第 24/26 条）：
 *     「过滤规则里出现了 /image/ 这个正则」这种断言是**恒绿**的 ——
 *     正则写对了但规则用错了地方，照样全绿。
 *     只有真的把一份**实测清单**喂进去、看它到底留下谁、踢掉谁，
 *     判据才有牙。
 *
 * ── 规则的来源：实测，不是猜的 ──────────────────────────────────
 *   2026-10-25 用用户真实的 Key 把 /models 返回的 178 个模型
 *   **逐个**打了一遍（max_tokens=16，用**修好 enable_thinking 之后**
 *   的 chat 实现），得到「哪些真能跑」的清单：
 *     79 个能用 / 99 个用不了。
 *   下面的每条规则都是**从那份实测清单里反推出来的**，
 *   并且每条都满足两条硬指标：
 *     · 命中的模型里**没有一个**是真能跑的（零错杀）；
 *     · 它自己**独立**命中了至少一个真用不了的（不是摆设）。
 *   → 判据 _judge-agent-models.mjs 就是拿这份清单卡这两条。
 *
 *   ⚠ 这份清单是**某个账号**的实测结果（tools/dev/logs/model-probe3.json）。
 *     别的账号开通情况不同，所以规则刻意只剔「形态不对」的，
 *     不剔「这个账号没开通的」—— 后者靠**运行时黑名单**兜
 *     （见 js/agent.js 的 markModelBad）。
 */

/* ── 规则表 ────────────────────────────────────────────────────────
   每条规则三要素：
     re    —— 匹配模型名的正则
     why   —— 给用户看的一句话（为什么不给你这个模型）
     kind  —— 'shape' 形态不对（任何账号都用不了）
            | 'stale'  已下线的旧代际（任何账号都用不了）
   ⚠ **只放「任何账号都用不了」的**。
     「这个账号没开通」是账号相关的事，不能写死在这儿 ——
     否则换个账号就把能用的模型误踢了。

   ★ 规则的**顺序有意义**：filterModels 里第一条命中就 continue，
     所以后面的规则只对「前面的没抓到」的模型生效。
     判据 _judge-agent-models.mjs 按**同样顺序**模拟，
     并要求每条规则都有「独立命中」—— 也就是它自己也真能抓到东西，
     而不是永远被前面的规则抢先（那就是摆设）。 */
export const MODEL_RULES = [
  {
    /* 第三方托管模型：`厂商/模型` 这种带斜杠的写法。
       实测：36 个带斜杠的**全部** 400（形态不对），
       而 79 个能用的里**一个都没有**带斜杠。
       典型：MiniMax/MiniMax-M3.1-Flash、ZHIPU/GLM-5.3、kimi/kimi-k2.8-preview。 */
    id: 'third-party',
    re: /\//,
    why: '第三方托管模型，这个接口不支持',
    kind: 'shape'
  },
  {
    /* 图像/视频生成模型 —— 它们不是「对话」模型。
       实测：qwen-image-2.1-pro、z-image-turbo、wan2.7-image* 共 12 个都 400。 */
    id: 'image',
    re: /image|^z-image|^wan2\.7-image/i,
    why: '图像生成模型，不是对话模型',
    kind: 'shape'
  },
  {
    /* turbo 档 —— 实测 qwen-turbo-2024-11-01 / qwen-turbo-0919 都是 403，
       而能用的模型里一个 turbo 都没有。
       ⚠ turbo 不在 realtime/image 规则里，得单列。 */
    id: 'turbo',
    re: /turbo/i,
    why: 'turbo 档模型，这个接口不支持',
    kind: 'shape'
  },
  {
    /* 语音到语音（s2s）—— 走的是实时音频链路。 */
    id: 's2s',
    re: /s2s/i,
    why: '语音到语音模型，这个接口不支持',
    kind: 'shape'
  },
  {
    /* 实时语音模型 —— 走的是 WebSocket 实时接口，
       POST /chat/completions 直接 400。实测 14 个。 */
    id: 'realtime',
    re: /realtime/i,
    why: '实时语音模型，这个接口不支持',
    kind: 'shape'
  },
  {
    /* 翻译专用模型 —— 有自己的 translation_options 参数，
       用对话的 messages 格式打过去会 400。 */
    id: 'livetranslate',
    re: /livetranslate/i,
    why: '翻译专用模型，不是对话模型',
    kind: 'shape'
  },
  {
    /* 语音合成（tts）—— 要传 voice 参数。 */
    id: 'tts',
    re: /tts/i,
    why: '语音合成模型，不是对话模型',
    kind: 'shape'
  },
  {
    /* 语音识别（asr）—— 走 audio 输入。 */
    id: 'asr',
    re: /asr/i,
    why: '语音识别模型，不是对话模型',
    kind: 'shape'
  },
  {
    /* 向量 / 重排模型 —— 它们**不是**对话模型，
       平台自己都明说「Unsupported model for OpenAI compatibility mode」。
       实测 3 个：qwen3.7-text-embedding{,-flash} / qwen3.7-text-rerank。 */
    id: 'embed-rerank',
    re: /text-embedding|text-rerank/i,
    why: '向量/排序模型，不是对话模型',
    kind: 'shape'
  },
  {
    /* 平台内部模型（sre-gpu-auto-handle）—— 不是给用户对话用的。 */
    id: 'sre-gpu',
    re: /sre-gpu-auto-handle/i,
    why: '平台内部模型，不是对话模型',
    kind: 'shape'
  },
  {
    /* 已下线的旧代际。
       实测：qwen1.5-*（7 个）、qwen2-*（4 个）、qwen2.5-*（3 个）
       全部 404 / 403 —— 这些名字在百炼上已经没了。 */
    id: 'stale-qwen1',
    re: /^qwen1\.5-/i,
    why: '旧版本，已经下线了',
    kind: 'stale'
  },
  {
    id: 'stale-qwen2',
    re: /^qwen2-/i,
    why: '旧版本，已经下线了',
    kind: 'stale'
  },
  {
    id: 'stale-qwen25',
    re: /^qwen2\.5-/i,
    why: '旧版本，已经下线了',
    kind: 'stale'
  },
  {
    /* qwen-max-0107 / qwen-max-1201 —— 带日期后缀的旧快照。 */
    id: 'stale-max-snap',
    re: /^qwen-max-\d{3,4}$/i,
    why: '旧版本快照，已经下线了',
    kind: 'stale'
  },
  {
    /* qwen-1.8b-chat / qwen-7b-chat / qwen-14b-chat / qwen-72b-chat
       这类「qwen-数字b-chat」的老命名，全部 404。 */
    id: 'stale-chat',
    re: /^qwen-(1\.8b|7b|14b|72b)-/i,
    why: '旧版本，已经下线了',
    kind: 'stale'
  }
];

/**
 * 把模型列表过滤成「该给用户看的」。
 *
 * @param {string[]} models   /models 返回的原始列表
 * @param {object}   [opt]
 * @param {object}   [opt.bad]  运行时黑名单 {模型名: 原因}
 * @returns {{kept:string[], dropped:Array<{model:string,why:string,id:string}>}}
 */
export function filterModels(models, opt) {
  const list = Array.isArray(models) ? models : [];
  const bad = (opt && opt.bad && typeof opt.bad === 'object') ? opt.bad : {};
  const kept = [];
  const dropped = [];
  for (const m of list) {
    const name = String(m || '').trim();
    if (!name) continue;

    /* 运行时黑名单优先 —— 它是**这个账号**的真实失败记录，
       比任何静态规则都准。 */
    if (bad[name]) {
      dropped.push({ model: name, why: bad[name], id: 'runtime-bad' });
      continue;
    }

    let hit = null;
    for (const r of MODEL_RULES) {
      if (r.re.test(name)) { hit = r; break; }
    }
    if (hit) {
      dropped.push({ model: name, why: hit.why, id: hit.id });
      continue;
    }
    kept.push(name);
  }
  return { kept, dropped };
}

/**
 * 给模型排序：最该用的排最前。
 *
 * ★ 为什么不能只按「名字里有 flash/plus/max」排（v2.3.x 的老做法）：
 *   老排序键是 `flash(0) > plus(1) > max(2)`，同级再按字典序。
 *   结果「cmaas-qwen3.8-flash」排在第 1 —— 一个**一用就 403** 的模型
 *   顶着列表第一个，用户一点就踩雷。
 *   → 排序必须**先看模型是不是「自家正规军」**，
 *     自家的排前面；托管/别名形态的（cmaas- 这类）排后面。
 *
 * 排序键（从外到内）：
 *   ① 自家 qwen 系列 > 其它品牌 > 托管别名（cmaas- 等）
 *   ② flash 档 > plus 档 > max 档（便宜的先用，省 token）
 *   ③ 名字字典序（保证稳定、可预期）
 *
 * @param {string[]} models
 * @returns {string[]} 新数组（不改动入参）
 */
export function rankModels(models) {
  const list = Array.isArray(models) ? models.slice() : [];
  const family = (m) => {
    const s = String(m || '');
    /* 托管别名：cmaas- / MiniMax- 这种「不是自家模型名」的写法。
       实测 cmaas-qwen3.8-flash 就是 403（账号没开通）。 */
    if (/^cmaas-/i.test(s)) return 2;
    if (/^qwen/i.test(s)) return 0;
    return 1;
  };
  const tier = (m) => {
    const s = String(m || '');
    if (/flash/i.test(s)) return 0;
    if (/plus/i.test(s)) return 1;
    if (/max/i.test(s)) return 2;
    return 3;
  };
  return list.sort((a, b) => {
    const fa = family(a), fb = family(b);
    if (fa !== fb) return fa - fb;
    const ta = tier(a), tb = tier(b);
    if (ta !== tb) return ta - tb;
    return String(a).localeCompare(String(b));
  });
}

/**
 * 过滤 + 排序一步到位（设置页用这个）。
 *
 * @param {string[]} models
 * @param {object}   [opt]  同 filterModels
 * @returns {{kept:string[], dropped:Array<{model:string,why:string,id:string}>}}
 */
export function prepareModels(models, opt) {
  const f = filterModels(models, opt);
  return { kept: rankModels(f.kept), dropped: f.dropped };
}
