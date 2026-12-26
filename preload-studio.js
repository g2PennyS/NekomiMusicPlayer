/* ============================================================
   preload-studio.js —— 主题工坊窗口的桥
   ============================================================

   工坊是个「开发工具」，它需要的能力和播放器完全不同：
   播放器要读媒体、扫目录、控制播放；工坊只要「读写文件 + 把成品喂给播放器」。

   所以单独一个 preload，暴露面比播放器那个小得多：
     anpStudio.export(json)        —— 弹保存框，把主题包写进 .json
     anpStudio.import()            —— 弹打开框，读一份主题包回来
     anpStudio.sendToPlayer(text)  —— 把主题包交给播放器应用
     anpStudio.env()               —— 平台信息（快捷键提示文案用）
     anpStudio.baseFromQuery()     —— 启动参数里的 base（从哪个主题起手）
     anpStudio.onBase(fn)          —— 主窗口后来又传了新的起手主题
     anpStudio.pathForFile(file)   —— 用户选的这个文件在磁盘上的真实路径
     anpStudio.readFileUrl(path)   —— 把一个图片文件读成 dataURL（导出内联用）

   注意：这里不碰文件内容，只做「路径 ↔ 内容」的搬运；校验/合并全在渲染进程，
   和播放器共用 js/theme-tokens.js，保证两边行为一致。
   ============================================================ */

const { contextBridge, ipcRenderer, webUtils } = require('electron');
const baseListeners = new Set();
let queuedBase = null;
ipcRenderer.on('anp:studio-base', (_e, payload) => {
  if (!baseListeners.size) queuedBase = payload;
  else for (const fn of baseListeners) fn(payload);
});

contextBridge.exposeInMainWorld('anpStudio', {
  platform: process.platform,

  /* 导出主题包：弹系统保存框 → 主进程写文件 */
  export: (text, defaultName) => ipcRenderer.invoke('anp:studioExport', text, defaultName),

  /* 导入主题包：弹系统打开框 → 主进程读回文本 */
  import: () => ipcRenderer.invoke('anp:studioImport'),

  /* 交给播放器：主进程转发给主窗口，主窗口 importFromText + apply */
  sendToPlayer: (text, apply) => {
    ipcRenderer.send('anp:theme-save', { text, apply: apply !== false });
    return true;
  },

  /* ★ v2.5.6：小窗方块显示什么（自定义图 / 专辑封面）。
     这是一条**独立**的细粒度通道，不走整包主题 ——
     用户在工坊里拨一下开关，小窗立刻就换；
     而整包主题会把用户没在改的那些设置一起覆盖掉。 */
  sendMiniArt: (v) => {
    ipcRenderer.send('anp:mini-art', String(v || ''));
    return true;
  },

  /**
   * 用户选/拖进来的那个 File，在磁盘上的真实路径。
   *
   * 只有「本地文件引用」这条来源需要它 —— 大动图塞不进 localStorage，
   * 只能存路径。webUtils.getPathForFile 是 Electron 32 起的正式写法
   * （31 里 File 上还挂着 path，渲染层那边会兜底再试一次）；
   * 拿不到就返回空串，调用方据此退化为「只能内嵌」。
   */
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ''; } catch (_) { return ''; }
  },

  /* 把一个图片文件读成 dataURL —— 工坊导出时用来把「本地文件引用」
     内联回内嵌数据，好让主题包发给别人也能用。 */
  readFileUrl: (p) => ipcRenderer.invoke('anp:studioReadFileUrl', p),

  env: () => ipcRenderer.invoke('anp:env'),

  /* 启动时取「起手主题」：{ base, pack } 或 null。
     pack 是完整主题包文本（json 字符串），base 是它的 id —— 通常只要 pack，
     base 只是为了让工坊知道「这是从内置主题来的还是用户自建的」。 */
  initialBase: () => ipcRenderer.invoke('anp:studioBase'),

  /* 主窗口在工坊已打开时又点了一次「做主题」，会把新的起手主题发过来 */
  onBase: (fn) => {
    baseListeners.add(fn);
    if (queuedBase) { const payload = queuedBase; queuedBase = null; fn(payload); }
    return () => baseListeners.delete(fn);
  }
});
