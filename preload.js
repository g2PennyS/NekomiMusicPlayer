/* ============================================================
   preload.js · 渲染进程与主进程之间的唯一桥梁
   只暴露白名单方法，不暴露 ipcRenderer 本体。
   ============================================================ */

const { contextBridge, ipcRenderer } = require('electron');

/** 把本地绝对路径转成自定义协议 URL（供 <audio> / <img> 用） */
function artUrl(absPath, { offset = 0, size = 0 } = {}) {
  if (!absPath) return '';
  const p = String(absPath).replace(/\\/g, '/');
  const enc = p.split('/').map(encodeURIComponent).join('/');
  const base = 'anp-art://local' + (enc.startsWith('/') ? enc : '/' + enc);
  if (offset || size) return base + `?o=${offset}&n=${size}`;
  return base;
}

contextBridge.exposeInMainWorld('anp', {
  /* —— 环境 —— */
  env: () => ipcRenderer.invoke('anp:env'),

  /* —— 启动打点（v2.5.4）——
     第 ④ 段（首屏数据请求与业务逻辑）主进程量不到：
     它得知道「曲库画完了没有」「第一帧出来了没有」。
     渲染进程主动报，主进程记进同一条时间线。

     ★ 用 send 而不是 invoke：打点不能有回执延迟 ——
       invoke 会让主进程多跑一轮事件循环，而这一轮正好落在
       「首屏业务正在跑」的那段最忙的时候。 */
  bootMark: (name) => { try { ipcRenderer.send('anp:bootMark', String(name || '')); } catch (_) {} },

  /* —— exe 旁边的「启动器」文件夹（用户可自主修改）—— */
  readLauncher: () => ipcRenderer.invoke('anp:readLauncher'),

  /* —— 选择器 —— */
  pickFolder: () => ipcRenderer.invoke('anp:pickFolder'),
  pickFiles: (filters) => ipcRenderer.invoke('anp:pickFiles', filters),

  /* —— 扫描 —— */
  listFiles: (dir, opts) => ipcRenderer.invoke('anp:listFiles', dir, opts),

  /* —— 字节级读取（标签解析 / 封面）—— */
  readSlice: async (filePath, offset, length) => {
    const buf = await ipcRenderer.invoke('anp:readSlice', filePath, offset, length);
    return buf || null;   // ArrayBuffer
  },

  /* 封面专用的语义化别名：内部就是 readSlice。
     library.coverUrl() 用它把内嵌封面读成 Blob 再转 objectURL。 */
  readCover: async (filePath, offset, size) => {
    const buf = await ipcRenderer.invoke('anp:readSlice', filePath, offset, size);
    return buf || null;   // ArrayBuffer
  },

  /* —— 文本 —— */
  readTextFile: (p) => ipcRenderer.invoke('anp:readTextFile', p),
  /* 挑一个字体文件（歌词字体用）。返回 { ok, canceled, path } 或 { ok:false, error }。
     字体内容不在这里读 —— @font-face 自己会从 file:// 拉。 */
  pickFontFile: () => ipcRenderer.invoke('anp:pickFontFile'),
  writeTextFile: (p, t) => ipcRenderer.invoke('anp:writeTextFile', p, t),

  /* —— 封面 / 歌词的联网补全（网易云）——
     网络只能在主进程发：页面挂在本机 http 上，CSP 的 connect-src 只放行 'self'，
     而且这套接口是明文 http，从页面发出去还会撞混合内容。 */
  autoFetch: (req) => ipcRenderer.invoke('anp:autoFetch', req),
  /* 用户自己给的歌词 / 封面 / 歌曲信息 —— 存成 manual，自动补全不许再动 */
  mediaSave: (req) => ipcRenderer.invoke('anp:mediaSave', req),
  fetchedList: () => ipcRenderer.invoke('anp:fetchedList'),
  fetchedClear: (key) => ipcRenderer.invoke('anp:fetchedClear', key),
  fetchedStats: () => ipcRenderer.invoke('anp:fetchedStats'),
  /* 艺人头像（v2.3.0）—— 和上面三个同源，只是账本与目录都独立（artists/ + artists.json） */
  artistAvatar: (name) => ipcRenderer.invoke('anp:artistAvatar', name),
  artistAvatarList: () => ipcRenderer.invoke('anp:artistAvatarList'),
  artistAvatarClear: (name) => ipcRenderer.invoke('anp:artistAvatarClear', name),

  /* —— 「一键替换曲库信息」的备份 / 还原（v2.5.0）——
     备份落在 <userData>/meta-backup/，只有一个写入口（替换前必写一次）；
     还原只认那个目录里 replace-时间戳.json 这种名字，别的一律不读。 */
  metaBackupWrite: (doc) => ipcRenderer.invoke('anp:metaBackupWrite', doc),
  metaBackupList: () => ipcRenderer.invoke('anp:metaBackupList'),
  metaBackupRead: (file) => ipcRenderer.invoke('anp:metaBackupRead', file),

  /* —— 文件系统杂项 —— */
  pathExists: (p) => ipcRenderer.invoke('anp:pathExists', p),
  isDir: (p) => ipcRenderer.invoke('anp:isDir', p),
  revealInExplorer: (p) => ipcRenderer.invoke('anp:revealInExplorer', p),
  openPath: (p) => ipcRenderer.invoke('anp:openPath', p),
  userDataDir: () => ipcRenderer.invoke('anp:userDataDir'),
  findSidecarCover: (p) => ipcRenderer.invoke('anp:findSidecarCover', p),

  /* —— 对话框 —— */
  showSaveDialog: (name, filters) => ipcRenderer.invoke('anp:showSaveDialog', name, filters),
  savePostcard: (title, png) => ipcRenderer.invoke('anp:savePostcard', title, png),
  sleevePreview: url => ipcRenderer.invoke('anp:sleevePreview', url),
  showMessage: (opts) => ipcRenderer.invoke('anp:showMessage', opts),

  /* —— 窗口控制（无边框窗口自绘标题栏）—— */
  winMinimize: () => ipcRenderer.invoke('anp:winMinimize'),
  winToggleMax: () => ipcRenderer.invoke('anp:winToggleMax'),
  winClose: () => ipcRenderer.invoke('anp:winClose'),
  winIsMax: () => ipcRenderer.invoke('anp:winIsMax'),
  /* v2.3.2：真全屏。返回的是**主进程读回来的真实状态**，
     不是我们请求的那个值 —— 两者不一定相同（窗口已经在全屏里时再 set(true)，
     或者系统层面拒绝了）。调用方要拿它对账，不能假设「调了就一定成」。 */
  winSetFull: (on) => ipcRenderer.invoke('anp:winSetFull', !!on),
  winIsFull: () => ipcRenderer.invoke('anp:winIsFull'),
  /* 全屏状态变化（含 F11 / Win+↓ / Esc 这些不经过我们按钮的途径）。
     单独一条通道，不和 onWinState 混 —— 那边只报「是否最大化」，
     两个维度在 fullscreen↔maximized 切换时会互相盖掉（见主进程那段注释）。 */
  onFsState: (fn) => {
    const h = (_e, on) => fn(!!on);
    ipcRenderer.on('anp:fsState', h);
    return () => ipcRenderer.removeListener('anp:fsState', h);
  },
  /* 侧栏导航行当标题栏拖：按住移动超阈值时报开始，**之后每动一下报一次**，
     松开报结束。主进程收到 step 才挪窗口 —— 没有定时器，丢一次末班车
     也只会让窗口停在原地，不会自己一直走。
     参数故意为空：位置由主进程直接读光标屏幕坐标（跨 DPI 不漂）。 */
  winMoveStart: () => ipcRenderer.send('anp:winMoveStart'),
  winMoveStep: () => ipcRenderer.send('anp:winMoveStep'),
  winMoveEnd: () => ipcRenderer.send('anp:winMoveEnd'),
  /* 拖窗口边缘改大小。edge 是 'n'|'s'|'e'|'w'|'ne'|'nw'|'se'|'sw'，
     由渲染进程算好（它才知道光标落在窗口内的哪个位置）。
     和移动一样：开始 + 每步（winResizeStep）+ 结束，主进程拿光标屏幕坐标
     去算新尺寸，不靠渲染进程传增量。 */
  winResizeStart: (edge) => ipcRenderer.send('anp:winResizeStart', String(edge || 'se')),
  winResizeStep: () => ipcRenderer.send('anp:winResizeStep'),
  winResizeEnd: () => ipcRenderer.send('anp:winResizeEnd'),
  /** 最大化状态变化（含双击标题栏 / Win+↑ 这类非按钮途径），返回取消订阅函数 */
  onWinState: (fn) => {
    const h = (_e, isMax) => fn(!!isMax);
    ipcRenderer.on('anp:winState', h);
    return () => ipcRenderer.removeListener('anp:winState', h);
  },
  /* 主题底色交给主进程，用来改窗口系统边框和缩放时露出的底色。
     只收 #rgb / #rrggbb，主进程还会再验一次。 */
  winChrome: (color) => { try { ipcRenderer.send('anp:winChrome', String(color || '')); } catch (_) {} },

  /* —— 主题编辑器（单独窗口）——
     ⚠️ 这个参数**必须原样转发**：调用方（js/app.js 的 open-theme-studio）
     把「从哪个主题起手」打包成 { base, pack } 传进来，pack 是完整主题包文本
     （含 tokens 和 images）。以前这里写成不带参数的箭头函数，实参在桥上
     被丢掉 → 主进程收到 undefined → 工坊只能从出厂默认起手，
     表现就是「点编辑主题进去，图片等参数一个都没带进来」。 */
  openThemeStudio: (payload) => ipcRenderer.invoke('anp:openThemeStudio', payload || null),
  /** 编辑器保存后把主题推给播放器，播放器这边静默落到 localStorage */
  onThemeFromStudio: (fn) => {
    const h = (_e, payload) => fn(payload);
    ipcRenderer.on('anp:theme-from-studio', h);
    return () => ipcRenderer.removeListener('anp:theme-from-studio', h);
  },
  /* ★ v2.5.6：工坊里那个「小窗方块显示什么」开关 —— 改完**立刻**生效。
     为什么单独一条通道（而不是塞进主题包里）：
       主题包是**整份**替换的 —— 工坊里改一个颜色就整包推过去，
       会把用户没在改的那些也跟着覆盖掉。
     而这一项用户要的是「我现在就想让小窗显示封面」，
     它跟当前主题无关，是个全局偏好 ⇒ 单独一条最细粒度的路。 */
  onMiniArt: (fn) => {
    const h = (_e, v) => fn(v);
    ipcRenderer.on('anp:mini-art', h);
    return () => ipcRenderer.removeListener('anp:mini-art', h);
  },

  /* —— 迷你窗（只有播放/切歌 + 一行歌词的小窗）——
     主窗口和迷你窗用的是同一个 preload，两边各用各的那半：
       · 主窗口：onMiniCmd 收命令去执行、miniState 推状态、onMiniWin 收开关通知
       · 迷你窗：miniCmd 发命令、onMiniState 收状态
     两个渲染进程之间没有直连，全都过主进程转发（见 electron-main.js）。 */
  openMini: () => ipcRenderer.invoke('anp:openMini'),
  closeMini: () => ipcRenderer.invoke('anp:closeMini'),
  miniIsOpen: () => ipcRenderer.invoke('anp:miniIsOpen'),
  /** 回主播放器：关掉小窗 + 把主窗口放出来（互斥模式的唯一出口） */
  focusMain: () => ipcRenderer.invoke('anp:focusMain'),
  /** 退出程序。迷你模式下主窗口是藏着的，没有这个就没法退干净 */
  quitApp: () => ipcRenderer.invoke('anp:quitApp'),
  miniCmd: (cmd) => ipcRenderer.send('anp:mini-cmd', cmd || {}),
  miniState: (state) => ipcRenderer.send('anp:mini-state', state || {}),
  /** 迷你窗开着/关了（主窗口用来点亮入口按钮、并补推一次状态） */
  onMiniWin: (fn) => {
    const h = (_e, p) => fn(p || {});
    ipcRenderer.on('anp:mini-win', h);
    return () => ipcRenderer.removeListener('anp:mini-win', h);
  },
  onMiniCmd: (fn) => {
    const h = (_e, cmd) => fn(cmd || {});
    ipcRenderer.on('anp:mini-cmd', h);
    return () => ipcRenderer.removeListener('anp:mini-cmd', h);
  },
  onMiniState: (fn) => {
    const h = (_e, state) => fn(state || {});
    ipcRenderer.on('anp:mini-state', h);
    return () => ipcRenderer.removeListener('anp:mini-state', h);
  },

  /* —— 桌宠窗（v2.0.6）——
     和迷你窗**刻意用两套独立的 IPC 名**（anp:pet-* 而不是复用 anp:mini-*）：
     主进程那边校验发送方时就能一眼分清「这条命令是桌宠发来的还是迷你窗发来的」。
     复用同一对名字的话就得在主进程里加 if 判 sender 是哪扇窗 ——
     而两边的字段几乎一样、只有循环那颗键不同，那种 if 迟早会写错一支，
     症状是「桌宠的循环键把迷你窗弄乱了」，极难查。

       · 主窗口：onPetCmd 收命令、petState 推状态、onPetWin 收开关通知、
                onPetSyncRequest 收「桌宠刚开、现在推一份」
       · 桌宠窗：petCmd 发命令、onPetState 收状态、petSync 问一次
     和迷你窗一样，桥上不做任何判断，判断全在两端各自那侧。 */
  openPet: () => ipcRenderer.invoke('anp:openPet'),
  closePet: () => ipcRenderer.invoke('anp:closePet'),
  petIsOpen: () => ipcRenderer.invoke('anp:petIsOpen'),
  /** 桌宠刚开时主动要一次状态。不给的话它会一直空着 ——
      「先开桌宠、后放歌」这个顺序下没有状态变化可推。 */
  petSync: () => ipcRenderer.invoke('anp:petSync'),
  petCareGet: ()=>ipcRenderer.invoke('anp:petCareGet'),
  petCareAction: kind=>ipcRenderer.invoke('anp:petCareAction',kind),
  onPetCare: fn=>{const h=(_e,s)=>fn(s);ipcRenderer.on('anp:pet-care',h);return ()=>ipcRenderer.removeListener('anp:pet-care',h);},
  petCmd: (cmd) => ipcRenderer.send('anp:pet-cmd', cmd || {}),
  petState: (state) => ipcRenderer.send('anp:pet-state', state || {}),
  /** 展开 / 收起功能面板（v2.2.0）。不传参数 = 切换。
      方向**不要**从渲染层传 —— 屏幕尺寸只有主进程知道，
      让渲染层也判一次的话两份逻辑会长歪（而这类歪是一致地歪，
      很难在测试里被发现）。 */
  petExpand: (expanded) => ipcRenderer.invoke('anp:petExpand', expanded),
  /** 反过来问一句「我现在是什么形态、往哪边展的」。
      需要它是因为窗口宽度在 150% 缩放下会差一两个像素，
      渲染层拿自己的 clientWidth 猜自己是不是展开了，边界上会判错。 */
  petExpandState: () => ipcRenderer.invoke('anp:petExpandState'),
  /** v2.4.7：问一句「我现在在不在 dock 里（被搬进聊天窗了吗）」。
      需要它是因为 onPetDocked 那条 push 会**丢**：
      主进程在 ready-to-show 里就 dock，而 ready-to-show 可能早于
      `<script type="module">` 执行（Chromium 先给已解析的 DOM 画一帧）——
      那一刻渲染层还没注册监听器。初值只能靠拉，push 只管后续变化。 */
  petDockState: () => ipcRenderer.invoke('anp:petDockState'),
  onPetWin: (fn) => {
    const h = (_e, p) => fn(p || {});
    ipcRenderer.on('anp:pet-win', h);
    return () => ipcRenderer.removeListener('anp:pet-win', h);
  },
  onPetCmd: (fn) => {
    const h = (_e, cmd) => fn(cmd || {});
    ipcRenderer.on('anp:pet-cmd', h);
    return () => ipcRenderer.removeListener('anp:pet-cmd', h);
  },
  onPetState: (fn) => {
    const h = (_e, state) => fn(state || {});
    ipcRenderer.on('anp:pet-state', h);
    return () => ipcRenderer.removeListener('anp:pet-state', h);
  },
  /** 主窗口用：桌宠刚开 / 状态该刷新时，主动推一份过去 */
  onPetSyncRequest: (fn) => {
    const h = () => fn();
    ipcRenderer.on('anp:pet-sync', h);
    return () => ipcRenderer.removeListener('anp:pet-sync', h);
  },

  /* —— 桌宠操作 UI 的双向通道（v2.4.4）——
     v2.4.4 起桌宠「搬进」聊天窗：桌宠窗变成聊天窗的子窗，
     形象与动画仍在桌宠窗里，但**操作 UI**（吃饭/休息/播放键/心情条）
     搬到了聊天窗的 DOM 里。

     ★ 为什么是「UI 在聊天窗、状态在桌宠窗」而不是反过来：
       心情值、休息态、吃饭动画这些**真状态**都在桌宠窗那一侧
       （js/pet-life.js 是唯一的真源）；
       而按钮、长条这些**视图**放聊天窗更合适（那才是用户在看的地方）。
       所以：
         聊天窗 → 桌宠窗：anp:pet-ui-cmd   （点「吃饭」→ 桌宠窗去执行）
         桌宠窗 → 聊天窗：anp:pet-ui-state （心情条 / 休息态回传）
       两边**都不是**真源的复制品，各自只做自己那一半。 */
  /** 聊天窗：把一次操作发给桌宠窗去执行。 */
  petUiCmd: (cmd) => ipcRenderer.send('anp:pet-ui-cmd', cmd || {}),
  /** 桌宠窗：接收聊天窗发来的操作。 */
  onPetUiCmd: (fn) => {
    const h = (_e, cmd) => fn(cmd || {});
    ipcRenderer.on('anp:pet-ui-cmd', h);
    return () => ipcRenderer.removeListener('anp:pet-ui-cmd', h);
  },
  /** 桌宠窗：把心情 / 休息态回传给聊天窗（给心情条用）。 */
  petUiState: (st) => ipcRenderer.send('anp:pet-ui-state', st || {}),
  /** 聊天窗：接收桌宠窗回传的心情 / 休息态。 */
  onPetUiState: (fn) => {
    const h = (_e, st) => fn(st || {});
    ipcRenderer.on('anp:pet-ui-state', h);
    return () => ipcRenderer.removeListener('anp:pet-ui-state', h);
  },
  /** 桌宠窗：主进程告诉它「你被搬进聊天窗了 / 搬回来了」。
      v2.4.4：dock 状态下桌宠窗要藏掉两侧的功能键列
      （那些键搬到了聊天窗里），并且不再响应「点宠物展开面板」。 */
  onPetDocked: (fn) => {
    const h = (_e, d) => fn(d || {});
    ipcRenderer.on('anp:pet-docked', h);
    return () => ipcRenderer.removeListener('anp:pet-docked', h);
  },

  /* —— 系统集成（托盘 / 任务栏 / 媒体键 / 关窗行为）——
     和迷你窗同一个套路，但方向要多一条：主进程也要**收**东西。
       · sysConfig    推设置里的四个开关（设置存 localStorage，主进程读不到）
       · sysPushState 推「在放哪首、第几秒」（只有渲染进程知道）
       · sysState     拿回**实际生效**的情况（托盘建没建起来、媒体键抢到几颗）
       · onSysCmd     系统那边按了东西的回调（媒体键 / 托盘菜单 / 任务栏缩略图键）
     这里只转发，不做任何判断 —— 判断全在两端各自那侧，桥上一个判断都不放。 */
  sysConfig: (cfg) => ipcRenderer.invoke('anp:sysConfig', cfg || {}),
  sysState: () => ipcRenderer.invoke('anp:sysState'),
  sysPushState: (st) => ipcRenderer.send('anp:sys-state', st || {}),
  /* —— 桌宠 / 聊天窗的窗口层级（v2.5.3）——
     跟 sysConfig 同一个套路：设置存 localStorage（渲染进程那边），
     主进程读不到，所以由渲染进程推过去。
     ★ 一份设置管**两个窗**（桌宠 + 聊天窗）——
       分开设就会退回「桌宠压着聊天窗」的老毛病。 */
  petLayer: (mode) => ipcRenderer.invoke('anp:petLayer', mode),
  onSysCmd: (fn) => {
    const h = (_e, cmd) => fn(cmd || {});
    ipcRenderer.on('anp:sys-cmd', h);
    return () => ipcRenderer.removeListener('anp:sys-cmd', h);
  },

  /* —— 启动过渡小窗（只有 splash.html 用）——
     这个窗口不知道自己还要活多久（主窗口什么时候 ready 由主进程说了算），
     所以它唯一的出路就是「问主进程：我可以退场了吗」。
     反复问是刻意的：本地服务刚起来时 preload 可能比页面脚本晚一拍，
     只问一次就问空了的表现是「小窗卡在屏幕正中不走」。
     splashState 读回当前状态，给 tools/dev/probe-splash.cjs 用
     （页面自己报 ready、主进程记一手，两边对得上才算这扇窗真起来了）。 */
  splashReady: () => ipcRenderer.invoke('anp:splashReady'),
  splashState: () => ipcRenderer.invoke('anp:splashState'),

  /* —— 桌宠对话面板窗（v2.4.2）——
     ★ 为什么聊天面板是**一扇独立的窗**，而不是主窗口里的一个浮层：
       用户 2026-10-24 原话：「对话是不是加在主界面了，是要跟桌宠对话」
       → 主窗口那个 <section id="agentChat"> 整块删掉了，聊天全在这里。
       独立窗还有一条实际好处：主窗口在迷你模式时是**藏着的**
       （enterMiniMode → mainWin.hide()），而这个面板必须随时能开。

     ★ Agent 实例**留在主窗口**（js/app.js 那一份）：
       它的 9 个工具（放歌/暂停/切歌/音量/进度/循环/随机）全部落在
       主窗口的 lib / player / playTracks 上 —— 同一个 <audio>、同一份曲库，
       两处状态不可能对得上。
       → 这一扇只是一块**显示器**：请求经主进程转给主窗口，等那边跑完再画。

     ★ 这条通道是**请求-应答**的（anp:agentCall ↔ anp:agent-ask）：
       主进程不能直接跑 Agent（它在渲染进程里），
       所以主进程把请求转给主窗口，再等主窗口的回话配对返回。 */
  openPetChat: () => ipcRenderer.invoke('anp:openPetChat'),
  closePetChat: () => ipcRenderer.invoke('anp:closePetChat'),
  petChatIsOpen: () => ipcRenderer.invoke('anp:petChatIsOpen'),
  /** 桌宠对话窗 → 主窗口的 Agent。op: 'ask' | 'history' | 'clear' | 'status'。
      ⚠ 参数**必须原样转发** —— 主进程只做转发，不看内容。 */
  agentCall: (op, payload) => ipcRenderer.invoke('anp:agentCall', {
    op: String(op || ''),
    payload: payload || {}
  }),
  /** 主窗口用：接收桌宠对话窗转过来的请求。 */
  onAgentAsk: (fn) => {
    const h = (_e, req) => fn(req || {});
    ipcRenderer.on('anp:agent-ask', h);
    return () => ipcRenderer.removeListener('anp:agent-ask', h);
  },
  /** 主窗口用：挂好监听之后说一声「我能接活了」。
      ★ 必须有这一声：主窗口 boot 要跑完才挂上 onAgentAsk，
        在那之前桌宠对话窗发过来的请求会被**丢弃**（消息发出去没人接），
        桌宠窗那边只能等到 60 秒超时。
        症状：启动后立刻点桌宠的「聊」，第一句话永远没回复。 */
  agentMainReady: () => ipcRenderer.send('anp:agent-main-ready'),
  /** 主窗口用：把执行结果回给主进程（它再转回桌宠对话窗）。 */
  agentCallResult: (reqId, res) => ipcRenderer.send('anp:agent-call-result', {
    reqId, res: res || null
  }),
  /** 桌宠对话窗里的「去设置」：把主窗口叫出来并打开设置页。
      ⚠ 主窗口在迷你模式下是藏着的，不叫出来用户点了什么也没发生。 */
  openSettings: () => ipcRenderer.invoke('anp:openSettings'),
  /** 主窗口用：响应「去设置」。 */
  onOpenSettings: (fn) => {
    const h = () => fn();
    ipcRenderer.on('anp:open-settings', h);
    return () => ipcRenderer.removeListener('anp:open-settings', h);
  },

  /* —— 桌宠 Agent 的 LLM 通道（v2.3.9）——
     ★ API Key 是**每次调用时由调用方传进来的**，主进程不落盘。
       本项目的设置全在 localStorage（渲染进程的地盘，主进程读不到），
       所以 key 只能由页面持有并随请求带上。
       这也意味着它**不额外增加暴露面**：它没有落到主进程的文件里，
       页面拿得到的东西和它本来就能拿到的完全一样。
     这里只转发，不做任何判断 —— 判断全在 llm-agent.js（主进程）与
     js/agent.js（渲染进程）那两端。 */
  llmChat: (req) => ipcRenderer.invoke('anp:llmChat', req || {}),
  llmModels: (req) => ipcRenderer.invoke('anp:llmModels', req || {}),
  llmDefaults: () => ipcRenderer.invoke('anp:llmDefaults'),
  /* 工具定义的真源在主进程（llm-agent.js），这里只转发。
     不要在渲染侧再抄一份 —— 抄了就会走偏。 */
  llmTools: () => ipcRenderer.invoke('anp:llmTools'),

  /* —— URL 工具 —— */
  artUrl
});
