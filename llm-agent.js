/**
 * llm-agent.js · 桌宠 Agent 的 LLM 侧（主进程）
 *
 * 为什么单独一个文件（而不是塞进 electron-main.js）：
 *   electron-main.js 已经 4000 行，再往里塞 LLM 逻辑会让「窗口管理」和
 *   「模型协议」两件不相干的事缠在一起。这个文件是纯 Node 模块，
 *   可以被 tools/ 下的脚本直接 require 去做离线自测（不启 Electron）。
 *
 * ★ 为什么网络在主进程发（和 metadata-net.js 同一个理由）：
 *   页面 CSP 的 connect-src 只放行 'self'，而千问接口是 https 明文走外网，
 *   从页面发会被 CSP 拦掉；而且 API Key 放在渲染进程里能被任何脚本读到。
 *
 * ── 协议 ──────────────────────────────────────────────────────────────
 * 阿里云百炼 / 千问平台的 OpenAI 兼容端点：
 *   baseURL : https://dashscope.aliyuncs.com/compatible-mode/v1
 *   chat    : POST {baseURL}/chat/completions
 *   models  : GET  {baseURL}/models
 *   鉴权    : Authorization: Bearer <key>
 *
 * 用户的 key 是 `sk-ws-` 前缀 —— 那是百炼工作空间（workspace）密钥，
 * 不是旧版 `sk-`。两者都走同一个 Bearer 头，格式上没差别。
 *
 * ── 省钱（用户明确说「只有 1m token，测试节省使用」）────────────────
 *   ① 工具定义走 tools（function calling），不用在 prompt 里手写协议；
 *   ② system prompt 由「人设」+「当前歌曲」拼成，**只放必要的**；
 *   ③ 历史里只保留最近 N 轮（默认 8 条消息），避免越聊越贵；
 *   ④ max_tokens 由调用方给，默认给个小值（回复本来就不长）；
 *   ⑤ 「识别歌曲」不需要额外请求 —— 当前曲名直接进 system prompt。
 *   ⚠️ 真正烧 token 的是「每轮都重发全部历史」，所以历史一定要裁。
 */

/* ── 常量 ──────────────────────────────────────────────────────────── */

/** 默认端点。百炼的 OpenAI 兼容模式。 */
const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

/** 默认模型。qwen3.7-flash 是 flash 档 —— 便宜、快，适合当默认。
 *  用户可以在设置页里换成任何一个（列表从 /models 拉）。 */
const DEFAULT_MODEL = 'qwen3.7-flash';

/** 单次请求超时。桌宠对话是即时交互，30 秒不回来就该报「没反应」。 */
const TIMEOUT_MS = 30000;

/** 模型列表缓存（毫秒）。/models 是免费接口，但也没必要每开一次设置页就拉一次。 */
const MODELS_TTL_MS = 10 * 60 * 1000;

/* ── 强制思考型模型（v2.4.3）─────────────────────────────────────

   ★ 为什么需要这张表：
     有一类模型**只允许** enable_thinking=true，给它 false 会直接 400：
       "The value of the enable_thinking parameter is restricted to True."
     （实测：qwen3.7-max-preview / qwen3.7-max-2026-05-17 /
       qwen3.8-2.4t-a95b / glm-5.3 / glm-5.3-prime / MiniMax-M2.5 …）

   ★ 这个 400 长得很像「模型不存在」，但根因完全不同 ——
     不是模型选错了，是**请求里那个字段不能这么发**。
     照着「换个模型」去处理 = 白折腾，用户永远换不到能用的。

   ★ 为什么记下来而不是每次都撞一次 400：
     每轮对话都白跑一次注定失败的请求（一次往返 + 一次报错解析）。
     记住之后发请求前就绕开它。

   ⚠ 这是**进程内**的缓存：换个应用实例要重新撞一次 400。
     代价可以接受（一次往返），换来的是不用把「哪些模型强制思考」
     硬编码成一张会过期的名单（模型迭代比代码快）。 */
const thinkOnlyModels = new Set();

/** 这个模型是不是「已知的强制思考型」。 */
function isThinkOnly(model) {
  return thinkOnlyModels.has(String(model || ''));
}

/* ── 工具定义（function calling schema）─────────────────────────────
   形状必须是 OpenAI 的 tools 格式：
     { type:'function', function:{ name, description, parameters:{ type:'object', properties, required } } }
   参数名用 snake_case（工具名同理），模型对这些更敏感。 */

/**
 * 可用工具清单。
 *
 * ⚠️ 这些工具**真的能执行**（在渲染进程里落到 player 上），
 *   不是装饰。electron-main.js 那边的 IPC 会把 tool_calls 转成
 *   anp:pet-cmd 发回主窗口，由主窗口执行并回传结果。
 *
 * 「识别歌曲」不在这份清单里 —— 它是**读状态**而不是**下指令**，
 * 当前曲名/艺人/进度每次都进 system prompt，模型直接看得见，
 * 不值得为它花一次工具往返（那是一次完整的 API 调用）。
 */
const AGENT_TOOLS = [
  ...[
    ['list_tracks','分页查询真实本地曲库；可按语言、曲风标签或歌手筛选。标签未知时不得杜撰。',{query:{type:'string'},tag:{type:'string'},artist:{type:'string'},offset:{type:'integer'}}],
    ['play_tracks','按list_tracks返回的真实ID播放并保留原队列。',{ids:{type:'array',items:{type:'string'}}}],
    ['play_artist','播放本地指定歌手的歌曲，把匹配歌曲加入原队列，不能清空原歌单。',{artist:{type:'string'}}],
    ['music_memory','本地长期音乐记忆。list查看，tag/untag贴或移除标签（须用户明确确认或元数据支持），prefer记住用户原话，forget忘记用户指定的偏好。',{action:{type:'string',enum:['list','tag','untag','prefer','forget']},ids:{type:'array',items:{type:'string'}},tags:{type:'array',items:{type:'string'}},note:{type:'string'}}]
  ].map(([name,description,properties])=>({type:'function',function:{name,description,parameters:{type:'object',properties}}})),
  {
    type: 'function',
    function: {
      name: 'play_song',
      description: '按歌名或艺人搜索并播放一首本地歌曲。用户说「放周杰伦的稻香」「来点轻快的」时用这个。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '歌名或艺人关键词，可以是模糊的' },
          index: { type: 'integer', description: '匹配到多首时选第几个（从 0 开始），不填就选第一首' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'pause',
      description: '暂停播放。用户说「暂停」「停一下」「别放了」时用这个。',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'resume',
      description: '继续播放（当前是暂停状态时）。用户说「继续」「接着放」时用这个。',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'next_track',
      description: '跳到下一首。用户说「下一首」「换一首」时用这个。',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'prev_track',
      description: '回到上一首。用户说「上一首」「退回去」时用这个。',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'set_volume',
      description: '设置音量，0 到 100。用户说「大声点」「小声点」「音量调到 30」时用这个。',
      parameters: {
        type: 'object',
        properties: { volume: { type: 'integer', description: '音量 0-100' } },
        required: ['volume']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'seek',
      description: '跳到这首歌的某个时间点（秒）。用户说「跳到 1 分 30 秒」「回到副歌」时用这个。',
      parameters: {
        type: 'object',
        properties: { seconds: { type: 'number', description: '目标秒数' } },
        required: ['seconds']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'set_repeat',
      description: '设置循环模式。用户说「单曲循环」「列表循环」「别循环了」时用这个。',
      parameters: {
        type: 'object',
        properties: { mode: { type: 'string', enum: ['off', 'all', 'one'], description: 'off=不循环, all=列表循环, one=单曲循环' } },
        required: ['mode']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'set_shuffle',
      description: '开关随机播放。用户说「随机播」「别随机了」时用这个。',
      parameters: {
        type: 'object',
        properties: { on: { type: 'boolean', description: 'true 开启，false 关闭' } },
        required: ['on']
      }
    }
  }
];

/* ── 内部工具 ──────────────────────────────────────────────────────── */

/** 把 baseURL 规整成「结尾没斜杠」的形态，拼路径时不会出双斜杠。 */
function normalizeBase(u) {
  const s = String(u || '').trim();
  if (!s) return DEFAULT_BASE_URL;
  return s.replace(/\/+$/, '');
}

/** 去掉推理模型返回的 <think> 块。
 *  qwen3.x 的 flash/max 档是**混合推理**模型，会返回 reasoning_content。
 *  有些部署把它塞在 content 里（带 <think> 标签）——
 *  那部分是我们不该念出来的内心戏，要剥掉。 */
function stripThink(s) {
  return String(s || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\/?think>/gi, '')
    .trim();
}

/** 从报错里挖出一句人话。千问的报错是 JSON（error_description / message）。 */
function errText(body, status) {
  const info = errInfo(body, status);
  return info.text;
}

/**
 * 把报错体拆成「一句话 + 机器可读的码」。
 *
 * ★ 为什么要把 code 单独带出来（v2.4.3）：
 *   光看 HTTP 状态码**分不清两种完全不同的事**：
 *     403 + AccessDenied.Unpurchased → 这个模型你的账号**没开通**（Key 是好的）
 *     401                             → Key 本身错了
 *     404 + model_not_found           → 模型名不存在（可能下线了）
 *   之前一律译成「这个 Key 没权限用这个模型」——
 *   用户照着换 Key 换了半天，而真正该做的是**换个模型**。
 *   实测就在这一批模型上栽了（用户选的那个 403，换 Key 一点用都没有）。
 *
 * 千问的错误体有两种形状，都认：
 *   { message, type, code }
 *   { error: { message, code } }
 *
 * @param {string} body   原始响应体
 * @param {number} status HTTP 状态码
 * @returns {{text:string, code:string, type:string}}
 */
function errInfo(body, status) {
  let code = '';
  let type = '';
  let text = '';
  try {
    const j = JSON.parse(body);
    const e = (j && j.error && typeof j.error === 'object') ? j.error : (j || {});
    code = String(e.code || j.code || '');
    type = String(e.type || j.type || '');
    const t = e.error_description || e.message || e.error || e.code;
    if (t) text = (typeof t === 'string' ? t : JSON.stringify(t));
  } catch (_) { /* 不是 JSON */ }
  if (!text) {
    const s = String(body || '').trim();
    text = s ? s.slice(0, 300) : ('HTTP ' + status);
  } else {
    text += ' (HTTP ' + status + ')';
  }
  return { text, code, type };
}

/**
 * 这个 400 是不是「模型只允许开思考」造成的。
 *
 * ★ 判据为什么不能只看 status 400：
 *   400 有很多种（参数写错、模型形态不对、上下文超长…）。
 *   只有把 enable_thinking=false 换成 true 才好的那一种，
 *   才值得重试 —— 其余的重试只是把同一个错误再要一遍。
 *   → 必须同时命中「参数名」和「被限制成 True」这两条。
 *
 * 实测原文：
 *   "<400> InternalError.Algo.InvalidParameter:
 *    The value of the enable_thinking parameter is restricted to True."
 */
function isThinkOnly400(body, status) {
  if (Number(status) !== 400) return false;
  const s = String(body || '');
  return /enable_thinking/i.test(s) && /restricted to True/i.test(s);
}

/* ── 对外 API ──────────────────────────────────────────────────────── */

/**
 * 拉可用模型列表。
 * @param {string} baseURL
 * @param {string} apiKey
 * @returns {Promise<{ok:boolean, models?:string[], reason?:string}>}
 */
async function fetchModels(baseURL, apiKey) {
  if (!apiKey) return { ok: false, reason: 'no-key' };
  const url = normalizeBase(baseURL) + '/models';
  let res, body;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + apiKey },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    body = await res.text();
  } catch (e) {
    return { ok: false, reason: 'network', error: String((e && e.message) || e) };
  }
  if (!res.ok) {
    const info = errInfo(body, res.status);
    return { ok: false, reason: 'http', status: res.status, error: info.text, code: info.code, apiType: info.type };
  }
  let j;
  try { j = JSON.parse(body); }
  catch (e) { return { ok: false, reason: 'bad-json' }; }
  const models = Array.isArray(j.data) ? j.data.map((m) => m && m.id).filter(Boolean) : [];
  if (!models.length) return { ok: false, reason: 'empty' };
  return { ok: true, models };
}

/**
 * 发一次对话请求（带工具定义）。
 *
 * ⚠️ 这个函数**只发一轮**。工具调用的循环在渲染进程做
 *   （那里才有 player，能真的执行 play/pause）。
 *   主进程只负责「把这段对话发出去、把回答原样带回来」。
 *
 * @param {object} o
 * @param {string} o.baseURL
 * @param {string} o.apiKey
 * @param {string} o.model
 * @param {Array}  o.messages   OpenAI 格式的消息数组
 * @param {boolean}[o.withTools] 是否带工具定义（默认 true）
 * @param {number}[o.maxTokens]
 * @returns {Promise<{ok:boolean, ...}>}
 */
async function chat(o) {
  const baseURL = normalizeBase(o.baseURL);
  const apiKey = String(o.apiKey || '').trim();
  const model = String(o.model || '').trim() || DEFAULT_MODEL;
  if (!apiKey) return { ok: false, reason: 'no-key' };
  if (!Array.isArray(o.messages) || !o.messages.length) {
    return { ok: false, reason: 'no-messages' };
  }

  const body = {
    model,
    messages: o.messages,
    /* 混合推理模型会吐 reasoning_content。对桌宠这种「要一句话」的场景，
       思考过程是纯浪费（还占 token）。能关就关 —— 关不掉就事后剥掉。
       ⚠ v2.4.3：**已知强制思考的模型不发这个字段**（见 thinkOnlyModels）。
         给它发 false 会直接 400，不是「不生效」，是「整个请求被拒」。 */
    stream: false
  };
  if (!isThinkOnly(model)) body.enable_thinking = false;
  if (o.maxTokens) body.max_tokens = Math.max(1, Number(o.maxTokens) | 0);
  if (o.withTools !== false && Array.isArray(o.tools) && o.tools.length) {
    body.tools = o.tools;
    body.tool_choice = 'auto';
  }

  const send = async () => {
    const r = await fetch(baseURL + '/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(o.timeoutMs || TIMEOUT_MS)
    });
    return { res: r, raw: await r.text() };
  };

  let res, raw;
  try {
    ({ res, raw } = await send());
  } catch (e) {
    return { ok: false, reason: 'network', error: String((e && e.message) || e) };
  }

  /* ★ 自适应重试（v2.4.3）：
     有一类模型**只允许** enable_thinking=true，给它 false 会 400
     （"The value of the enable_thinking parameter is restricted to True."）。
     症状是「一用就报错」，但根因跟「模型选错了」毫无关系 ——
     换个模型确实能绕开，可那个模型可能更贵或没开通，
     而正确的做法只是**把这个字段去掉**。

     ★ 为什么重试前先记进 thinkOnlyModels：
       不记的话，同一个模型的**每一轮对话**都要先吃一次 400
       （一次网络往返 + 一次报错解析 + 用户看到的是延迟）。
       记下来之后，往后的请求直接不发这个字段。 */
  if (!res.ok && isThinkOnly400(raw, res.status)) {
    thinkOnlyModels.add(model);
    delete body.enable_thinking;
    try {
      ({ res, raw } = await send());
    } catch (e) {
      return { ok: false, reason: 'network', error: String((e && e.message) || e) };
    }
  }

  if (!res.ok) {
    const info = errInfo(raw, res.status);
    return {
      ok: false,
      reason: 'http',
      status: res.status,
      error: info.text,
      /* ★ 把 API 的原始 code/type 带出去（v2.4.3）。
         渲染进程要靠它**分清「Key 错了」和「模型没开通」**——
         这两件事的处置完全相反（换 Key vs 换模型）。 */
      code: info.code,
      apiType: info.type
    };
  }

  let j;
  try { j = JSON.parse(raw); }
  catch (e) { return { ok: false, reason: 'bad-json', error: raw.slice(0, 300) }; }

  const msg = j.choices && j.choices[0] && j.choices[0].message;
  if (!msg) return { ok: false, reason: 'no-message', error: raw.slice(0, 300) };

  const out = {
    ok: true,
    content: stripThink(msg.content || ''),
    toolCalls: [],
    usage: j.usage || null,
    model: j.model || model,
    finishReason: (j.choices && j.choices[0] && j.choices[0].finish_reason) || ''
  };
  /* 工具调用：arguments 是**字符串**（JSON），要 parse。
     parse 失败不能整次丢弃 —— 那一轮就当普通回复处理。 */
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const fn = tc && tc.function;
      if (!fn || !fn.name) continue;
      let args = {};
      try { args = fn.arguments ? JSON.parse(fn.arguments) : {}; }
      catch (_) { args = {}; }
      out.toolCalls.push({ id: tc.id || '', name: fn.name, args });
    }
  }
  /* 有些部署把推理塞在 reasoning_content 里，content 是空的。
     那就退回用它（后面 stripThink 会剥掉 <think> 标签）。 */
  if (!out.content && msg.reasoning_content) out.content = stripThink(msg.reasoning_content);
  return out;
}

/* ── 导出 ──────────────────────────────────────────────────────────── */

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  AGENT_TOOLS,
  normalizeBase,
  stripThink,
  fetchModels,
  chat,
  /* ★ v2.4.3 导出来给判据用：
     判据必须能**真的 import 这个模块**跑一遍，
     才能证明「enable_thinking 那条重试路径真的会红」，
     而不是看着源码里有个 if 就以为它生效了
     （MEMORY 失效模式第 26 条：判据钉在哪一层决定它有牙还是恒红）。 */
  errInfo,
  isThinkOnly400,
  _thinkOnlyModels: thinkOnlyModels
};
