/**
 * NekomiMusicPlayer · 桌宠窗（v2.0.6）
 *
 * 和迷你窗的区别，一句话：迷你窗是主界面的**替代形态**（互斥，开小窗主窗口就藏起来），
 * 桌宠是**并存**的小遥控器 —— 你一边刷网页一边听歌，主窗口该开着就开着。
 * → 所以桌宠**不进** enterMiniMode / exitMiniMode 那套互斥逻辑，
 *   关掉桌宠只是关掉桌宠，主窗口连动都不动。
 *
 * 它同样**不播歌**：<audio> 一直在主窗口里。这一扇只做两件事：
 *   1. 把主窗口推过来的状态画出来（歌名 / 封面 / 播放中与否 / 循环档位）
 *   2. 把按键变成命令发回去（上一首 / 播放暂停 / 下一首 / 循环）
 *
 * 命令名和迷你窗**完全一样**、处理也走同一套 player 调用 ——
 * 不另写一份实现，否则迟早出现「桌宠按了没用、迷你窗按了有用」这种两套行为。
 * 唯一的例外是循环（a: 'repeat'）：迷你窗没有这颗键，
 * 主窗口那边单独加一个分支，同样落在 player.cycleRepeat() 上。
 *
 * ★ 关于「模型」：用户明确说了「先不做模型，只做播放小按键」。
 *   但**接口留在这里**了 —— 见下面 PET_RENDERERS。
 *   将来接 Live2D / Spine / 一张立绘，只要往注册表里加一项，
 *   播放控制那部分一行都不用动。
 *
 * 主题不需要 IPC —— 两个窗口同源，共享同一份 localStorage。
 */

import { ThemeManager } from './theme.js';
import { readAppearance, applyAppearance } from './appearance.js';
import { PET_ACTIONS, PET_IMG, PET_STAGE_W, PET_STAGE_H } from './pet-actions.js';
/* v2.3.2：四颗生活键（吃饭/休息/聊天/关闭）的行为在另一个文件里。
   ⚠️ 这个 import 必须能过 asar 打包 —— 新拆的文件**必须进 package.json 的
      build.files 白名单**，漏了就是「打包 exit=0、产物正常、装上一点就崩」。
      静态检查里有断言钉住 pet-life.js 在不在白名单里。 */
import { doLifeAction, lifeInit, lifeSnapshot, disposeLife, initLifeState, bubbleSay, onUiCmd } from './pet-life.js';

const LS_THEMES = 'anplayer.themes.v1';

const $ = (id) => document.getElementById(id);

/* ══════════════ 状态 ══════════════ */

/* ★ state 声明在**模型注册表之前**，这不是排版偏好：
     下面 setPetRenderer() 里要把 state 交给模型（ctx.state），
     而那是在模块顶层被调用的（文件末尾的 setPetRenderer(currentRenderer)）。
     如果 state 写在注册表后面，那就是「TDZ 前访问」——
     运行时报 ReferenceError，模块直接崩在最后一行。
     undeclared-check（真 TS 语义）会当场报出来，别删它。
     换句话说：凡是「模块顶层会调用到的函数」，它读到的一切都得先声明完。 */
let state = { hasTrack: false, title: '', artist: '', playing: false, repeat: 'off', cover: '' };

/* ══════════════ 模型接口（v2.0.6 预留，当前只有 placeholder）══════════════

   每一项的形状：
     id      —— 字符串，选择用哪一项
     mount(el, ctx) —— 把形象画进 el（el 就是 pet.html 里那个 .pet-body）
     ctx     —— { state, on(event, fn) }
                  state 每次状态更新都会传最新的一份（和下面 render 同一个对象）
                  on     订阅内部事件（模型加载完 / 点击身体 / 播放中变化…）
     unmount()      —— 切换到别的形象时清理（拔事件、停动画、释放 GPU 资源）

   为什么用注册表而不是直接 if/else：
   将来模型可能是「用户自己带的 Live2D 模型」+「内置的几个预设」，
   注册表是唯一能让它们**并存**而不互相 if 的结构。 */
const PET_RENDERERS = {
  /** 当前这一项：只画主题色的「N」字方块。 */
  placeholder: {
    label: '占位',
    mount(el, ctx) {
      el.classList.remove('has-model');
      const ph = $('petPh');
      if (ph) { ph.textContent = 'N'; ph.hidden = false; }
      const cv = $('petModel');
      if (cv) cv.hidden = true;
      return () => { /* 无需清理 */ };
    }
  },

  /* v2.1.1 接入的第一张真实形象（skill: desktop-pet-asset-pipeline）。
     要点（都踩过，写下来免得下次重犯）：
     · **同步 mount**：见下面那段说明，写成 async 会让清理函数永不执行。
     · **自己建元素**：不碰 #petModel（renderBody 会把它 hidden，那是封面用的）。
     · **图读不出来退回「N」字**：不然形象位会变成一块空底色，
       而桌宠只有 48×48，用户根本看不出「图挂了」还是「本来就没图」。
     · **双密度**：形象位 CSS 是 48×48，而本机 DPR=1.5 ——
       只给一张 48px 的图会被拉糊；给 96px 那张做 2x。
       用 <picture>/srcset 交给浏览器按 DPR 自己选，1x 机器也不会白下载大图。 */
  neko: {
    label: '立绘',
    mount(el, ctx) {
      const box = document.createElement('div');
      box.className = 'pet-model-img';
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.draggable = false;
      img.src = 'assets/pet/pet-48.png';
      img.srcset = 'assets/pet/pet-48.png 1x, assets/pet/pet-96.png 2x';
      img.sizes = '48px';
      box.appendChild(img);
      el.appendChild(box);
      /* 不用手动隐藏 .pet-ph —— renderBody 的 hasModel 分支会给 body
         加 has-model，CSS 据此把占位字藏掉。 */
      img.addEventListener('error', () => {
        box.textContent = 'N';
        box.classList.add('pet-fallback');
      }, { once: true });
      return () => { box.remove(); };
    }
  },

  /* v2.2.0：动作 GIF 形象。
     素材来自 desktop-pet-asset-pipeline 路线 B（品红底动作视频 → 透明 GIF），
     89×160 的整帧画布，双密度走 srcset（本机 DPR=1.5，1x 会被拉糊）。

     ★ 和上面 neko 那项最大的不同：**动作会自己播**，
       所以这里多两样东西—— 一次性动作的换图定时器，和一个「换回待机」的钩子。
       两者必须成对：playAction 里建定时器，unmount 里清掉它。
       漏掉清的那一步症状很具体：切走形象之后那个定时器照样在跑，
       到点了去改一个**已经不在 DOM 里的** <img> 的 src（无害），
       但它会一直挂着直到浏览器回收 —— 反复切几次就攒了好几个定时器。
       不报错、不掉帧、只是「莫名有点卡」，极难往定时器上想。 */
  gif: {
    label: '动作',
    mount(el, ctx) {
      const box = document.createElement('div');
      box.className = 'pet-model-img';
      /* ★ v2.3.8：用 <picture> 而不是裸 <img>。
         理由：主格式是 WebP（逐帧 RGBA，零色偏零黑底、体积 -35%），
         但要留一份 GIF 兜底给老浏览器。
         <picture> 里浏览器**自己**挑第一个支持的 <source>，
         不用 JS 探测 —— JS 探测有竞态（探测完再换 src 会闪一帧）。
         ⚠️ srcset 要挂在 **<source>** 上；<img> 上的 srcset 只对 fallback 生效。
         ⚠️ <picture> 里的 <img> 仍然要设 src（那是 fallback），
            不设的话老浏览器什么都不显示。 */
      const pic = document.createElement('picture');
      const source = document.createElement('source');
      source.type = 'image/webp';
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.draggable = false;
      pic.appendChild(source);
      pic.appendChild(img);
      box.appendChild(pic);
      el.appendChild(box);

      /* 定时器句柄挂在 box 上：unmount 时不用再找回来，
         而且换动作时也能先清掉上一个（不然两个定时器抢同一个 img）。 */
      let timer = 0;

      /* 播放中播哪个动作。v2.2.0 只有 stand 标了 whilePlaying，
         用户的话是「播放时先暂时播放说话那个」——
         以后加动作联动时，这里按 state.playing 自己挑就行，
         不用改渲染器。

         ★ 声明必须在 play 之前：play() 的函数体里会调它，
           而 const 是块级作用域 —— 定义在后面的话，
           首次调用 play() 时就在 TDZ 里，运行时报
           ReferenceError: Cannot access 'standId' before initialization。
           （和文件顶部「state 必须声明在注册表之前」同一条铁律。） */
      const standId = () => {
        for (const k of Object.keys(PET_ACTIONS)) if (PET_ACTIONS[k].whilePlaying) return k;
        return 'stand';
      };

      /* 播一个动作。loop 的直接换 src；
         一次性的换完 src 之后到点换回待机。
         为什么是「换 src」而不是「控制 GIF 播放头」——
         Chromium 不给任何操作 GIF 播放头的 API（无 start/stop/当前时间），
         而 CSS animation 也驱动不了 GIF 的帧。
         → 唯一能控制的就是「换哪张图」，一次性动作只能靠定时器到点换回去。
         ★ WebP 同样没有播放头 API，所以这套做法换格式后完全不受影响。 */
      const play = (id) => {
        const a = PET_ACTIONS[id] || PET_ACTIONS.stand;
        const src = (PET_IMG[a.file] || {})['1x'];
        const src2x = (PET_IMG[a.file] || {})['2x'];
        if (!src) return;
        if (timer) { clearTimeout(timer); timer = 0; }
        /* <source> 是 WebP 主格式 */
        if (source.getAttribute('srcset') !== src) {
          source.setAttribute('srcset', src2x ? `${src} 1x, ${src2x} 2x` : src);
        }
        source.setAttribute('sizes', `${PET_STAGE_W}px`);
        /* <img> 是 GIF 兜底 */
        const gifKey = a.gifFile || a.file;
        const gsrc = (PET_IMG[gifKey] || {})['1x'];
        const gsrc2x = (PET_IMG[gifKey] || {})['2x'];
        if (gsrc) {
          if (img.getAttribute('src') !== gsrc) img.setAttribute('src', gsrc);
          img.setAttribute('srcset', gsrc2x ? `${gsrc} 1x, ${gsrc2x} 2x` : gsrc);
          img.setAttribute('sizes', `${PET_STAGE_W}px`);
        }
        if (!a.loop && a.ms > 0) {
          timer = setTimeout(() => { timer = 0; play(standId()); }, a.ms);
        }
      };

      play(standId());
      /* ctx.on 订阅状态：将来动作联动时（起跳/落地）在这里切。
         现在只有一个 whilePlaying 动作，所以两条分支落到同一张图 ——
         写成 if/else 而不是特殊判断，是为了以后加动作时这里是现成的。 */
      const off = ctx && typeof ctx.on === 'function'
        ? ctx.on('state', (s) => { play((s && s.playing) ? standId() : 'stand'); })
        : null;

      img.addEventListener('error', () => {
        box.textContent = 'N';
        box.classList.add('pet-fallback');
      }, { once: true });

      /* 必须同步返回清理函数（见文件里那三段⚠️）。 */
      return () => {
        if (timer) { clearTimeout(timer); timer = 0; }
        if (typeof off === 'function') { try { off(); } catch (_) { /* noop */ } }
        box.remove();
      };
    }
  }

  /* 将来在这里加一项。加的时候照上面 gif 那项的形状写
     （下面是**说明**，不是代码）：
       label   —— 界面上显示的名字
       mount   —— (el, ctx) => { 在 el 里建形象; return 清理函数 }
       ctx     —— { state, on(事件名, 回调) }，state 是最新播放状态
     比如一个 Live2D 模型：mount 里把 canvas 挂进 el、订阅 state 变化触发动作，
     然后 return 一个销毁函数。

     ⚠️ **mount 必须是同步函数**（v2.1.1 实测踩到，注释原来写的是 async，是错的）。
        setPetRenderer 里是 `PET_RENDERERS[id].mount(el, {...}) || null`，
        **没有 await**。写成 async → 返回 Promise →
        `typeof unmountCurrent === 'function'` 为假 →
        切形象时旧元素永远留在 DOM 里。
        确实需要异步加载（模型库、贴图）就在 mount 里同步建元素、
        异步填充它，清理函数里该 abort 的 abort 掉。

     ⚠️ 别复用 #petModel：renderBody() 在「有模型」分支里会 `cv.hidden = true`
        —— 那个 canvas 是给封面缩略图用的。模型渲染器自己建元素塞进 el。

     这段说明刻意**不写成代码块**：它里面那些花括号一旦被解析器当真，
       后面整个注册表会被当成没闭合，报出一堆"找不到名字"的假错。

     ⚠️⚠️ 往这个对象里加项时，**新项要放在注册表末尾那个 }; 之前**。
        v2.1.1 第一次加 neko 时把新项插在了旧注册表的 }; 之后，
        于是对象提前闭合、多出一个 }; —— 症状是页面 console 一句
        `Uncaught SyntaxError: Unexpected token '}'`，**没有任何其他提示**，
        桌宠整个不响应（四颗键全失效），而静态检查全绿。
        判据：**加完必须真机跑一次并看 console**，这一条静态检查永远查不出。 */
};
/* v2.2.0：默认形态是 gif（宠物是核心，功能键按需展开）。
   三个渲染器都留着 —— placeholder 是「素材读不出来时」的退路，
   neko 是v2.1.1 的静态立绘（换成非方形素材后其实不再合适，但删掉
   就等于把一条能用的回退路径删了）。 */
let currentRenderer = 'gif';
let unmountCurrent = null;

/** 切形象。这是将来「模型选择器」唯一要调的那一个函数。 */
export function setPetRenderer(id) {
  if (!Object.prototype.hasOwnProperty.call(PET_RENDERERS, id)) return false;
  if (typeof unmountCurrent === 'function') { try { unmountCurrent(); } catch (_) { /* noop */ } }
  const el = $('petBody');
  if (!el) return false;
  currentRenderer = id;
  unmountCurrent = PET_RENDERERS[id].mount(el, { state, on: rendererBus.on }) || null;
  return true;
}

export function petRendererIds() {
  return Object.keys(PET_RENDERERS);
}

/* 模型内部事件总线。当前用不上（没有模型会 emit），
   但先把形状定下来：注册方不用关心有没有别的模型在。 */
const rendererBus = (() => {
  const map = new Map();
  return {
    on(ev, fn) {
      if (!map.has(ev)) map.set(ev, new Set());
      map.get(ev).add(fn);
      return () => map.get(ev).delete(fn);
    },
    emit(ev, payload) {
      const s = map.get(ev);
      if (s) for (const fn of s) { try { fn(payload); } catch (_) { /* noop */ } }
    }
  };
})();

/* ══════════════ DOM ══════════════ */

const playBtn = document.querySelector('.pet-btn.play');
const repeatBtn = $('petRepeat');
const repeatOne = $('petRepeatOne');
/* v2.3.2：歌名那一行删掉了（窗宽从 265 收到 231，放不下歌名 + 两列键）。
   原来那个 <divclass="pet-title"> 和「点播放键开始」的空状态提示
   都已从 pet.html 移除 —— 留着 $() 返回 null 的引用不会报错，
   但它会让后来的人以为界面上还有那么个元素。 */
const bubble = $('petBubble');
const zzz = $('petZzz');

/* ★ v2.4.7：三态文案从「窗口标题（title）」改成「浮层文案（data-tip）」，并压短。
   短的唯一理由：浮层直接吃窗宽，而窗最窄只有 89px ——
   「循环模式：列表循环 (R)」这种长度会被 max-width 卡成一坨。
   ⚠️ 顺手把「(空格)」「(R)」这类快捷键提示删了：桌宠窗**不转发键盘事件**
      （空格由主窗口处理，而桌宠一般不抢焦点），
      写在提示里等于承诺一个在这一扇按不出来 的行为。
      提示文案宁可少说，也不能说错 —— 用户会照着按。 */
const REPEAT_TITLE = { off: '循环：关闭', all: '循环：列表', one: '循环：单曲' };

/* 状态和 DOM 的映射集中在 render() 一处。
   拆成一个个 updateXxx 只会让"状态变了要刷新哪几处"变成口头知识。 */
function render() {
  if (playBtn) playBtn.classList.toggle('playing', !!state.playing);
  if (repeatBtn) {
    repeatBtn.classList.toggle('on', state.repeat !== 'off');
    const tip = REPEAT_TITLE[state.repeat] || REPEAT_TITLE.off;
    repeatBtn.setAttribute('data-tip', tip);
    /* 浮层正压在这颗键上（鼠标还停着）→ 立刻换成新文案。
       不换的话，用户切循环档位时看到的是上一档的旧字 ——
       而他盯着的恰恰就是那句。 */
    if (shownTipBtn === repeatBtn) showTip(repeatBtn);
  }
  if (repeatOne) repeatOne.hidden = state.repeat !== 'one';
  /* 形象位：模型优先，没模型就用封面图，再没有就是「N」字。
     封面走 dataURL（主窗口那边转好的，见 app.js 的 pushPetCover）。 */
  renderBody();
}

let coverUrl = '';
function renderBody() {
  const body = $('petBody');
  if (!body) return;
  const cv = $('petModel');
  const hasModel = currentRenderer !== 'placeholder';
  if (hasModel) { body.classList.add('has-model'); if (cv) cv.hidden = true; return; }
  body.classList.remove('has-model');
  if (cv) cv.hidden = true;
  const ph = $('petPh');
  if (coverUrl) {
    if (ph) ph.hidden = true;
    if (cv) {
      /* 封面画进 canvas 当缩略图 —— 形象位就 48px，
         塞一个 <img> 会多一次解码，而且换歌时容易闪一下白。 */
      cv.hidden = false;
      paintCover(cv, coverUrl);
    }
  } else if (ph) {
    ph.hidden = false;
  }
}

function paintCover(cv, url) {
  const img = new Image();
  img.onload = () => {
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const w = cv.width = cv.clientWidth || 48;
    const h = cv.height = cv.clientHeight || 48;
    /* 1:1 窗口，按 cover 裁（和主界面那套一致，别拉伸变形）。 */
    const s = Math.min(w / img.width, h / img.height);
    const dw = img.width * s, dh = img.height * s;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
  };
  img.onerror = () => { /* 封面读不出来就退回「N」字，不报错 */ };
  img.src = url;
}

/* ══════════════ 展开 / 收起（v2.2.0）══════════════

   窗**只有两种形态**（主进程那边定死的，见 electron-main.js 的
   PET_W_CLOSE / PET_W_OPEN），所以渲染层要做的只有两件事：
     1. 按主进程回的 dir 给 <html> 挂一个 data-pet-dir
        —— CSS 靠它决定面板往左还是往右（row-reverse）。
        为什么用属性选择器而不是搬 DOM：搬来搬去会丢 GIF 的播放进度，
        而且方向随时会变（用户把宠物拖到屏幕另一边）。
     2. 给 .pet 加/去 .open —— CSS 靠它决定要不要底板和面板。

   ★ 这里**不自己算窗口该多宽**。渲染层的 clientWidth 在 150% 缩放下
     会差一两个像素，拿它当判据会在边界上反复横跳。
     形态的真源在主进程，渲染层只负责把结果画出来。 */
let petOpen = false;

/* ★ v2.4.7：**目标态**。为什么除了 petOpen 还要多一个变量：
     petOpen 要等 IPC 回来才更新，而 v2.4.7 起有三种东西会连着发它 ——
     悬停（进 / 出）、单击（固定 / 取消）、拖动结束后的补判。
     在等回包的那几十毫秒里 petOpen 还是旧值，
     于是两次「展开」会各发一次：第二次回来时主进程已经在展开态，
     它按「当前已是展开」的分支早退，但**位置补偿会按另一种形态再算一遍** →
     桌宠在屏幕上横跳 36px（只闪一下，极难复现，且只在鼠标扫得特别快时出现）。
   → 有了 petOpenWant，「已经在去往 X 的路上」就不再重复发第二次。
   ⚠️ 只许在**发起处**写它；回包处用主进程的返回值校准（它可能因为 dock 拦下来）。 */
let petOpenWant = false;

/* 单击 / 双击的仲裁（v2.2.0）。
   ★ 声明必须在上面那个 click 监听器**之前** —— 它的回调里要用这两样
     （setTimeout 的那个 DBLCLICK_MS 和撤销判定的 lastClickAt）。
     const/let 是块级作用域，定义在后面的话回调一执行就在TDZ 里，
     运行时报 ReferenceError。undeclared-check（真 TS 语义）会当场报出来。

   为什么需要仲裁：浏览器在 dblclick 之前会**先派发两次 click**。
   不处理的话，用户双击宠物的实际序列是
     click(展开) → click(收起) → dblclick(关闭)
   中间那两次窗口尺寸变化会闪一下 —— 闪烁正好是「我什么都没点它自己动了」
   那种最烦人的动。所以单击延后 DBLCLICK_MS 再执行，
   而 dblclick 来了就把那次单击撤销。 */
const DBLCLICK_MS = 260;
let lastClickAt = 0;

/* ★ v2.4.7：**悬停显示 / 单击固定**（用户 2026-10-25 原话）：
     「桌宠没有对话时 1 鼠标悬停显示 ui，移走不显示 ui.
       2 单击显示 ui，移走后仍显示，再次点击隐藏」

   → 两个互相独立的状态，别揉成一个布尔：
     · 悬停：进窗就展开，出窗就收（临时态，不记忆）
     · 固定（petPinned）：单击钉住，出窗也不收，再单击取消
   为什么必须分开：只用一个「展开」布尔的话，
   「鼠标划过去看了一眼」和「我就是要它一直开着」无法区分，
   于是要么划过去就永久展开（脏），要么单击后再也钉不住（不满足第 2 条）。

   ⚠ dock 状态（聊天窗开着）下两者都不生效：那时这一扇只剩形象，
     展开既没有键可点，还会把宠物挤出 89 宽的窗（见 CSS 的 data-pet-docked）。 */
let petPinned = false;

function paintExpandState(dir) {
  const pet = document.querySelector('.pet');
  if (pet) pet.classList.toggle('open', petOpen);
  if (dir) document.documentElement.setAttribute('data-pet-dir', dir);
}

/**
 * 切换展开态。
 * @param {boolean} want true=展开 false=收起；不传=切换
 */
function toggleExpanded(want) {
  const target = typeof want === 'boolean' ? want : !petOpenWant;
  if (target === petOpenWant) return;
  if (!window.anp || !window.anp.petExpand) return;
  petOpenWant = target;
  /* ★ 只发问、不等返回 —— 与 petSync 那条是同一条教训的另一面：
     这里**确实**要用返回值（方向要拿回来才能画对），
     所以用 then 链；petSync 那里不能用是因为主进程压根不装返回值。
     两个看起来一样的调用，一个等一个不等，区别在**主进程回不回**。 */
  window.anp.petExpand(target).then((r) => {
    if (!r) return;
    petOpen = !!r.expanded;
    /* 用**主进程的结论**校准目标态：dock 期间它会把展开请求原样退回
       （见 electron-main.js 的 setPetExpanded），不校准的话
       本地会一直以为「要去展开」，之后再想展开就发不出去了。 */
    petOpenWant = petOpen;
    paintExpandState(r.dir);
    /* 收起后浮层必须一起收 —— 它的坐标是按窗算的，窗一窄（233→89）就出界，
       而出界的部分在窗外 = 不可见，看起来就是「提示残了一半」。 */
    if (!petOpen) hideTip();
  }).catch(() => {
    /* 主进程那边没这扇窗（刚关掉）：把本地状态退回去，别停在半开。 */
    petOpen = false;
    petOpenWant = false;
    paintExpandState(null);
    hideTip();
  });
}

/* 桌宠刚开时形态是未知的（主进程那边是收起态，但渲染层不猜）。
   问一次把方向拿回来 —— 不问的话第一次展开前 data-pet-dir 是空的，
   CSS 会走默认的 row（面板在右），而宠物其实在屏幕右边、该往左展。 */
if (window.anp && window.anp.petExpandState) {
  window.anp.petExpandState().then((r) => {
    if (!r) return;
    petOpen = !!r.expanded;
    petOpenWant = petOpen;
    paintExpandState(r.dir);
  }).catch(() => { /* 问不到就用默认收起态 */ });
}

/* ══════════════ 按键 → 命令 ══════════════ */

/* ★ v2.4.4：dock 状态（桌宠被搬进聊天窗）的本地状态。
   为什么要有这个标记，而不用「问主进程」：
     问主进程是一次 IPC（异步），而这里的判断必须**同步** ——
     点击处理是同步的，等 IPC 回来时这一下点击早就处理完了。
   为什么不用「读 html 的 data-pet-docked 属性」：
     那也是同步的，但**读属性 = 读渲染结果** ——
     属性由主进程推来、渲染层写上，中间有一拍延迟；
     更重要的是：读属性读的是「我们认为自己处于什么状态」，
     而这里要判断的是「现在该不该响应点击」——
     前者是**状态**，后者是**行为**，两者混用会出现
     「状态还没更新、行为已经变了」的不一致。
   → 各管各的：属性给 CSS 用（藏键列），这个标记给 JS 用（挡点击）。 */
let petDockedNow = false;

document.addEventListener('click', (e) => {
  /* ★ dock 状态下这一扇**不响应任何点击** ——
     操作 UI 已经搬到聊天窗里了（pet-chat.html 的 .pc-pet-ops），
     这边只剩形象。
     ⚠ 特别要说清「双击关闭桌宠」为什么也一起禁掉：
       它是这一扇唯一的「关掉桌宠」入口 —— 聊天窗那颗是另一条路
       （anp:pet-ui-cmd → doLifeAction('close')）。
       两边都留着的话，用户在聊天窗里点「关闭桌宠」时，
       如果子窗正好在双击位置，还会**顺带**把桌宠关了两次
       （虽然第二次无害，但那是两套机制抢同一件事）。 */
  if (petDockedNow) return;

  const btn = e.target && e.target.closest ? e.target.closest('[data-pc]') : null;
  if (btn) {
    if (Date.now() < dragEndAt) return;   // 刚拖完，别把松手当点击
    window.anp.petCmd({ a: btn.dataset.pc });
    return;
  }
  /* v2.3.2：生活键（吃饭/休息/聊天/关闭）。
     ⚠️ 这条**必须在下面那段「点空白就收起」之前 return** ——
        生活键那4 颗在 .pet-life 里，而 .pet-life 不在 #petBody 内，
        所以 onPet 会算成false → 点「吃饭」顺带把面板收起来了，
        用户看到的是「按了一下，菜单消失了，什么也没发生」。
        这跟 v2.2.0 那条「点面板上的键不收起」是同一条理由，
        只是这次漏的话症状更隐蔽（因为收起动画和吃饭动画会叠在一起跑）。 */
  const life = e.target && e.target.closest ? e.target.closest('[data-pl]') : null;
  if (life) {
    if (Date.now() < dragEndAt) return;
    doLifeAction(life.dataset.pl);
    return;
  }
  /* 单击的落点（v2.2.0 建立，v2.4.7 改语义）。
     · 点宠物 → **切换固定**（v2.4.7；以前是切换展开）
     · 点别的空白 → 取消固定并收起
     方向不在这里判：屏幕尺寸只有主进程知道（见 preload 的 petExpand 注释）。

     ★ v2.4.7 为什么必须改语义：
       用户要的「悬停显示、移走不显示」让**悬停**成了展开的主入口；
       单击这时候再去做"切换展开"就会打架 ——
       鼠标压在宠物身上时窗口必然是展开的，此时单击若照旧"切换"，
       实际行为永远是「收起」，而用户想要的恰恰是「别收」。
       → 单击的职责改成"钉住/放开"（petPinned），两者互不覆盖。

     ⚠️ 上面那两条 already return 了 —— 也就是说点面板上的键**不会**顺手收起。
        这是对的：用户连着点几个键调音量/切歌，面板不该每点一下就消失。
        只有点到「既不是键、也不是宠物」的地方才收起。

     ⚠️ 这里要**延后 DBLCLICK_MS** 再动：双击会先派发两次 click，
        直接响应的话用户双击宠物会看到窗口「展开→收起→消失」闪三下。
        延迟 + 让 dblclick 撤销，是唯一能把这件事做干净的办法
        （details 见下面 dblclick 那段注释）。 */
  if (Date.now() < dragEndAt) return;
  const onPet = e.target && e.target.closest && e.target.closest('#petBody');
  setTimeout(() => {
    /* 双击已经发生 → 那次单击不算数（用户要的是关闭，不是切换固定）。 */
    if (Date.now() - lastClickAt < DBLCLICK_MS) { lastClickAt = 0; return; }
    if (onPet) {
      petPinned = !petPinned;
      toggleExpanded(petPinned);
    } else {
      petPinned = false;
      toggleExpanded(false);
    }
  }, DBLCLICK_MS);
});

/* ══════════════ 悬停文字浮层（v2.4.7）══════════════

   用户 2026-10-25：「留图标就够了，悬停才有指令的文字说明」。

   ★ 一个**全窗共用**的浮层（#petTip），文案取自按钮的 data-tip。
     v2.3.8 那版是每颗键里各塞一个 <span class="pet-lbtn-tip">，
     但 .pet-life / .pet-side 都带 overflow:hidden（收起态要把列宽归零，
     不裁的话内容仍会被画出来）→ 浮层超出 30px 列宽就被祖先裁掉，
     **从来没显示过**。而所有静态判据都是绿的：DOM 在、hover 时
     computedStyle.opacity 就是 1、z-index 也够。
   → 判据必须量「矩形是否在窗内」，不能只问「opacity 是多少」。
     这就是 MEMORY 里那条「判据在两种解释下读数相同 = 测了等于没测」的又一次。 */
const petTip = $('petTip');
const petRoot = document.querySelector('.pet');
let shownTipBtn = null;

function hideTip() {
  shownTipBtn = null;
  if (!petTip) return;
  petTip.classList.remove('show');
  petTip.setAttribute('aria-hidden', 'true');
}

function showTip(btn) {
  if (!petTip || !btn) { hideTip(); return; }
  const text = btn.getAttribute('data-tip') || btn.getAttribute('aria-label') || '';
  if (!text) { hideTip(); return; }
  shownTipBtn = btn;
  /* ⚠️ 顺序不能换：先写文案 → 再量尺寸 → 最后定位。
     量的是"这一句"的宽高，换一句（循环三态）尺寸就变了，
     而窗一共只有两档宽（89 / 233），差几像素就出界。 */
  petTip.textContent = text;
  petTip.setAttribute('aria-hidden', 'false');
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  /* 用 offsetWidth/Height 而不是 getBoundingClientRect：
     后者含 transform（浮层带 2px 的出场位移），量出来会差一点；
     offset* 是布局尺寸，不受 transform 影响。 */
  const tw = petTip.offsetWidth;
  const th = petTip.offsetHeight;
  const br = btn.getBoundingClientRect();
  /* 先试右边（两侧的键列都在窗的边缘，只有往窗内放才有地方），
     右边放不下就翻到左边，两边都放不下才钳进窗内 ——
     宁可压住宠物，也不要露出一半在窗外：
     窗外的像素是**不可见**的，那种提示等于没写。 */
  let x = br.right + 6;
  if (x + tw > vw - 2) x = br.left - 6 - tw;
  if (x < 2 || x + tw > vw - 2) x = Math.max(2, Math.min(vw - tw - 2, x));
  let y = br.top + br.height / 2 - th / 2;
  y = Math.max(2, Math.min(y, vh - th - 2));
  petTip.style.left = Math.round(x) + 'px';
  petTip.style.top = Math.round(y) + 'px';
  petTip.classList.add('show');
}

if (petRoot) {
  /* ★ 用 mouseover/mouseout 委托而不是给每颗键挂 mouseenter：
     键只有 8 颗，但将来若是动态生成（形象注册表那种扩展方向），
     委托就是唯一不需要"记得给新键也挂一遍"的写法。 */
  petRoot.addEventListener('mouseover', (e) => {
    const t = e.target;
    const btn = t && t.closest ? t.closest('.pet-btn, .pet-lbtn') : null;
    if (!btn) return;
    if (petDockedNow) return;      // dock 里那两列已经 display:none，不该有浮层
    showTip(btn);
  });
  petRoot.addEventListener('mouseout', (e) => {
    const t = e.target;
    const btn = t && t.closest ? t.closest('.pet-btn, .pet-lbtn') : null;
    if (!btn) return;
    /* 移到另一颗键上 → 不收起（否则两颗键之间会闪一下空窗），
       由下一次 mouseover 直接把文案换掉。 */
    const to = e.relatedTarget;
    if (to && to.closest && to.closest('.pet-btn, .pet-lbtn')) return;
    hideTip();
  });
}

/* ══════════════ 拖动 ══════════════

   复用主窗口侧栏拖窗那一对 IPC（winMoveStart / winMoveStep / winMoveEnd），
   不自己 setPosition —— 150% 缩放下 setPosition 会让外框每次长 1px，
   拖一秒肉眼可见地涨（见 electron-main.js 里 winMove 那段注释）。

   不做改大小：桌宠尺寸定死 260×92（用户给的参考图就是那么一小块），
   能拖着换个位置已经够了，而且能改大小就得记尺寸、得处理跨显示器回退，
   那是迷你窗那一整套的复杂度。 */
const DRAG_MIN = 4;
const DRAG_LOCK_MS = 250;
let drag = null;
let dragEndAt = 0;

function isChrome(t) {
  return !!(t && t.closest && t.closest('button'));
}

document.addEventListener('mousedown', (e) => {
  /* ★ v2.4.4：dock 状态下**不能拖动**。
     桌宠这时是聊天窗的**子窗**，拖它走的是主窗口那套
     winMoveStart/Step/End（按屏幕坐标移动）——
     而子窗的坐标是**相对聊天窗**的，两套坐标混用 = 桌宠会被拖飞
     （症状：桌宠从聊天窗左上角消失了，或者飞到屏幕别处）。
     → dock 时直接不开始拖动。 */
  if (petDockedNow) return;
  if (e.button !== 0 || isChrome(e.target)) return;
  drag = { x: e.clientX, y: e.clientY, moving: false };
});

document.addEventListener('mousemove', (e) => {
  if (!(e.buttons & 1)) { endDrag(); return; }
  if (!drag) return;
  if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_MIN) return;
  if (!drag.moving) {
    drag.moving = true;
    document.body.classList.add('dragging');
    window.anp.winMoveStart();
  }
  window.anp.winMoveStep();
});

function endDrag() {
  if (!drag) return;
  const moved = !!drag.moving;
  drag = null;
  if (!moved) return;
  window.anp.winMoveEnd();
  document.body.classList.remove('dragging');
  dragEndAt = Date.now();
  /* ★ v2.4.7：把拖动期间被吞掉的那次 mouseleave 补上。
     拖动时 hoverExpand 直接 return（拖得快时窗口跟不上鼠标，
     会真的派发 mouseleave；不挡的话窗在拖动中途缩窄、宠物横跳 36px，手感直接崩）。
     代价是那一下收起被吃掉了 —— 松手时如果指针已经在窗外，这里补一次，
     否则面板会一直开着，直到用户再扫进来一次。 */
  if (!petPinned && petRoot && !petRoot.matches(':hover')) toggleExpanded(false);
}

document.addEventListener('mouseup', endDrag);
window.addEventListener('blur', () => { endDrag(); drag = null; });

/* ══════════════ 悬停展开 / 单击固定（v2.4.7）══════════════

   用户 2026-10-25 原话：
     「桌宠没有对话时 1 鼠标悬停显示 ui，移走不显示 ui.
       2 单击显示 ui，移走后仍显示，再次点击隐藏」

   ★ 两个独立状态，别揉成一个布尔（petPinned 的注释里写了为什么）。
     这里是**悬停**那一半：进窗展开、出窗收起；
     而"钉子"由上面的 click 负责 —— 两者互不覆盖。

   ⚠️ 为什么监听 .pet 而不是 #petBody：
      展开态下窗口比宠物宽（233 vs 89），两侧是键列。
      只监听宠物的话，鼠标从宠物移到键上会被判成"离开" → 面板当场收起，
      而那正是用户要去点的地方。.pet 是整扇窗，inset:0 铺满，判据才和"在不在窗里"一致。 */
function hoverExpand(on) {
  /* dock（聊天窗开着）里这一扇只剩形象：展开既没有键可点，
     还会把宠物挤出 89 宽的窗 —— 与 CSS 的 data-pet-docked 是同一个决定。 */
  if (petDockedNow) return;
  if (drag) return;
  /* 钉住了就不收（「移走后仍显示」）。注意这里只挡**收起**这一侧：
     固定中再悬停进来，本来就已经是展开态，toggleExpanded 会自己早退。 */
  if (!on && petPinned) return;
  toggleExpanded(on);
}

if (petRoot) {
  petRoot.addEventListener('mouseenter', () => hoverExpand(true));
  petRoot.addEventListener('mouseleave', () => hoverExpand(false));
}

/* 双击宠物 = 收起桌宠（关掉这一扇）。
   单靠「点右上角 ×」是不够的：无边框窗没有 ×，用户会找不到出口。
   ⚠️ 与「单击」的仲裁见上面 DBLCLICK_MS 那段注释 ——
      dblclick 里要写 lastClickAt，好让那次待执行的单击撤销自己
      （v2.4.7 起单击是"切换固定"，撤销它才不会让双击前先钉一下）。 */
document.addEventListener('dblclick', (e) => {
  /* ★ v2.4.4：dock 状态下不响应双击关闭 ——
     聊天窗里已经有那颗「关闭桌宠」了（anp:pet-ui-cmd → close），
     两边都留着就是两套机制抢同一件事。 */
  if (petDockedNow) return;
  if (Date.now() < dragEndAt) return;
  if (e.target && e.target.closest && e.target.closest('#petBody')) {
    /* 标记一下，让 pending 的单击知道自己该撤销。 */
    lastClickAt = Date.now();
    window.anp.closePet();
  }
});

/* ══════════════ 收状态 ══════════════ */

/* 主窗口主动推。桌宠**不轮询**也不反查曲库：
   状态只有主窗口知道（<audio> 在那儿），它什么时候变就什么时候推。 */
if (window.anp && window.anp.onPetState) {
  window.anp.onPetState((s) => {
    const prevCover = state.cover;
    state = Object.assign({}, state, s || {});
    if (typeof s?.cover === 'string') coverUrl = s.cover;
    render();
    /* 封面单独比一次：换封面时那个 <img>/canvas 画布要重画，
       其余状态变化不该碰它（重画会闪）。 */
    if (coverUrl !== prevCover) renderBody();
    rendererBus.emit('state', state);
    /* v2.3.2：把「在不在放歌」灌给生活层。
       为什么每次都灌而不是只在变化时灌：pet-life.js 是独立模块，
       读不到这里的 state（第一版直接写 state.playing 就是这么炸的 ——
       ReferenceError，而症状看起来只是「聊天不换话术」）。
       → 跨文件读状态只有一个规矩：**由知道的人推给不知道的人**。 */
    initLifeState(state);
    /* v2.3.9：主窗口把 agent 的回复塞在 say 字段里推过来。
       走的是**同一条** pet-state 通道，不新开一条 IPC ——
       新开一条的话主进程就要再判一次「这个 sender 是不是桌宠」，
       而那条判据和上面 anp:pet-state 的完全一样（重复的判据迟早写歪）。

       ⚠️ say 必须**在这里**消费，不能直接进 state：
         state 是「播放状态」，会被后面每一次状态更新覆盖；
         塞进去的话渲染层拿到的 state 就混进了一句可能过期的话。
       ⚠️ 空值要跳过：主窗口推播放状态时压根不带 say，
         那种情况下 s.say 是 undefined，不跳过的话每次换歌都会
         拿 undefined 去 bubbleSay（无害，但白跑一次 DOM 写）。 */
    /* ★ v2.5.2：主窗口推过来的**状态**（原来推的是 agent 的回复 say）。
       用户原话：「人物下方不要有说的话，改成状态……让 api 传回判断」。
       → 优先用 status（API 判的）；没有才回落到本地基础库
         （setStatus('') 会按 mood / 休息 / 在不在放歌自己挑一个）。
       ⚠ say 字段保留（不删）：那是 v2.4.3 的老约定，
         别的分支可能还在推它 —— 但它现在只当**状态词**的原料，
         不会再以一整句话的样子显示出来（sanitize 会截到 8 个字）。 */
    if (typeof s?.status === 'string' && s.status) bubbleSay(s.status);
    else if (typeof s?.say === 'string' && s.say) bubbleSay(s.say);
  });
}

/* 桌宠刚开时是空的，主动问一次。
   ★ 这里**只发问，不等返回值**。
     状态回来的路是主进程主动推 anp:pet-state（走 onPetState 那个订阅），
     petSync 这条 invoke 的返回值是 null —— 主进程不拿它装状态，
     它只是个"我准备好了，你推一份过来"的信号。
   第一版写成 `petSync().then((s) => { if (s) {...} })`：
     看起来很合理（"问一次，拿到就用"），但 s 永远是 null，
     于是桌宠**一打开就是空的**，而代码里没有任何报错 ——
     探针（tools/dev/probe-v210-e2e.cjs）当场抓到：
     「petSync 通路通（问 1 次）」绿，「推过去的歌名画出来了」红。

   → 教训：invoke 的返回值和 send 进来的消息是**两条不同的路**。
     问是「敲一下门」，送是「人进来把东西放下」，
     别指望敲门的返回值里就有东西。 */
if (window.anp && window.anp.petSync) {
  window.anp.petSync().catch(() => {});
}

/* ══════════════ 主题 / 字号 ══════════════ */

const themes = new ThemeManager();
try {
  themes.load();
  /* ★ surface 用 'mini' 而不是新增一个 'pet'：
     主题系统只有 主/迷你 两套配色（见 js/theme-tokens.js 的 SURFACES），
     新增一个 surface 要动主题包格式、要改设置页、还要处理老主题包迁移 ——
     而桌宠本来就该跟迷你窗长得像。加 'pet' 是以后真有需求再说的事。 */
  themes.apply(themes.currentId, { silent: true, surface: 'mini', images: false });
} catch (_) { /* 主题读不出来就用 css/style.css 里的默认值 */ }

try {
  const a = readAppearance();
  /* ★ applyAppearance 的形状是 (app, opts)，两个参数。
     照着 mini.js 那行抄（它传的是 { appEl: null }）——
     少传一个不会报错，只会让字号那部分静默不生效：
     桌宠还是能放歌，但用户改的字号对它不起作用，
     而症状是"设置里明明改了，桌宠没反应"，极难往调用参数上想。 */
  applyAppearance(a, { appEl: null });
} catch (_) { /* 设置读不出来不影响桌宠能用 */ }

/* 别人换了主题 / 改了字号，我跟着换（同源共享 localStorage，靠 storage 事件）。
   注意这里**不能**自己写 localStorage —— 那是主窗口的地盘，
   两边都写会互相触发 storage 事件、变成死循环。 */
window.addEventListener('storage', (e) => {
  if (e.key === LS_THEMES) {
    try { themes.load(); themes.apply(themes.currentId, { silent: true, surface: 'mini', images: false }); }
    catch (_) { /* noop */ }
  } else if (e.key === 'anplayer.settings.v1' || e.key === 'anplayer.library.v1') {
    try { applyAppearance(readAppearance()); } catch (_) { /* noop */ }
  }
});

/* 首次渲染。上面那些 storage 回调要等事件才跑，不先渲染一次窗里是空的。 */
setPetRenderer(currentRenderer);
render();
/* v2.3.2：生活键那一层要自己初始化（画心情条、起心情时钟），
   并且**立刻**灌一次播放状态 —— 否则在主窗口第一次推状态之前
   （那可能有好几秒）用户就点了聊天，拿到的是「没在放歌」那组话术。 */
initLifeState(state);
lifeInit();

/* ══════════════ 聊天窗的操作指令（v2.4.4）══════════════

   v2.4.4：桌宠窗变成聊天窗的子窗，操作 UI（吃饭/休息/播放键/心情条）
   搬到了聊天窗里。聊天窗点「吃饭」→ 主进程转手 → 到这里。

   ★ 走的是**同一条** doLifeAction 入口 ——
     和桌宠窗自己那几颗按钮完全共用，不另写一份实现。
   ★ 播放键（上一首/播放/下一首/循环）走的是**原来那条** anp:pet-cmd
     → 主窗口 → player —— 那条通路本来就在，主窗口那边的
     onPetCmd 分派一个字都不用改（它认的是 cmd.a，与从哪扇窗来无关）。 */
if (window.anp && window.anp.onPetUiCmd) {
  window.anp.onPetUiCmd((cmd) => {
    const a = (cmd && cmd.a) || '';
    /* 生活动作（吃饭/休息/聊天/关闭桌宠）。
       ★ v2.4.7：这里原来还有一条「播放键转发到 anp:pet-cmd」的分支，
         现在**删掉了** —— 聊天窗的播放键按用户要求整排删除，
         全项目再没有任何地方发 prev/next/toggle/repeat 过来。
         留着它就是"永远不会被走到的分支"，而它的存在会让人以为
         「聊天窗还能控播放」，排查时会浪费大量时间（别留装饰性接线）。
         → 哪天又把播放键加回聊天窗，这条分支要跟着一起加回来。 */
    if (a === 'eat' || a === 'rest' || a === 'chat' || a === 'close') {
      onUiCmd(a);
    }
  });
}

/* ══════════════ dock 状态：操作 UI 搬走了，这边只留形象 ═══════════════

   桌宠被「搬进」聊天窗之后：
     · 形象 + 动画  → 还在这一窗（用户要的就是「保留形象及动画」）
     · 操作 UI      → 搬到聊天窗里
   所以这一窗在 dock 状态下要把两侧那两列功能键**藏掉**，
   否则用户会看到「聊天窗里一份、桌宠身上又一份」，两处都能点、
   但点的是不同东西（一份走 UI 迁移后的新路，一份走老路）。

   ⚠ 怎么知道自己在 dock 状态：主进程在 dock/undock 时会推一条状态过来。
     不能靠「猜」（比如看自己是不是子窗）—— 那是隐含假设，会破。
   ★★ v2.4.7：但那条 push **会丢**，所以初值必须靠**拉**。
     丢的原因很具体：createPetWindow 在 ready-to-show 里就 dock，
     而 ready-to-show 可能早于 `<script type="module">` 执行
     （Chromium 会先给已解析的 DOM 画一帧，module 是 defer 的）——
     那一刻这里还没注册监听器（实测复现：先开聊天窗、再开桌宠时，
     data-pet-docked 一直是 null，两侧键列不藏，
     v2.4.7 之后还会在 dock 里弹出提示浮层）。
   → 两个方向各管一段：**启动问一次（pull）+ 变化靠 push**，
     且两者都落到 applyDocked 一处（两份分支迟早写歪）。 */

/* push 是否已经到过。用来防竞态：pull 的应答可能比 push 更晚回来，
   那时它带的是**旧**状态，直接套上去会把新的覆盖掉。 */
let dockStatePushed = false;

function applyDocked(on) {
  petDockedNow = !!on;
  document.documentElement.setAttribute('data-pet-docked', on ? '1' : '0');
  /* dock 状态下收起面板 —— 操作 UI 搬到聊天窗了，
     这里展开出来的那两块键列已经被藏掉（见 css/pet.css 的 data-pet-docked），
     留着展开状态只会让用户以为「点了没反应」。
     ★ v2.4.7：固定标记和浮层也要一起清 ——
       钉住是"我要它一直开着"，而 dock 期间它**根本不该开**；
       不清的话退出 dock 时鼠标一动就莫名展开（用户没钉过，却像钉住了）。 */
  petPinned = false;
  hideTip();
  if (on && petOpen) {
    petOpen = false;
    petOpenWant = false;
    paintExpandState(null);
  }
}

if (window.anp && window.anp.onPetDocked) {
  window.anp.onPetDocked((d) => {
    dockStatePushed = true;
    applyDocked(!!(d && d.docked));
  });
}
/* 问一次初值。回包晚于 push 到达时**丢掉** —— 它带的是旧状态。
   （这一条不加的话，症状是「刚开聊天窗就又变回未 dock」，只在
      push 比 pull 先到的机器/时序下出现，极难复现。） */
if (window.anp && window.anp.petDockState) {
  window.anp.petDockState().then((r) => {
    if (dockStatePushed || !r) return;
    applyDocked(!!r.docked);
  }).catch(() => { /* 问不到就当没 dock（默认形态） */ });
}


/* 关窗时把生活层的定时器收干净。心情时钟是 setInterval，
   不清的话窗关了它还在跑 —— 而这一扇是「关窗不关页面」的常驻窗，
   下次打开会多一个时钟在跑（心情条会以两倍速度变化）。 */
window.addEventListener('beforeunload', () => { disposeLife(); });

/* ★ 自检钩子（v2.1.1 加）。
   为什么需要：这一版接的全是**只有运行时才答得出**的东西 ——
     · 素材有没有真加载（还是 404）
     · 透明 PNG 在 48×48 里显示成什么样（量不出来，只能看图）
     · mount 的清理函数是不是同步返回的（写成 async 时静态全绿）
   而 static-check **不执行 JS**，上面这三条它一条都查不出。
   形状与主窗口的 `window.__an` 一致，探针统一调这个。 */
/* ★ v2.2.0 改成 **async**：要 \`await img.decode()\` ——
   GIF 得先解出首帧，drawImage 太早调用会画出**空白**，
   于是「下半部有内容吗」这个判据量到 0，看起来像图被裁了。
   （第一版就是量到 0，排查了很久才想到是解码时序。）

   ⚠️ 调用方要注意：executeJavaScript 会自动 await 返回的 Promise，
     所以探针那边**不用改**；但如果哪天有人写成
     \`const r = window.__petProbe()\` 然后立刻读 r.xxx，
     读到的会是一个 Promise（不是结果），
     而症状是「所有字段都是 undefined」—— 不会报错，极难往async 上想。 */
window.__petProbe = async function () {
  const body = $('petBody');
  const box = body && body.querySelector('.pet-model-img');
  const img = box && box.querySelector('img');
  const pet = document.querySelector('.pet');
  const out = {
    dpr: window.devicePixelRatio,
    currentRenderer,
    hasModelClass: !!(body && body.classList.contains('has-model')),
    phDisplay: $('petPh') ? getComputedStyle($('petPh')).display : '?',
    boxW: box ? Math.round(box.getBoundingClientRect().width) : null,
    fallback: !!(box && box.classList.contains('pet-fallback')),
    rendererIds: petRendererIds(),
    /* v2.3.2：两侧的盒模型。⚠️ 要量的不只是宽——
     「音乐条很细、越短越好」这句话必须能量：
     如果它被 flex 拉成 26×160，那就是一根占满整窗的柱子，
     而computedStyle 完全看不出来（它会老老实实报 26px）。
     → 所以这里量真实 rect 的 w/h，后面判据按 w<=90 && h<=30 卡。 */
    life: petRendererIds() && (() => {
      const lf = $('petLife');
      if (!lf) return null;
      const r = lf.getBoundingClientRect();
      const btn = lf.querySelector('.pet-lbtn');
      const br = btn ? btn.getBoundingClientRect() : null;
      return {
        w: Math.round(r.width), h: Math.round(r.height),
        n: lf.querySelectorAll('.pet-lbtn').length,
        acts: Array.from(lf.querySelectorAll('.pet-lbtn')).map((b) => b.dataset.pl).join(','),
        btnW: br ? Math.round(br.width) : null,
        btnH: br ? Math.round(br.height) : null,
        clientW: lf.clientWidth
      };
    })(),
    side: (() => {
      const sd = $('petSide');
      if (!sd) return null;
      const r = sd.getBoundingClientRect();
      return {
        w: Math.round(r.width), h: Math.round(r.height),
        n: sd.querySelectorAll('.pet-btn').length,
        clientW: sd.clientWidth, clientH: sd.clientHeight
      };
    })(),
    /* v2.3.2 形态与生活层状态 */
    petOpen,
    dir: document.documentElement.getAttribute('data-pet-dir'),
    hasOpenClass: !!(pet && pet.classList.contains('open')),
    clientW: document.documentElement.clientWidth,
    /* ★ v2.4.7：悬停 / 固定这两个纯交互状态，外加浮层的**实测矩形**。
       ⚠️ 浮层这条判据必须量「矩形在不在窗内」，不能只问 opacity ——
          v2.3.8 那三个 .pet-lbtn-tip 的 opacity / z-index / DOM 全是对的，
          只是被祖先的 overflow:hidden 裁掉了。只看 opacity 就是"测了等于没测"。
       ⚠️ inside 用 clientWidth/Height（CSS 像素视口）当界，
          留 1px 容差：150% 缩放下 getBoundingClientRect 会带小数。 */
    pinned: petPinned,
    pinnedWant: petOpenWant,
    tip: (() => {
      if (!petTip) return null;
      const r = petTip.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      return {
        shown: petTip.classList.contains('show'),
        text: petTip.textContent,
        opacity: +(Number(getComputedStyle(petTip).opacity) || 0).toFixed(2),
        x: Math.round(r.left), y: Math.round(r.top),
        w: Math.round(r.width), h: Math.round(r.height),
        inside: r.width > 0 && r.height > 0 &&
          r.left >= -1 && r.top >= -1 && r.right <= vw + 1 && r.bottom <= vh + 1,
        /* 被祖先裁掉的那种坏法量不到"尺寸"，只量得到"看不见" —
           所以再记一条：浮层的祖先里有没有 overflow:hidden 的。
           浮层直接挂在 #pet 下，这条应当是 false（留给断言当对照）。 */
        clippedByAncestor: (() => {
          let el = petTip.parentElement;
          while (el && el !== document.body) {
            const ox = getComputedStyle(el).overflowX;
            const oy = getComputedStyle(el).overflowY;
            if (ox === 'hidden' || oy === 'hidden') return true;
            el = el.parentElement;
          }
          return false;
        })()
      };
    })(),
    lifeState: lifeSnapshot()
  };
  if (img) {
    const rect = img.getBoundingClientRect();
    out.rendered = Math.round(rect.width) + 'x' + Math.round(rect.height);
    out.currentSrcTail = String(img.currentSrc || '').split('/').pop();
    out.naturalWidth = img.naturalWidth;
    out.naturalHeight = img.naturalHeight;
    /* object-fit 必须是 contain。素材是 89×160 的非方形，
       用 cover 会把全身裁成中间一截（只留腰以上）——
       而 computedStyle 在这里答得出真值，不需要看图。 */
    out.objectFit = getComputedStyle(img).objectFit;
    /* GIF 是 178×320（2x 档），但浏览器 srcset 选完之后
       **naturalWidth/naturalHeight 报的是 CSS 像素**（89×160），不是源文件的像素。
       —— 这条记忆里明明记着（v2.1.1 踩过：96px 图缩到 48 CSS px 时
       naturalWidth 报 48，**那恰恰证明选对了**），结果这一版又写错了一次。
       → 所以要判「有没有选中 2x」，不能看 natural*，
         要看 currentSrc 是不是与 1x 那份**不同的文件**。
         这里两份同名（assets/pet/stand.gif vs assets/pet/1x/stand.gif），
         所以 currentSrc 的尾部路径能区分开。

       ★ v2.3.8：素材主格式换成 WebP，1x/2x 两份**不同名**
         （assets/pet/stand.webp vs assets/pet/1x/stand.webp，
          兜底的 GIF 同理），所以判断逻辑改成「路径里有没有 /1x/」，
         **两种格式都能判**（判的是目录段，不是文件名）。
       ★ <picture> 下 img.currentSrc 报的是**实际选中的那个**（可能是 <source> 里的），
         所以直接读 img.currentSrc 就对了，不用去翻 source.currentSrc。 */
    out.currentSrcHas2x = /\/1x\//.test(String(img.currentSrc || '')) ? '1x' : '2x';
    /* 顺手记一下选中的是哪种格式 —— 排障时一眼能看出「走的是 WebP 还是 GIF 兜底」。 */
    out.currentSrcFormat = /\.webp($|\?)/i.test(String(img.currentSrc || '')) ? 'webp'
      : /\.gif($|\?)/i.test(String(img.currentSrc || '')) ? 'gif' : '?';
    out.naturalHeight = img.naturalHeight;
    /* 采样中心偏上一点（脸的位置）是不是真有像素 ——
       只看 img.complete 会漏掉「图在但内容全透明」。 */
    try {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const cx = c.getContext('2d', { willReadFrequently: true });
      cx.drawImage(img, 0, 0);
      const at = (fy) => {
        const d = cx.getImageData(Math.floor(c.width / 2),
          Math.min(c.height - 1, Math.floor(c.height * fy)), 1, 1).data;
        return [d[0], d[1], d[2], d[3]];
      };
      out.centerPixel = at(0.2);
      /* ★ 「下半部有内容吗」这个判据**量错了地方**。
         实测（python 量素材）：内容在第 6~157 行 / 共 160 行，
         **最下面 2 行是空的**（脚底与画布下沿之间留了空隙）。
         而我原来从 0.75×h 开始**逐行**查非透明像素数 ——
         明明 120~157 应该有三十多行内容，却量到 0。

         原因：**drawImage(img, 0, 0) 画的是 GIF 的当前帧，
         而 GIF 帧是有透明索引的 P 模式**；
         getImageData 读到的是**画布上的像素**，
         画布上第 120 行理应有内容 —— 所以量到 0 只有一个解释：
         **canvas 尺寸与绘制尺寸不一致**（画布被拉伸了 1 份，
         或者 img 那时还没解码完，drawImage 画了空帧）。

         → 判据改成**直接量素材自身的 alpha 分布**，
           而且不依赖 canvas 绘制是否成功：
           把图临时画到一个**按 natural 尺寸**新建的 canvas 上，
           并且**先等 img.decode()**（GIF 首帧解码完成才drawImage 才有内容）。
         这一条判据的作用是「图有没有被裁掉」，
         所以最稳的问法是「**画布底边往上20% 那条带子里有不透明像素**」，
         不是一个精确的行号。 */
      try {
        const c2 = document.createElement('canvas');
        c2.width = img.naturalWidth;
        c2.height = img.naturalHeight;
        const g2 = c2.getContext('2d', { willReadFrequently: true });
        /* ★ 必须等解码完成。v2.2.0 第一次量到 0 就是因为没等 ——
           GIF 要先解出首帧，drawImage 太早调用会画出空白。 */
        if (img.decode) { try { await img.decode(); } catch (_) { /* 忽略 */ } }
        g2.drawImage(img, 0, 0);
        const bandTop = Math.floor(c2.height * 0.8);
        const data = g2.getImageData(0, bandTop, c2.width,
          Math.max(1, c2.height - bandTop)).data;
        let bandPx = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 0) bandPx++;
        out.lowerBandPx = bandPx;
        out.lowerBandRatio = +(bandPx / (c2.width * (c2.height - bandTop))).toFixed(3);
        out.canvasSize = c2.width + 'x' + c2.height;
      } catch (e) { out.lowerBandPx = 'err:' + e.message; }
    } catch (e) { out.centerPixel = 'err:' + e.message; }
  }
  return out;
};
