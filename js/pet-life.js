/**
 * 桌宠生活动作（v2.3.2 新增）
 *
 * 为什么单独成文件：主文件 js/pet.js 已经 600 多行，
 * 而这一块是**独立的一层**（不碰播放状态、不碰 IPC，只管「按了之后桌宠干什么」）。
 * 拆出来的好处是加第五个动作只改这一个文件。
 *
 * ⚠️ 但它**不是**「另一个渲染器」：形象仍然由 pet.js 的 PET_RENDERERS 管。
 * 这里只负责形象动作、状态提示，以及向聊天窗同步心情和休息状态。
 *
 * ══════════════ 四颗键各自的行为（用户只给了名字，语义是我定的）══════════════
 *
 * 吃饭 —— 掉一个东西下来，宠物吃一口，心情涨。
 *   为什么不是「真的喂食系统」：那要接曲库/时间/存档，
 *   而用户要的是桌宠有点生气。掉落物和状态提示提供即时反馈。
 *
 * 休息 —— 切换「睡/醒」两态，**不是**一次性动作。
 *   为什么必须是两态而不是一次性：一次性动作做完就回到 stand，
 *   那「休息」就等于「播一小段动画」，用户会觉得按钮坏了。
 *   两态才有「它真的在休息」这件事。休息时心情缓慢恢复，
 *   醒着时缓慢消耗；心情仍用于状态词和聊天，桌宠窗口不再显示小横条。
 *   这是唯一让这四个键之间产生关系的机制。
 *
 * 聊天 —— 随机一句话。这是桌宠唯一该有的「性格」。
 *   话术会看当前播放状态（没歌 / 在播什么），因为一个能对话的宠物
 *   如果不管你在听什么，就只是个随机数发生器。
 *
 * 关闭 —— 关掉桌宠窗。放在外侧那一列的**最下面**，
 *   因为它贴着屏幕边缘、最容易被鼠标扫到，而误触它的代价最大。
 *
 * ══════════════ 三条必须守住的实现约束 ═══════════════
 *
 * 1. **定时器句柄必须能归零**。吃/睡/说话都要定时收起，
 *    而「连点四下」会建四个定时器 → 互相把对方的 class 摘掉。
 *    症状是「按吃饭，动画播一半就没了」。→ 每个动作先清自己那一个句柄。
 *
 * 2. **气泡不能参与布局**。它是 absolute 的 —— 窗只有 160 高，
 *    一旦参与布局就把宠物顶上去（MEMORY 里「.nav-more 隐藏时仍占位」同族）。
 *
 * 3. **不能自己写 localStorage**。那是主窗口的地盘，
 *    两边都写会互相触发 storage 事件变成死循环（pet.js 末尾有同样的注释）。
 *    → 心情只在内存里，关窗清零。
 *
 * ══════════════ v2.5.2：气泡 → 状态 ══════════════
 *   用户原话：「人物下方不要有说的话，改成状态，比如疑惑中，犯困中，
 *   想吃饭，无聊中等等，让 api 传回判断，本地有个基础库就行」。
 *   → 原来那块（#petBubble）显示的是**一句话**（本地话术 / agent 的回复）。
 *     现在显示的是**状态词**。两条来源：
 *     ① API 判的（主窗口把 agent 回复里的「[状态]xx」剥出来推过来）；
 *     ② 本地基础库兜底（本文件知道 mood / 休息 / 在不在放歌，
 *        桌面那边推不到状态时由这里挑一个）。
 *   真源只有这一处：API 状态、本地状态、生活动作，最后都汇到 setStatus()。
 */

import { sanitizeStatus, pickStatus } from './pet-status.js';

/* ★ v2.5.2：BUBBLE_MS（气泡自动收起的 2.6 秒）**删掉了** ——
   状态词是**常驻**的，不是说完就没的话。
   「点一下就消失」对状态来说是错的：用户看一眼就发现它没了，
   只会以为是坏了。 */
const EAT_MS = 1100;          /* 与 css 里 pet-fall 的 1.1s 对齐 */
/* 心情按分钟缓慢变化，休息恢复、清醒消耗；后台延迟最多补算一分钟，避免状态突然跳变。 */
const REST_MOOD_RATE = 3; // 每分钟恢复
const AWAKE_MOOD_RATE = 1; // 每分钟消耗

/* 心情 0~100。60 起步 —— 新开的桌宠不该一上来就显示「快饿死了」。 */
let mood = 60;
let resting = false;
let eatTimer = 0;
let moodTimer = 0;
let talkingTimer = 0;
let statusTimer = 0;
let lastUiState = '';

/* ★ v2.5.2：当前状态词（人物下方那块显示的就是它）。
   statusAuto = true 表示「这句是本地基础库挑的」——
   那样的话它会随着生活状态自己换（不然就一直停在同一个词上，
   看起来像卡住了）；显式设的（API 判的 / 生活动作给的）不会自己乱换。 */
let status = '';
let statusAuto = true;

/* ★★ 这个文件**读不到 pet.js 的任何变量** —— 它是一个独立 ES 模块。
   第一版我在 chat() 里直接写了 `state.playing`、
   在 restToggle() 里直接写了 `zzz.hidden`，两者都定义在 pet.js 里。
   症状极阴险：
     · 布局全对（四颗键的位置/尺寸都对，因为那是 CSS 的活）
     · console 里三条 `Uncaught ReferenceError: zzz is not defined`
     · 而「点了聊天没反应」「休息时 Zzz 不冒出来」看起来像**功能没做**，
       不像**引用了一个别的文件里才有的变量**
   → 静态检查全绿：undeclared-check 只查「声明了却没用过的」，
     查不出「用了一个别处才声明的」；node --check 也只管语法。
     **当场抓到它的只有真机探针的 console。**
   → 所以跨文件的东西一律走下面这两个通道。 */

/** 播放状态。由 pet.js 在状态变化时调 initLifeState() 灌进来。
 *  存一份而不是注册回调 —— 只有这一个字段要读，
 *  回调方案会为了一个布尔量在两个文件之间来回穿线。 */
let playing = false;
export function initLifeState(p) {
  const next=!!(p && p.playing);
  if(next!==playing){playing=next;if(statusAuto)refreshStatus();}
}

const $ = (id) => document.getElementById(id);

/* ⚠️ 这里原来有一行 `const zzzEl = $('petZzz');`，位置在`const $` **上面**——
   看着没事（模块顶层会先跑完），其实是 TDZ：那一行调用了还没初始化的 `$`。
   第一版真跑起来没炸，是因为 ESM 的顶层在 import 完成后**立刻**执行完，
   而 doLifeAction 是之后才被事件触发的 —— 侥幸对了，不是设计对了。
   同 MEMORY 那条「mount 必须同步 / const 必须声明在被调用的函数之前」。
   → 而且这行本来就没用了（Zzz 的显隐归CSS 管，见 restToggle 的注释）。
   删掉它，问题也就一起没了。 */

/* ★ v2.5.2：这里的**聊天话术**（CHAT_IDLE / CHAT_PLAYING / pick）整套删掉了。
   原来点「聊」键会随机冒一句（「在发呆……」「陪我听首歌吧」）。
   用户要的是**状态**而不是话 —— 状态由 js/pet-status.js 的词库给，
   挑词看的是 mood / 休息 / 在不在放歌，和原来那套话术的判断依据一样，
   只是从「一句话」换成了「一个状态词」。 */

/* ══════════════ 状态词（v2.5.2）══════════════════════════════

   ★ 为什么状态住在**这个文件**里：
     mood / resting / playing 三样只有这一侧知道（桌宠窗），
     而聊天窗只是显示器 —— 真源在别处，显示器就得跟着真源走。
     API 判的状态是从主窗口推过来的（pet-state 的 status 字段），
     和本地挑的最终汇到同一个 setStatus()，所以**只有一处真源**。 */

/** 把状态词写到人物下方那块（#petBubble）。 */
function paintStatus() {
  const el = $('petBubble');
  if (!el) return;
  el.textContent = status;
  el.hidden = !status;
  /* 状态是一块「牌子」，不是一句话 —— 样式上跟旧气泡区分开
     （见 css/pet.css 的 .pet-bubble.is-status）。 */
  el.classList.add('is-status');
  el.setAttribute('aria-label', status ? '状态：' + status : '');
  el.setAttribute('title', status ? '状态：' + status : '');
}

/**
 * 设一个状态。
 *
 * @param {string} [txt] 状态词。**空 = 让本地基础库挑一个**。
 * @param {object} [opt]
 * @param {boolean} [opt.auto] true = 这是「本地挑的」（会自己换）
 * @returns {string} 实际显示的状态词
 */
export function setStatus(txt, opt) {
  const s = sanitizeStatus(txt);
  if (s) {
    status = s;
    statusAuto = !!(opt && opt.auto);
  } else {
    status = pickStatus({ mood, resting, playing, recent: status });
    statusAuto = true;
  }
  clearTimeout(statusTimer);statusTimer=0;
  if(!statusAuto)statusTimer=setTimeout(()=>{statusTimer=0;refreshStatus();},45000);
  paintStatus();
  pushUiState();
  return status;
}

/** 本地基础库重挑一次（不传参 = 用当前生活状态）。 */
function refreshStatus() {
  return setStatus('', { auto: true });
}

/* 旧的 bubbleText（本地话术）已经**整个删掉**（v2.5.2）：
   用户要的是状态词，不是话 —— 留一个「不显示话」的同名函数
   只会让下一个人以为这里还能显示话。 */

/* ══════════════ 与聊天窗的双向通道（v2.4.4）══════════════

   v2.4.4：桌宠窗变成聊天窗的子窗，形象与动画还在这边，
   但**操作 UI**（吃饭/休息/播放键/心情条）搬到了聊天窗的 DOM 里。

   ★ 分工（别搞反）：
     · 心情值 / 休息态 / 吃饭动画的真源 = **这一侧**（js/pet-life.js）
     · 按钮 / 心情条长条的视图       = **聊天窗**那一侧
   → 这一侧只负责「执行 + 回传状态」，不画 UI；
     聊天窗只负责「画 + 发指令」，不算状态。
   两边各自只有一份真源。

   桌宠窗口不显示心情条；心情数据仍经此通道同步给聊天窗。 */

/** 把心情、休息态与**状态词**回传给聊天窗。 */
function pushUiState() {
  try {
    if (window.anp && window.anp.petUiState) {
      /* ★ v2.5.2：多带一个 status —— 聊天窗左栏「人物下方」那块显示的就是它。
         之前聊天窗只拿得到 mood / resting，所以那块地方是空的。 */
      const snapshot={mood:Math.round(mood),resting,status};
      const key=JSON.stringify(snapshot);
      if(key===lastUiState)return;
      lastUiState=key;
      window.anp.petUiState(snapshot);
    }
  } catch (_) { /* 聊天窗没开 = 正常情况 */ }
}

/**
 * 接收聊天窗发来的操作。
 *
 * ★ 走的是同一条 doLifeAction 入口 —— 和桌宠窗自己的按钮完全共用，
 *   不另写一份实现（另写的话两处逻辑迟早分叉）。
 * @param {string} act 'eat' | 'rest' | 'chat' | 'close'
 */
export function onUiCmd(act) {
  doLifeAction(act);
}


/* 心情随时间流动。醒着慢慢消耗、休息慢慢恢复 ——
   这是四个键之间唯一的耦合：不吃不睡，心情会一直往下走。
   ⚠️ 这个定时器**常驻**（不是一次性的），所以：
     · 句柄只建一次，反复调用不能重复建（否则速率会翻倍）
     · unmount/页面卸载时要清，否则窗关了它还在跑。 */
function ensureMoodClock() {
  if(window.anp?.petCareGet)return;
  if(moodTimer)return;
  let last=Date.now(),statusAt=last;
  moodTimer=setInterval(()=>{
    const now=Date.now(),minutes=Math.max(0,Math.min(60000,now-last))/60000;
    last=now;
    const previous=Math.round(mood);
    mood=Math.max(0,Math.min(100,mood+(resting?REST_MOOD_RATE:-AWAKE_MOOD_RATE)*minutes));
    if(Math.round(mood)!==previous)pushUiState();
    if(statusAuto&&now-statusAt>=60000){statusAt=now;refreshStatus();}
  },5000);
}

function stopMoodClock() {
  if (moodTimer) { clearInterval(moodTimer); moodTimer = 0; }
}

/** 休息态的**唯一**开关入口 —— class / 按钮文案 / busy / 气泡全在这里改。
 *
 *  ★ 第一版这里写的是 `restToggle(force)`，参数叫 force，实现是 `!force`：
 *      `force` 传 false → next = true → 「叫它醒」的结果是**继续睡**。
 *      而调用点写的是 `restToggle(false)`，注释写着「吃着饭被要求休息 → 先醒」，
 *      两边都「读起来对」，于是这条判据永远不会红。
 *      这正是 MEMORY 那条「判据过期比判据漏了更危险」的**实现版**：
 *      一个反向的参数约定，配上一句与它相反的注释，谁看都像对的。
 *      → 现在没有布尔参数了：内部只认 setRest(明确的 true/false)，
 *        「切换」这件事由 restToggle 自己用当前 resting 算出要传什么。
 *        布尔开关不该跨函数传 —— 它在调用点就已经被读成反面了。
 *
 * @param {boolean} next  目标状态（不是「切换」也不是「强制」）
 * @param {string}  [statusWord] 顺带设的状态词；不传就不动状态
 */
function setRest(next, statusWord) {
  const body = $('petBody');
  if (!body) return;
  resting = !!next;
  body.classList.toggle('resting', resting);
  const btn = document.querySelector('.pet-lbtn[data-pl="rest"]');
  if (btn) {
    btn.classList.toggle('busy', resting);
    /* 「休息中」时这颗键的语义变成了「叫醒它」——
       文案必须跟着变，否则用户点一下会以为没反应。 */
    const label=resting?'叫醒它':'休息';
    btn.setAttribute('data-tip',label);btn.removeAttribute('title');
    btn.setAttribute('aria-label',label);
  }
  /* Zzz 的显隐**不归JS 管** —— 它由 `.pet-body.resting` 经 CSS
     的 opacity 0→1 控制（见 css/pet.css）。
     第一版在这里写 `zzzEl.hidden = !resting`，那会给元素加上 hidden 属性
     → 浏览器给 display:none → CSS 那条 opacity:1 永远轮不到
     → 症状是「点了休息，Zzz 就是不冒出来」，而 JS 侧一切正常。
     这是 MEMORY 那条「hidden 属性会被 CSS display 顶掉」的变体，
     只不过这次是**反过来**：JS 亲手把 CSS 的显隐通道堵死了。
     → 同一件事只能有一个开关，这里那个开关是 class。 */
  /* ★ v2.5.2：这里显示的是**状态词**，不是一句话。
     「Zzz……」这种话术没有了 —— 状态词负责表达「它睡了」。 */
  if (statusWord) setStatus(statusWord,{auto:true});
  ensureMoodClock();
}

/** 「休息」键：睡/醒两态互切。 */
function restToggle() {
  if (resting) {
    setRest(false, mood > 60 ? '精神不错' : '还想再睡会儿');
  } else {
    setRest(true, '犯困中');
  }
}

/** 心情见底时自动醒 —— 饿晕了不如先醒着。这是「心情」唯一有后果的地方。 */
function restWake(fromHunger) {
  if (!resting) return;
  /* ★ v2.5.2：状态词，不是话。 */
  setRest(false, fromHunger ? '饿醒了' : '精神不错');
}

function eat() {
  const body = $('petBody');
  if (!body) return;
  if (eatTimer) { clearTimeout(eatTimer); eatTimer = 0; }
  body.classList.remove('eating');
  /* 强制重排：连续点两次「吃饭」时，若不重排，
     animation 不会重新触发（class 根本没变），看起来像第二次没生效。 */
  void body.offsetWidth;
  body.classList.add('eating');
  mood = Math.min(100, mood + 18);
  pushUiState();
  ensureMoodClock();
  /* 睡着被喂饭 → 先醒。走 setRest(假) 而不是 restToggle()：
     restToggle 是「切到反面」，而这里要的是「明确地醒」，
     两者在resting 为 true 时恰好等价、在别的分支上就会分道扬镳。
     say 传 null —— 气泡要留给下面那句「开饭了」，不然先醒的那句会把它盖掉。 */
  if (resting) setRest(false, null);
  /* ★ v2.5.2：显示的是状态「吃着呢」，不是一句「开饭了」。 */
  setStatus('吃着呢');
  eatTimer = setTimeout(() => {
    eatTimer = 0;
    body.classList.remove('eating');
    /* 吃完回到「本地挑的状态」（心情刚涨过，多半是「心情不错」）。 */
    if (status === '吃着呢') refreshStatus();
  }, EAT_MS);
}

/* v2.4.2：桌宠那颗「聊」键 → 打开**桌宠对话面板窗**。

   为什么改：用户 2026-10-24 原话「不留主窗口，放桌宠里面」
   —— 聊天界面整块从主窗口搬走了（原来在 index.html 的 #agentChat）。
   现在这颗键打开的是一扇**独立的窗**（pet-chat.html），
   里面有聊天记录板、输入框、3 个随机话题 + 最下方【自由聊天】。

   ★ 仍然先冒一句气泡：点下去立刻有反应，而不是「按了然后什么都不发生」。
     那句是**本地随机话术**（零 token），agent 的真回复会随后推过来
     盖掉它 —— 走的是 bubbleSay() 那条通道（见下）。

   ⚠️ 「按了没反应」是这个键最容易出的故障，所以这里**双管齐下**：
     ① 自己直接调 window.anp.openPetChat()（主进程开窗，不依赖主窗口）；
     ② 再发一条 anp:pet-cmd，让主窗口那边也知道（它顺手推一份状态）。
     ★ 两条路**都要有**：只走 ① 的话，主窗口那边不知道桌宠被点了；
       只走 ② 的话，主窗口在迷你模式（藏着的）时那条路也通，
       但主窗口若已崩溃就彻底没反应。
       openPetChat 是幂等的（已开着就把它叫到前面），重复调用无害。 */
function chat() {
  ensureMoodClock();
  /* ★ v2.5.2：这里原来冒的是一句**随机话术**（「在发呆……」「陪我听首歌吧」）。
     用户要的是**状态**（「疑惑中」「无聊中」），所以不再挑话术，
     直接给一个状态词；具体挑哪个由 setStatus 的本地基础库按当下状态决定。 */
  setStatus('想聊天');
  /* ① 自己开窗。这条不经过主窗口 —— 主窗口在迷你模式时是藏着的，
     而桌宠飘在桌面上，用户点它那颗「聊」键就该立刻有地方说话。
     ★★★ 这里必须用 **.catch()**，不能用 try/catch：
       openPetChat 走的是 ipcRenderer.invoke，返回的是**Promise**，
       而 try/catch 只抓同步抛出的异常 —— Promise 被拒绝时它**照样往外冒**，
       变成 unhandled rejection（页面 console 一条红字，真机上还可能被
       Electron 当成未捕获错误弹出来）。
     ★ 而且不能静默吞掉：开窗失败是「点了没反应」的另一种形态，
       用户必须看得见。所以失败时改一个状态词。 */
  try {
    if (window.anp && window.anp.openPetChat) {
      const p = window.anp.openPetChat();
      if (p && typeof p.catch === 'function') {
        p.catch((e) => {
          console.warn('[pet-life] 桌宠对话窗打不开', e);
          setStatus('对话窗打不开');
        });
      }
    }
  } catch (_) { /* 同步抛错（桥根本不存在）→ 换个状态词 */ setStatus('对话窗打不开'); }
  /* ② 通知主窗口。这一条必须**独立于**气泡 ——
     气泡是本地的、命令是跨进程的，两件事；
     漏掉命令 = 主窗口那边完全不知道桌宠被点过。 */
  try {
    if (window.anp && window.anp.petCmd) window.anp.petCmd({ a: 'chat' });
  } catch (_) { /* noop */ }
}

/**
 * 主窗口推过来的**状态**（v2.5.2 改：原来是「agent 的回复」）。
 *
 * ★ v2.5.2：用户原话「人物下方不要有说的话，改成状态……让 api 传回判断」。
 *   所以这里收到的不再是**一句话**，而是**一个状态词**。
 *   仍然打断吃饭/休息动画（让桌宠有个「在回应你」的表现），
 *   但不改变心情 —— 那套心情是「生活」维度，与对话无关。
 */
export function bubbleSay(txt) {
  const got = setStatus(txt);
  if (!got) return;
  const body = $('petBody');
  if (body) {
    body.classList.remove('eating');
    body.classList.add('talking');
    clearTimeout(talkingTimer);
    talkingTimer=setTimeout(()=>{talkingTimer=0;body.classList.remove('talking');},900);
  }
}

/** 页面卸载时收干净。窗关了定时器必须停 ——
    浏览器会停 setInterval，但**不保证立刻停**，而这个窗是常驻的
    （关掉的是窗口不是页面），所以显式清。 */
export function disposeLife() {
  if (eatTimer) { clearTimeout(eatTimer); eatTimer = 0; }
  stopMoodClock();
  clearTimeout(talkingTimer);talkingTimer=0;
  clearTimeout(statusTimer);statusTimer=0;
}
/** 四颗键的统一入口。@param {'eat'|'rest'|'chat'|'close'} act */
function applyCare(s){
  if(!s)return;mood=s.mood;setRest(!!s.resting);
  // Keep an explicit conversation status until its existing 45-second expiry.
  // Care values still update immediately, including hunger and rest changes.
  if(statusAuto)setStatus(s.status,{auto:true});
  pushUiState();
}
export function doLifeAction(act) {
  if(window.anp?.petCareAction&&['eat','rest','drink','pat'].includes(act)){
    window.anp.petCareAction(act==='rest'?(resting?'wake':'rest'):act).then(r=>{
      if(r.ok&&act==='eat')eat();
      if(r.state)applyCare(r.state);
      if(!r.ok)setStatus(r.error||'稍等再互动');
    }).catch(()=>setStatus('养成状态暂时无法保存'));return true;
  }
  switch (act) {
    case 'eat': eat(); return true;
    case 'rest': restToggle(); return true;
    case 'chat': chat(); return true;
    case 'close':
      /* 关闭走 IPC，不在这里 window.close()——
         无边框窗的 window.close() 会不会真关掉主进程那一扇，
         取决于主进程有没有绑 'close' 拦截（桌宠绑了，见 createPetWindow）。
         走 preload 的 closePet 是唯一确定的路。
         ★ 必须挂 .catch：closePet 走的是 ipcRenderer.invoke，返回 **Promise**，
           而 try/catch 只抓同步异常 —— Promise 被拒绝时它照样往外冒
           （unhandled rejection）。而且这里**真的会**被拒绝：
           关窗时这一扇页面正在被销毁，invoke 的回话未必送得回来。 */
      try {
        if (window.anp && window.anp.closePet) {
          const p = window.anp.closePet();
          if (p && typeof p.catch === 'function') p.catch(() => { /* 窗正在关，拒绝是预期的 */ });
        }
      } catch (_) { /* noop */ }
      return true;
    default: return false;
  }
}

/** 探针用：读一眼内部状态。
 *
 *  ⚠️ 这里量的是**真实可见性**，不是某个属性：
 *   · `bubble` →量 opacity/display（气泡靠 hidden 属性 + opacity 控制）
 *   · `zzz`   → 量 opacity，而**不是** hidden 属性 ——
 *     Zzz 从来没有 hidden 属性，它的显隐是 CSS 的 opacity 0→1。
 *     第一版这里报 `zzzHidden`（读 hidden），那个值恒为 false，
 *     于是「点了休息，Zzz 到底出没出来」这条判据**永远绿** ——
 *     一个恒绿的判据比没有判据更糟（它看起来在保护那个功能）。
 *     这正是「判据要问能答出问题的那个量」。
 */
export function lifeSnapshot() {
  const bub = $('petBubble');
  const z = $('petZzz');
  const bubCs = bub ? getComputedStyle(bub) : null;
  const zCs = z ? getComputedStyle(z) : null;
  return {
    mood: Math.round(mood),
    resting,
    /* ★ v2.5.2：当前状态词也报一份（人物下方那块显示的就是它）。 */
    status,
    /* 气泡「在不在屏上」= 没被 hidden 且 opacity 不是 0。
       两个条件都要：hidden 属性给 display:none，而 opacity 可能被别的规则压到 0。 */
    bubbleVisible: !!bub && !bub.hidden && bubCs.opacity !== '0' && bubCs.display !== 'none',
    bubbleText: bub ? bub.textContent : '',
    eating: $('petBody') ? $('petBody').classList.contains('eating') : null,
    moodTimerLive: !!moodTimer,
    /* Zzz 靠 opacity 淡入，所以量 opacity 才有意义。 */
    zzzOpacity: zCs ? Number(zCs.opacity) : null,
    zzzVisible: !!z && zCs.display !== 'none' && Number(zCs.opacity) > 0,
    restBtnBusy: !!(document.querySelector('.pet-lbtn[data-pl="rest"]')
      && document.querySelector('.pet-lbtn[data-pl="rest"]').classList.contains('busy')),
    restBtnTitle: (document.querySelector('.pet-lbtn[data-pl="rest"]') || {}).title || null
  };
}

export function lifeInit() {
  if(window.anp?.petCareGet){
    window.anp.petCareGet().then(applyCare).catch(()=>{});
    window.anp.onPetCare?.(applyCare);
  }
  pushUiState();
  ensureMoodClock();
  /* 首次来一句，省得桌宠看起来完全没反应。 */
  refreshStatus();
}
