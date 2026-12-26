/**
 * NekomiMusicPlayer · 桌宠对话面板窗（v2.4.2）
 *
 * 这一扇是**桌宠的对话面板**，不是主界面上的一个浮层。
 *
 * ★ 为什么整块从主窗口搬出来了（用户 2026-10-24 原话）：
 *   「对话是不是加在主界面了，是要跟桌宠对话，人设也是桌宠的」
 *   → 主窗口那个 <section id="agentChat"> 浮层被**整块删掉**，
 *     聊天界面（记录板 + 输入框 + 随机话题）全部搬到这里。
 *
 * ★ 这一扇**不自己跑 Agent**：
 *   Agent 的 9 个工具（放歌 / 暂停 / 切歌 / 音量 / 进度 / 循环 / 随机）
 *   全部落在主窗口那一份 lib / player / playTracks 上 ——
 *   同一个 <audio>、同一份曲库、两处状态绝不可能对得上。
 *   → Agent 实例留在主窗口，这一扇只是一块**显示器**：
 *     通过 anp:agentCall 这条通道把「问一句」转过去，等那边跑完再画。
 *   （历史、清空、状态也走同一条通道 —— 主窗口是唯一真源。）
 *
 * ★ 记忆只有一份：
 *   存档键 anplayer.agent.memory.v1 由主窗口那份 Agent 写，
 *   两个窗口同源（http://127.0.0.1:同一个端口）→ 共享同一个 localStorage，
 *   所以「桌宠记得多少」不存在两处打架的问题。
 *
 * ★ 随机话题不需要走 IPC：
 *   js/agent-topics.js 是**纯数据模块**（60 条池子 + 抽样器），
 *   同源页面直接 import 就行，不用绕一圈问主窗口。
 *
 * ★ 人设仍然在设置页改（用户原话：「人设不是在设置里面自行改吗」）：
 *   这里只**显示**一份摘要 + 给一个「去设置」入口。
 *   两个地方都能改人设 = 迟早改岔，所以只读。
 */

import { ThemeManager } from './theme.js';
import { readAppearance, applyAppearance } from './appearance.js';
import { pickRandomTopics } from './agent-topics.js';
import { DEFAULT_PERSONA } from './pet-persona.js';
/* ★ 这里**故意不 import** js/agent.js 的 friendlyError：
   agent.js → library.js → tags.js → charset.js 一整条链，
   而这一扇窗只想要一句错误翻译 —— 拖进来白背几 MB 解析开销，
   而且 charset.js 那条链跟「聊天」毫无关系。
   → 错误翻译由**主窗口**做（那边本来就跑 Agent，friendlyError 在手边），
     这一扇只显示主窗口给的 res.error。
   真拿不到 error 时才用下面这句兜底。 */
const FALLBACK_ERROR = '出错了';

/* 主题存哪是主题引擎的私事（js/theme.js 里那个常量是模块私有的）。
   这里只知道「别人换了主题我要跟着换」——
   那确实只能靠 storage 事件（同 js/mini.js 的做法）。 */
const LS_THEMES = 'anplayer.themes.v1';

const $ = (id) => document.getElementById(id);

/* DOM 引用集中取一次。模块顶层跑在 DOM 解析之后（script 是 module + 放在 body 末尾），
   所以这里拿到的不会是 null。 */
const log = $('agentLog');
const input = $('agentInput');
const sendBtn = $('agentSend');
const topicList = $('agentTopicList');
const topicsBox = $('agentTopics');
const noKeyBox = $('pcNoKey');
const personaEl = $('pcPersona');
/* ★ v2.4.4：桌宠操作 UI 搬到了这一扇（见下面「桌宠操作 UI」那段）。
   ★ v2.4.7：播放键与心情条按用户要求删掉了（只留娱乐键），
     所以这里只剩「休息」那颗 —— 它需要在休息中变成「叫醒它」的样子。 */
const restBtn = $('pcRestBtn');
/* ★ v2.5.2：人物下方的状态词（#pcPetStatusText）。 */
const petStatusText = $('pcPetStatusText');

/* ══════════════ 主题 ══════════════ */

const themes = new ThemeManager();

/**
 * 套用当前主题。
 *
 * surface: 'mini' —— 桌宠本身用的就是 mini 那套配色
 * （js/pet.js 里 themes.apply(..., { surface: 'mini' })），
 * 这一扇是**桌宠的一部分**，跟着它走才对。
 *
 * silent: 不写回 localStorage —— 它只是显示器，没资格决定「当前主题是什么」。
 * 同源共享 storage，它要是也存一遍，两边就会对着写同一份数据。
 *
 * 不传 appEl：字号倍率不叠 zoom（那个是主窗口整页缩放用的，
 * 叠上来会把内容撑出窗口）。
 */
function applyTheme() {
  try {
    const a = readAppearance();
    applyAppearance(a, { appEl: null });
    themes.load();
    themes.setMode(a.mode === 'auto' ? null : a.mode);
    themes.apply(themes.currentId, { silent: true, surface: 'mini' });
  } catch (e) {
    console.warn('[pet-chat] 主题套用失败', e);
  }
}

applyTheme();

/* 主窗口或工坊换了主题 / 改了字号 → 跟着换。
   storage 事件只发给「同源的其他文档」，动笔的那一方收不到，
   所以这里不会自己触发自己。e.key 为 null 表示 storage 被整体清空。 */
window.addEventListener('storage', (e) => {
  if (!e || e.key === null || e.key === LS_THEMES || e.key === 'anplayer.settings.v1') {
    applyTheme();
    /* 设置变了 → 人设摘要和「有没有 Key」都可能变了，一并刷新。 */
    refreshStatus();
  }
});

/* ══════════════ 消息渲染 ══════════════ */

/**
 * 往记录板里加一条。role: 'user' | 'bot' | 'sys'。
 *
 * ⚠️ 一律走 textContent（appendChild + createTextNode），绝不 innerHTML ——
 *   LLM 的回复是**外部内容**，用 innerHTML 就是把别人的字符串当 HTML 解析。
 *   桌宠回复里带一个 <img onerror=…> 就等于开了个后门。
 */
let followLatest = true;
let historyReady = false;
let clearing = false;
let disposed = false;
let waitTimer = 0;
let composing = false;
const latestButton = $('pcLatest');
let petStatus = '发呆中';
let chatKind = 'idle';
let chatNote = '';
const inputHint = $('pcInputHint');
const DRAFT_KEY = 'anplayer.pet-chat.draft.v1';
const TOPICS_FOLDED_KEY = 'anplayer.pet-chat.topics-folded.v1';
function setChatState(text, kind='idle') {
  chatKind=kind;chatNote=text;paintPetState();
}
function paintPetState(){
  if(!petStatusText)return;
  petStatusText.textContent=chatKind==='busy'?'思考中':chatKind==='warn'?'请重试':petStatus;
  const box=$('pcPetStatus');
  if(box){box.dataset.kind=chatKind;box.title=(chatKind==='busy'||chatKind==='warn')?chatNote:'状态：'+petStatus;}
}
function jumpLatest() {
  followLatest=true;
  if(log)log.scrollTop=log.scrollHeight;
  if(latestButton)latestButton.hidden=true;
}
function scrollReply(force=false) {
  if(force)followLatest=true;
  if(followLatest)requestAnimationFrame(()=>{if(!disposed&&followLatest)jumpLatest();});
  else if(latestButton)latestButton.hidden=false;
}
if(log)log.addEventListener('scroll',()=>{
  followLatest=log.scrollHeight-log.clientHeight-log.scrollTop<42;
  if(latestButton)latestButton.hidden=followLatest;
},{passive:true});
function saveDraft(){try{if(input?.value)localStorage.setItem(DRAFT_KEY,input.value);else localStorage.removeItem(DRAFT_KEY);}catch{}}
function sizeInput(){if(input){input.style.height='auto';input.style.height=Math.min(96,Math.max(38,input.scrollHeight))+'px';}}
function updateComposer(){
  if(sendBtn)sendBtn.disabled=!ready||!historyReady||sending||clearing||!input?.value.trim();
  for(const b of document.querySelectorAll('[data-pc="clear"],[data-pc="retry"],.ag-topic:not(.ag-topic-free)'))b.disabled=sending||clearing||!historyReady;
  if(log)log.setAttribute('aria-busy',String(sending));
}
function fillMessage(el,text){
  if(!el)return;
  el.textContent='';
  const content=document.createElement('div');content.className='ag-msg-text';content.textContent=String(text??'');el.append(content);
}
function addCopy(el){
  if(!el)return;
  const button=document.createElement('button');button.type='button';button.className='pc-msg-action';button.dataset.pc='copy-reply';button.textContent='复制';button.setAttribute('aria-label','复制这条回复');el.append(button);
}
function say(role,text,{thinking=false}={}){
  if(!log)return null;
  const el=document.createElement('div');
  el.className='ag-msg '+(role==='user'?'user':role==='sys'?'sys':'bot')+(thinking?' thinking':'');
  fillMessage(el,text);if(role==='bot'&&!thinking)addCopy(el);
  log.append(el);scrollReply(role==='user');return el;
}
function clearThinking(el){if(el?.parentNode)el.remove();}

function renderTopics() {
  if (!topicList) return;
  const topics = pickRandomTopics(3);
  /* ★ v2.4.7：只清「随机 chip」，**不动**【自由聊天】——
     它现在也在 #agentTopicList 里（2×2 网格的第四格）。
     用 textContent = '' 会把第四格一起抹掉，于是网格变成 3 格、
     自由聊天永远消失（而且不报错）。 */
  for (const old of Array.from(topicList.querySelectorAll('.ag-topic'))) {
    if (!old.classList.contains('ag-topic-free')) old.remove();
  }
  /* 随机 chip 一律插在【自由聊天】**前面** —— 保证四格顺序
     是「随机、随机 / 随机、自由聊天」。 */
  const anchor = topicList.querySelector('.ag-topic-free');
  for (const t of topics) {
    const b = document.createElement('button');
    b.className = 'ag-topic';
    b.type = 'button';
    b.disabled = sending || clearing || !historyReady;
    b.textContent = t;
    /* 用 data-arg 传原文。这一扇有自己的 data-pc 委托，
       不与主窗口那个全局 data-action 混用（两个窗口各跑各的脚本）。 */
    b.setAttribute('data-pc', 'topic');
    b.setAttribute('data-arg', t);
    if (anchor) topicList.insertBefore(b, anchor);
    else topicList.appendChild(b);
  }
}

/**
 * 收起 / 展开随机话题区。
 *
 * ★ 为什么要有「收起」这个状态：
 *   用户点了【自由聊天】= 「我不选预设，自己说」。
 *   这时候那一堆 chip 还杵在聊天记录上面就是干扰 —— 聊天区被压掉一块。
 *   收起来，聊天区就把整块让给对话本身。
 *
 * ★ v2.4.7：收起/展开有了**自己的箭头键**（data-pc="topics-fold"），
 *   所以这里不再改「换一批」那颗的文案 —— 一颗键一个职责。
 *   ⚠ 但「换一批」在任何状态下都必须还在：它是唯一的重摇入口。
 *   ⚠ 收起时标题行留着 + 箭头翻向右 = 用户知道「点这里能回来」。
 *   一个功能只要存在「怎么都回不去」的状态，就等于半残。
 */
function setTopicsFolded(folded, remember = true) {
  if (!topicsBox) return;
  topicsBox.classList.toggle('folded', !!folded);
  const foldBtn = topicsBox.querySelector('.ag-topics-fold');
  if (foldBtn) {
    const label = folded ? '展开话题' : '收起话题';
    foldBtn.setAttribute('title', label);
    foldBtn.setAttribute('aria-label', label);
    foldBtn.setAttribute('aria-expanded', folded ? 'false' : 'true');
  }
  if (remember) {
    try { localStorage.setItem(TOPICS_FOLDED_KEY, String(!!folded)); } catch {}
  }
}

/* ══════════════ 状态（有没有 Key / 人设摘要）══════════════ */

/** 主窗口那边报回来的：有没有填 API Key、人设是什么。 */
let ready = false;

/**
 * 刷新状态。
 *
 * ★ 为什么每次都去问一遍而不是自己读 localStorage：
 *   设置（Key / 人设 / 模型）由主窗口的 lib.settings 统一管，
 *   这里自己抄一份解析逻辑 = 两处真源，迟早对不上。
 *   → 单一真源在主窗口，这里只问。
 *
 * ★ 为什么还要在 window.focus 时再刷一次：
 *   用户点了「去设置」→ 填了 Key → 切回这个窗。
 *   那时提示条必须已经消失、发送键必须已经能用 ——
 *   不刷新的话，用户会看到「还没填 Key」却已经能发出去了。
 */
let statusFlight=null;
function refreshStatus(){
  if(statusFlight)return statusFlight;
  statusFlight=(async()=>{
    let st;
    try{st=await window.anp.agentCall('status',{});}catch{}
    if(disposed)return false;
    ready=!!(st?.ok&&st.ready);
    if(noKeyBox){
      noKeyBox.hidden=ready;
      const text=noKeyBox.querySelector('.pc-nokey-text'),button=noKeyBox.querySelector('button');
      if(text)text.textContent=st?.ok?'还没配置聊天模型，先去设置填写 API Key':'暂时连接不上播放器，请稍后重新连接';
      if(button){button.dataset.pc=st?.ok?'open-settings':'reconnect';button.textContent=st?.ok?'去设置':'重新连接';}
    }
    if(personaEl){const p=String(st?.persona||'').trim()||DEFAULT_PERSONA;const standard=p===DEFAULT_PERSONA;personaEl.textContent=standard?'傲娇妹妹 · 陪你听歌':p.split('\n')[0];personaEl.title='点击修改人设';$('pcPetName').textContent=standard?'橙啵':'桌宠';}
    if (!sending && !clearing) setChatState(ready ? '可以聊天了' : '', ready ? 'ready' : 'idle');
    updateComposer();return ready;
  })().finally(()=>{statusFlight=null;});
  return statusFlight;
}
let sending=false;
async function send(text, retryButton = null){
  const q=String(text??'').trim();
  if(!q||sending||clearing||!historyReady)return false;
  if(!ready){if(noKeyBox)noKeyBox.hidden=false;refreshStatus();return false;}
  sending=true;updateComposer();setTopicsFolded(true);
  retryButton?.remove();
  if(input?.value.trim()===q){input.value='';sizeInput();saveDraft();}
  say('user',q);
  const think=say('bot','正在思考…',{thinking:true});
  const began=Date.now();setChatState('正在思考…','busy');
  if(inputHint)inputHint.textContent='正在等待回复，也可以先写下一句话';
  waitTimer=setInterval(()=>{
    if(disposed)return;
    const seconds=Math.floor((Date.now()-began)/1000);
    if(think)fillMessage(think,(seconds<12?'正在思考':'仍在等待模型回复')+' · '+seconds+' 秒');
  },1000);
  try{
    try { await window.anp.petCareAction?.('chat'); } catch {}
    if (disposed) return false;
    const res=await window.anp.agentCall('ask',{text:q});
    if(disposed)return true;
    if(res?.ok&&res.reply){
      if(think){think.classList.remove('thinking');fillMessage(think,res.reply);addCopy(think);}else say('bot',res.reply);
      if(res.status)setPetStatus(res.status);
      setChatState('已回复','ready');scrollReply();
    }else{
      clearThinking(think);
      const message=res?.ok?'它这次没有返回文字，可以重新问一次':res?.error||res?.reply||FALLBACK_ERROR;
      const error=say('sys',message);
      const retry=document.createElement('button');retry.type='button';retry.className='pc-msg-action';retry.dataset.pc='retry';retry.dataset.arg=q;retry.textContent='重新发送';error?.append(retry);
      if(input&&!input.value){input.value=q;sizeInput();saveDraft();}
      setChatState('这次没有成功，可以重试','warn');
    }
    if(res?.switched&&res.switchedTo)say('sys','已自动切换到模型「'+res.switchedTo+'」');
  }catch(e){
    if(!disposed){
      clearThinking(think);const error=say('sys','发送失败：'+String(e?.message||e));
      const retry=document.createElement('button');retry.type='button';retry.className='pc-msg-action';retry.dataset.pc='retry';retry.dataset.arg=q;retry.textContent='重新发送';error?.append(retry);
      if(input&&!input.value){input.value=q;sizeInput();saveDraft();}setChatState('连接出错，可以重试','warn');
    }
  }finally{
    clearInterval(waitTimer);waitTimer=0;sending=false;
    if(!disposed){updateComposer();if(inputHint)inputHint.textContent='Enter 发送 · Shift + Enter 换行';}
  }
  return true;
}

/* ══════════════ 历史 ══════════════ */

/**
 * 把主窗口那份 Agent 的历史画进记录板。
 *
 * ★ 历史角色是 OpenAI 那套（user / assistant），
 *   而这一扇的样式分的是 user / bot / sys → 映射一下。
 *   ⚠ assistant 那条**可能为空字符串**（模型那一轮只调了工具没说话）——
 *     空气泡在记录板上是一块看不见的怪东西，直接跳过。
 */
function paintHistory(history) {
  if (!log) return;
  log.textContent = '';
  const arr = Array.isArray(history) ? history : [];
  for (const m of arr) {
    if (!m || typeof m.content !== 'string') continue;
    if (!m.content.trim()) continue;
    say(m.role === 'user' ? 'user' : 'bot', m.content);
  }
  requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });
}

async function loadHistory(){
  try{
    const r=await window.anp.agentCall('history',{});
    if(!disposed&&r?.ok){paintHistory(r.history);if(r.history?.length)setTopicsFolded(true);}
    else if(!disposed)say('sys','历史记录暂时不可用，可以继续聊天');
  }catch{if(!disposed)say('sys','历史记录读取失败，可以继续聊天');}
  finally{historyReady=true;if(!disposed)updateComposer();}
}
async function clearAll(){
  if(sending||clearing||!historyReady)return;
  clearing=true;updateComposer();setChatState('正在清空对话…','busy');
  try{
    const r=await window.anp.agentCall('clear',{});
    if(disposed)return;
    if(!r?.ok)throw Error(r?.error||'请稍后重试');
    if(log)log.textContent='';followLatest=true;say('bot','忘掉了。说点新的吧。');setChatState('对话已清空','ready');
  }catch(e){if(!disposed){say('sys','清空没有成功：'+String(e?.message||e));setChatState('清空失败','warn');}}
  finally{clearing=false;if(!disposed)updateComposer();}
}

function fireAndForget(p, what) {
  try {
    if (p && typeof p.catch === 'function') {
      p.catch((e) => {
        console.warn('[pet-chat] ' + what + '失败：', e);
      });
    }
  } catch (e) {
    /* 桥根本不存在（同步抛错）—— 也别让它把整段事件处理打断。 */
    console.warn('[pet-chat] ' + what + '失败：', e);
  }
}

/* ★ v2.4.7：**这里原来订阅了 onPetState 画播放键** —— 播放键按用户要求删掉了
   （「绿圈里的只保留娱乐项目，隐藏掉音频控件」），于是这个订阅变成
   「订阅了但什么都不画」的装饰性接线，已整块删除。
   ⚠ 别把它加回来当「以后可能要用」的占位：零效果的监听器
     在排查「为什么没反应」时会浪费大量时间（MEMORY 那条
     「别留装饰性接线」）。 */

/* ══════════════ 桌宠操作 UI（v2.4.4，v2.4.7 精简）══════════════

   桌宠「搬进」聊天窗之后，操作 UI 搬到了这一扇。
   分工：
     · 按钮的**视图**在这一扇
     · 心情值/休息态/吃饭动画的**真源**在桌宠窗（js/pet-life.js）
   → 这一扇只负责「发指令 + 画回传的状态」，不自己算状态。
   ★ v2.4.7：播放键 + 心情条按用户要求删了（只留娱乐键），
     所以这里只剩「休息键的亮起」这一件要画的。 */

/**
 * 发一条操作给桌宠窗执行。
 * @param {string} act 'eat' | 'rest' | 'close'
 */
let petResting = false;
function paintResting(resting) {
  petResting = !!resting;
  if (!restBtn) return;
  restBtn.classList.toggle('busy', petResting);
  restBtn.title = petResting ? '叫醒它' : '让它休息';
  restBtn.setAttribute('aria-label', restBtn.title);
  restBtn.querySelector('.pc-op-label').textContent = petResting ? '叫醒' : '休息';
}

async function sendPetUiCmd(act, button) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    const petOpen = !window.anp.petIsOpen || await window.anp.petIsOpen();
    if (disposed) return;
    if (petOpen) {
      window.anp.petUiCmd({ a: act });
      return;
    }
    const result = await window.anp.petCareAction(act === 'rest' && petResting ? 'wake' : act);
    if (disposed) return;
    paintCare(result.state);
    if (!result.ok) careNotice(result.error || '稍等片刻再互动');
    else setPetStatus(result.state?.status);
  } catch {
    if (!disposed) careNotice('互动暂时不可用，请重试');
  } finally {
    button.disabled = false;
  }
}

/* 桌宠窗回传的休息态 → 画到那颗「休息」键上。
   ⚠ 这里**只画**，不重算 —— 重算就会出现两处真源。
   ★ v2.4.7：心情条删掉之后，这个订阅只剩「休息中」这一件事要画。
     仍然必须留着：不留的话用户点了「让它休息」，那颗键永远不变样，
     看起来像「点了没反应」。
   ★ v2.5.2：多画一件事 —— **人物下方的状态词**。
     状态的真源在桌宠窗（js/pet-life.js：mood / 休息 / API 判的状态都在那边），
     这一扇只是显示器。 */
if (window.anp && window.anp.onPetUiState) {
  window.anp.onPetUiState((st) => {
    paintResting(st?.resting);
    setPetStatus(st && st.status);
  });
}

/**
 * 画人物下方的状态词。
 *
 * @param {string} txt 状态词（空 = 不动它）
 *
 * ⚠ **空值不改**：桌宠窗只在状态**真的变了**的时候推，
 *   空串会被当成「清空」→ 那块地方闪一下就没了。
 *   真的没有状态时保留 HTML 里的占位（发呆中）。
 */
function setPetStatus(txt) {
  if (!petStatusText) return;
  const s = String(txt == null ? '' : txt).trim();
  if (!s) return;
  petStatus=s;paintPetState();
}

/* 这一扇的所有按钮走 data-pc 委托，不逐个绑 listener。 */
document.addEventListener('click', (e) => {  const b = e.target && e.target.closest ? e.target.closest('[data-pc]') : null;
  if (!b) return;
  const what = b.getAttribute('data-pc');
  if (what === 'latest') { jumpLatest();
  } else if (what === 'reconnect') { refreshStatus();
  } else if (what === 'retry') { send(b.dataset.arg, b);
  } else if (what === 'copy-reply') {
    const text=b.closest('.ag-msg')?.querySelector('.ag-msg-text')?.textContent||'';
    navigator.clipboard.writeText(text).then(()=>{if(!disposed)b.textContent='已复制';}).catch(()=>{if(!disposed)b.textContent='复制失败';});
  } else if (what === 'topic') {
    /* 点一个随机话题 = 用户替自己说了这句话，直接发出去。
       ⚠ 顺手重摇一批：刚才那条已经被用掉了，
         原地留着会让用户连点两次同一句。 */
    const t = b.getAttribute('data-arg');
    renderTopics();
    send(t);
  } else if (what === 'free-chat') {
    /* 【自由聊天】= 不用预设，自己说。
       干什么？把焦点交给输入框，并把那一堆 chip 收起来。 */
    if (input) input.focus();
    setTopicsFolded(true);
  } else if (what === 'topics-toggle') {
    /* 「换一批」= 重摇那 3 个随机 chip。
       ★ v2.4.7：顺手展开 —— 收起状态下点「换一批」，
         用户要看的就是新的一批；收起着换等于按了没反应。 */
    renderTopics();
    if (topicsBox && topicsBox.classList.contains('folded')) setTopicsFolded(false);
  } else if (what === 'topics-fold') {
    /* 收起 / 展开（v2.4.7 用户原话：「可收起（默认打开）」）。
       默认展开 = HTML 里不带 folded 类，这里只做切换。 */
    const folded = !!(topicsBox && topicsBox.classList.contains('folded'));
    setTopicsFolded(!folded);
  } else if (what === 'clear') {
    clearAll();
  } else if (what === 'close') {
    fireAndForget(window.anp.closePetChat(), '关窗');
  } else if (what === 'open-settings') {
    /* 去设置填 Key。
       ⚠ 主进程会先把主窗口叫出来（迷你模式下主窗口是藏着的，
         不叫出来用户点了「去设置」什么也没发生）。 */
    fireAndForget(window.anp.openSettings(), '打开设置');
  } else if (what === 'eat' || what === 'rest') {
    /* ★ v2.4.4：桌宠的生活键搬到了这一扇。
       → 走 anp:pet-ui-cmd → 主进程转手 → 桌宠窗执行
         （真源在 js/pet-life.js 的 doLifeAction）。
       ⚠ 注意 data-pc="close"（关**聊天窗**）和这里的 close-pet（关**桌宠**）
         是两件事 —— v2.4.4 给桌宠那颗改成了 close-pet，
         别把两个混成一个（混了就是「点关闭桌宠结果关掉了聊天窗」）。 */
    sendPetUiCmd(what, b);
  } else if (what === 'close-pet') {
    // Left × ends the pet session, including its conversation window.
    // The header close button only closes chat and returns the pet to desktop.
    fireAndForget(window.anp.closePet(), '关桌宠');
  }
});

/* 输入提交。用 <form> 而不是给发送键绑 click ——
   form 的 submit 自带「Enter 提交」，绑 click 的话键盘提交那条路
   还得再补一个 keydown，两处各写一遍迟早漏掉一处。 */
const form=$('agentForm');
if(input){
  try{input.value=localStorage.getItem(DRAFT_KEY)||'';}catch{}
  sizeInput();
  input.addEventListener('input',()=>{sizeInput();saveDraft();updateComposer();});
  input.addEventListener('compositionstart',()=>{composing=true;});
  input.addEventListener('compositionend',()=>{composing=false;});
  input.addEventListener('keydown',e=>{
    if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&!composing&&e.keyCode!==229){e.preventDefault();send(input.value);}
  });
}
if(form)form.addEventListener('submit',e=>{e.preventDefault();if(input&&!composing)send(input.value);});
window.addEventListener('beforeunload',()=>{saveDraft();disposed=true;clearInterval(waitTimer);});

/* 人设摘要：点一下去设置里改。 */
if (personaEl) {
  personaEl.addEventListener('click', () => {
    fireAndForget(window.anp.openSettings(), '打开设置');
  });
}

/* Esc 关闭这一扇。 */
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    fireAndForget(window.anp.closePetChat(), '关窗');
  }
});

/* ══════════════ 拖动 / 改大小 ══════════════ */

/* 为什么不直接用 CSS 的 -webkit-app-region: drag：
   那块区域会把鼠标事件整个吞掉，旁边的按钮就点不到了。
   改成手动拖 —— 渲染进程在位移超过阈值时报「开始/结束」，
   主进程按「每一步」拿光标屏幕坐标算位置（和主窗口侧栏拖窗同一对 IPC）。
   不靠渲染进程传增量，DPI 缩放不同的屏之间也不会漂。

   ★ 这一扇**只有头部能拖**（不像迷你窗那样整窗都是把手）：
     记录板里的文字要能选中，拖动手势抢走鼠标事件就没法选了。

   ⚠ 移动那一侧必须**连尺寸一起**写回（主进程那边用 setBounds 而不是 setPosition）：
     150% 缩放下 setPosition 会让外框每次长 1px，拖动一秒就肉眼可见地涨。 */
const DRAG_MIN = 4;          // 位移小于这个数算「点击」，不算拖
const DRAG_LOCK_MS = 250;    // 拖完这段时间内的 click 一律不认账
const RESIZE_BAND = 8;       // 窗口内侧几像素算「边缘」
/* ★ v2.5.2：**缩放关掉**。
   用户 2026-10-25 原话：「聊天窗口要把窗口大小钉死，改变大小人物ui都要移位」。
   → 这一扇是无边框窗，缩放是**渲染层自己实现的**（拖边缘 → 主进程
     winResizeStart/Step/End），主进程那边同时把 resizable 关了。
     两边都要关：只关主进程的话，这一层照样能拖边缘（它调的是
     setBounds，主进程拦不住已经发出去的那一步）。
   ⚠ 为什么缩放会「让人物 UI 移位」：
     桌宠是**另一个 OS 窗**（子窗，89×160，摆在这扇窗左上角那一块）。
     缩放改的是网页里的布局（左栏宽度、右栏比例），
     子窗**不会跟着动** → 人物和「人物下面的按钮」对不上。
   ★ 拖动（移动窗口）**保留**：那不改变内部布局，桌宠子窗跟着窗口走。 */
const RESIZE_ENABLED = false;

let drag = null;             // { x, y, moving }
let resizeEdge = null;       // 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
let dragEndAt = 0;

/** 按钮不吃拖动 —— 它们是「按」的东西，不是把手。人设摘要那行也一样（它可点）。 */
function isChrome(t) {
  return !!(t && t.closest && (t.closest('button') || t.closest('#pcPersona')));
}

/** 光标贴在窗口的哪条边 / 哪个角上；不在边缘返回空串 */
function edgeAt(x, y) {
  const w = window.innerWidth, h = window.innerHeight;
  const n = y < RESIZE_BAND, s = y > h - RESIZE_BAND;
  const west = x < RESIZE_BAND, e = x > w - RESIZE_BAND;
  if (n && west) return 'nw';
  if (n && e) return 'ne';
  if (s && west) return 'sw';
  if (s && e) return 'se';
  if (n) return 'n';
  if (s) return 's';
  if (west) return 'w';
  if (e) return 'e';
  return '';
}

/** 边缘处换缩放光标，写进 body 的 data-edge 由 CSS 消费。 */
function setEdgeCursor(ed) {
  if (ed) document.body.dataset.edge = ed;
  else if (document.body.dataset.edge) delete document.body.dataset.edge;
}

document.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  /* 边缘优先判：改大小和移动是两件事，不能都开。
     ★ v2.5.2：RESIZE_ENABLED 为 false → 边缘不再当把手。 */
  const ed = RESIZE_ENABLED ? edgeAt(e.clientX, e.clientY) : '';
  if (ed) {
    resizeEdge = ed;
    setEdgeCursor(ed);
    document.body.classList.add('resizing');
    window.anp.winResizeStart(ed);
    return;
  }
  /* 只有头部是把手。 */
  const head = e.target && e.target.closest ? e.target.closest('.ag-head') : null;
  if (!head || isChrome(e.target)) return;
  setEdgeCursor('');
  drag = { x: e.clientX, y: e.clientY, moving: false };
});

document.addEventListener('mousemove', (e) => {
  /* 松手时光标在窗口外面 → mouseup 收不到，drag / resizeEdge 会一直挂着，
     再动鼠标就成了「明明没按住，窗口还在跟」。
     e.buttons 是浏览器给的按键快照，拿它兜底比等 blur 靠谱。 */
  if (!(e.buttons & 1)) {
    if (drag || resizeEdge) endDrag();
    /* ★ v2.5.2：缩放关掉后**不再**贴边就换缩放光标 ——
       光标是缩放的样子、拖了却没反应 = 又一处「看起来能用其实不能」。 */
    if (RESIZE_ENABLED) setEdgeCursor(edgeAt(e.clientX, e.clientY));
    else setEdgeCursor('');
    return;
  }
  if (resizeEdge) { window.anp.winResizeStep(); return; }
  if (!drag) {
    if (RESIZE_ENABLED) setEdgeCursor(edgeAt(e.clientX, e.clientY));
    return;
  }
  if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_MIN) return;
  if (!drag.moving) {
    drag.moving = true;
    document.body.classList.add('dragging');
    window.anp.winMoveStart();
  }
  window.anp.winMoveStep();
});

function endDrag() {
  if (resizeEdge) {
    resizeEdge = null;
    document.body.classList.remove('resizing');
    window.anp.winResizeEnd();
    dragEndAt = Date.now();
    return;
  }
  if (!drag) return;
  const moved = !!drag.moving;
  drag = null;
  if (moved) {
    window.anp.winMoveEnd();
    document.body.classList.remove('dragging');
    dragEndAt = Date.now();
  }
}

document.addEventListener('mouseup', endDrag);
/* 失焦也收尾。窗口被 Alt+Tab 抢走时别让手势挂着。 */
window.addEventListener('blur', () => {
  endDrag();
  drag = null;
});

/* 拖完浏览器还是会照常派发一次 click —— 按住拖一把再松手，
   如果正好停在某颗键上就会白点一次。捕获阶段拦掉。 */
document.addEventListener('click', (e) => {
  if (Date.now() - dragEndAt < DRAG_LOCK_MS) {
    e.stopPropagation();
    e.preventDefault();
  }
}, true);

/* 切回这一扇时刷新状态：用户可能刚去设置里填了 Key。 */
window.addEventListener('focus', () => { refreshStatus(); });

/* ══════════════ 启动 ══════════════ */

renderTopics();
try { setTopicsFolded(localStorage.getItem(TOPICS_FOLDED_KEY) === 'true', false); } catch {}

Promise.allSettled([refreshStatus(),loadHistory()]).then(()=>{
  if(disposed)return;
  if(log&&!log.childElementCount)say('bot','我在。想听什么，或者聊聊今天的心情？');
  sizeInput();updateComposer();
});
if (new URLSearchParams(location.search).has('test')) {
  try {
    window.__an = {
      /** 真跑一次摇话题，回报它到底画出了什么。
       *
       * ★ v2.4.7：读数必须**分成两拨** ——
       *   ① 随机 chip（3 个，每次重摇，有 data-arg）；
       *   ② 【自由聊天】（固定的第四格，没有 data-arg）。
       *   这两拨以前混在一个 `chips` 数组里，于是：
       *     · 「恰好 3 个」读成 4；
       *     · `args` 里混进一个 null（自由聊天本来就没有 data-arg）；
       *     · 「高度一致」把一颗带 svg 的 chip 拉进来一起比。
       *   混着读的后果不是「判据变松」，而是判据**指向了错的对象** ——
       *   失效模式第 27 条那个形状（量的不是要验的东西）。
       *   → 随机 chip 用 `.ag-topic:not(.ag-topic-free)` 精确取，
       *     自由聊天单独报 free*，另报它在不在列表里、在第几行。 */
      agentTopics: () => {
        try {
          renderTopics();
          const strip = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
          /* ⚠ 用 querySelectorAll('.ag-topic') 再过滤，而不是直接
             querySelectorAll('.ag-topic:not(.ag-topic-free)') ——
             前者能顺带量出「列表里到底有几颗」，两者相减就能发现
             「随机 chip 消失了但自由聊天还在」这种半残态。 */
          const all = topicList ? Array.from(topicList.querySelectorAll('.ag-topic')) : [];
          const chips = all.filter((c) => !c.classList.contains('ag-topic-free'));
          const box = topicsBox;
          const free = document.querySelector('.ag-topic-free');
          const list = document.getElementById('agentTopicList');
          const foldBtn = box ? box.querySelector('.ag-topics-fold') : null;
          const rect = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {
              x: Math.round(r.x), y: Math.round(r.y),
              w: Math.round(r.width), h: Math.round(r.height)
            };
          };
          return {
            /* 随机 chip = 3；freeCount 单独报（1 = 第四格在）。 */
            count: chips.length,
            allCount: all.length,
            freeCount: free ? 1 : 0,
            texts: chips.map((c) => strip(c.textContent)),
            /* data-arg 单独读：它是「点下去发出去的那句话」，
               和显示文字不是同一件事（曾经用 innerHTML 拼过 → 两者会脱钩）。 */
            args: chips.map((c) => c.getAttribute('data-arg')),
            chipRects: chips.map(rect),
            freeRect: rect(free),
            freeText: free ? strip(free.textContent) : null,
            freeHasArg: !!(free && free.getAttribute('data-arg')),
            /* 第四格必须在**列表里面**（2×2 的第 2 行第 2 列）——
               v2.4.7 之前它是列表外的兄弟节点，网格排不进去。 */
            freeInside: !!(free && list && list.contains(free)),
            listRect: rect(list),
            /* 列数从 computed style 读（不是从 CSS 源码猜）：
               「源码写着 repeat(2,…) 但被后面的规则覆盖成 1 列」也要能抓到。 */
            listCols: (() => {
              if (!list) return null;
              const gtc = getComputedStyle(list).gridTemplateColumns || '';
              return gtc.split(' ').filter(Boolean).length;
            })(),
            listH: list ? Math.round(list.getBoundingClientRect().height) : null,
            topicsRect: rect(box),
            folded: !!(box && box.classList.contains('folded')),
            foldRect: rect(foldBtn),
            foldLabel: foldBtn ? (foldBtn.getAttribute('aria-label') || '').trim() : null,
            foldTitle: foldBtn ? (foldBtn.getAttribute('title') || '').trim() : null,
            foldExpanded: foldBtn ? foldBtn.getAttribute('aria-expanded') : null,
            shuffleLabel: (() => {
              const b = box ? box.querySelector('.ag-topics-shuffle') : null;
              return b ? strip(b.textContent) : null;
            })(),
            /* 记录板和输入框的几何 —— 「聊天记录板 + 能打字」这两条
               用户明说「没有」，所以必须有判据钉住。 */
            logRect: rect(log),
            inputRect: rect(input),
            hasInput: !!input,
            hasLog: !!log
          };
        } catch (e) {
          return { err: String((e && e.message) || e) };
        }
      },
      /** 记录板当前有几条（用来验历史画出来了）。 */
      logCount: () => (log ? log.childElementCount : -1),
      /** 当前有没有 Key（提示条该不该露着）。 */
      ready: () => ready
    };
  } catch (e) {
    console.error('[test-hook] 挂载失败', e);
    try {
      localStorage.setItem('anp:testHookError',
        String((e && e.message) || e) + ' @ ' + ((e && e.stack) || '无栈'));
    } catch (e2) { /* 隐私模式之类，忽略 */ }
  }
}

// One persistent state owner in the main process; this panel only displays it.
function paintCare(s) {
  if (!s) return;
  paintResting(s.resting);
  $('pcCareSummary').textContent = `${s.stage} · 好感 ${s.affection.toFixed(1)}`;
  $('pcHunger').textContent = Math.round(s.hunger);
  $('pcThirst').textContent = Math.round(s.thirst);
  $('pcFatigue').textContent = Math.round(s.fatigue);
  $('pcCareStats').hidden = false;
  $('pcCare').title = `心情 ${Math.round(s.mood)} · 听歌 ${Math.floor(s.listeningSeconds / 60)} 分钟 · 互动 ${Math.floor(s.interactionSeconds / 60)} 分钟`;
  careNotice(s.saveError || '');
}
function careNotice(text){const note=$('pcCareNote');note.textContent=text;note.hidden=!text;}
window.anp.petCareGet?.().then(state => {
  paintCare(state);
  if (petStatus === '发呆中') setPetStatus(state?.status);
}).catch(() => careNotice('暂时无法读取养成状态'));
const stopCare=window.anp.onPetCare?.(paintCare);window.addEventListener('beforeunload',()=>stopCare?.(),{once:true});
document.addEventListener('click',async e=>{
  const button=e.target.closest('[data-care]');if(!button||button.disabled)return;button.disabled=true;
  try{
    const kind=button.dataset.care;
    if(['eat','rest','wake'].includes(kind)){
      // Keep the pet's animation and sleeping class in sync through its existing command route.
      window.anp.petUiCmd({a:kind==='wake'?'rest':kind});
    }else{const r=await window.anp.petCareAction(kind);paintCare(r.state);if(!r.ok)careNotice(r.error||'稍等片刻再互动');}
  }catch{careNotice('保存失败，请稍后重试');}finally{button.disabled=false;}
});
