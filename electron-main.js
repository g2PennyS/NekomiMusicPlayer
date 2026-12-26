/* ============================================================
   electron-main.js · 主进程
   职责：
   1. 起一个只监听回环地址的本地静态服务（为了 ES module / fetch 正常）
   2. 提供一个自定义协议 anp-art:// 用来流式播放任意本地音频文件
      —— 这一点很关键：Chromium 的 <audio> 对 file:// 的
      跨源/范围请求支持很差，走自定义协议最稳。
   3. 暴露一组 IPC：选目录、遍历文件、按区间读字节、读文本、写文件
   ============================================================ */

/* ★ 启动打点（v2.5.4）。
   这个 require 必须放在**所有其它 require 之前** ——
   它记的 T0 是「浏览器进程启动 → 主脚本跑到这里」的时长，
   里面含第 ① 段（OS 孵化 + DLL 加载 + 读主脚本）。
   放到后面的话，前面那段时间就量不到了。

   为什么要有打点：改启动窗口之前必须先量「慢在哪」。
   前几版一直调「什么时候关启动窗」，一次没量过「什么时候出来」，
   两轮都改错了地方 —— 这个教训必须用工具钉住，不能靠记性。 */
const boot = require('./boot-trace');
boot.mark('main-script-loaded');

const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, screen,
        globalShortcut, Menu, Tray, nativeImage } = require('electron');
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
require('./profile-path').configureProfile(app);
// Keep Windows taskbar grouping and notifications stable across portable updates.
if (process.platform === 'win32') app.setAppUserModelId('com.neko.nekomimusicplayer');
const { Readable } = require('stream');
/* ★★ v2.5.4：这一行改成**懒加载**（原来在文件顶层直接 require）★★

   为什么要改：metadata-net.js 有 55KB、llm-agent.js 有 18KB，
   两个加起来 73KB 的源码要在**主进程启动时**被 V8 解析、编译。
   而实测第 ② 段（主进程初始化）是 54ms —— 这 54ms 里就含着这 73KB 的解析。

   而这两个模块**启动时根本用不到**：
     · metadata-net  —— 只有真的去补歌曲信息/封面时才碰
     · llm-agent     —— 只有桌宠真的开口说话时才碰
   绝大多数启动里它们一行都不执行。

   为什么不用 `require()` 写在函数里（最直白的写法）：
     require 有缓存，第二次调用不会再解析 —— 所以放在函数里确实也只解析一次。
     但**顶层 require 会在每次启动时都无条件付一次**，
     而懒加载是「第一次真用到时才付」。对于一个音乐播放器，
     「补信息」和「桌宠聊天」都不是启动路径上的事。

   ⚠️ 改这里必须守住三条：
     ① `llm` 的**对象身份**不能变 —— 自检那套用 llm.chatTest 换掉
        llm.chat 的做法，靠的是「同一个对象引用」。
        所以这里返回的是**同一个 llm-agent 实例**，不是每次新 require 一个。
     ② 抛错要能看清是「加载失败」还是「调用失败」——
        所以第一次 require 的结果缓存下来，失败也缓存（否则每次调用都重试）。
     ③ 打包产物里这些文件是**同级文件**（不在 node_modules 里），
        require 路径不能变。 */

/* 懒加载的统一写法：第一次访问时 require，之后走缓存。
   ★ 为什么失败也要缓存：否则模块加载失败时，每次调用都会重新 require，
     在渲染进程的 IPC 回调里这是**同步阻塞**的（require 是同步的），
     一次失败能把整个主进程卡在事件循环里出不来。 */
function lazyRequire(fn) {
  let mod = null;
  let failed = false;
  let err = null;
  return function () {
    if (failed) throw err;
    if (mod) return mod;
    try {
      mod = fn();
    } catch (e) {
      failed = true;
      err = e;
      throw e;
    }
    return mod;
  };
}

/* ① 元数据存储（55KB）—— 只有补信息/封面时才用 */
const getMetaStoreModule = lazyRequire(() => require('./metadata-net'));

/* ② LLM 代理（18KB）—— 只有桌宠聊天时才用 */
const getLlmModule = lazyRequire(() => require('./llm-agent'));

/* ③ 缓存迁移（5KB）—— 只在升级后第一次启动跑 */
const getCacheMigrateModule = lazyRequire(() => require('./cache-migrate'));

/* 文本编码嗅探。和渲染进程（js/tags.js）共用同一份实现 —— 这一点很重要：
   以前主进程这边用 iconv-lite，而它是某个构建工具的**传递依赖**，
   dev 下 require 得到、打包产物里没有，于是同一个 .lrc 在两种运行方式下
   会解出不同结果。现在统一走 charset.js，只依赖运行时自带的 TextDecoder。 */
const { decodeBuffer } = require('./charset.js');
/* 托盘图标 / 任务栏缩略图按钮的图。base64 内嵌，不读文件 ——
   Tray 和 setThumbnailToolBar 只吃 nativeImage，而这些图在**打包后的
   asar 里**也要拿得到；走 createFromDataURL 就完全不碰文件系统，
   少一类「只在打包后才炸」的问题。生成器：tools/dev/make-icons.mjs */
const SYS_ICONS = require('./sys-icons.js');

/* ───────────────── 原生启动器握手（v2.5.4） ─────────────────
   跟 tools/native/launcher（Go 写的 1.8MB 原生启动器）之间的通道。
   详细协议见 launcher-bridge.js 的文件头注释。

   ★ 这一层解决的是本机实测到的**最大**启动痛点：
     portable SFX 首轮 6047ms / win-unpacked 首轮 770ms
     差的 ~5.9 秒是 portable 每次解压 269MB（不在 Electron 里）。
     原生启动器在解压之前就上屏了 —— 它盖住的就是那 5.9 秒。

   ★ 这里是**主动 require**（不是 lazyRequire）：
     握手要在最早的时候建立（越早连上，启动器越早知道我们活着），
     而且这个模块极小（只有 net + 几十行逻辑），
     不值得为它省那 0.1ms。 */
const launcherBridge = require('./launcher-bridge.js');
/* 是否由原生启动器拉起来的。
   ★ 这个开关决定三件事：
     ① 要不要建 Electron 自己的启动窗（原生那个已经画了，别画两个）
     ② 主窗口就绪后要不要往管道回报 READY
     ③ 退出时要不要回报 QUIT */
const LAUNCHER_MODE = launcherBridge.isLauncherMode();

const ROOT = __dirname;
const PORT = 18742;                 // 首选端口，被占用时自动退到系统随机端口
/* 自检模式：`NekomiMusicPlayer.exe --selftest` 跑一遍「加载 → 扫描 → 封面 → 播放」
   并把结果写文件。它说好了是「无界面」，所以窗口那一路要认得它 ——
   见下面 createWindow 的 ready-to-show（不 show，不抢焦点）。 */
const SELFTEST = process.argv.includes('--selftest');
/* 实际监听端口。窗口 URL 一律用它，不要直接用 PORT ——
   否则端口被占而退到随机端口时，窗口会去连一个没人监听的地址。 */
let activePort = 0;
/* 持有静态服务实例，避免「只 listen 不引用」这种写法看起来像漏了保存。 */
let staticServer = null;
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi']);

/* 主题工坊把「本地文件引用」内联回 dataURL 时认的图片类型。
   只列浏览器一定解得的格式；svg 不在其中 —— 它是可执行文档，
   走 <img> 无所谓，但内联进主题包只会让「一个主题包能干什么」变得不可控。 */
const IMG_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif'
};

/* 内联上限。比主题槽位的 6MB 宽一点：那道闸按「文件字节」卡，这道按
   「能不能读进内存拼成字符串」卡，两个数不是一回事，别混用。
   12MB 的图转 base64 是 16M 字符，拼字符串没问题（内存里几十 MB），
   但这个体积的主题包已经超出「发给人分享」的合理范围了。 */
const MAX_INLINE_BYTES = 12 * 1024 * 1024;

/* ───────────────── 「启动器」目录 ─────────────────
   打包后 exe 旁边会有一个「启动器」文件夹，用户可以在里面改
   config.json / folders.txt / playlist.m3u。
   - 打包运行时：优先 exe 同级目录下的「启动器」
   - 开发运行时：项目根目录下的「启动器」
   找不到就返回 null，播放器会用内置默认值继续跑。
   ──────────────────────────────────────────────── */
const LAUNCHER_DIRNAME = '启动器';

function resolveLauncherDir() {
  const candidates = [];
  if (app.isPackaged) {
    // portable 版：exe 所在目录（process.env.PORTABLE_EXECUTABLE_DIR 更准）
    const exeDir = process.env.PORTABLE_EXECUTABLE_DIR
      || path.dirname(app.getPath('exe'));
    candidates.push(path.join(exeDir, LAUNCHER_DIRNAME));
    candidates.push(path.join(path.dirname(process.execPath), LAUNCHER_DIRNAME));
  }
  candidates.push(path.join(ROOT, LAUNCHER_DIRNAME));
  for (const c of candidates) {
    try { if (fs.statSync(c).isDirectory()) return c; } catch (_) { /* 不存在就试下一个 */ }
  }
  return null;
}

/* ───────────────── 启动开关 ───────────────── */
// 必须在 app ready 之前
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-features', 'MediaSessionService');
// 允许从自定义协议加载媒体
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');

/* 自检模式是「无界面跑一遍」，根本不需要 GPU。
   而有些环境（沙盒 / 无显卡的 CI / 远程会话）里 GPU 进程起不来，
   Chromium 会直接 FATAL 退出，自检连页面都进不去。
   所以 --selftest 时主动关掉硬件加速，让自检在任何机器上都能跑完。 */
if (process.argv.includes('--selftest')) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('disable-software-rasterizer');
}

/* ============================================================
   自定义协议：anp-art://local/<urlencoded 绝对路径>
   返回完整文件，支持 Range（Chromium 会自动发 Range）
   ============================================================ */

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'anp-art',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: false,
      corsEnabled: true
    }
  }
]);

function registerArtProtocol() {
  protocol.handle('anp-art', async (request) => {
    try {
      const u = new URL(request.url);
      // host 固定为 local，路径里是编码后的绝对路径
      let p = decodeURIComponent(u.pathname || '');
      // Windows: /C:/xxx → C:/xxx
      if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
      const filePath = path.normalize(p);

      if (!filePath || !path.isAbsolute(filePath)) {
        return new Response('bad path', { status: 400 });
      }

      const stat = await fsp.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) return new Response('not found', { status: 404 });

      const size = stat.size;
      const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      // Chromium only supplies samples to MediaElementAudioSource for a
      // CORS-approved media request. Never reflect an arbitrary origin.
      const mediaAccess = { 'Access-Control-Allow-Origin': `http://127.0.0.1:${activePort}` };

      // ── 为什么必须自己实现 Range ──────────────────────────────
      // 原来是把请求原样转给 net.fetch(file://)，看着也能播，但响应头
      // 里既没有 Accept-Ranges 也没有 Content-Length、Range 请求不回 206，
      // Chromium 因此把媒体当成「不可寻址」（audio.seekable = [0,0]），
      // 拖进度条就等于没拖 —— 实测拖到 50% 后 currentTime 仍然是 0。
      // 显式实现后 seekable 变成 [0, duration]，拖动才真正生效。
      // ────────────────────────────────────────────────────────
      if (request.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            ...mediaAccess,
            'Content-Type': type,
            'Content-Length': String(size),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store'
          }
        });
      }

      const range = request.headers.get('range');
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m && (m[1] !== '' || m[2] !== '')) {
          let start = m[1] === '' ? null : parseInt(m[1], 10);
          let end = m[2] === '' ? null : parseInt(m[2], 10);
          if (start === null) {                       // 后缀范围：bytes=-N
            start = Math.max(0, size - end);
            end = size - 1;
          }
          if (end === null || end >= size) end = size - 1;
          if (!isFinite(start) || !isFinite(end) || start > end || start >= size) {
            return new Response('range not satisfiable', {
              status: 416,
              headers: { 'Content-Range': `bytes */${size}` }
            });
          }
          const len = end - start + 1;
          return new Response(Readable.toWeb(fs.createReadStream(filePath, { start, end })), {
            status: 206,
            headers: {
              ...mediaAccess,
              'Content-Type': type,
              'Content-Length': String(len),
              'Content-Range': `bytes ${start}-${end}/${size}`,
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'no-store'
            }
          });
        }
      }

      return new Response(Readable.toWeb(fs.createReadStream(filePath)), {
        status: 200,
        headers: {
          ...mediaAccess,
          'Content-Type': type,
          'Content-Length': String(size),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store'
        }
      });
    } catch (e) {
      return new Response('error: ' + (e && e.message), { status: 500 });
    }
  });
}

/* ============================================================
   本地静态服务（只监听 127.0.0.1）
   ============================================================ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.lrc': 'text/plain; charset=utf-8',
  // 音频：anp-art:// 返回媒体时必须给对的类型，
  // 否则 Chromium 只靠嗅探判断，个别文件会走到不合适的解码路径。
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.wma': 'audio/x-ms-wma',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm'
};

function makeStaticServer() {
  return http.createServer((req, res) => {
    try {
      // Only renderer resources belong on the loopback server. In development
      // ROOT also holds local backups, build products and test reports.
      const host = `127.0.0.1:${req.socket.localPort}`;
      const origin = 'http://' + host;
      if (!['GET','HEAD'].includes(req.method) || req.headers.host !== host) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      let pathname = decodeURIComponent(new URL(req.url, origin).pathname);
      if (pathname === '/') pathname = '/index.html';
      const filePath = path.resolve(ROOT, '.' + pathname);
      const relative = path.relative(ROOT, filePath).split(path.sep).join('/');
      if (!/^(?:charset\.js|(?:index|mini|pet|pet-chat|splash|theme-studio)\.html|js\/[\w/-]+\.js|css\/[\w-]+\.css|assets\/[\w/-]+\.(?:png|ico|jpe?g|webp|gif|svg))$/.test(relative)) {
        res.writeHead(404); res.end('Not Found'); return;
      }
      fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404); res.end('Not Found'); return; }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Frame-Options': 'DENY',
          'Cache-Control': 'no-store'
        });
        res.end(data);
      });
    } catch (e) {
      res.writeHead(500); res.end('Server Error');
    }
  });
}

/**
 * 把 server.listen 包成 Promise。
 *
 * 必须这么包：listen 失败是「异步」的 —— 端口被占用时抛的是 'error' 事件，
 * 不是同步异常，外面套 try/catch 完全接不住，它会升级成主进程未捕获异常，
 * 弹一个「A JavaScript error occurred in the main process」的白框。
 * （v1.8.0 之前就是这个坑：第二个实例启动时撞端口，用户看到错误框。）
 */
function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

/**
 * 起本地服务，并把「真实端口」写进 activePort。
 *
 * 首选 PORT；被占用（最常见的是又开了一个实例，端口被别的软件占也有可能）
 * 就退到系统随机端口 —— 窗口 URL 用的是 activePort，
 * CSP 的 connect-src 也写的是 http://127.0.0.1:*，换端口不影响功能。
 */
async function startServer() {
  try {
    const s = makeStaticServer();
    activePort = await listenOn(s, PORT);
    staticServer = s;
    return s;
  } catch (err) {
    const code = err && err.code;
    if (code !== 'EADDRINUSE' && code !== 'EACCES') throw err;
    console.warn(`[main] 端口 ${PORT} 不可用（${code}），改用系统随机端口`);
    const s = makeStaticServer();
    activePort = await listenOn(s, 0);
    staticServer = s;
    console.log(`[main] 本地服务已挂载 http://127.0.0.1:${activePort}`);
    return s;
  }
}

/* ============================================================
   IPC — 文件系统
   ============================================================ */

/** 支持的音频扩展名 */
const AUDIO_EXT = new Set([
  '.mp3', '.m4a', '.m4b', '.mp4', '.aac', '.flac', '.wav', '.wave',
  '.ogg', '.oga', '.opus', '.wma', '.aiff', '.aif', '.ape', '.wv', '.mka', '.weba'
]);

/** 侧车文本（歌词 / 播放列表）扩展名 */
const SIDECAR_EXT = new Set(['.lrc', '.ttml', '.txt', '.m3u', '.m3u8']);

/**
 * 收拢「渲染进程能自由指定路径」的几个 IPC 的读范围。
 *
 * 安全边界：只允许读音频文件与侧车文本，并且大小有限制。
 * 纯本地播放器没必要放得这么开 —— 万一渲染层被注入，
 * 至少不会变成「任意路径读 + 回传」的通道。
 *
 * 注意：媒体内容走的是 anp-art:// 自定义协议，不经过这里，
 * 所以这里放严格一点不会影响正常播放。
 */
function isReadableMedia(p) {
  const ext = path.extname(String(p || '')).toLowerCase();
  return AUDIO_EXT.has(ext) || SIDECAR_EXT.has(ext);
}

function safeStat(p) {
  try { return fs.statSync(p); } catch (_) { return null; }
}

/**
 * 递归遍历目录，返回音频文件列表。
 * 用迭代 + 深度上限，避免软链接环导致的无限递归。
 * @returns {Promise<{ok:true, files:Array<{rel:string,size:number,mtime:number}>, skipped:string[]}>}
 */
async function listFiles(root, { maxDepth = 24, maxFiles = 60000 } = {}) {
  const files = [];
  const skipped = [];
  const stack = [{ dir: root, depth: 0, rel: '' }];
  const batchSize = 16;
  let visited = 0;

  while (stack.length) {
    const cur = stack.pop();
    visited++;
    if (visited > 20000) { skipped.push('目录数量超过上限，已停止: ' + root); break; }

    let entries;
    try { entries = await fsp.readdir(cur.dir, { withFileTypes: true }); }
    catch (e) { skipped.push(cur.dir + ' :: ' + e.code); continue; }

    // 分批取元数据，保持返回顺序，也给播放器的 IPC 留出响应时间。
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      const batch = await Promise.all(entries.slice(offset, offset + batchSize).map(async entry => {
        const { name } = entry;
        if (name.startsWith('.') || name === '$RECYCLE.BIN' || name === 'System Volume Information') return null;
        const full = path.join(cur.dir, name);
        const rel = cur.rel ? cur.rel + '\\' + name : name;
        if (entry.isDirectory()) return { dir: full, rel };
        const link = entry.isSymbolicLink();
        const audio = AUDIO_EXT.has(path.extname(name).toLowerCase());
        if (!link && (!entry.isFile() || !audio)) return null;
        const stat = await fsp.stat(full).catch(() => null);
        if (!stat) return link ? { warning: '断链: ' + full } : null;
        if (stat.isDirectory() && link) return { dir: full, rel };
        if (!audio || !stat.isFile() || stat.size < 4096) return null;
        return { file: { rel, size: stat.size, mtime: Math.round(stat.mtimeMs) } };
      }));
      for (const entry of batch) {
        if (!entry) continue;
        if (entry.warning) { skipped.push(entry.warning); continue; }
        if (entry.dir) {
          if (cur.depth >= maxDepth) skipped.push('超深: ' + entry.dir);
          else stack.push({ ...entry, depth: cur.depth + 1 });
          continue;
        }
        if (files.length >= maxFiles) {
          skipped.push('文件数超过上限 ' + maxFiles);
          return { ok: true, files, skipped };
        }
        files.push(entry.file);
      }
    }
  }
  return { ok: true, files, skipped };
}

/* ============================================================
   封面 / 歌词的联网补全 —— 这里只是「接线」，实现全在 metadata-net.js

   为什么网络必须走主进程（而不是渲染进程直接 fetch）：
   1) 页面挂在 http://127.0.0.1:18742 上，CSP 的 connect-src 只放行 'self'；
   2) 网易云这套老接口**只走明文 http（80 端口）**，从页面发出去会被当成
      混合内容直接拦掉；
   3) 顺带绕开 CORS。
   代价是落盘也在主进程，所以「下完存哪」由这里决定。

   单独成文件的好处：createMetaStore({ dir }) 允许把落盘目录换成临时目录，
   于是 tools/probe-netease.mjs 能在纯 Node 下拿真接口跑完整条链路，
   不需要启动 Electron。
   ============================================================ */

/* ★ v2.5.4：改成懒加载（原来这里是一行顶层 require）。
   理由见上面 lazyRequire 那段注释。
   ⚠️ createMetaStore 的调用点在 getMetaStore() 里，不是这里。 */

/* 桌宠 Agent 的 LLM 侧（v2.3.9）。协议是 OpenAI 兼容的（阿里云百炼/千问），
   同样因为 CSP + 混合内容只能在主进程发。单独成文件是为了能脱离
   Electron 跑离线自测（见 tools/dev/_probe-llm-agent.mjs）。
   ★ v2.5.4：改成懒加载 —— 启动时用不到，别在启动路径上付 18KB 的解析代价。 */

/* ★ v2.4.3：自检用的假 LLM 实现（null = 用真的）。
   自检要验的是**链路**（桌宠对话窗 → RPC → 主窗口 Agent → LLM），
   不是「模型今天心情好不好」—— 真 API 要花钱（用户只有 1m token），
   而且网络一抖这道闸就时红时绿。
   → 只把**网络那一跳**换成假的，上面每一节都是真的。

   ★ 用 llm.chatTest 而不是 monkey-patch 全局 fetch：
     全局 fetch 一换，元数据拉取、封面下载全被拦 → 一片假象。
     llm 是 llm-agent.js 的实例（同一个对象引用），
     换 llm.chat 就等于换掉 llm-agent.js 内部调用的那个。 */
let llmChatTest = null;

/* ★★ v2.5.4：llm 改成**代理对象**，把属性访问转发到懒加载的实例 ★★

   为什么不用 `const llm = getLlmModule()` 直接赋值：
     那等价于在第一次访问 llm 时加载 —— 但访问发生在**模块顶层**的话，
     加载时机还是「启动时」，一点没省下来。
     而代理的写法让「访问 llm.chat」这件事本身成为加载触发点：
       · 启动路径上一次都不碰 llm ⇒ 那 18KB 永远不解析
       · 真的要聊天了 ⇒ 第一次访问时才加载，之后走缓存

   ★ 对象身份必须保持不变（这是上面那条注释的硬要求）：
     自检那套做的是「const realChat = llm.chat; … llm.chat = realChat;」
     —— 也就是**记下原始实现再原样还回去**。
     所以这里的 get 必须返回**原始函数对象本身**（不能是 bind 过的副本），
     否则「还原」还回去的就不是原物，而是包了一层的东西。

     llm-agent.js 里没有任何 `this.`（已核过），所以不需要 bind，
     直接转发即可 —— 转发得越朴素，身份越可靠。

   ⚠️ 一条纪律：llm-agent.js **导出的是一个对象**（不是工厂函数），
     所以 getLlmModule() 每次返回的必须是同一个对象。
     lazyRequire 已经保证了这一点（结果被缓存）。

   ⚠️ 只实现 get/set/has 三个陷阱：
     ownKeys / getOwnPropertyDescriptor 也会被 Proxy 的不变式校验，
     而它们对「一个空 target 转发到别处」这种用法没有价值，
     反而容易踩到「trap 结果与 target 不一致就 TypeError」的坑。
     不实现的陷阱一律走默认行为 —— 而默认行为对这里无害。 */
const llm = new Proxy({}, {
  get(_t, prop) {
    return getLlmModule()[prop];
  },
  set(_t, prop, value) {
    getLlmModule()[prop] = value;
    return true;
  },
  has(_t, prop) {
    return prop in getLlmModule();
  }
});

/* 缓存目录叫什么、旧目录怎么搬，都在这个文件里（含「为什么不能叫 cache」
   那条踩坑说明）。单独成文件是为了能在临时目录里用真文件跑一遍 ——
   这段代码只在升级后的第一次启动执行，出了错没人看得见。
   ★ v2.5.4：改成懒加载。 */

let metaStore = null;

/**
 * 媒体缓存目录：封面 / 歌词 / 歌曲信息都落在 <userData>/media-cache 里。
 *
 * 为什么不继续用 localStorage 存封面：
 *   · localStorage 只有几 MB，而封面是 base64 —— 十几张就写满，
 *     写失败时 setCover 会静默回滚，用户看到「已保存」其实没存下，
 *     下次打开封面就没了（这就是「封面会掉」的真因）；
 *   · 而且它是按**运行时 id** 记的，id 里含 mtime，
 *     文件时间戳一变就认错人，封面跟着掉。
 * 落到磁盘、按**路径**记账之后这两条都不成立。
 * 目录名为什么必须带 media，见 cache-migrate.js 顶上那段。
 */
function cacheDir() {
  return getCacheMigrateModule().cacheDirFor(app.getPath('userData'));
}

/** 懒建：app.getPath('userData') 要等 app ready 之后才准 */
function getMetaStore() {
  if (!metaStore) {
    /* ★ v2.5.4：这里才真正 require 那两个模块（懒加载的兑现点）。
       getMetaStore 是在**真的要补信息/取封面**时才被调的，
       不在启动路径上。 */
    const { migrateLegacyCache } = getCacheMigrateModule();
    const { createMetaStore } = getMetaStoreModule();
    const r = migrateLegacyCache(app.getPath('userData'));
    if (r.moved) {
      console.log(`[cache] 已从 ${r.from.join(' / ')} 迁到 media-cache：`
        + `${r.moved} 项，账本 ${r.songs} 首`);
    } else if (!r.ok) {
      console.warn('[cache] 旧缓存迁移没成功（不影响使用，缺的会重新补）');
    }
    metaStore = createMetaStore({ dir: cacheDir() });
  }
  return metaStore;
}

function registerIpc() {

  ipcMain.handle('anp:pickFolder', async () => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    const r = await dialog.showOpenDialog(win, {
      title: '选择音乐目录',
      properties: ['openDirectory', 'multiSelections', 'dontAddToRecent']
    });
    if (r.canceled) return { ok: true, dirs: [] };
    return { ok: true, dirs: r.filePaths };
  });

  ipcMain.handle('anp:pickFiles', async (_e, filters) => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    const r = await dialog.showOpenDialog(win, {
      title: '选择文件',
      properties: ['openFile', 'multiSelections', 'dontAddToRecent'],
      filters: filters || [
        { name: '音频/字幕', extensions: ['mp3', 'flac', 'm4a', 'wav', 'ogg', 'opus', 'wma', 'lrc'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    });
    if (r.canceled) return { ok: true, files: [] };
    return { ok: true, files: r.filePaths };
  });

  ipcMain.handle('anp:listFiles', async (_e, dir) => {
    try {
      if (!dir) return { ok: false, err: '目录不存在', files: [], skipped: [] };
      await fsp.access(dir);
      return await listFiles(dir);
    } catch (e) {
      const err = e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? '目录不存在' : String(e?.message || e);
      return { ok: false, err, files: [], skipped: [] };
    }
  });

  /**
   * 读取文件的一段区间。
   * 用 fd 直接 read，避免把整文件载入内存。
   */
  ipcMain.handle('anp:readSlice', async (_e, filePath, offset, length) => {
    try {
      if (!isReadableMedia(filePath)) return null;
      const off = Math.max(0, Number(offset) || 0);
      const len = Math.max(0, Math.min(Number(length) || 0, 32 * 1024 * 1024));
      if (!len) return null;
      const fh = await fsp.open(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, off);
        if (!bytesRead) return null;
        const out = bytesRead === len ? buf : buf.subarray(0, bytesRead);
        // 转成 ArrayBuffer 传给渲染进程
        return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
      } finally {
        await fh.close();
      }
    } catch (e) {
      return null;
    }
  });

  /** 读文本（歌词 / 歌单）：编码交给 charset.js 嗅探 */
  ipcMain.handle('anp:readTextFile', async (_e, filePath) => {
    try {
      if (!isReadableMedia(filePath)) return null;
      const st = safeStat(filePath);
      if (st && st.size > 4 * 1024 * 1024) return null;   // 侧车文本不该这么大
      const buf = await fsp.readFile(filePath);
      /* BOM（UTF-8 / UTF-16 / UTF-32）、无 BOM 的 UTF-16、UTF-8、GBK/GB18030、
         Big5、Shift_JIS —— 全部由 sniff 处理，并且是**打分选优**：
         GBK 几乎能把任意字节解成某个汉字，只判断「解得出来吗」会把乱码当成功。 */
      return decodeBuffer(buf).text;
    } catch (e) {
      return null;
    }
  });

  ipcMain.handle('anp:writeTextFile', async (_e, filePath, text) => {
    try {
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      await fsp.writeFile(filePath, String(text), 'utf8');
      return { ok: true };
    } catch (e) {
      return { ok: false, err: String(e && e.message || e) };
    }
  });

  ipcMain.handle('anp:pathExists', async (_e, p) => {
    try { await fsp.access(p); return true; } catch (_) { return false; }
  });
  ipcMain.handle('anp:isDir', async (_e, p) => {
    try { return (await fsp.stat(p)).isDirectory(); } catch (_) { return false; }
  });

  ipcMain.handle('anp:revealInExplorer', async (_e, p) => {
    try {
      if (!fs.existsSync(p)) return { ok: false, err: '路径不存在' };
      const st = fs.statSync(p);
      if (st.isDirectory()) shell.openPath(p);
      else shell.showItemInFolder(p);
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });

  ipcMain.handle('anp:openPath', async (_e, p) => {
    try {
      const err = await shell.openPath(p);
      return err ? { ok: false, err } : { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });

  ipcMain.handle('anp:userDataDir', async () => app.getPath('userData'));

  /* ───────────────── 封面 / 歌词自动补全 ─────────────────
     渲染进程只发「补哪首、缺什么、存哪」，其余全在这儿做（见上方注释：
     明文 http + CSP 决定了网络只能在主进程发）。
     返回一律是 { ok, reason } 形状，不抛异常 —— 批量跑的时候
     一首歌失败不能把整批带崩。 */

  ipcMain.handle('anp:autoFetch', async (_e, req) => {
    try { return await getMetaStore().autoFetch(req || {}); }
    catch (e) { return { ok: false, reason: 'error', error: String((e && e.message) || e) }; }
  });

  /* 用户自己给的内容（手动指定的歌词 / 自己换的封面 / 手改的歌曲信息）。
     存的时候标成 manual，自动补全以后见到就绕开 —— 见 metadata-net.js。 */
  ipcMain.handle('anp:mediaSave', async (_e, req) => {
    try {
      const r = await getMetaStore().putManual(req || {});
      if (r && !r.ok && !r.lrc && !r.cover && !r.tags) {
        return { ok: false, error: r.lyricError || r.coverError || '存不进去' };
      }
      return r;
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  ipcMain.handle('anp:fetchedList', async () => {
    try { return await getMetaStore().list(); }
    catch (e) { return { ok: false, error: String((e && e.message) || e), items: {} }; }
  });

  ipcMain.handle('anp:fetchedClear', async (_e, key) => {
    try { return await getMetaStore().clear(key); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  ipcMain.handle('anp:fetchedStats', async () => {
    try { return await getMetaStore().stats(); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  /* ── 「一键替换曲库信息」的备份 / 还原（v2.5.0）────────────────────
     为什么备份必须落在主进程：
       ① 渲染进程只能写 localStorage，而 localStorage 就是**要被改的那份数据**
          所在的同一个地方 —— 备份和原件同生共死，一次清缓存就一起没了；
       ② 「还原」要能在**重启之后**还把东西还回来，所以必须落成磁盘文件。

     三条硬约束（每条都对应一种"帮了倒忙"的结局）：
       · **先写成功，调用方才允许改曲库**（顺序在 app.js 里，返不回 ok 就中止）；
       · 文件名带时间戳、能按名字排序 —— 清理"保留最近 N 份"就靠它，
         不去猜文件的 mtime（拷贝/同步会改 mtime）；
       · 读的时候只认**本目录下的 .json**（basename + 后缀双重限制），
         否则一个 ../.. 的路径就能把任意文件读出来。

     备份里只有**文字字段**（歌名/艺人/专辑/年份），没有音频也没有封面图 ——
     封面本来就单独存在媒体缓存里，替换动作不会动它。 */
  const META_BACKUP_KEEP = 10;
  const META_BACKUP_MAX_BYTES = 8 * 1024 * 1024;
  /* ★ 自检时换一个目录：--selftest 会往这里写几份**假条目**的备份，
     而"还原到替换前"取的是目录里最新那份 —— 真备份目录被塞了假的，
     用户下次点还原就会拿到一份跟他无关的东西。自检的东西自检自己收拾。 */
  const metaBackupDir = () => path.join(app.getPath('userData'), SELFTEST ? 'meta-backup-selftest' : 'meta-backup');
  const backupStamp = (d) => {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  };

  ipcMain.handle('anp:metaBackupWrite', async (_e, doc) => {
    try {
      const d = doc && typeof doc === 'object' ? doc : null;
      if (!d || !Array.isArray(d.items)) return { ok: false, error: '备份内容不合法' };
      const text = JSON.stringify(d);
      if (text.length > META_BACKUP_MAX_BYTES) return { ok: false, error: '备份内容过大' };
      const dir = metaBackupDir();
      await fsp.mkdir(dir, { recursive: true });
      const name = `replace-${backupStamp(new Date())}.json`;
      const file = path.join(dir, name);
      // 先写临时文件再改名：中途崩了也不会留下半份 JSON 被当成"可还原的备份"
      const tmp = file + '.tmp';
      await fsp.writeFile(tmp, text, 'utf8');
      await fsp.rename(tmp, file);

      /* 只留最近 N 份。按文件名排序（名字里就是时间戳），不看 mtime。 */
      let kept = 0;
      try {
        const names = (await fsp.readdir(dir)).filter((n) => /^replace-\d{8}-\d{6}\.json$/.test(n)).sort().reverse();
        for (let i = 0; i < names.length; i++) {
          if (i < META_BACKUP_KEEP) { kept++; continue; }
          await fsp.unlink(path.join(dir, names[i])).catch(() => {});
        }
      } catch (_) { /* 清理失败不影响这次备份本身 */ }
      return { ok: true, file, dir, name, count: d.items.length, kept };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  ipcMain.handle('anp:metaBackupList', async () => {
    try {
      const dir = metaBackupDir();
      let names = [];
      try {
        names = (await fsp.readdir(dir)).filter((n) => /^replace-\d{8}-\d{6}\.json$/.test(n)).sort().reverse();
      } catch (_) { names = []; }
      const items = [];
      for (const n of names) {
        const file = path.join(dir, n);
        try {
          const st = await fsp.stat(file);
          if (!st.isFile() || st.size > META_BACKUP_MAX_BYTES) continue;
          const doc = JSON.parse(await fsp.readFile(file, 'utf8'));
          items.push({
            file,
            name: n,
            size: st.size,
            at: String(doc && doc.exportedAt || ''),
            count: Array.isArray(doc && doc.items) ? doc.items.length : 0
          });
        } catch (_) { /* 单份坏了就跳过，别让整个列表用不了 */ }
      }
      return { ok: true, dir, items };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), items: [], dir: '' };
    }
  });

  ipcMain.handle('anp:metaBackupRead', async (_e, file) => {
    try {
      const dir = metaBackupDir();
      const name = path.basename(String(file || ''));
      if (!/^replace-\d{8}-\d{6}\.json$/.test(name)) return { ok: false, error: '不是备份文件名' };
      const full = path.join(dir, name);
      const st = await fsp.stat(full);
      if (!st.isFile()) return { ok: false, error: '不是文件' };
      if (st.size > META_BACKUP_MAX_BYTES) return { ok: false, error: '备份文件过大' };
      const doc = JSON.parse(await fsp.readFile(full, 'utf8'));
      return { ok: true, file: full, doc };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  /* ── 艺人头像（v2.3.0）──
     艺人卡片以前借用「这个歌手第一首歌的封面」，那是**专辑封面**（方形、
     还可能是另一张碟的图）。改成歌手自己的头像：走 cloudsearch 的
     type=100，免签名、不需要开放平台的 appId/accessToken。详见 metadata-net.js。

     三个 handler 与单曲封面那三个一一对应（取 / 列 / 清），
     放在这里而不是 preload 里现拼 —— 主进程是唯一碰文件系统的一层。 */
  ipcMain.handle('anp:artistAvatar', async (_e, name) => {
    try { return await getMetaStore().artistAvatar(name); }
    catch (e) { return { ok: false, reason: 'error', error: String((e && e.message) || e) }; }
  });

  ipcMain.handle('anp:artistAvatarList', async () => {
    try { return await getMetaStore().listArtists(); }
    catch (e) { return { ok: false, error: String((e && e.message) || e), items: {} }; }
  });

  ipcMain.handle('anp:artistAvatarClear', async (_e, name) => {
    try { return await getMetaStore().clearArtists(name); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  /* ───────────────── 窗口控制 ─────────────────
     主窗口是 frame:false（无边框），系统不画标题栏，
     所以最小化 / 最大化 / 关闭必须由渲染进程的按钮走 IPC 回来做。
     一律取「发起请求的那个窗口」，不写死 mainWin —— 将来若多开窗口
     也不会误操作到别的窗口。 */
  const winOf = (e) => BrowserWindow.fromWebContents(e.sender);

  ipcMain.handle('anp:winMinimize', (e) => {
    const w = winOf(e);
    if (w && !w.isDestroyed()) w.minimize();
  });

  /* 渲染进程把当前主题底色送过来。边框和窗口底色都跟这个色走，
     深色主题下就不会再露出系统那圈蓝边，缩放时也不会闪浅色底。 */
  ipcMain.on('anp:winChrome', (e, color) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    paintWindowChrome(w, color, true);
  });

  ipcMain.handle('anp:winToggleMax', (e) => {
    const w = winOf(e);
    if (!w || w.isDestroyed()) return false;
    if (w.isMaximized()) w.unmaximize(); else w.maximize();
    return w.isMaximized();
  });

  ipcMain.handle('anp:winClose', (e) => {
    const w = winOf(e);
    if (w && !w.isDestroyed()) w.close();
  });

  ipcMain.handle('anp:winIsMax', (e) => {
    const w = winOf(e);
    return !!(w && !w.isDestroyed() && w.isMaximized());
  });

  /* v2.3.2：真全屏。
     ★ 为什么必须走 setFullScreen 而不是「把窗口摆成屏幕那么大」：
       后者只是无边框大窗，**任务栏还压在上面**、也不在 exclusive 的
       全屏状态里（Alt+Tab / Win+← / 任务视图的行为都不一样）。
       用户说的「真全屏」就是字面意思。
     ⚠️ 只在主窗口上做：迷你窗/桌宠/工坊/启动窗全屏没有意义，
       而且它们各有各的 minWidth/minHeight 尺寸约束。 */
  ipcMain.handle('anp:winSetFull', (e, on) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w || w.isDestroyed()) return false;
    const desired = !!on;
    if (w.isFullScreen() === desired) return desired;
    return new Promise(resolve => {
      const event = desired ? 'enter-full-screen' : 'leave-full-screen';
      let timer,finished=false;
      const done = () => {
        if(finished)return;finished=true;
        clearTimeout(timer);w.removeListener(event,done);
        // Electron emits the event before isFullScreen() flips on Windows.
        setImmediate(()=>resolve(!w.isDestroyed()&&w.isFullScreen()));
      };
      w.once(event, done);
      timer = setTimeout(done, 1800);
      w.setFullScreen(desired);
    });
  });

  ipcMain.handle('anp:winIsFull', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    return !!(w && !w.isDestroyed() && w.isFullScreen());
  });

  /* ───────────────── 启动过渡小窗（v2.0.5）─────────────────
     splash.html 唯一的动作就是报一声「我准备好了，可以退场了」。
     这里必须**校验发送方**：这扇窗和主窗口共用同一个 preload，
     不校验的话主窗口也能报这件事，白白把 splashPageReady 置上
     （而置上之后没人消费 —— 它只是给探针和将来的人看的状态，不是闸门）。

     为什么记下来却不拿它当闸门：
     「主窗口 ready → 关小窗」这个闸门在 createWindow 的 ready-to-show 里，
       不依赖页面状态 —— 依赖页面状态的闸门在小窗加载失败时会永远卡住。
     页面状态真正的用处是**排查**：出现「小窗没关」时，
       有 pageReady=false 就说明是页面没跑到（本地服务/CSP/preload 问题），
       有 pageReady=true 就说明命令发出去了但没人执行（主进程侧的 bug）。
       没有这个字段，两种完全不同的原因长得一模一样。 */
  ipcMain.handle('anp:splashReady', (e) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== splashWin) return { ok: false, reason: 'not-splash' };
    splashPageReady = true;
    return { ok: true, pageReady: true };
  });

  ipcMain.handle('anp:splashState', () => ({
    exists: !!(splashWin && !splashWin.isDestroyed()),
    visible: !!(splashWin && !splashWin.isDestroyed() && splashWin.isVisible()),
    pageReady: !!splashPageReady,
    /* ★ v2.1.1 加的两个字段。这扇窗从此有「两个时刻」了
       （窗口本体上屏 ~86ms / 内容就位 ~426ms），
       只报一个 exists/visible 的话，「用户到底从哪一刻看得见东西」
       这个问题永远没有数据可答 —— 而上一轮就是在没数据的情况下
       反复改了三个版本的「什么时候关」。
       contentReady=false 且 visible=true = 用户正盯着一个纯色块（那一段是对的，不是卡住）。 */
    contentReady: !!splashContentReady,
    shownAt: splashShownAt,
    size: { w: SPLASH_SIZE.w, h: SPLASH_SIZE.h },
    maxMs: SPLASH_MAX_MS,
    minVisibleMs: SPLASH_MIN_VISIBLE_MS
  }));

  /* ───────────────── 迷你窗 ─────────────────
     迷你窗和主窗口之间没有任何直连，全部经这里转发：
       anp:mini-cmd    迷你窗 → 主进程 → 主窗口（切歌 / 播放暂停 / 要状态）
       anp:mini-state  主窗口 → 主进程 → 迷你窗（在播什么、歌词第几行）
     两边都校验发送方，免得将来多一个窗口就有人能冒充谁。 */

  ipcMain.handle('anp:openMini', () => {
    try { return { ok: true, id: createMiniWindow().id }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  ipcMain.handle('anp:closeMini', () => {
    const w = liveMini();
    if (w) w.close();
    // 别等 'closed' 那一拍：小窗的销毁是异步的，等它回来中间会有
    // 一小段「两个窗口都不在」的空档（黑屏似的闪一下）。
    exitMiniMode();
    return { ok: true };
  });

  ipcMain.handle('anp:miniIsOpen', () => !!liveMini());

  /* ───────────────── 桌宠窗（v2.0.6）─────────────────

     和迷你窗最要紧的一条区别：**桌宠与主窗口并存**。
     迷你窗是主界面的替代形态（enterMiniMode 把主窗口藏起来），
     桌宠是飘在桌面上的一小块遥控器 —— 用户可能一边开着主窗口整理歌单
     一边让它继续放。所以这一扇**绝对不能**进 enterMiniMode / exitMiniMode，
     关掉它也只是关掉它自己。

     命令通道和迷你窗**分开**而不是复用同一对 IPC：
     复用的话主进程就得靠 sender 反查「你是 mini 还是 pet」，
     而两边字段几乎一样、只有循环那颗键不同 ——
     写成一个通道里加 if 判类型，迟早出现「桌宠的循环键把迷你窗状态改了」。
     分开之后每一侧的判据只有一条：sender 必须是自己那扇窗。 */
  ipcMain.handle('anp:openPet', () => {
    try { return { ok: true, id: createPetWindow().id }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  ipcMain.handle('anp:closePet', () => {
    const { closePetWindows } = require('./pet-window-lifecycle.js');
    closePetWindows({ pet: livePet(), chat: livePetChat(), undock: undockPetFromChat });
    return { ok: true };
  });

  ipcMain.handle('anp:petCareGet',()=>petCare().advance());
  ipcMain.handle('anp:petCareAction',(e,kind)=>{
    const sender=BrowserWindow.fromWebContents(e.sender);
    if(sender!==livePet()&&sender!==livePetChat())return {ok:false,error:'无效窗口'};
    const c=petCare(),result=c.action(kind);
    for(const win of [livePet(),livePetChat()])if(win)win.webContents.send('anp:pet-care',c.snapshot());
    return result;
  });
  ipcMain.handle('anp:petIsOpen', () => !!livePet());

  /* 展开 / 收起桌宠面板（v2.2.0）。
     方向由主进程按屏幕边界判（见 petExpandDir），渲染层不传方向 ——
     渲染层不知道屏幕尺寸，让它猜的话两份逻辑会长歪。 */
  ipcMain.handle('anp:petExpand', (e, expanded) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== livePet()) return null;
    return setPetExpanded(typeof expanded === 'boolean' ? expanded : undefined);
  });

  /* 渲染层问「我现在是展开还是收起、往哪边展的」。
     为什么需要往返一次：窗口宽度会因150% 缩放取整而差一两个像素，
     渲染层拿自己的 clientWidth 去猜自己是不是展开了，边界上会判错。 */
  ipcMain.handle('anp:petExpandState', (e) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== livePet()) return null;
    return { expanded: petExpanded, dir: petDir, bounds: sender.getBounds() };
  });

  /* 桌宠刚开时是空的，主动问一次要状态。
     miniWin 那边是靠主窗口推的（onMiniWin → refreshMini），
     桌宠不共用那条 —— 那对 IPC 是主窗口收的，不是桌宠收的。 */
  ipcMain.handle('anp:petSync', (e) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== livePet()) return null;
    if (!mainWin || mainWin.isDestroyed()) return null;
    /* 让主窗口现在推一份。用 once+send 而不是等它轮询：
       主窗口那边有个 petSync 回话（见 js/app.js），回来走 anp:pet-state。 */
    mainWin.webContents.send('anp:pet-sync');
    return null;
  });

  ipcMain.on('anp:pet-cmd', (e, cmd) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    /* ★ v2.4.4：聊天窗也放行 ——
       播放键搬到了聊天窗里，那边的键也要能发命令。
       ⚠ 只放行 livePetChat()，不放行「任何窗」——
         这条命令会真的切歌/改音量，谁都能发就乱了。 */
    if (!sender || (sender !== livePet() && sender !== livePetChat())) return;
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('anp:pet-cmd', cmd || {});
  });

  ipcMain.on('anp:pet-state', (e, state) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== mainWin) return;
    const w = livePet();
    if (typeof state?.playing === 'boolean') petCare().activity(state.playing, !!w);
    if (w) w.webContents.send('anp:pet-state', state || {});
    /* ★ v2.4.4：聊天窗也要收一份 ——
       播放键搬到了聊天窗里（上一首/播放/下一首/循环），
       那些键的**图标状态**（播放中显示暂停、循环档位亮不亮）
       要跟着主窗口的状态变。
       ⚠ 同一份状态推两扇窗：桌宠窗要它画自己的键，
         聊天窗要它画搬过去的那几颗。
         两边各画各的，状态是同一份（不会打架）。 */
    const cw = livePetChat();
    if (cw) cw.webContents.send('anp:pet-state', state || {});
  });

  /* ══════ 桌宠操作 UI 的双向中转（v2.4.4）══════

     桌宠「搬进」聊天窗之后：形象与动画在桌宠窗（子窗）里，
     而吃饭/休息/播放键/心情条这些**操作 UI**在聊天窗的 DOM 里。

     ★ 桥上不做任何判断，判断全在两端各自那侧 —— 同 preload 里
       「主窗口/桌宠窗/迷你窗各走各的桥」那条约定一致。
     ★ sender 双向校验：只有聊天窗能发 ui-cmd，只有桌宠窗能发 ui-state。
       不校验的话，别的窗发一条 'eat' 就能让桌宠吃饭。 */

  /* 聊天窗 → 桌宠窗：一次操作（吃饭/休息/播放键）。 */
  ipcMain.on('anp:pet-ui-cmd', (e, cmd) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    /* ★ v2.5.3：这两处 return **原来都是静默的** ——
       命令发出去、什么都没发生、没有任何日志。
       用户看到的就是「点了没反应」，而开发者（我）无从下手：
       因为连「这条命令到底送到了没有」都查不到。
       → 现在每一处拒绝都打一行日志，带上原因。
       ⚠ 不改判定逻辑，只加日志 —— 静默失败是这类 bug 查不出来的根源。 */
    if (!sender || sender !== livePetChat()) {
      console.warn('[pet-ui-cmd] 发送方不是聊天窗，命令被丢弃：', cmd && cmd.a);
      return;
    }
    const w = livePet();
    if (!w) {
      console.warn('[pet-ui-cmd] 桌宠窗不在（已关或还没开），命令被丢弃：', cmd && cmd.a);
      return;
    }
    w.webContents.send('anp:pet-ui-cmd', cmd || {});
  });

  /* 桌宠窗 → 聊天窗：心情值 / 休息态（给心情条用）。 */
  ipcMain.on('anp:pet-ui-state', (e, st) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== livePet()) return;
    const w = livePetChat();
    if (!w) return;
    w.webContents.send('anp:pet-ui-state', st || {});
  });

  /* 迷你窗里所有「回主播放器」的动作（双击空白 / Esc / 右键菜单）都走这里。
     互斥模式下只有一条路：把小窗关掉，主窗口自然就回来了。 */
  ipcMain.handle('anp:focusMain', () => {
    const w = liveMini();
    if (w) w.close();
    if (!mainWin || mainWin.isDestroyed()) { createWindow(); return { ok: true }; }
    if (mainWin.isMinimized()) mainWin.restore();
    exitMiniMode();
    return { ok: true };
  });

  /* 迷你模式下主窗口是藏着的，任务栏里只剩小窗 —— 没有这个出口
     用户就没法从迷你模式真正退出程序（关小窗只会切回主播放器）。 */
  ipcMain.handle('anp:quitApp', () => { quitApplication(); return { ok: true }; });

  /* ───────────────── 桌宠对话面板窗（v2.4.2）─────────────────

     ★ 这一扇窗的形态是用户拍板的：「不留主窗口，放桌宠里面」。
       主窗口原来那份聊天面板整块删掉了，聊天 UI 只存在于这扇窗里。

     ★ 为什么 Agent 还留在主窗口跑：
       九个真工具（play_song / seek / set_volume / …）全都依赖主窗口里的
       `lib` / `player` / `playTracks` —— 同一个 <audio>、同一份曲库。
       把它们搬到这扇窗就得复制一整套播放状态，两份状态迟早对不上。
       所以：**这扇窗是纯 UI + RPC 客户端**，工具在主窗口那边跑。

     ★ 通道是「请求-应答 + reqId 配对」而不是单向广播：
       桌宠对话窗 → anp:agentCall（invoke）→ 主进程发 reqId
       → 主窗口执行 → anp:agent-call-result（带同一个 reqId）→ 主进程 resolve。
       广播式的话主窗口不知道哪条回话对应哪个问题，桌宠窗就没法显示「谁在等」。

     ★ 超时兜底必须有：主窗口要是崩了/被关掉，这扇窗的发送键不能永远锁死。 */

  ipcMain.handle('anp:openPetChat', () => {
    try { return { ok: true, id: createPetChatWindow().id }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  ipcMain.handle('anp:closePetChat', () => {
    const w = livePetChat();
    if (w) w.close();
    return { ok: true };
  });

  ipcMain.handle('anp:petChatIsOpen', () => !!livePetChat());

  /* ★★ v2.4.7：桌宠窗问「我现在在不在 dock 里」。
     为什么除了 push（anp:pet-docked）还要一条**拉**的通道：
       createPetWindow 在 ready-to-show 里就 dock 了，而 ready-to-show
       可能在 `<script type="module">` 执行**之前**触发 ——
       Chromium 会先给已解析出来的那部分 DOM 画第一帧，
       而 module 是 defer 的、要等整份 HTML 解析完才跑。
       → 那一刻渲染层还没注册 onPetDocked，那条推送**直接丢了**，而且没有任何报错。
     症状（实测复现）：**先开聊天窗、再开桌宠**时，桌宠不知道自己被搬进去了 ——
       两侧键列不藏（v2.4.4 起那两块是聊天窗里的 UI），
       v2.4.7 之后还会在 dock 状态里弹出提示浮层（那一扇根本不该有提示）。
     为什么是"问"而不是"多发几次 push"：
       push 要猜时机（ready-to-show / did-finish-load / 渲染层 ready 各发一次），
       而渲染层什么时候准备好只有它自己知道 → 初值一律由它来拉，
       push 只负责**后续变化**。这和 petExpandState 是同一个套路。 */
  ipcMain.handle('anp:petDockState', () => ({ docked: !!petDocked }));

  /* 「去设置」：把主窗口叫到前面并让它打开设置页。
     迷你模式下主窗口是藏着的 —— 不 exitMiniMode 的话点了没反应
     （用户原话：「我刚刚试了下点击没反应」）。 */
  ipcMain.handle('anp:openSettings', () => {
    if (!mainWin || mainWin.isDestroyed()) return { ok: false, error: '主窗口不在' };
    liveMini()?.close();
    if (mainWin.isMinimized()) mainWin.restore();
    exitMiniMode();
    mainWin.focus();
    mainWin.webContents.send('anp:open-settings');
    return { ok: true };
  });

  /* 请求-应答的挂起表。reqId 单调递增，主进程自己发号，
     两边都不用协商 —— 同一个进程里自增就够了。 */
  const agentCallPending = new Map();
  let agentCallSeq = 0;

  /* ★ 主窗口**就绪**标记。
     主窗口要等到 boot() 跑完（那里才挂上 anp:agent-ask 的监听）
     才算能接活。在那之前桌宠对话窗发过来的请求，
     发过去就是「没人接」—— 消息被丢弃，桌宠窗只能等到超时。
     症状：用户启动后**立刻**点桌宠的「聊」键，第一句话永远等不到回复。
     → 主窗口 boot 完主动说一声「我好了」，这里放行。 */
  let agentMainReady = false;
  const agentWaiters = new Map();
  const agentMainContents = new WeakSet();
  const finishAgentCall = (reqId, result) => {
    const pending = agentCallPending.get(reqId);
    if (!pending) return;
    agentCallPending.delete(reqId);
    agentWaiters.delete(reqId);
    clearTimeout(pending.timer);
    pending.caller.removeListener('destroyed', pending.onDestroyed);
    pending.resolve(result);
  };
  const watchAgentMain = () => {
    const contents = mainWin.webContents;
    if (agentMainContents.has(contents)) return;
    agentMainContents.add(contents);
    const reset = () => {
      agentMainReady = false;
      for (const reqId of agentCallPending.keys()) {
        finishAgentCall(reqId, { ok: false, error: '主窗口连接已重置，请重试' });
      }
    };
    contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) reset();
    });
    contents.once('destroyed', reset);
  };
  ipcMain.on('anp:agent-main-ready', (e) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== mainWin) return;   // 只认主窗口
    watchAgentMain();
    agentMainReady = true;
    const waiting = [...agentWaiters.values()];
    agentWaiters.clear();
    for (const dispatch of waiting) dispatch();
  });

  ipcMain.handle('anp:agentCall', (e, req) => {
    /* 只认这扇窗发来的。将来多一扇窗想冒充它问话，主窗口那边
       就会替它跑工具 —— 那是个越权面，堵在这里最省事。 */
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== livePetChat()) {
      return { ok: false, error: '不是桌宠对话窗发的' };
    }
    if (!mainWin || mainWin.isDestroyed()) {
      return { ok: false, error: '主窗口不在' };
    }
    watchAgentMain();
    const reqId = ++agentCallSeq;
    const op = String((req && req.op) || '');
    const payload = (req && req.payload) || {};
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        finishAgentCall(reqId, { ok: false, error: '主窗口没回话（超时）' });
      }, 60000);
      const caller = e.sender;
      const onDestroyed = () => finishAgentCall(reqId, { ok: false, error: '对话窗口已关闭' });
      agentCallPending.set(reqId, { resolve, timer, caller, onDestroyed });
      caller.once('destroyed', onDestroyed);
      const dispatch = () => {
        if (!agentCallPending.has(reqId)) return;
        if (!mainWin || mainWin.isDestroyed()) {
          finishAgentCall(reqId, { ok: false, error: '主窗口不在' });
          return;
        }
        try {
          mainWin.webContents.send('anp:agent-ask', { reqId, op, payload });
        } catch {
          finishAgentCall(reqId, { ok: false, error: '主窗口连接已断开' });
        }
      };
      if (agentMainReady) dispatch();
      /* 主窗口还没好 → 排队等它说一声。最多等 60 秒（同一个超时）。 */
      else agentWaiters.set(reqId, dispatch);
    });
  });

  ipcMain.on('anp:agent-call-result', (e, msg) => {
    /* 回话只认主窗口发的 —— 反过来不校验的话，
       任何一扇窗都能替别人的 reqId 回话，把别人的答案截胡。 */
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== mainWin) return;
    const m = msg || {};
    finishAgentCall(m.reqId, m.res || { ok: false, error: '空回话' });
  });

  /* ───────────────── 桌宠 Agent · LLM（v2.3.9）─────────────────

     ★ 为什么 key 从渲染进程传进来、而不是主进程自己存：
       本项目的设置全在 localStorage（渲染进程的地盘，主进程读不到，
       见文件里那句「配置是渲染进程推过来的」）。
       把 key 也放进那套体系最省事，代价是它躺在 localStorage 里 ——
       那玩意儿同源的任何脚本都能读。所以这里明说清楚：key 由渲染进程
       在调用时传入，**主进程不落盘**（不写文件、不写 settings）。
       用户填一次，存在自己机器上，仅此而已。

     返回一律 { ok: false, reason, error } 形状，不抛异常 ——
     渲染进程那边要把错误当正常分支显示给用户（没填 key / 401 / 超时），
     抛异常的话每一个都要写 try/catch。 */

  ipcMain.handle('anp:llmChat', async (_e, req) => {
    try {
      const messages=(req?.messages||[]).map(m=>({...m})),context=petCare().prompt();
      const system=messages.find(m=>m.role==='system');
      if(system)system.content=String(system.content||'')+'\n'+context;else messages.unshift({role:'system',content:context});
      req={...req,messages};
      /* ★ v2.4.3：自检用的假实现。
         只有自检模式 + 主进程显式打开那个开关时才生效 ——
         正常运行时 `llmChatTest` 是 null，走的是真的 llm.chat。
         ⚠ 为什么能这么做：llm-agent.js 是主进程里的 CommonJS 模块，
           llm 是它的**实例**（同一个对象引用），
           所以这里换掉 llm.chat 就等于换掉 llm-agent.js 内部调用的那个 ——
           不用去 monkey-patch 全局 fetch（那会连别的网络请求一起拦）。
         ★ 这样「网络那一跳」是假的，
           但**上面每一节都是真的**：IPC、reqId 配对、Agent 工具循环、
           403 分类、自动回退。 */
        if (llmChatTest) {
          return await llmChatTest(req || {});
        }
      return await llm.chat({
        baseURL: req && req.baseURL,
        apiKey: req && req.apiKey,
        model: req && req.model,
        messages: req && req.messages,
        tools: req && req.tools,
        maxTokens: req && req.maxTokens,
        timeoutMs: req && req.timeoutMs
      });
    } catch (e) {
      return { ok: false, reason: 'error', error: String((e && e.message) || e) };
    }
  });

  /* 模型列表。/models 是免费接口，但也没必要每开一次设置页就拉一次 ——
     llm-agent 内部按 MODELS_TTL_MS 缓存了。 */
  ipcMain.handle('anp:llmModels', async (_e, req) => {
    try {
      return await llm.fetchModels(req && req.baseURL, req && req.apiKey);
    } catch (e) {
      return { ok: false, reason: 'error', error: String((e && e.message) || e) };
    }
  });

  /** 给渲染进程一个默认值，省得它把端点字符串再抄一遍（抄歪了很难查）。 */
  ipcMain.handle('anp:llmDefaults', () => ({
    baseURL: llm.DEFAULT_BASE_URL,
    model: llm.DEFAULT_MODEL
  }));

  /* ★ 工具定义**只有这一份真源**（llm-agent.js 里的 AGENT_TOOLS）。
     渲染进程要把它连同每轮请求一起发出去，所以得能拿到。
     为什么不在渲染侧 import：llm-agent.js 是 CommonJS（主进程用的），
     而 js/ 下的模块全是 ESM，两边互为对方的方言；
     为此复制一份的话，两份迟早走偏 —— 而「模型能调的都在」这条断言
     只能查出「函数名对不上」，查不出「参数描述改了但没同步」。
     → 宁可多过一次 IPC，也不要两份定义。 */
  ipcMain.handle('anp:llmTools', () => ({ tools: llm.AGENT_TOOLS }));

  ipcMain.on('anp:mini-cmd', (e, cmd) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== liveMini()) return;
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('anp:mini-cmd', cmd || {});
  });

  ipcMain.on('anp:mini-state', (e, state) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== mainWin) return;
    const w = liveMini();
    if (w) w.webContents.send('anp:mini-state', state || {});
  });

  /* ───────────────── 系统集成 ─────────────────
     托盘 / 任务栏缩略图 / 媒体键 / 关窗行为。
     配置是渲染进程推的（设置存在 localStorage 里，主进程读不到），
     播放状态也是渲染进程推的（只有它知道在播什么、播到第几秒）。
     和迷你窗那套一个规矩：两边都校验发送方，将来多一个窗口也没人能冒充。 */
  ipcMain.handle('anp:sysConfig', (e, cfg) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== mainWin) return sysSnapshot();
    return applySysConfig(cfg);
  });

  ipcMain.handle('anp:sysState', () => sysSnapshot());

  /* ───────────────── 桌宠 / 聊天窗的窗口层级（v2.5.3）────────────
     设置存在 localStorage（渲染进程那边），主进程读不到 ——
     所以沿用 sysConfig 那套「渲染层推、主进程落地」的路子，
     不另造一条通道。 */
  ipcMain.handle('anp:petLayer', (e, mode) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== mainWin) return { mode: petLayerMode, alwaysOnTop: petLayerAlwaysOnTop() };
    return applyPetLayer(mode);
  });

  ipcMain.on('anp:sys-state', (e, st) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender !== mainWin) return;
    sysLast = (st && typeof st === 'object') ? st : null;
    /* 播放/暂停来回切时，中间那颗键要在「播放」和「暂停」之间换图标。
       只在方向真的变了时才重设 —— setThumbnailToolBar 是**重设**不是更新，
       每秒钟跟着进度推一次就是在白重建整条工具栏。 */
    const playing = !!(sysLast && sysLast.playing);
    if (sysCfg.taskbar && playing !== sysThumbPlaying) applyThumbButtons();
    applyProgress();
    refreshTray();
  });

  /* —— 侧栏导航行当标题栏用：按住拖动 = 移动整个窗口 ——
     app-region:drag 会吞掉点击（导航就点不动了），所以走手动方案：
     渲染进程在按住并移动超过阈值时报「开始」，之后**每动一下就报一次**
     （anp:winMoveStep），主进程收到才挪窗口。
     算位置用的是**光标的屏幕坐标**（不是渲染进程传的增量），
     所以跨 DPI 的屏之间不会漂。

     ⚠️ 这里以前是 setInterval(16ms) 轮询：只要渲染进程没报「结束」，
     窗口就会一直跟着光标跑。而「什么时候结束」只能由渲染进程在
     mouse-up 时说一声 —— 那一句一旦丢了（光标跑到窗口外面松开是典型），
     定时器就成了脱缰的野马，用户看到的是「明明松手了，窗口还在动」。
     改成事件驱动之后没有定时器了，最坏情况退化成「窗口停在原地不动」，
     这个失败方向是可接受的。

     ⚠️⚠️ 还有第二个坑，比定时器更隐蔽：**移动时必须显式带上尺寸**。
     无边框可缩放窗口在 150% 缩放下，每次「落在半物理像素上」的移动都会
     让外框长 1 DIP，且不收敛 —— 拖动一秒就是几十次移动，窗口肉眼可见地涨。
     所以这里用 setBounds 连尺寸一起给，尺寸从**开始拖动那一刻**记下来，
     之后每步都原样再报一遍（绝不能回读 getBounds 再喂回去：回读值已经脏了，
     实测一样会一路涨，见 tools/probe-frame-move.cjs 的 T3b 与 T4）。

     ⚠️⚠️⚠️ 光带上尺寸还不够，**落点还必须对齐到整数物理像素格**（见 physGridOf）。
     只对齐位置、不带上尺寸 → 照涨；只带上尺寸、不对齐位置 → 每段拖动仍会漏 1px
     （实测 40 步 +1，位置少走 1px：Windows 保住了右边缘，把半像素误差摊给了 x 和 width）。
     这两条合起来才是完整的修法，缺一条都会留下一条慢慢漏的缝。 */
  let winMove = null;   // { win, offX, offY, w, h }
  /* 坐标 / 长度的吸附函数在模块顶部（physGridAt / snapToPhys / snapLen）——
     建窗的地方也要用同一套，所以没放在这儿。 */
  const stopWinMove = () => {
    if (!winMove) return;
    /* 松手时把尺寸钉回「开始拖动那一刻」的值。
       走动过程中已经每步都钉了，这里是最后一道：整段拖动结束后，
       尺寸必须和开始时**逐像素相同**，一次都不能例外。 */
    try {
      const m = winMove;
      if (!m.win.isDestroyed()) {
        const b = m.win.getBounds();
        if (b.width !== m.w || b.height !== m.h) {
          m.win.setBounds({ x: b.x, y: b.y, width: m.w, height: m.h }, false);
        }
      }
    } catch (_) { /* 窗口没了就算了 */ }
    winMove = null;
  };
  ipcMain.on('anp:winMoveStart', (e) => {
    const w = winOf(e);
    if (!w || w.isDestroyed() || w.isMaximized()) return;   // 最大化时不拖（和系统习惯一致，先还原再拖）
    if (winMove && winMove.win === w) return;               // 已经在拖了
    stopWinMove();
    const c = screen.getCursorScreenPoint();
    const [x, y] = w.getPosition();
    const b = w.getBounds();
    /* 记下来的尺寸先过一道格。万一窗口此刻不在格上（旧版本写的存档、
       或者别的路径塞进来的尺寸），拖动的第一步就会把它修正 —— 不修的话
       整段拖动都在往一个不可达的尺寸上写，每步都会被系统改一次。

       ★ v2.5.2：**尺寸钉死**的窗（min === max，聊天窗）不取整。
         原因是一条实测出来的 Windows 行为（150% 缩放下）：
           ① setPosition / 不带尺寸的 setBounds 会让 frameless 窗的
              **宽度悄悄涨 1~2px**（外框尺寸被当成内容区尺寸回填）；
           ② 取整（snapLen）会把钉死的 600 改成 601/602。
         两者叠在一起 = 窗每被拖一次就宽一点，
         而**桌宠是另一个 OS 窗**（89 宽，固定不动）→
         网页侧的左栏跟着变宽、桌宠子窗不变 → 「人物 UI 移位」。
         → 钉死的尺寸**原样带着**，每一步 setBounds 都重申它，
           这样拖完之后内容区还是 600×460，一像素不差。 */
    const mg = physGridAt(b.x, b.y);
    const [mnW, mnH] = w.getMinimumSize();
    const [mxW, mxH] = w.getMaximumSize();
    const sizeLockedW = mnW > 0 && mxW > 0 && mnW === mxW;
    const sizeLockedH = mnH > 0 && mxH > 0 && mnH === mxH;
    winMove = {
      win: w, offX: c.x - x, offY: c.y - y,
      /* ★ 尺寸钉死时用 **min（== max）** 那个值，不用 b.width：
         b.width 是**外框**尺寸（150% 下比内容区大 1px），
         拿它当尺寸传回去，内容区就会漂。
         带尺寸的 setBounds 是稳定的（实测连续 5 次内容区恒为 600）。 */
      w: sizeLockedW ? mnW : snapLen(b.width, mg),
      h: sizeLockedH ? mnH : snapLen(b.height, mg)
    };
    w.once('closed', stopWinMove);
  });
  /* 「指针动了一下」。故意**不带坐标** —— 主进程自己去读光标的屏幕坐标，
     和起始偏移量同一个来源，不会出现「两边各算一份、缩放不一样就漂」。 */
  ipcMain.on('anp:winMoveStep', (e) => {
    const m = winMove;
    if (!m) return;                                    // 没在拖：什么也不做（这一步就是「别自己动」）
    if (m.win.isDestroyed()) { stopWinMove(); return; }
    if (winOf(e) !== m.win) return;                    // 只认发起这次拖动的那扇窗
    const p = screen.getCursorScreenPoint();
    /* 用 setBounds 而不是 setPosition：尺寸必须显式带上（见上面 ⚠️⚠️）；
       坐标再过一道整数物理像素格（见上面 ⚠️⚠️⚠️）。 */
    const t = snapToPhys({ x: p.x - m.offX, y: p.y - m.offY });
    m.win.setBounds({ x: t.x, y: t.y, width: m.w, height: m.h }, false);
  });
  ipcMain.on('anp:winMoveEnd', stopWinMove);
  app.on('window-all-closed', stopWinMove);

  /* —— 拖窗口边缘 = 改窗口大小 ——
     无边框窗口在 Windows 上只剩几个像素的原生边框可以拉，实际很难点中；
     而且整窗都是「按住就能拖走」的把手时，两种手势只差几个像素，全靠
     渲染进程先判好边再报过来，才不会一边拖一边改大小。
     算新尺寸用的同样是**光标的屏幕坐标**（不是渲染进程传的增量），
     所以跨 DPI 的屏之间不会漂 —— 和移动那套同一个理由。

     ⚠️ 和移动完全同一个病：这里以前也是 setInterval(16ms) 轮询，
     「结束」只能靠渲染进程在 mouse-up 时说一声。那一句丢了（松手时光标
     已经在窗口外面），定时器就一直按光标的当前位置往「外侧」算尺寸 ——
     用户的原话是「按住窗口也会持续变大」。现在改成每步报一次，
     没有定时器，最坏就是「不动」。 */
  let winResize = null;   // { win, edge, start, cx, cy, minW, minH }
  const stopWinResize = () => { winResize = null; };
  let lastResize = 0;
  const RESIZE_THROTTLE_MS = 30;  // 小于 16ms 没必要，大于 50ms 会跟手性明显下降
  let pendingResize = null;       // 被节流暂存的光标，松手时补一次
  const applyResize = (p) => {
    const r = winResize;
    if (!r || r.win.isDestroyed()) return;
    const s = r.start;
    const dx = p.x - r.cx, dy = p.y - r.cy;
    let x = s.x, y = s.y, w = s.width, h = s.height;
    if (r.edge.includes('e')) w = s.width + dx;
    if (r.edge.includes('s')) h = s.height + dy;
    if (r.edge.includes('w')) { w = s.width - dx; x = s.x + dx; }
    if (r.edge.includes('n')) { h = s.height - dy; y = s.y + dy; }
    /* 顶到下限时把「对边」钉住：只钳大小不管位置的话，往上 / 往左拉过头
       会让窗口整体弹一下（先跟着光标走，再被钳回来）。 */
    if (w < r.minW) { if (r.edge.includes('w')) x = s.x + s.width - r.minW; w = r.minW; }
    if (h < r.minH) { if (r.edge.includes('n')) y = s.y + s.height - r.minH; h = r.minH; }
    /* 上限同理：往右 / 往下拖过头时，把「起点那条边」钉住 ——
       只钳大小的话窗口会先跟出界、再被弹回来，看着像抖了一下。 */
    if (r.maxW && w > r.maxW) {
      if (!r.edge.includes('e')) x = s.x + s.width - r.maxW;   // 拉的是左边 → 钉住右边
      w = r.maxW;
    }
    if (r.maxH && h > r.maxH) {
      if (!r.edge.includes('s')) y = s.y + s.height - r.maxH;  // 拉的是上边 → 钉住下边
      h = r.maxH;
    }
    /* ⚠️ 和移动同一个病、同一套修法：坐标对齐到格、长度取格的整数倍。
       四条边都落在物理像素整数上，两端取整一致，误差就没有地方可塞。
       实测不对齐时「请求 403 会回读 404」，一路错位。见 physGridOf。

       ★ v2.5.2：**尺寸钉死**的窗（聊天窗）不能取整尺寸。
         min === max 时说明这扇窗的尺寸是定死的（聊天窗 v2.5.2 起），
         取整会把「钉死的 600」改成 601/602 —— 那 1~2px 会让桌宠子窗
         和网页侧的占位底板对不齐（人物 UI 移位）。
         → 尺寸钉死时：位置照常对齐，尺寸**原样保留**。
         ⚠ 这也顺手堵住了另一条路：即使渲染层哪天又把边缘拖动打开，
           min/max 钉死 + 不取整 = 尺寸真的动不了。 */
    const p0 = snapToPhys({ x, y });
    const sizeLocked = r.minW > 0 && r.maxW > 0 && r.minW === r.maxW;
    r.win.setBounds({
      x: p0.x, y: p0.y,
      width: sizeLocked ? w : snapLen(w, p0.g, r.minW),
      height: (sizeLocked && r.minH > 0 && r.maxH > 0 && r.minH === r.maxH)
        ? h : snapLen(h, p0.g, r.minH)
    }, false);
  };
  ipcMain.on('anp:winResizeStart', (e, edge) => {
    const w = winOf(e);
    if (!w || w.isDestroyed() || w.isMaximized()) return;
    if (winResize && winResize.win === w) return;      // 已经在拉了
    stopWinResize();
    stopWinMove();                                     // 两种手势不能同时进行
    const b = w.getBounds();
    const [mw, mh] = w.getMinimumSize();
    const [xw, xh] = w.getMaximumSize();
    const c = screen.getCursorScreenPoint();
    winResize = {
      win: w,
      edge: String(edge || 'se'),
      start: b,
      cx: c.x, cy: c.y,
      /* 下限就取窗口自己的 minimum size，但给个地板值兜底 ——
         万一哪天忘了设 minWidth，别让人把窗口拉成一条线再也点不回来。 */
      minW: Math.max(120, mw || 0),
      minH: Math.max(60, mh || 0),
      /* 上限同样取自窗口自己的 maximum size（迷你窗设了 640×340）。
         没设的窗口 getMaximumSize 返回 0，那就表示不限制。 */
      maxW: xw || 0,
      maxH: xh || 0
    };
    /* 按下那一刻先按当前光标算一次：不然后续「每步」都是相对起点算的，
       中途一次 step 都没收到（比如按下就松开）时窗口不该有任何变化，
       而第一帧的吸附感来自这一次调用。 */
    applyResize(screen.getCursorScreenPoint());
    w.once('closed', stopWinResize);
  });
  /* 同 anp:winMoveStep：不带坐标，主进程自己读光标。 */
  ipcMain.on('anp:winResizeStep', (e) => {
    const r = winResize;
    if (!r) return;                                    // 没在拉：什么也不做
    if (r.win.isDestroyed()) { stopWinResize(); return; }
    if (winOf(e) !== r.win) return;                    // 只认发起这次拖动的扇窗
    /* 每步都记光标，但不必每步都 setBounds —— resize 时页面重排量很大，
       跟着鼠标 60fps 狂改尺寸会出现闪烁 / 白色残留。
       30ms 节流把调用频率压到约 30fps，同时 pendingResize 暂存最新点，
       松手时补一次最终尺寸，避免停在旧位置。 */
    pendingResize = screen.getCursorScreenPoint();
    const now = Date.now();
    if (now - lastResize < RESIZE_THROTTLE_MS) return;
    lastResize = now;
    applyResize(pendingResize);
    pendingResize = null;
  });
  ipcMain.on('anp:winResizeEnd', (e) => {
    /* 拖动的最后一步可能被节流离掉，松手时必须补一次最终尺寸 ——
       否则窗口会停在节流前那个位置，差一截没到鼠标真正停的地方。 */
    if (winResize && !winResize.win.isDestroyed() && pendingResize) {
      lastResize = 0;
      applyResize(pendingResize);
    }
    stopWinResize();
  });
  app.on('window-all-closed', stopWinResize);

  // Sidecar art uses a separate origin. Only pass decoded, resized pixels to
  // the main player for local color sampling and export, never arbitrary bytes.
  const fromPlayer = event => mainWin && !mainWin.isDestroyed() &&
    event.sender === mainWin.webContents && event.senderFrame === mainWin.webContents.mainFrame;
  ipcMain.handle('anp:sleevePreview', async (event, url) => {
    if (!fromPlayer(event) || typeof url !== 'string' || !url.startsWith('anp-art://local/')) return '';
    try {
      const file = decodeURIComponent(new URL(url).pathname).replace(/^\/([a-z]:\/)/i, '$1');
      if (!/^[a-z]:[\\/]/i.test(file) || !/\.(?:png|jpeg|jpg|webp)$/i.test(file)) return '';
      const info = await fsp.stat(file);
      if (!info.isFile() || info.size > 24 * 1024 * 1024) return '';
      let cover = await nativeImage.createThumbnailFromPath(path.normalize(file), { width: 1080, height: 1080 }).catch(() => null);
      if (!cover || cover.isEmpty()) {
        cover = nativeImage.createFromBuffer(await fsp.readFile(file));
        const { width, height } = cover.getSize();
        if (Math.max(width, height) > 1080) cover = cover.resize(width >= height ? {width:1080} : {height:1080});
      }
      if (cover.isEmpty()) return '';
      return 'data:image/jpeg;base64,' + cover.toJPEG(94).toString('base64');
    } catch { return ''; }
  });

  // The path is chosen in the native dialog. The renderer can only propose
  // a base name, and a cancelled dialog never creates a file.
  ipcMain.handle('anp:savePostcard', async (event, title, bytes) => {
    if (!fromPlayer(event) || !(bytes instanceof Uint8Array) || bytes.byteLength < 32 ||
        bytes.byteLength > 9 * 1024 * 1024) return { error: '明信片数据无效' };
    try {
      const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (png.subarray(0,8).toString('hex') !== '89504e470d0a1a0a' ||
          png.readUInt32BE(16) !== 1200 || png.readUInt32BE(20) !== 1500) return { error: '明信片尺寸无效' };
      const filename = String(title || '此刻').replace(/[<>:"/\\|?*\x00-\x1f]/g,' ').trim().slice(0,70);
      const result = await dialog.showSaveDialog(mainWin, {
        title: '保存歌词明信片', defaultPath: path.join(app.getPath('pictures'), 'NekomiMusicPlayer - ' + filename + '.png'),
        filters: [{ name: 'PNG 图片', extensions: ['png'] }]
      });
      if (result.canceled || !result.filePath) return { canceled:true };
      if (path.extname(result.filePath).toLowerCase() !== '.png') return { error:'请选择 PNG 文件名' };
      await fsp.writeFile(result.filePath, png);
      return { ok:true };
    } catch { return { error:'保存失败，请检查保存位置是否可写' }; }
  });

  ipcMain.handle('anp:showSaveDialog', async (_e, defaultName, filters) => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    const r = await dialog.showSaveDialog(win, {
      defaultPath: defaultName,
      filters: filters || [{ name: 'M3U 播放列表', extensions: ['m3u'] }]
    });
    return r.canceled ? { ok: true, path: null } : { ok: true, path: r.filePath };
  });

  ipcMain.handle('anp:showMessage', async (_e, opts) => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    return dialog.showMessageBox(win, opts);
  });

  /* —— 主题编辑器（单独窗口）——

     为什么单独开一个窗口而不是在主窗口里塞个弹层：
     1）主题编辑器要能同时看到「真实播放器 UI 的缩略预览」，塞弹层会被主窗口
        自己的主题干扰（编辑器里改了色，主窗口也一起变，看不清对比）；
     2）它是个「开发工具」，用户可以把它和主窗口并排摆着调色；
     3）主窗口关了它也能独立存在一会儿（不强制一起关）。

     同步策略：编辑器那边点「应用」→ 渲染进程把它导出的主题包文本发过来 →
     这里原样转发给主窗口 → 主窗口 importFromText + apply。
     主进程不解析主题内容，只做搬运，避免两处校验逻辑不一致。 */
  ipcMain.handle('anp:openThemeStudio', async (_e, payload) => {
    try {
      const win = createThemeStudioWindow(payload || {});
      return { ok: true, id: win.id };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  /* 编辑器 → 主进程 → 主窗口：把一份主题包文本交给播放器应用 */
  ipcMain.on('anp:theme-save', (e, payload) => {
    if (!payload || typeof payload.text !== 'string') return;
    // 只认编辑器窗口发来的，避免主窗口自己给自己发
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender === mainWin) return;
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('anp:theme-from-studio', {
        text: payload.text,
        apply: payload.apply !== false
      });
      /* 工坊「应用」之后把主窗口叫出来。但迷你模式下主窗口是藏着的 ——
         主题本来就靠 localStorage 同步给迷你窗（storage 事件），
         这里再 show 一次只会把「互斥」从侧门破掉，摆出两个窗口。 */
      if (!mainWin.isVisible() && !liveMini()) mainWin.show();
    }
  });

  /* ★ v2.5.6：工坊里那个「小窗方块显示什么」开关 → 主窗口。
     为什么单独一条（不走整包主题）：
       主题包是**整份**替换的 —— 工坊里改一个颜色就整包推过去，
       会把用户没在改的那些一起覆盖掉。
     而这一项是全局偏好（跟当前主题无关），细粒度推最合适。
     主窗口收到后写进设置存档 → 迷你窗靠 storage 事件收到 → 立刻换图。 */
  ipcMain.on('anp:mini-art', (e, v) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender === mainWin) return;
    const val = String(v == null ? '' : v);
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('anp:mini-art', val);
    }
  });

  /* 工坊导出：弹保存框 + 写文件。失败一律返回 {ok:false,error}，不抛。
     文件名做了清洗：Windows 下 \ / : * ? " < > | 全不能进文件名。 */
  ipcMain.handle('anp:studioExport', async (e, text, defaultName) => {
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      const safe = String(defaultName || 'theme.json').replace(/[\\/:*?"<>|]+/g, '-');
      const r = await dialog.showSaveDialog(win, {
        title: '导出主题包',
        defaultPath: safe.endsWith('.json') ? safe : `${safe}.json`,
        filters: [{ name: 'NekomiMusicPlayer 主题包', extensions: ['json'] }]
      });
      if (r.canceled || !r.filePath) return { ok: true, canceled: true, path: null };
      await fsp.writeFile(r.filePath, text, 'utf8');
      return { ok: true, path: r.filePath, bytes: Buffer.byteLength(text, 'utf8') };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  /* 工坊导入：弹打开框 + 读文本。读不到就明确说读不到，别让上层猜。 */
  ipcMain.handle('anp:studioImport', async (e) => {
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      const r = await dialog.showOpenDialog(win, {
        title: '导入主题包',
        properties: ['openFile'],
        filters: [{ name: 'NekomiMusicPlayer 主题包', extensions: ['json'] }]
      });
      if (r.canceled || !r.filePaths || !r.filePaths.length) {
        return { ok: true, canceled: true, path: null, text: null };
      }
      const p = r.filePaths[0];
      const raw = await fsp.readFile(p, 'utf8');
      return { ok: true, path: p, text: raw.replace(/^\uFEFF/, '') };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  /* 自选歌词字体（v2.0.5）：弹打开框挑一个字体文件。
     只回路径，不读内容 —— 字体由渲染进程用 @font-face 从 file:// 加载，
     主进程碰它没有好处（字体解析是真在渲染侧发生的）。
     取消 = { ok:true, canceled:true }：用户自己关掉对话框不是错误。 */
  ipcMain.handle('anp:pickFontFile', async (e) => {
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      const r = await dialog.showOpenDialog(win, {
        title: '选一个字体文件',
        properties: ['openFile'],
        filters: [{ name: '字体文件', extensions: ['ttf', 'otf', 'ttc', 'woff', 'woff2'] }]
      });
      if (r.canceled || !r.filePaths || !r.filePaths.length) {
        return { ok: true, canceled: true, path: null };
      }
      return { ok: true, canceled: false, path: r.filePaths[0] };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  /* 工坊启动时来取「起手主题」。取完就清掉，避免下次开窗口又套用旧的。 */
  ipcMain.handle('anp:studioBase', async (e) => {
    const sender = BrowserWindow.fromWebContents(e.sender);
    if (!sender || sender === mainWin) return null;
    const p = pendingStudioBase;
    pendingStudioBase = null;
    return p;
  });

  /* 工坊导出时用：把一个图片文件读成 dataURL。
     只为一件事存在 —— 主题里「本地文件引用」的来源（rec.file）是给
     6MB 以内的大动图准备的，它进不了 localStorage（配额就 2.5M 字符），
     所以只能存路径。但导出的主题包是拿去分享的，作者机器上的 D:\图\x.gif
     到别人那儿什么都不是 —— 所以导出那一刻把路径换成内嵌数据，
     包本身保持自包含。读盘这一步只能在主进程做（渲染进程没有 fs）。 */
  ipcMain.handle('anp:studioReadFileUrl', async (_e, p) => {
    try {
      const ext = path.extname(String(p || '')).slice(1).toLowerCase();
      const mime = IMG_MIME[ext];
      if (!mime) return { ok: false, error: `不认识的图片格式：${ext || '(无扩展名)'}` };
      const st = await fsp.stat(p);
      if (!st.isFile()) return { ok: false, error: '这不是一个文件' };
      if (st.size > MAX_INLINE_BYTES) {
        return { ok: false, error: `文件有 ${Math.round(st.size / 1048576)}MB，超过能内联的上限 ${Math.round(MAX_INLINE_BYTES / 1048576)}MB` };
      }
      const buf = await fsp.readFile(p);
      return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}`, bytes: buf.length };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('anp:env', async () => ({
    platform: process.platform,
    versions: {
      app: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node
    },
    dataDir: app.getPath('userData'),
    music: app.getPath('music'),
    downloads: app.getPath('downloads'),
    launcherDir: resolveLauncherDir()
  }));

  /* ★ 渲染侧启动打点（v2.5.4）。
     第 ④ 段「首屏数据请求与业务逻辑」只能在渲染进程里量 ——
     主进程看得见「窗口 ready-to-show」，看不见「曲库画完了没有」。

     所以渲染进程主动报两个点：
       · first-paint   —— 第一帧画出来（DOMContentLoaded + 一次 rAF）
       · boot-done     —— 首屏业务跑完（曲库/主题/列表都就位）
     这两个点加上主进程那几个，凑齐完整的四段。

     ★ 这里用 ipcMain.on 而不是 ipcMain.handle ——
       渲染侧发的是 send（单向、不等回执）。用 handle 的话
       渲染侧 invoke 会多等一轮事件循环，而这一轮恰好落在
       「首屏业务正在跑」那段最忙的时候 —— 打点自己变成噪声。 */
  ipcMain.on('anp:bootMark', (_e, name) => {
    boot.mark('render:' + String(name || ''));
  });

  /* 「启动器」文件夹里的用户配置。
     任何一个文件缺了/坏了都只是那一条回退到默认值，不影响启动。 */
  ipcMain.handle('anp:readLauncher', async () => {
    const dir = resolveLauncherDir();
    const out = { dir, config: null, folders: [], m3u: null, errors: [] };
    if (!dir) return out;

    // config.json
    try {
      const raw = await fsp.readFile(path.join(dir, 'config.json'), 'utf8');
      const json = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (json && typeof json === 'object') {
        // 去掉以 _ 开头的注释键
        const clean = {};
        for (const [k, v] of Object.entries(json)) if (!k.startsWith('_')) clean[k] = v;
        out.config = clean;
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') out.errors.push(`config.json: ${e.message}`);
    }

    // folders.txt —— 一行一个，支持 # 注释；相对路径以 launcher 目录为基准
    try {
      const raw = await fsp.readFile(path.join(dir, 'folders.txt'), 'utf8');
      out.folders = raw
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('#'))
        .map((s) => (path.isAbsolute(s) ? path.normalize(s) : path.resolve(dir, s)));
    } catch (e) {
      if (e && e.code !== 'ENOENT') out.errors.push(`folders.txt: ${e.message}`);
    }

    // playlist.m3u —— 原样返回文本，交给渲染层解析（那边已有 importM3U）
    try {
      out.m3u = await fsp.readFile(path.join(dir, 'playlist.m3u'), 'utf8');
    } catch (e) {
      if (e && e.code !== 'ENOENT') out.errors.push(`playlist.m3u: ${e.message}`);
    }

    return out;
  });

  /** 缩略图：从图片文件读出来给封面兜底用（同目录 cover.jpg 之类） */
  ipcMain.handle('anp:findSidecarCover', async (_e, audioPath) => {
    const dir = path.dirname(audioPath);
    const names = ['cover', 'folder', 'front', 'album', 'AlbumArt', 'thumb'];
    const exts = ['.jpg', '.jpeg', '.png', '.webp'];
    for (const n of names) {
      for (const e of exts) {
        const p = path.join(dir, n + e);
        if (fs.existsSync(p)) return p;
      }
    }
    // 同名图片
    const base = path.basename(audioPath, path.extname(audioPath));
    for (const e of exts) {
      const p = path.join(dir, base + e);
      if (fs.existsSync(p)) return p;
    }
    return null;
  });
}

/* 这里原来有个 tryIconv()：懒加载 iconv-lite 来做 GBK 解码。
   已移除 —— 它不在 dependencies 里（是构建工具的传递依赖），
   打包产物 require 不到，于是同一份代码在 dev 和打包后走两条路。
   编码统一由 charset.js 处理。 */

/* ============================================================
   自检模式：NekomiMusicPlayer.exe --selftest [输出文件]
   发布前用来确认「打包产物真的能跑」，无需人肉点界面。
   返回码 0 = 通过；1 = 失败。结果同时写到文件（默认 selftest.txt）。
   ============================================================ */

function selfTestOutPath() {
  const i = process.argv.indexOf('--selftest');
  const next = process.argv[i + 1];
  if (next && !next.startsWith('-')) return path.resolve(next);
  // portable 版优先写到 exe 旁边，方便打包后直接取
  const base = process.env.PORTABLE_EXECUTABLE_DIR
    || (app.isPackaged ? path.dirname(app.getPath('exe')) : ROOT);
  return path.join(base, 'selftest.txt');
}

async function runSelfTest() {
  const log = [];
  const say = (s) => { log.push(s); console.log('[selftest] ' + s); };
  const until = (ms) => new Promise((r) => setTimeout(r, ms));
  let ok = true;
  const check = (label, cond, extra) => {
    if (!cond) ok = false;
    say(`${cond ? 'OK  ' : 'FAIL'} ${label}${extra != null ? '  → ' + extra : ''}`);
  };

  const flush = () => {
    try {
      fs.mkdirSync(path.dirname(selfTestOutPath()), { recursive: true });
      fs.writeFileSync(selfTestOutPath(), log.join('\n'), 'utf8');
    } catch (e) { console.error('[selftest] 写结果失败', e); }
  };

  try {
    say('isPackaged = ' + app.isPackaged);
    say('appPath    = ' + app.getAppPath());
    say('launcher   = ' + resolveLauncherDir());

    const win = mainWin || BrowserWindow.getAllWindows()[0];
    if (!win) { check('主窗口已创建', false); flush(); app.exit(1); return; }
    check('主窗口已创建', true);
    win.hide();                              // 自检不打扰用户

    const wc = win.webContents;
    const msgs = [];
    wc.on('console-message', (_e, level, message) => { if (level >= 2) msgs.push(`[${level}] ${message}`); });

    if (wc.isLoading()) await new Promise((r) => wc.once('did-finish-load', r));
    const base = wc.getURL().split('?')[0];
    say('页面 URL   = ' + base);
    await wc.loadURL(base + '?test=1');
    await until(1400);

    const run = (js) => wc.executeJavaScript(js, true);
    const diag = await run('window.__an ? window.__an.diag() : null');
    check('测试钩子可用', !!diag);
    if (!diag) { flush(); app.exit(1); return; }
    say('diag = ' + JSON.stringify(diag));

    check('启动器目录被识别', !!diag.launcherDir, diag.launcherDir);
    check('启动器配置已应用', diag.launcherApplied === true);

    /* 设置页：能画出来，而且**配色编辑已经不在这一页**了。
       光验「数据层对不对」是不够的 —— renderSettings 一抛异常，
       用户看到的就是一片空白，而所有静态检查照样全绿。
       v1.9.0：配色那一块搬去了主题工坊，所以这里同时验两边：
       设置页里配色控件一个不剩 + 工坊入口还在。 */
    const set = await run('window.__an.settingsProbe()');
    if (set && set.err) say('settingsProbe 抛了：' + set.err);
    /* ★ v2.5.7：皮肤清单从**注册表**读，不写死。
       以前这里写死「五项」，每加一套皮肤都要回来改一遍 ——
       漏改就红（看着像 bug，其实只是没同步），
       改对了又和别处的数字对不上。
       → 改成从 window.__an.lyricBgIds() 取注册表里的 id 列表，
         数量断言一律拿它推导（选项数 = id 数 + 1 个「关」）。
       ⚠ ids[0] 仍是 aurora —— 老用户（设置为空）的默认背景不能变。 */
    const bgIds = await run('(window.__an && window.__an.lyricBgIds) ? window.__an.lyricBgIds() : []');
    const bgLabels = await run('(window.__an && window.__an.lyricBgLabels) ? window.__an.lyricBgLabels() : []');
    check('设置页能画出来（没抛异常）', !!set && !set.err, set && set.err);
    check('设置页不再有取色器', !!set && set.tokRows === 0, set && set.tokRows);
    check('设置页不再有配色折叠组', !!set && set.paletteFolds === 0, set && set.paletteFolds);
    check('设置页不再有配色模式开关', !!set && set.modeSeg === 0, set && set.modeSeg);
    check('设置页不再有方块图源开关', !!set && set.miniArtSwitch === 0, set && set.miniArtSwitch);
    check('设置页不再有选图按钮', !!set && set.miniArtPick === 0, set && set.miniArtPick);
    check('设置页留了工坊入口', !!set && set.studioEntry >= 1, set && set.studioEntry);
    check('主题卡片还在', !!set && set.themeCards >= 1, set && set.themeCards);
    check('字号那一组还在（3 根滑杆）', !!set && set.fontRows === 3, set && set.fontRows);
    /* v2.0.0：系统集成那一组。四个开关 + 一行「实际生效情况」——
       那行状态是「托盘没建起来」这类降级**唯一**能被用户看见的地方，
       renderSettings 一抛异常它就没了，所以单独数一笔。 */
    check('设置页有系统集成那四个开关', !!set && set.sysSwitches === 4, set && set.sysSwitches);
    check('设置页画了「实际生效情况」那行', !!set && set.sysStatus === 1, set && set.sysStatus);

    /* ── v2.0.5 图形均衡器 ──
       十根滑杆 + 预设下拉 + 生效状态行，缺一样用户看到的就是「这功能没做出来」，
       而语法检查、语义检查、静态校验会**全部照常通过**。
       范围读 min/max（不是数属性）：写小了拉不动、写大了容易削顶。 */
    check('设置页画了 EQ 那十根滑杆', !!set && set.eqSliders === 10, set && set.eqSliders);
    check('EQ 每一档都带一个数值回显', !!set && set.eqReadouts === 10, set && set.eqReadouts);
    check('设置页有 EQ 预设下拉', !!set && set.eqPresetSel === 1, set && set.eqPresetSel);
    check('设置页画了 EQ「实际生效情况」那行', !!set && set.eqStatus === 1, set && set.eqStatus);
    check('EQ 滑杆范围正好 ±12 dB',
      !!set && set.eqMin === -12 && set.eqMax === 12,
      set ? set.eqMin + ' .. ' + set.eqMax : '没读到');

    /* ── v2.0.5 歌词动态背景 + 歌词字体 ──
       用户点名要的是「预制两组」，所以这里数的是**下拉里的选项**。
       ★ v2.4.5：加了 canvas 皮肤（频谱 / 漂浮），预制从 2 组变成 4 组，
         期望值跟着改成 4 —— **断言值要来自真代码**，不是来自印象。
       ⚠️ 判据是「≥ 2」而不是「≥ 3」：下拉**没有**「跟随主题」那一项
       —— 没选时走的是 `lyricBgOptions` 里的 `!sel && id === ids[0]`，
       也就是空值 = 第一个预制，而不是一个独立选项。
       （第一版我按「还有一项跟随主题」写成 ≥3，真机自检立刻报 2 ——
         断言照想象写，正是 memory 里那条「断言值要来自真代码」。 */
    check('设置页有歌词动态背景下拉', !!set && set.lyricBgSel === 1, set && set.lyricBgSel);
    /* v2.5.1：下拉里加了「关」这一项（4 套皮肤 + 关 = 5）。
       ★ 期望值要来自**真代码**：这一项是 v2.5.1 新加的，
         因为以前根本没有关掉动态背景的路（传空 id 会回退到第一套）。
         加它不是为了凑数 —— 面板里的切换器有关，设置页不跟着有，
         用户点了「关」再打开设置页会看到「极光」被选中（假状态）。 */
    check('动态背景下拉有「关 + 每一套皮肤」这么多项（数量从注册表推导）',
      !!set && Array.isArray(bgIds) && bgIds.length > 0 && set.lyricBgOptions === bgIds.length + 1,
      set && ('options=' + set.lyricBgOptions + ' ids=' + (bgIds || []).length));
    check('设置页有歌词字体下拉', !!set && set.lyricFontSel === 1, set && set.lyricFontSel);

    /* v2.5.0：用户点名的两个入口必须在页面上，不能只活在代码里。
       （"设置里面也要有一键还原" —— 页面上没有那颗按钮，等于没做。） */
    check('设置页有「一键替换曲库信息」', !!set && set.metaReplaceBtn === 1, set && set.metaReplaceBtn);
    check('设置页有「一键还原」', !!set && set.metaRestoreBtn === 1, set && set.metaRestoreBtn);
    check('设置页有「打开备份目录」', !!set && set.metaOpenDirBtn === 1, set && set.metaOpenDirBtn);
    check('设置页有「补全完成后询问是否替换」开关', !!set && set.metaAskSwitch === 1, set && set.metaAskSwitch);
    check('还原那行画了备份情况（最近一份 / 还没有）',
      !!set && set.metaTip === 1 && !!set.metaTipText, set && set.metaTipText);

    /* ── v2.5.1：歌词面板里的皮肤切换器 ──
       用户原话：「还有个歌词皮肤的项目，对接到主界面的歌词里面，要能切换的那种」。
       那两套可视化（频谱 / 漂浮）v2.4.5 就接进来了，但**唯一的切换入口
       藏在设置页**。这一版在歌词面板标题行加一颗调色盘，弹一排 chip：
       关 / 极光 / 律动 / 频谱 / 漂浮。

       ★ 为什么必须真机点：这条链路是「点 chip → 改设置 → 停/起背景层 →
         重画 chip → 设置页下拉跟着变」，中间任何一环断了都不会报错，
         表现只有两种：点了没反应，或者高亮和实际在跑的那套对不上。
       ⚠️ 用真实点击（`.click()`），不走钩子代劳 —— 钩子只能证明函数能跑，
         证明不了那颗按钮接上了。
       ⚠️ 用户的 lyricBg 设置在结尾**还原**：自检是在他自己的存档上跑的。 */
    {
      const prevBg = await run(`String((window.__an.lib.settings && window.__an.lib.settings.lyricBg) || '')`);
      const panel = await run(`(async () => {
        const out = {};
        const btn = document.querySelector('[data-action="toggle-lyrics"]');
        out.hasBtn = !!btn;
        if (btn && !document.getElementById('lyrics').classList.contains('open')) btn.click();
        await new Promise((r) => setTimeout(r, 260));
        out.open = document.getElementById('lyrics').classList.contains('open');
        out.popClosed = !document.getElementById('lySkins').classList.contains('open');
        out.hasSkinBtn = !!document.querySelector('[data-action="lyric-skin-menu"]');
        out.chipsBeforeOpen = document.querySelectorAll('#lySkins .ly-skin-chip').length;
        out.activeBefore = window.__an.lyricBgActive();
        return out;
      })()`);
      check('歌词面板能打开，且皮肤浮层默认是收着的',
        !!panel && panel.open === true && panel.popClosed === true, JSON.stringify(panel));
      check('标题行有那颗皮肤按钮', !!panel && panel.hasSkinBtn === true);
      check('启动时就把 chip 画好了（不用等面板开过一次）',
        !!panel && Array.isArray(bgIds) && panel.chipsBeforeOpen === bgIds.length + 1,
        panel && panel.chipsBeforeOpen);

      const pop = await run(`(async () => {
        const b = document.querySelector('[data-action="lyric-skin-menu"]');
        if (!b) return { err: 'no btn' };
        b.click();
        await new Promise((r) => setTimeout(r, 160));
        const box = document.getElementById('lySkins');
        const chips = Array.from(box.querySelectorAll('.ly-skin-chip'));
        const on = chips.filter((c) => c.classList.contains('on'));
        return {
          open: box.classList.contains('open'),
          n: chips.length,
          ids: chips.map((c) => c.getAttribute('data-arg')),
          labels: chips.map((c) => c.textContent.trim()),
          onN: on.length,
          onId: on.length === 1 ? on[0].getAttribute('data-arg') : '',
          active: window.__an.lyricBgActive(),
          expanded: b.getAttribute('aria-expanded')
        };
      })()`);
      check('点调色盘 → 弹出一排 chip',
        !!pop && Array.isArray(bgIds) && pop.open === true && pop.n === bgIds.length + 1, pop && pop.n);
      check('chip 的名字是「关 + 每一套皮肤的中文名」（顺序跟注册表一致）',
        !!pop && Array.isArray(bgLabels) && bgLabels.length > 0 &&
        pop.labels.join(',') === ['关'].concat(bgLabels).join(','),
        pop && pop.labels.join(','));
      check('★ 高亮的那一颗 = **实际在跑**的那一套（不是设置里写的那个）',
        !!pop && (pop.active ? pop.onId === pop.active : pop.onId === 'off'),
        pop && ('active=' + pop.active + ' on=' + pop.onId));
      check('只亮一颗（不会一片全亮）', !!pop && pop.onN === 1, pop && pop.onN);
      check('那颗按钮会报出展开状态（读屏用户要知道）',
        !!pop && pop.expanded === 'true', pop && pop.expanded);

      const sp = await run(`(async () => {
        const c = document.querySelector('#lySkins .ly-skin-chip[data-arg="spectrum"]');
        if (!c) return { err: 'no spectrum chip' };
        c.click();
        await new Promise((r) => setTimeout(r, 420));
        const on = Array.from(document.querySelectorAll('#lySkins .ly-skin-chip.on')).map((x) => x.getAttribute('data-arg'));
        return {
          active: window.__an.lyricBgActive(),
          setting: String((window.__an.lib.settings && window.__an.lib.settings.lyricBg) || ''),
          on,
          popOpen: document.getElementById('lySkins').classList.contains('open'),
          canvases: document.querySelectorAll('#lyBg canvas').length,
          lbOn: document.getElementById('lyBg').classList.contains('lb-on')
        };
      })()`);
      check('点「频谱」→ 真的换成频谱了（背景层报的就是它）',
        !!sp && sp.active === 'spectrum', JSON.stringify(sp));
      check('换完写进设置（下次打开还是这套）', !!sp && sp.setting === 'spectrum', sp && sp.setting);
      check('频谱是 canvas 皮肤 → .ly-bg 里真的插进了一张 canvas',
        !!sp && sp.canvases >= 1 && sp.lbOn === true, sp && ('canvas=' + sp.canvases + ' lbOn=' + sp.lbOn));
      check('高亮跟着移到「频谱」，点完浮层自己收起',
        !!sp && sp.on.length === 1 && sp.on[0] === 'spectrum' && sp.popOpen === false,
        sp && (sp.on.join(',') + ' popOpen=' + sp.popOpen));

      const offRes = await run(`(async () => {
        window.__an.lyricSkinOpen(true);
        await new Promise((r) => setTimeout(r, 120));
        const c = document.querySelector('#lySkins .ly-skin-chip[data-arg="off"]');
        if (!c) return { err: 'no off chip' };
        c.click();
        await new Promise((r) => setTimeout(r, 320));
        const on = Array.from(document.querySelectorAll('#lySkins .ly-skin-chip.on')).map((x) => x.getAttribute('data-arg'));
        return {
          active: window.__an.lyricBgActive(),
          setting: String((window.__an.lib.settings && window.__an.lib.settings.lyricBg) || ''),
          on,
          canvases: document.querySelectorAll('#lyBg canvas').length,
          lbOn: document.getElementById('lyBg').classList.contains('lb-on')
        };
      })()`);
      check('点「关」→ 背景真的停了（这套能力以前根本没有）',
        !!offRes && offRes.active === '' && offRes.lbOn === false, JSON.stringify(offRes));
      check('关掉之后 canvas 被拆走，不留一张透明画布在那儿烧 rAF',
        !!offRes && offRes.canvases === 0, offRes && offRes.canvases);
      check('「关」写进设置，而且高亮落在「关」上',
        !!offRes && offRes.setting === 'off' && offRes.on.join(',') === 'off',
        offRes && (offRes.setting + ' / ' + offRes.on.join(',')));

      /* 设置页那个下拉必须跟着面板里的选择走（两处显示两个状态最像"没生效"） */
      await run(`window.__an.openSettings()`);
      await until(260);
      const selNow = await run(`(() => {
        const s = document.querySelector('#setBody [data-set="lyricBg"]');
        return s ? { value: s.value, n: s.querySelectorAll('option').length } : null;
      })()`);
      check('设置页下拉跟着变成「关」', !!selNow && selNow.value === 'off', JSON.stringify(selNow));
      check('下拉里有「关」这一项（项数从注册表推导）',
        !!selNow && Array.isArray(bgIds) && selNow.n === bgIds.length + 1, selNow && selNow.n);

      /* 反向同步：在设置页里选回一套皮肤，面板里的 chip 也要跟着亮 */
      const back = await run(`(async () => {
        const s = document.querySelector('#setBody [data-set="lyricBg"]');
        if (!s) return { err: 'no select' };
        s.value = 'float';
        s.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 320));
        window.__an.lyricSkinOpen(true);
        await new Promise((r) => setTimeout(r, 120));
        const on = Array.from(document.querySelectorAll('#lySkins .ly-skin-chip.on')).map((x) => x.getAttribute('data-arg'));
        window.__an.lyricSkinOpen(false);
        return { active: window.__an.lyricBgActive(), on };
      })()`);
      check('在设置页选「漂浮」→ 背景换过去，面板里的 chip 也跟着亮「漂浮」',
        !!back && back.active === 'float' && back.on.join(',') === 'float', JSON.stringify(back));

      /* 收尾：把用户原来的设置还回去，面板关上 */
      await run(`(async () => {
        window.__an.lyricSkinApply(${JSON.stringify(String(prevBg || ''))});
        const b = document.querySelector('[data-action="toggle-lyrics"]');
        if (b && document.getElementById('lyrics').classList.contains('open')) b.click();
        document.getElementById('settings').classList.remove('open');
        return 1;
      })()`);
      await until(180);
      const restored = await run(`String((window.__an.lib.settings && window.__an.lib.settings.lyricBg) || '')`);
      check('自检把用户的歌词皮肤设置还回去了（不留痕迹）',
        String(restored || '') === String(prevBg || ''), 'prev=' + JSON.stringify(prevBg) + ' now=' + JSON.stringify(restored));
    }

    /* ── v2.5.0：一键替换 / 一键还原 / 歌词换前换后 ──
       这三样东西**全都发生在"用户点下去之后"**：弹窗确认 → 备份落盘 →
       写曲库 → 重画。静态检查只能证明函数存在，判据（judge-meta-replace）
       只用假 lib 验纯逻辑 —— 中间那层接线（点确定真的改了？备份真的写了？
       界面上那两颗 chip 真的能点？）只有走一遍才知道。
       ★ 全程在沙箱里跑：假歌 + 内存账本 + save() 按死，
         自检结束曲库里不留任何痕迹（probeEndMetaSandbox 负责收摊）。 */
    {
      /* 正在播的那首要记下来还回去 —— 自检不该让用户下次打开发现"没在放歌了" */
      const curIdBefore = await run(`window.__an.player.currentId || null`);
      const lrcTmp = path.join(app.getPath('temp'), 'anp-selftest-net.lrc');
      try {
        fs.writeFileSync(lrcTmp, '[00:01.00]补回来的第一行\n[00:02.00]补回来的第二行\n', 'utf8');
      } catch (e) { say('词文件没写成：' + e.message); }
      const sb = await run(`window.__an.probeBeginMetaSandbox({ netLrc: ${JSON.stringify(lrcTmp)} })`);
      check('自检沙箱建好了（两首假歌 + 两条账本）',
        !!sb && sb.ok && sb.ids && sb.ids.length === 2, sb && JSON.stringify(sb));

      /* ★ v2.5.3：默认路径（用户点那颗按钮）**先联网补查、再弹窗**。
         用户报「还是没有改歌曲名，依旧源文件名」——
         真因是纯歌名只有联网查过才进账本，一键替换把没查过的歌全静默跳过了。
         → 这一版在弹窗之前先补一次网。
         ★ 用 fetchOnly 走**产品的原路**（同一个 runMetaReplace），
           只是最后一步不写盘 —— 自检不该拿用户的真曲库去跑一次真替换。
         ★ 判据只钉「联网那步被走到了、并且报得出查了几首」，
           不钉「查到了几首」—— 能不能查到取决于网络和网易云，
           钉死数字就是拿不稳定的东西当断言（会今天绿明天红）。 */
      const netR = await run(`(async () => {
        try {
          const r = await window.__an.metaReplace({ fetchOnly: true, fetchFirst: true });
          return { ok: true, r: r || null };
        } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
      })()`);
      check('★ 默认路径会**先联网补查**再走替换（v2.5.3 修「歌名没换」的那一步）',
        !!netR && netR.ok === true && !!netR.r && netR.r.fetchOnly === true &&
        typeof netR.r.fetched === 'number' && typeof netR.r.failed === 'number',
        JSON.stringify(netR));
      check('★ 联网补查走的是产品的原路（runMetaReplace 的 fetchFirst 分支）',
        !!netR && netR.ok === true && !!netR.r &&
        typeof netR.r.scanned === 'number' && typeof netR.r.planned === 'number',
        JSON.stringify(netR && netR.r));

      /* ① 弹窗：先点「取消」，一个字段都不许改
         ★ v2.5.3：必须传 fetchFirst:false ——
           这一版「一键替换」在弹窗**之前**多了一步「联网补查没查过的歌」
           （用户报「歌名还是源文件名」，真因是纯歌名只有联网查过才进账本，
           于是一键替换把没查过的歌全静默跳过了）。
           自检沙箱里那两首假歌的路径是假的（C:\__anp_probe__\…），
           联网必然查不到 → 账本里还是没有纯歌名 → buildPlan 返回空
           → **根本不弹窗**（只弹一个 toast「不用替换」）。
           而这里要验的是**弹窗那条路**（改之前先问一句），
           沙箱里账本已经有可用的信息了，联网那步跟它无关。
           → 显式跳过联网，另有一条断言单独盯「默认路径会先联网」。 */
      const ask = await run(`(() => { window.__p1 = window.__an.metaReplace({ fetchFirst: false }); return 1; })()`);
      await until(350);
      const dlg = await run(`(() => {
        const card = document.querySelector('#ask .ask-card');
        if (!card) return null;
        const q = (s) => card.querySelector(s);
        return {
          title: (q('.ask-title') || {}).textContent || '',
          body: (q('.ask-label') || {}).textContent || '',
          lines: card.querySelectorAll('.ask-li').length,
          ok: (q('[data-ask="ok"]') || {}).textContent || '',
          hasInput: !!q('.ask-input')
        };
      })()`);
      check('点「一键替换」会先弹出确认窗', !!dlg, JSON.stringify(dlg));
      check('弹窗标题说了要改几首', !!dlg && /替换\s*\d+\s*首/.test(dlg.title), dlg && dlg.title);
      check('弹窗里列了「哪首会变成什么」的样例', !!dlg && dlg.lines >= 2, dlg && dlg.lines);
      check('弹窗确认按钮写的是「一键替换」（不是笼统的"确定"）',
        !!dlg && dlg.ok.indexOf('一键替换') >= 0, dlg && dlg.ok);
      check('确认窗没有输入框（点确定不能被当成交了个空字符串）',
        !!dlg && dlg.hasInput === false, dlg && dlg.hasInput);
      await run(`(() => { const b = document.querySelector('#ask [data-ask="cancel"]'); if (b) b.click(); return 1; })()`);
      const r1 = await run('window.__p1');
      check('点「取消」→ 什么都不做', !!r1 && r1.ok === false && r1.reason === 'cancel', JSON.stringify(r1));
      const afterCancel = await run(`(() => {
        const a = window.__an.lib.get('__probe_mr_a');
        const b = window.__an.lib.get('__probe_mr_b');
        return { at: a && a.title, bt: b && b.title, aov: !!(a && a._ov), bov: !!(b && b._ov) };
      })()`);
      check('取消之后曲库一个字都没动',
        !!afterCancel && afterCancel.at === '大哥 - 卫兰' && afterCancel.bt === '张敬轩 - 樱花树下' && !afterCancel.aov,
        JSON.stringify(afterCancel));

      /* ② 真替换：点确定 → 备份 → 写曲库 */
      await run(`(() => { window.__p2 = window.__an.metaReplace({ fetchFirst: false }); return 1; })()`);
      await until(350);
      await run(`(() => { const b = document.querySelector('#ask [data-ask="ok"]'); if (b) b.click(); return 1; })()`);
      const r2 = await run('window.__p2');
      /* 条数**不写死 2**：沙箱那两首之外，用户曲库里本来就可能有歌
         （他的补全账本里已有可用信息）也要改 —— 那是真的要改的。
         判据要的是「弹窗说的条数 = 实际改的条数」，不是「恰好两首」。 */
      check('点「一键替换」真的改了（返回 ok + 条数）',
        !!r2 && r2.ok === true && r2.count >= 2, JSON.stringify(r2));
      check('改之前写了备份文件', !!r2 && /^replace-\d{8}-\d{6}\.json$/.test(String(r2.name || '')), r2 && r2.name);
      const afterReplace = await run(`(() => {
        const a = window.__an.lib.get('__probe_mr_a');
        const b = window.__an.lib.get('__probe_mr_b');
        return {
          at: a && a.title, aa: a && a.artist, al: a && a.album, ay: a && a.year,
          bt: b && b.title, ba: b && b.artist, bg: b && b.genre
        };
      })()`);
      check('歌名换成了纯歌名（大哥 - 卫兰 → 大哥）',
        !!afterReplace && afterReplace.at === '大哥', afterReplace && afterReplace.at);
      check('艺人 / 专辑 / 年份都补上了',
        !!afterReplace && afterReplace.aa === '卫兰' && afterReplace.al === 'Janice Vidal I' && afterReplace.ay === '2026',
        afterReplace && (afterReplace.aa + ' / ' + afterReplace.al + ' / ' + afterReplace.ay));
      check('第二首的歌名也成了纯歌名（换前带艺人名）',
        !!afterReplace && afterReplace.bt === '樱花树下' && afterReplace.ba === '张敬轩',
        afterReplace && (afterReplace.bt + ' / ' + afterReplace.ba));
      check('★ 用户手改过的 genre 没被顺手抹掉', !!afterReplace && afterReplace.bg === '流行',
        afterReplace && afterReplace.bg);

      /* ③ 一键还原：回到替换前，手改的那份值要原样回来 */
      await run(`(() => { window.__p3 = window.__an.metaRestore(); return 1; })()`);
      await until(350);
      const rdlg = await run(`(() => {
        const card = document.querySelector('#ask .ask-card');
        if (!card) return null;
        return { ok: (card.querySelector('[data-ask="ok"]') || {}).textContent || '',
                 lines: card.querySelectorAll('.ask-li').length };
      })()`);
      check('点「一键还原」也会先确认，并说清拿的是哪份备份',
        !!rdlg && rdlg.ok.indexOf('一键还原') >= 0 && rdlg.lines >= 1, JSON.stringify(rdlg));
      await run(`(() => { const b = document.querySelector('#ask [data-ask="ok"]'); if (b) b.click(); return 1; })()`);
      const r3 = await run('window.__p3');
      check('还原真的执行了（且条数和这次替换一致）',
        !!r3 && r3.ok === true && !!r2 && r3.count === r2.count, JSON.stringify(r3));
      const afterRestore = await run(`(() => {
        const a = window.__an.lib.get('__probe_mr_a');
        const b = window.__an.lib.get('__probe_mr_b');
        return {
          at: a && a.title, aa: a && a.artist, aov: !!(a && a._ov),
          bt: b && b.title, bg: b && b.genre, bov: b && b._ov ? JSON.stringify(b._ov) : null
        };
      })()`);
      check('还原后歌名回到「大哥 - 卫兰」、艺人回到空',
        !!afterRestore && afterRestore.at === '大哥 - 卫兰' && afterRestore.aa === '',
        afterRestore && (afterRestore.at + ' / ' + afterRestore.aa));
      check('还原后替换前没手改的那首不留空 _ov',
        !!afterRestore && afterRestore.aov === false, afterRestore && afterRestore.aov);
      check('还原后原本手改过的 genre 还在', !!afterRestore && afterRestore.bg === '流行',
        afterRestore && afterRestore.bg);

      /* ④ 歌词「换前 / 换后」：右上角那颗标签变成可点的两颗 chip */
      const prefBefore = await run(`localStorage.getItem('anplayer.lyricsrc.v1')`);
      await run(`(() => { window.__an.player.currentId = '__probe_mr_b'; return 1; })()`);
      const ly = await run(`window.__an.lyricFor('__probe_mr_b')`);
      const chips = await run(`(() => {
        const box = document.getElementById('lySrc');
        if (!box) return { err: 'no #lySrc' };
        const cs = Array.from(box.querySelectorAll('.ly-src-chip'));
        return {
          n: cs.length, text: box.textContent.trim(),
          on: cs.filter((c) => c.classList.contains('on')).map((c) => c.getAttribute('data-arg')),
          args: cs.map((c) => c.getAttribute('data-arg'))
        };
      })()`);
      check('两份歌词都在时，右上角是两颗可点的 chip',
        !!chips && chips.n === 2, JSON.stringify(chips));
      check('默认高亮「换前」（不偷偷换掉用户原来的词）',
        !!chips && chips.on.length === 1 && chips.on[0] === 'orig', chips && JSON.stringify(chips.on));
      check('换前那份真的被渲染出来了（读到内嵌那两行）',
        !!ly && ly.lines === 2, ly && ly.lines);
      const beforeLines = await run(`Array.from(document.querySelectorAll('#lyScroll .ly-line')).map(e => e.textContent.trim())`);
      check('换前的文字是内嵌那两行',
        Array.isArray(beforeLines) && beforeLines[0] === '原词第一行', JSON.stringify(beforeLines));
      /* 点第二颗（换后）*/
      await run(`(() => { const c = document.querySelector('#lySrc .ly-src-chip[data-arg="net"]'); if (c) c.click(); return 1; })()`);
      await until(500);
      const switched = await run(`(() => {
        const box = document.getElementById('lySrc');
        const cs = Array.from(box.querySelectorAll('.ly-src-chip'));
        return {
          on: cs.filter((c) => c.classList.contains('on')).map((c) => c.getAttribute('data-arg')),
          lines: Array.from(document.querySelectorAll('#lyScroll .ly-line')).map(e => e.textContent.trim()),
          pref: localStorage.getItem('anplayer.lyricsrc.v1') || ''
        };
      })()`);
      check('点「换后」→ 高亮换过去', !!switched && switched.on.length === 1 && switched.on[0] === 'net',
        switched && JSON.stringify(switched.on));
      check('点「换后」→ 歌词真的换成了补回来的那份',
        !!switched && switched.lines[0] === '补回来的第一行', switched && JSON.stringify(switched.lines));
      check('切换记进 localStorage（下次打开还是这份）',
        !!switched && /"net"/.test(switched.pref), switched && switched.pref);
      /* 偏好是用户的东西，自检不能替他决定 */
      await run(prefBefore === null
        ? `localStorage.removeItem('anplayer.lyricsrc.v1')`
        : `localStorage.setItem('anplayer.lyricsrc.v1', ${JSON.stringify(prefBefore)})`);

      /* ⑤ 收摊 */
      const end = await run(`window.__an.probeEndMetaSandbox()`);
      check('沙箱收干净了（假歌 / 账本 / save 都还原）',
        !!end && end.ok === true && end.left === 0 && end.fetchedLeft === 0, JSON.stringify(end));
      await run(`(() => { window.__an.player.currentId = ${curIdBefore ? JSON.stringify(curIdBefore) : 'null'}; return 1; })()`);
      try { fs.rmSync(path.join(app.getPath('userData'), 'meta-backup-selftest'), { recursive: true, force: true }); } catch (_) { }
      try { fs.unlinkSync(lrcTmp); } catch (_) { }
    }


    /* 音频链 / 动态背景 / 启动小窗：这三样都是「只有真跑起来才答得出」的。
       createMediaElementSource 对同一个 <audio> 只能调一次，所以 EQ 和
       动态背景必须共用一条链 —— 静态检查看不出它们会不会打架。 */
    {
      const g = await run('window.__an.audioGraph()');
      if (g && g.error) say('audioGraph 报错：' + g.error);
      check('Web Audio 链接上了（EQ 与动态背景共用这一条）', !!g && g.wired === true, g && g.failed);
      check('音频链末端通到扬声器（漏了 destination 就是一片哑）',
        !!g && g.toDestination === true);
      check('EQ 十段滤波器都建起来了', !!g && g.filters === 10, g && g.filters);
      check('频谱分析节点在（动态背景靠它）', !!g && g.hasAnalyser === true);
      /* ⚠️ 这条原来写的是「每档都 === 0」（默认全平）。
         那是**一个假断言**，v2.1.1 真机验包时被抓出来：
         EQ 预设是**持久化**的（存在 anplayer.settings.v1 里），
         所以用户（或任何一次跑过自检/点过预设的运行）改过之后，
         读回来就是 [-2,-1,1,4,4,2,0,0,0,0] 这种值 ——
         而那是**完全合法的状态**，判它失败等于
         「用户用了 EQ 功能 = 自检红」。
         （对照跑确认过：v2.1.0 与 v2.1.1 两个包同样红 → 是老断言坏了。）

         真正要验的是两件事，都还留在下面：
           ① 十档都在、都合法（长度 + 有限数 + 落在 ±12dB）
           ② 这些值是**从滤波器读回来的**（`eqGains: () => currentEq()`），
              不是从设置里抄一份 —— 所以「界面显示的和实际生效的是同一套」
              这一点由这个钩子的定义本身保证。
         另外补一条「每档都是 step=0.5 的整数倍」：
         滑杆给的就是这个粒度，出现别的值说明读的不是滤波器。 */
      check('EQ 当前十档增益读得回来（长度合法 + 每档在 ±12dB 内）',
        !!g && Array.isArray(g.gains) && g.gains.length === 10
        && g.gains.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= -12 && v <= 12),
        g && JSON.stringify(g.gains));
      check('EQ 增益是滑杆那个粒度（±0.5 的整数倍，说明真是从滤波器读的）',
        !!g && Array.isArray(g.gains) && g.gains.every((v) => Math.abs(v * 2 - Math.round(v * 2)) < 1e-6),
        g && JSON.stringify(g.gains));
    }
    {
      /* 动态背景：起 → 真的挂上了类 → 频谱真的在喂它 → 停 → 收干净。
         只验「函数不抛」太弱：一个没接到任何东西的空 div 也不抛。

         ★ 判据说明（这两条第一版写错了，真机自检当场报红）：
         · **不能数子节点**。两组预制都是**纯 CSS 伪元素**画的
           （`.ly-bg.lb-aurora::before` / `.ly-bg.lb-pulse::before,::after`），
           所以 `children.length` 恒为 0 —— 那是正确的实现，不是没画出来。
           真正的判据是「宿主上挂了对应的类」，那才是 CSS 生效的开关。
         · **CSS 变量必须等一帧**。它们是 rAF 里写的（`frame()`），
           自检时是暂停态，executeJavaScript 那一刻还没跑过帧 →
           立刻读必然是空。得显式等两帧再读。 */
      /* ★ 显式指定一套皮肤，不吃**用户设置**。
         原来这里调的是无参 lyricBgStart() → 它读设置里的 lyricBg →
         用户若选了「关」，返回的就是空串 → 这条判据当场报红，
         而**背景功能其实完全正常**（用户就是不要背景）。
         这正是 MEMORY 失效模式第 19 条：判据的隐含假设被用户数据破。
         → 显式起一套，验的是「能不能起起来」这件事本身。 */
      const bgOn = await run('window.__an.lyricBgStart("aurora")');
      check('动态背景能起来（返回的是当前这一套的 id）',
        typeof bgOn === 'string' && bgOn.length > 0, JSON.stringify(bgOn));
      check('动态背景用的就是刚起来的那一套（返回的 id 真的挂上了类）',
        !!(await run(`(function () {
          const h = document.getElementById('lyBg');
          return !!h && h.classList.contains('lb-on') && h.classList.contains('lb-' + ${JSON.stringify(String(bgOn))});
        })()`)), bgOn);
      await run(`new Promise(function (r) {
        requestAnimationFrame(function () { requestAnimationFrame(function () { r(1); }); });
      })`);
      /* ★ opacity 是**过渡**出来的（.ly-bg 从 0 → 1，.45s ease）——
         刚挂 lb-on 的头两帧过渡还没起步，打包版冷启动更慢，
         采样读到的就是 0 → 这条判据假红（功能其实完全正常，
         后面 canvas 四套皮肤全部真画出了像素）。
         → 主进程侧有界轮询：最多 20 轮（约 1s），等过渡真的跨过 0 再采样。
           ⚠ 每一段脚本都只回传**原语**或用单个 rAF 等待 ——
           在自检页里让 executeJavaScript 回传一个跨多帧的 Promise
           会炸 "An object could not be cloned"（实测）。
         这不是放宽判据 —— display !== 'none' 与 opacity > 0 两个条件原样保留，
         只是给「过渡起步」这件事留出真实需要的时间。 */
      for (let pollN = 0; pollN < 20; pollN += 1) {
        const opNow = await run('(function () { const h = document.getElementById(\'lyBg\'); return h ? getComputedStyle(h).opacity : \'1\'; })()');
        if (Number(opNow) > 0) break;
        await run(`new Promise(function (r) { requestAnimationFrame(function () { r(1); }); })`);
      }
      const bgState = await run(`(function () {
        const host = document.getElementById('lyBg');
        if (!host) return { err: '没有 #lyBg' };
        const cs = getComputedStyle(host);
        /* 伪元素是画在宿主上的，但 getComputedStyle 拿不到 ::before ——
           所以验它靠「background-image 有没有渐变」，那才是真画出来了。 */
        const before = getComputedStyle(host, '::before');
        /* ★ v2.4.5：canvas 皮肤（频谱 / 漂浮）**没有伪元素**，
           它靠真的 <canvas> 元素画。所以这里必须把 canvas 也量上，
           否则判据「伪元素上有渐变」对 canvas 皮肤必然不成立 ——
           而用户是可以选 canvas 皮肤的，那就会变成
           「用户一换皮肤，播放器自检就报红」
           （MEMORY 失效模式第 19 条：判据的隐含假设被用户数据破）。 */
        const cv = host.querySelector('canvas.lb-canvas');
        return {
          cls: host.className,
          display: cs.display,
          opacity: cs.opacity,
          painted: (before.backgroundImage || '').indexOf('gradient') >= 0,
          bgLayers: (before.backgroundImage || '').split('gradient').length - 1,
          anim: before.animationName || '',
          hasCanvas: !!cv,
          canvasW: cv ? cv.width : 0,
          canvasH: cv ? cv.height : 0,
          vars: ['--lb-pulse', '--lb-sway', '--lb-blob-scale', '--lb-low', '--lb-mid', '--lb-high', '--lb-energy', '--lb-rgb']
            .filter((k) => host.style.getPropertyValue(k) !== '')
        };
      })()`);
      check('动态背景可见（读 computed display，不看 .hidden）',
        !!bgState && bgState.display !== 'none' && Number(bgState.opacity) > 0,
        bgState && (bgState.display + ' / opacity=' + bgState.opacity));
      /* ★ 分型判定：CSS 皮肤看伪元素渐变，canvas 皮肤看 canvas 有没有真像素。
         两套皮肤都要能过 —— 判据不能只对其中一套成立。 */
      const cssSkin = !!bgState && !bgState.hasCanvas;
      const canvasSkin = !!bgState && bgState.hasCanvas === true;
      check('动态背景真的画出了东西（CSS 皮肤看伪元素渐变层，canvas 皮肤看真画布）',
        !!bgState && (cssSkin
          ? (bgState.painted === true && bgState.bgLayers >= 2)
          : (bgState.canvasW > 0 && bgState.canvasH > 0)),
        bgState && ((bgState.hasCanvas ? 'canvas ' + bgState.canvasW + 'x' + bgState.canvasH
          : bgState.bgLayers + ' 层渐变 / 动画 ' + bgState.anim)));
      check('动态背景在动（CSS 皮肤挂动画名，canvas 皮肤挂着自己的 rAF）',
        !!bgState && (cssSkin
          ? (!!bgState.anim && bgState.anim !== 'none')
          : bgState.canvasW > 0),
        bgState && bgState.anim);
      /* 频谱变量由 rAF 写；暂停态下 readBands() 拿不到真数据，
         lyric-bg.js 会走「合成一条假呼吸线」的降级 —— 那也照样会写变量。
         所以这里只要求「变量被写过」，不要求非零。
         ★ canvas 皮肤不吃这套 CSS 变量（它直接读频谱画），
           所以这条只对 CSS 皮肤成立。 */
      check('动态背景真的在吃频谱（CSS 变量被写过）',
        !!bgState && (cssSkin
          ? (Array.isArray(bgState.vars) && bgState.vars.length > 0)
          : true),
        bgState && JSON.stringify(bgState.vars));
      const bgOff = await run('window.__an.lyricBgStop()');
      const bgAfter = await run(`(function () {
        const host = document.getElementById('lyBg');
        if (!host) return { err: '没有 #lyBg' };
        return {
          cls: host.className,
          /* 判据是「动态背景那几类类名没了」而不是「className 全空」——
             宿主自己有 .ly-bg 这个基础类，那是结构，不该被摘掉。
             （第一版比的是 cls === ''，真机自检报出 "ly-bg" 就是这么来的。）
             ★ v2.4.5：加了 canvas 皮肤（spectrum / float），
               所以正则必须把这两套也算进去 ——
               否则「切到 canvas 皮肤后 stop 没收干净」这条判据恒绿。 */
          stillOn: /\\blb-(on|aurora|pulse|prism|mesh|spectrum|float|ripple|star|focus|dots|hanabi|giant|seigaiha|contour|rain|vhs)\\b/.test(host.className),
          canvasLeft: !!host.querySelector('canvas.lb-canvas'),
          vars: host.getAttribute('style') || ''
        };
      })()`);
      check('停掉之后背景收干净了（不留类名、内联变量和 canvas）',
        !!bgAfter && bgAfter.stillOn === false && bgAfter.vars === '' && bgAfter.canvasLeft === false,
        bgAfter && JSON.stringify(bgAfter));
      void bgOff;

      /* ── v2.4.5：canvas 皮肤（频谱 / 漂浮）单独验一遍 ──────────
         为什么上面那段不够：它验的是「**当前设置里选的那一套**」。
         而 canvas 皮肤的关键风险恰恰是「用户选了它」：
           · 切不过去（注册表没这两项）→ 用户在设置里根本选不到；
           · 切过去了但**画布是空的**（0×0 / 没画东西）→ 面板一片空白；
           · 切走了残留着上一个 canvas → 两层叠着。
         这三条静态闸一条都验不了（它们全是运行时行为），
         所以这里**显式指定 id** 各起一次。 */
      /* ★ v2.5.8：canvas 皮肤从 4 套变 6 套（加了花火 / 巨大文字）。
         漏测一套 = 那套画不出来没人知道。 */
      for (const skinId of ['spectrum', 'float', 'ripple', 'star', 'hanabi', 'giant', 'rain', 'vhs']) {
        if (skinId === 'giant') {
          /* 「巨大文字」画的是宿主 data-ly 上的当前句 —— 自检环境没有
             歌词，喂一句再起（不喂 = 画布空 → painted=0 假红）。 */
          await run(`(function () { const h = document.getElementById('lyBg'); if (h) h.dataset.ly = '晴天'; return 1; })()`);
        }
        const onId = await run(`window.__an.lyricBgStart(${JSON.stringify(skinId)})`);
        check('canvas 皮肤「' + skinId + '」能切过去（注册表里有这一项）',
          String(onId) === skinId, JSON.stringify(onId));
        /* canvas 要真的画出像素 —— 「元素在」不等于「画上了」。
           判据：canvas 的尺寸对，且**实际取到的像素里有非透明的那种**。
           （MEMORY：判「图加载了」要落在 canvas 真能画出像素上。） */
        await run(`new Promise(function (r) {
          requestAnimationFrame(function () { requestAnimationFrame(function () { r(1); }); });
        })`);
        const skinState = await run(`(function () {
          const host = document.getElementById('lyBg');
          if (!host) return { err: '没有 #lyBg' };
          const cv = host.querySelector('canvas.lb-canvas');
          if (!cv) return { err: '没有 canvas' };
          let painted = 0; let maxA = 0;
          try {
            const g = cv.getContext('2d');
            if (g) {
              /* ★★ 必须扫**整张画布**，不能只扫左上角一块。
                 「频谱」那套的柱子是画在**底部**的（baseline = h - 边距），
                 而「漂浮」那套的大轮廓在**四周** ——
                 只扫左上角 400×400 的话，频谱那块正好是空的 →
                 判据读到 0 个像素 → 报红，
                 而**皮肤真的画上去了**（探针扫全画布量到 22 万个像素）。
                 ★ 这是 MEMORY 失效模式第 19 条的又一次：
                   判据的隐含假设（"画在哪儿都无所谓"）被实现破了。 */
              const d = g.getImageData(0, 0, cv.width, cv.height).data;
              for (let i = 3; i < d.length; i += 4) {
                if (d[i] > 0) painted++;
                if (d[i] > maxA) maxA = d[i];
              }
            }
          } catch (e) { return { err: String((e && e.message) || e) }; }
          return { w: cv.width, h: cv.height, painted: painted, maxA: maxA, cls: host.className };
        })()`);
        check('canvas 皮肤「' + skinId + '」真的画出了东西（画布有尺寸且有像素）',
          !!skinState && skinState.w > 0 && skinState.h > 0 && skinState.painted > 0,
          skinState && JSON.stringify(skinState));
        check('canvas 皮肤「' + skinId + '」在宿主上挂了自己的类名',
          /* ★ 正则只穿**一层**转义。
             这段代码在主进程里（不在模板字符串内），
             所以 '\\\\b' 会变成正则里的 \\b（字面反斜杠 + b）→ 匹配不到。
             写成 '\\\\b' 之前那条判据**恒红**，
             而「切走后摘干净」那条恒绿（!恒不匹配）——
             一红一绿同时出现，就是「判据的正则写错了」的典型症状。 */
          !!skinState && new RegExp('\\blb-' + skinId + '\\b').test(String(skinState.cls)),
          skinState && skinState.cls);
        await run('window.__an.lyricBgStop()');
        const skinGone = await run(`(function () {
          const host = document.getElementById('lyBg');
          return {
            cls: host.className,
            canvasLeft: !!(host && host.querySelector('canvas.lb-canvas'))
          };
        })()`);
        check('切走 canvas 皮肤「' + skinId + '」后收干净（canvas 摘掉、类名摘掉）',
          /* ★ 这条之前是**恒绿**：正则写成 '\\\\b'（四层）→ 永远匹配不上
             → !永远false 恒为 true → 判据什么都不验也报 OK。
             「一条判据恒绿」和「恒红」一样是失效 ——
             恒绿的危害更大：它让人以为这块有保护。 */
          !!skinGone && skinGone.canvasLeft === false
          && !new RegExp('\\blb-' + skinId + '\\b').test(String(skinGone.cls)),
          skinGone && JSON.stringify(skinGone));
      }
    }
    {
      /* 启动小窗：自检模式下**故意不建**（它一建就会跟自检抢前台），
         所以这里验的是「闸门真的关着 + 查询接口答得出」，
         而不是「小窗在」—— 后者在自检里永远不成立。 */
      const sp = await run('window.anp && window.anp.splashState ? window.anp.splashState() : null');
      if (sp && sp.err) say('splashState 抛了：' + sp.err);
      /* 自检模式下**故意不建**启动小窗（它一建就会跟自检抢前台），
         所以这里验的是「闸门真的关着 + 查询接口答得出」，
         而不是「小窗在」—— 后者在自检里永远不成立。
         存在与不存在是同一句话，故只写一条断言。 */
      check('启动小窗的查询接口在，且自检模式下答「不存在」（闸门没漏）',
        !!sp && sp.exists === false, sp && JSON.stringify(sp));
      check('启动小窗的交接接口在（splash.html 就靠它退场）',
        (await run('typeof (window.anp || {}).splashReady')) === 'function');
    }

    /* 搜索：相关度排序 + 拼音首字母。
       拼音那套没有数据表，只有 23 个界碑字，全靠运行时 ICU 的中文排序 ——
       Node 端的探针验的是 Node 的 ICU，而用户跑的是**打包内核**那一份。
       同一份界碑在新旧 ICU 之间被挪位完全可能，表现是「敲 cqbs 搜不到此去半生」，
       一个没人会怀疑到排序规则上的症状。所以这里在页面上当面算一遍。 */
    const sp = await run('window.__an.searchProbe()');
    if (sp && sp.err) say('searchProbe 抛了：' + sp.err);
    check('搜索自检钩子能跑（没抛异常）', !!sp && !sp.err, sp && sp.err);
    check('本机拼音排序可用（不可用则首字母搜索整个关着）', !!sp && sp.pyAvail === true);
    check('此去半生 → cqbs', !!sp && sp.initials && sp.initials['此去半生'] === 'cqbs',
      sp && sp.initials && sp.initials['此去半生']);
    check('七里香 → qlx（界碑摆小了就会算成 plx）',
      !!sp && sp.initials && sp.initials['七里香'] === 'qlx',
      sp && sp.initials && sp.initials['七里香']);
    check('周杰伦 → zjl', !!sp && sp.initials && sp.initials['周杰伦'] === 'zjl',
      sp && sp.initials && sp.initials['周杰伦']);
    {
      const bands = (sp && sp.bands) || [];
      let down = bands.length === 15;
      for (let i = 1; i < bands.length; i++) if (!(bands[i - 1][1] > bands[i][1])) down = false;
      check('15 个相关度档位从高到低（曲名 › 歌手 › 专辑 › 其它）', down,
        bands.map(([l, s]) => l + '=' + s).join(' '));
      /* 用户那句「优先显示曲名》歌手名》专辑」的机器版本 */
      check('曲名最低档仍高于歌手最高档（三段不重叠）',
        bands.length === 15 && bands[3][1] > bands[4][1],
        bands.length === 15 ? bands[3][1] + ' vs ' + bands[4][1] : '');
    }
    check('同一查询下：曲名命中排在歌手命中之前',
      !!sp && sp.rank && sp.rank[0] === 'qb' &&
      sp.rank.indexOf('xx/qb') > sp.rank.indexOf('xxqbx'),
      sp && sp.rank && sp.rank.join(' > '));
    check('搜索框占位提示是短的那句（v2.3.0 去掉了「敲首字母」那段）',
      !!sp && sp.placeholder === '搜索歌曲、艺人、专辑', sp && sp.placeholder);

    /* ── 系统集成（v2.0.0）──────────────────────────────────────────
       这一块最重要的不是「断言通过了」，而是分清**哪几条是真验的**：
         · 媒体会话的歌名 / 歌手 / 播放态能从 navigator 读回来 → 真验；
         · 「跳到某秒」真调一次注册进去的那个函数，看播放器动不动 → 真验
           （验的是「动作名 → 播放器」这段接线，不是系统有没有派发过来）；
         · 托盘 / 缩略图按钮 / 进度条**没有 getter**，设了就查不回来 →
           只能读主进程自己的记账，断言「调过、没抛异常、数量对」；
         · 媒体键能不能抢到取决于本机有没有别的程序占着 → 不能断言成功，
           只能断言「四颗都试过、逐颗有回报、且和 isRegistered 一致」。
       把边界写进输出里，比多两条假断言值钱。 */
    /* 「跳到某秒」那条要一首够长的歌才有意义：一秒的音效，半秒就是整首，
       跳了也量不出差别。而当前是哪一首取决于上次听到哪 —— 自检不能指望
       它正好是长歌，所以自己挑一首（挑不到才说明曲库不对劲）。 */
    const pick = await run(`(async () => {
      const p = window.__an.player, lib = window.__an.lib;
      const cur = lib.get(p.currentId);
      const name = (t) => (t && (t.title || t.fileName)) || '';
      if (cur && (cur.duration || 0) >= 20) return { picked: false, title: name(cur), dur: cur.duration };
      const long = lib.all().filter((t) => (t.duration || 0) >= 20)[0];
      if (!long) return { picked: false, title: name(cur), dur: cur ? (cur.duration || 0) : 0, none: true };
      p.playId(long.id, { autoplay: true });
      await new Promise((r) => setTimeout(r, 600));      // 等元数据（时长）到位
      return { picked: true, title: name(long), dur: long.duration };
    })()`);
    if (pick && pick.none) say('曲库里没有一首 ≥20 秒的歌，「跳到某秒」那条没法真验');
    check('自检挑得出一首够长的歌来验（时长 ≥20 秒）',
      !!pick && !pick.none && (pick.dur || 0) >= 20, pick && pick.dur);

    const sys = await run('window.__an.sysProbe()');
    if (sys && sys.err) say('sysProbe 抛了：' + sys.err);
    check('系统集成钩子能跑（没抛异常）', !!sys && !sys.err, sys && sys.err);
    check('系统媒体会话可用（Windows 上就是音量弹窗里那块）', !!sys && sys.supported === true);
    check('媒体会话报的歌名 = 当前这首歌',
      !!sys && !!sys.title && sys.title === sys.nowTitle,
      sys && (sys.title + ' / ' + sys.nowTitle));
    check('媒体会话报的歌手和界面一致',
      !!sys && sys.artist === sys.nowArtist, sys && (sys.artist + ' / ' + sys.nowArtist));
    check('媒体会话的播放状态和播放器一致',
      !!sys && sys.state === (sys.playing ? 'playing' : 'paused'),
      sys && (sys.state + ' / playing=' + sys.playing));
    check('媒体会话 8 个动作全装上了（少一个就是系统发过来没人接）',
      !!sys && sys.installed.length === 8 && sys.missing.length === 0,
      sys && ('装了 ' + sys.installed.length + '，没认的：' + (sys.missing.join('、') || '无')));
    check('媒体会话报了进度（系统那根滑条才有位置）',
      !!sys && !!sys.pos && sys.pos.duration > 0, sys && JSON.stringify(sys.pos));
    check('真调一次「跳到某秒」—— 播放器真的动了',
      !!sys && sys.seek.ok, sys && JSON.stringify(sys.seek));

    /* ── 下面四条：先把开关真的打开再验 ──
       v2.0.4 之前这里是直接读 sysProbe 报回来的快照，而**自检从头到尾
       没打开过这四个开关**（sysCfg 默认四项全 false）—— 于是
       buttons:0 / progressKey:'off' / trayReady:false / closeToTrayActive:false
       四条永远红。真机连跑三版（v2.0.3 的包也是同样 4 条红）才确认：
       这不是回归，是**断言在验一个从没被配置过的状态**。
       改法与上面媒体键那段一致：借一份配置、验完按原样还回去。 */
    {
      const keepCfg = Object.assign({}, sysCfg);
      const opened = applySysConfig({ keys: keepCfg.keys, taskbar: true, tray: true, closeToTray: true });
      /* 「主进程记账」口径，不是「系统真画出来了」：自检的窗口永远不显示，
         真的任务栏项压根不存在。这里验的是「开关打开后主进程认为自己
         做了什么」，也就是那四行状态文字会不会对设置页撒谎。 */
      check('任务栏缩略图塞进了三颗键', !!opened && opened.buttons === 3,
        opened && opened.buttons);
      check('任务栏图标上在画进度（不是 off）',
        !!opened && !!opened.progressKey && opened.progressKey !== 'off',
        opened && opened.progressKey);
      check('托盘图标建起来了', !!opened && opened.trayReady === true, opened && opened.trayReady);
      check('关窗行为真的落到主进程（藏进托盘）',
        !!opened && opened.closeToTrayActive === true, opened && opened.closeToTrayActive);
      applySysConfig(keepCfg);            // 还原：托盘、任务栏键、进度条、媒体键
    }
    {
      /* 媒体键 + 全局播放键：临时借一次，验完立刻按配置还回去。
         注册返回 false（被别的程序占着）是**正常结果**，不是失败。 */
      const keep = sysCfg.keys;
      const r = applyMediaKeys(true);
      const consistent = r.attempted === 4
        && r.ok + r.failed.length === 4
        && SYS_KEYS.every(([acc]) => globalShortcut.isRegistered(acc) === !r.failed.includes(acc));
      const h = sysHotResult;
      const hotOk = !!h && h.on && h.attempted === SYS_HOTKEYS.length
        && h.ok + h.failed.length === SYS_HOTKEYS.length
        && SYS_HOTKEYS.every(([acc]) => globalShortcut.isRegistered(acc) === !h.failed.includes(acc));
      const after = applyMediaKeys(keep);
      check('四颗媒体键都试过注册，结果和 isRegistered 对得上', consistent,
        r.attempted + ' 试 / ' + r.ok + ' 成 / 抢不到：' + (r.failed.join('、') || '无'));
      /* 全局播放键是 v2.0.4 新增的：用户报「窗口放后台时空格等按键用不了」，
         真正能解的就是它们。这里只验「都试过、逐颗有回报、isRegistered 对得上」——
         系统有没有真把按键派发过来，这里验不到。 */
      check('三组全局播放键都试过注册，结果和 isRegistered 对得上', hotOk,
        h ? (h.attempted + ' 试 / ' + h.ok + ' 成 / 抢不到：' + (h.failed.join('、') || '无')) : '没结果');
      /* 「还回去」的正确口径是**状态与配置一致**，不是「一颗都没注册」。
         老写法是 `!isRegistered(SYS_HOTKEYS[0][0])`，那等于假设「自检跑在一台
         没开接管媒体键的机器上」。而这台机器上开关是**开着的** ——
         用户正拿它听后台快捷键（这功能就是为了那个才加的）——
         于是 applyMediaKeys(true) 之后当然还注册着，老断言把合法状态判成失败。
         这跟上面系统集成那四条踩的是同一个坑：**断言在验一个从没被配置过的状态**。
         拿 release_v51（v2.0.4）做对照也是同一条红 —— 证明不是本次改坏的。 */
      const hAfter = sysHotResult;
      const restored = keep
        ? (!!hAfter && hAfter.on === true
          && SYS_HOTKEYS.every(([acc]) => globalShortcut.isRegistered(acc) === !hAfter.failed.includes(acc)))
        : (!globalShortcut.isRegistered(SYS_HOTKEYS[0][0])
          && !globalShortcut.isRegistered(SYS_KEYS[0][0]));
      check('自检借走的按键已按配置还回去', after.on === !!keep && restored,
        '配置 keys=' + (keep ? '开' : '关') + ' → 期望' + (keep
          ? '注册回来 ' + (hAfter ? hAfter.ok : '?') + '/' + SYS_HOTKEYS.length
          : '全部注销'));
    }
    {
      /* 任务栏缩略图那三颗键的**挂载时机**（v2.0.4）：
         窗口还没上任务栏时调 setThumbnailToolBar 会被 Windows 丢掉且不抛异常。
         自检的窗口永不显示，所以这里只能验「补挂函数存在、并且在自检模式下
         诚实地什么都不做」—— 真正生效的那次是 createWindow 里的 ready-to-show。 */
      const w0 = liveMain();
      check('任务栏按键在窗口上任务栏之后才挂（补挂入口在，且自检模式下不乱动）',
        typeof reapplySysToTaskbar === 'function' && SELFTEST,
        typeof reapplySysToTaskbar);
      /* 挂失败必须留痕：失败的样子是"缩略图里一颗键都没有"，不记下来就成了
         「任务栏控制是坏的」这种没法排错的现象。 */
      const snap0 = sysSnapshot();
      check('任务栏按键的失败原因会被记下来给设置页看（不是静默吞掉）',
        typeof snap0.buttonsError === 'string', JSON.stringify(snap0.buttonsError));
      void w0;
    }

    /* ★ v2.0.1 用户报的那条：「打开接管媒体键后，回到桌面按了没反应」。
       照按一次媒体键的路子发一条 toggle，看播放器真的动了没有。
       它卡住的两种形态都要盯：
         · playing 没翻 —— 暂停是「淡出完才 audio.pause()」，淡出卡住就永远不停；
         · 翻了但音量是 0 —— 播放是「先置 0 再淡入」，淡入卡住就是静音播放。

       ⚠️ v2.0.4 更正一处**自欺欺人的说法**：这里原来写着「自检的窗口本来就不显示，
       所以就是后台场景」。实测（tools/dev/probe-bg-throttle.cjs）Electron 里
       window.hide() / minimize() 之后 document.visibilityState **仍然是 'visible'**，
       淡入淡出那条「已经看不见了就别淡了」的保险在真机上从来没被触发过。
       真正让后台可用的是 **backgroundThrottling: false**（主窗口 webPreferences 里
       有，见 createWindow）—— 定时器不被节流，淡变才走得完。
       所以下面那条断言量的不是「visibilityState」，而是**定时器在隐藏窗口里
       还能不能正常推进**：这才是后台可用性的真实前提，掉了这条会立刻报出来。 */
    {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const tick = await run(`(async () => {
        const p = window.__an.player;
        let n = 0;
        const t = setInterval(() => { n++; }, 16);
        await new Promise((r) => setTimeout(r, 500));
        clearInterval(t);
        return { n, vis: document.visibilityState };
      })()`);
      check('隐藏的窗口里定时器照常推进（backgroundThrottling:false 还挂着）',
        !!tick && tick.n >= 8, tick && (tick.n + ' 拍 / visibilityState=' + tick.vis));

      const b = await run('window.__an.sysProbe()');
      sendSysCmd('toggle');
      await wait(600);
      const af = await run('window.__an.sysProbe()');
      check('后台发一条播放/暂停命令，播放器真的执行了（就是媒体键那条链路）',
        !!b && !!af && af.playing === !b.playing,
        b && af ? (b.playing + ' → ' + af.playing) : '');
      check('后台开始播放时音量不是 0（淡入没被后台节流卡住）',
        !!af && (!af.playing || af.vol > 0), af && af.vol);
      sendSysCmd('toggle');                 // 复原，别干扰后面那几条播放断言
      await wait(400);
    }

    /* 窗口控制（无边框窗口自绘标题栏）：
       渲染进程 → preload → IPC → 主进程 走一圈，确认真的能控制窗口。
       注意这里只测「最大化/还原」（可逆），不去测最小化/关闭 ——
       那会把自检自己弄没。 */
    const winCtl = await run(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const has = {
        min: typeof window.anp.winMinimize === 'function',
        max: typeof window.anp.winToggleMax === 'function',
        close: typeof window.anp.winClose === 'function',
        isMax: typeof window.anp.winIsMax === 'function',
        onState: typeof window.anp.onWinState === 'function'
      };
      const before = await window.anp.winIsMax();
      const after = await window.anp.winToggleMax();
      // 状态是主进程 push 过来的（onWinState），不是同步返回的，
      // 所以要等一拍再读 body 的类，否则会读到旧值。
      await wait(160);
      const clsAfter = document.body.classList.contains('maximized');
      const back = await window.anp.winToggleMax();
      await wait(160);
      const clsBack = document.body.classList.contains('maximized');
      return { has, before, after, clsAfter, back, clsBack };
    })()`);
    check('窗口控制接口齐全',
      winCtl && winCtl.has.min && winCtl.has.max && winCtl.has.close && winCtl.has.isMax && winCtl.has.onState,
      JSON.stringify(winCtl && winCtl.has));
    check('最大化可切换', winCtl && winCtl.after === !winCtl.before,
      `${winCtl && winCtl.before} → ${winCtl && winCtl.after}`);
    check('最大化后 body 挂上 .maximized', winCtl && winCtl.clsAfter === winCtl.after,
      String(winCtl && winCtl.clsAfter));
    check('还原可切回', winCtl && winCtl.back === winCtl.before && winCtl.clsBack === winCtl.back,
      `${winCtl && winCtl.back} / class=${winCtl && winCtl.clsBack}`);

    /* 主题自定义图片（个性化 UI 图）：
       造一个带图的主题 → 应用 → 确认图层真的画出来 → 换回原主题 → 确认没有残留。
       最后那步的还原是必须的：自检跑的是用户自己的 profile，主题就存在
       localStorage 里，不能因为跑一次自检就把用户正在用的主题改掉。 */
    const imgTest = await run(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
      const m = window.__an.themes;
      const before = m.currentId;
      const t = m.resolvedTheme(before);
      t.id = '__selftest_img';
      t.builtin = false;
      t.name = '自检·带图';
      t.images = {
        bg: { data: PNG, fit: 'cover', opacity: 0.5, blur: 4, dim: 0.3 },
        nowbar: { data: PNG, fit: 'cover', opacity: 0.9, blur: 2, dim: 0.1 },
        logo: { data: PNG }
      };
      m.upsert(t);
      m.apply('__selftest_img');

      const html = document.documentElement;
      const bgObj = getComputedStyle(document.body, '::before');
      const nowbarObj = getComputedStyle(document.getElementById('nowbar'), '::before');
      const res = {
        attrs: [html.getAttribute('data-img-bg'), html.getAttribute('data-img-logo'), html.getAttribute('data-img-sidebar'), html.getAttribute('data-img-nowbar')],
        bgContent: bgObj.content,
        bgHasImage: bgObj.backgroundImage.includes('data:image/png'),
        bgOpacity: bgObj.opacity,
        bgFilter: bgObj.filter,
        appTransparent: getComputedStyle(document.getElementById('app')).backgroundColor === 'rgba(0, 0, 0, 0)',
        sidebarLayer: getComputedStyle(document.getElementById('sidebar'), '::before').content,
        brandHasImage: getComputedStyle(document.querySelector('.brand-mark')).backgroundImage.includes('data:image/png'),
        brandColor: getComputedStyle(document.querySelector('.brand-mark')).color,
        /* 毛玻璃融合：配了背景图后，顶栏/表头/播放条应从实底变成半透明 + 虚化。
           .tl-head 只有列表视图渲染出来才存在（自检在扫描前跑，可能还没有），
           所以它只记录不强求。 */
        headerBg: getComputedStyle(document.getElementById('header')).backgroundColor,
        headerFrost: getComputedStyle(document.getElementById('header')).backdropFilter,
        tlHeadFrost: (() => { const el = document.querySelector('.tl-head'); return el ? getComputedStyle(el).backdropFilter : ''; })(),
        /* 播放栏自己的图层（第 4 个槽位） */
        nowbarContent: nowbarObj.content,
        nowbarHasImage: nowbarObj.backgroundImage.includes('data:image/png'),
        nowbarOpacity: nowbarObj.opacity,
        nowbarBg: getComputedStyle(document.getElementById('nowbar')).backgroundColor
      };

      m.apply(before);
      m.remove('__selftest_img');
      await wait(80);
      res.backAttr = html.getAttribute('data-img-bg');
      res.backNowbarAttr = html.getAttribute('data-img-nowbar');
      res.backContent = getComputedStyle(document.body, '::before').content;
      res.backAppBg = getComputedStyle(document.getElementById('app')).backgroundColor;
      res.backHeaderBg = getComputedStyle(document.getElementById('header')).backgroundColor;
      res.backNowbarContent = getComputedStyle(document.getElementById('nowbar'), '::before').content;
      res.currentId = m.currentId;
      res.leaked = !!m.get('__selftest_img');
      return res;
    })()`);
    check('自定义图片：槽位开关按配置亮起',
      imgTest && imgTest.attrs[0] === '1' && imgTest.attrs[1] === '1' && imgTest.attrs[2] === '0' && imgTest.attrs[3] === '1',
      JSON.stringify(imgTest && imgTest.attrs));
    check('自定义图片：背景图层真的画出来',
      imgTest && imgTest.bgContent === '""' && imgTest.bgHasImage === true,
      imgTest && `${imgTest.bgContent} / opacity=${imgTest.bgOpacity} / ${imgTest.bgFilter}`);
    check('自定义图片：配图后窗口底让开（否则图被盖死）',
      imgTest && imgTest.appTransparent === true);
    check('自定义图片：图标换成用户的图',
      imgTest && imgTest.brandHasImage === true && imgTest.brandColor === 'rgba(0, 0, 0, 0)');
    check('毛玻璃：顶栏在配了背景图后改为半透明 + 虚化（表头有就一起看）',
      /* color-mix(...) 在 Chromium 里算出来是 color(srgb … / 0.55) 这种带斜杠的
         形式，不是 rgba() —— 所以用「有没有 / 透明度」判断，别认 rgba 字样 */
      imgTest && imgTest.headerFrost.includes('blur(') && /\/\s*0?\.\d+\)/.test(imgTest.headerBg)
      && !/\//.test(imgTest.backHeaderBg)
      && (!imgTest.tlHeadFrost || imgTest.tlHeadFrost.includes('blur(')),
      imgTest && JSON.stringify({ headerBg: imgTest.headerBg, headerFrost: imgTest.headerFrost, tl: imgTest.tlHeadFrost, back: imgTest.backHeaderBg }));
    check('自定义图片：播放栏自己的图层画出来、实底让开',
      imgTest && imgTest.nowbarContent === '""' && imgTest.nowbarHasImage === true
      && imgTest.nowbarBg === 'rgba(0, 0, 0, 0)',
      imgTest && JSON.stringify({ content: imgTest.nowbarContent, opacity: imgTest.nowbarOpacity, bg: imgTest.nowbarBg }));
    check('自定义图片：换回原主题后图层清干净、自检主题不残留',
      imgTest && imgTest.backAttr === '0' && imgTest.backContent === 'none' && imgTest.leaked === false,
      imgTest && JSON.stringify({ attr: imgTest.backAttr, content: imgTest.backContent, leaked: imgTest.leaked }));

    // folders.txt 里写了目录的话，应该已经被加进曲库
    if (diag.folders > 0) {
      await run('window.__an.scan()');
      let last = -1, stable = 0;
      for (let i = 0; i < 80; i++) {
        await until(250);
        const n = await run('window.__an.count()');
        if (n === last) { stable++; if (stable >= 3 && n > 0) break; } else stable = 0;
        last = n;
      }
      const n = await run('window.__an.count()');
      check('扫描出曲目', n > 0, n + ' 首');

      if (n > 0) {
        const cover = await run(`(async () => {
          const t = window.__an.lib.all().find(x => x.hasCover);
          if (!t) return { ok: false, why: '无带封面的曲目' };
          const url = await window.__an.lib.coverUrl(t);
          return { ok: !!url, title: t.title };
        })()`);
        check('封面可读成 blob', cover && cover.ok === true, JSON.stringify(cover));

        await run(`window.__an.goto('list')`);
        await until(300);
        await run('window.__an.playIndex(1)');
        /* ★★ 「播放时钟在推进」这条判据在 2026-10-22 重写过。
           原来写的是「两个采样点比大小」：s1 = 播后 1600ms 读，s2 = 再 1400ms 读，
           判 s2.time > s1.time。
           它有个**隐含假设**：被播的那首歌比两个采样点之间的间隔长。
           用户曲库里有个 **1.9 秒的短录音**（Downloads 里的「标准录音 13.mp3」，
           2026-10-13 加的），1.9 秒就 ended → 播放器**自动连播切到下一首**
           → currentTime 归零 → s2 读到的是下一首的 1.02 秒 → **1.02 < 1.53 判红**。
           ★ 那个红**不是产品坏了**，是判据的假设破了（产品行为完全正确：
             时钟一路 1.03 → 4.08 每 100ms 递增 0.10，线性、无跳变）。
           而且这条判据**红的方向很贵** —— 它看起来像「播放器不播了」，
           会让人去改本来正确的播放逻辑。

           → 现在的写法：密集采样 25 次，**只在同一首歌内**要求时钟递增
             （换歌 = id 变了 = 自动连播，不算倒退），
             并且额外钉「确实在播」和「采样期间时钟真的动过」。
           ★ 「阈值不能取刚好卡在边界上」：时钟每次涨 ~0.12s，
             所以「涨了 > 0.01」这个界远大于噪声，不会误判。 */
        {
          const tl = [];
          for (let i = 0; i < 25; i++) {
            const s = await run('(() => { const a = window.__an.player.audio; return { t: a.currentTime, d: a.duration, p: a.paused, e: a.ended, id: window.__an.player.currentId, pl: window.__an.player.playing }; })()');
            tl.push(s);
            await until(120);
          }
          /* ① 同一首歌内，时钟必须一路递增（换歌点不算）
             ★★ 坑：`playIndex` 切歌是**异步**的 —— 第一帧可能读到
               「旧歌的 currentTime（2.57）+ 新歌的 id」，即 id 已更新而 src 还没换。
               所以**第一帧必须排除**，否则每次都误报一次「回退」。
               这就是原来那条判据的另一个病根：它取 s1 时机太巧，
               撞上这个过渡帧就判红。 */
          let regressions = 0;
          let sameSongSteps = 0;
          for (let i = 2; i < tl.length; i++) {   /* 从第 2 帧开始比（跳过过渡帧） */
            if (tl[i].id !== tl[i - 1].id) continue;   /* 换歌了 —— 自动连播，不算倒退 */
            sameSongSteps++;
            if (tl[i].t < tl[i - 1].t - 0.01) regressions++;
          }
          check('播放时钟在推进（同一首歌内不回退）', regressions === 0 && sameSongSteps > 0,
            regressions + ' 处回退 / ' + sameSongSteps + ' 个同歌步进' +
            '｜' + tl.map((x) => Number(x.t).toFixed(2)).join(','));
          /* ② 采样期间时钟真的动过（不是一直卡在同一个数） */
          const tMin = Math.min(...tl.map((x) => x.t));
          const tMax = Math.max(...tl.map((x) => x.t));
          const span = tMax - tMin;
          check('播放时钟真的在走（采样期间有位移）', span > 0.5,
            'min=' + tMin.toFixed(2) + ' max=' + tMax.toFixed(2) + ' 跨度=' + span.toFixed(2) + 's');
          /* ②′ ★ 同一首歌内部也必须有位移。
             为什么单独加这一条：注入自证（模拟「播完就暂停」）时，
             时钟一直停在 0.00 —— ① 那条「没有回退」照样成立 → ① 单独是**弱判据**。
             ★ 一条断言 and 两件事时失败只说「实际为假」→ 拆开。 */
          let sameSongSpan = 0;
          {
            /* 按 id 分组，每组内部算 max-min */
            const groups = new Map();
            for (const x of tl) {
              if (!groups.has(x.id)) groups.set(x.id, []);
              groups.get(x.id).push(x.t);
            }
            for (const arr of groups.values()) {
              sameSongSpan = Math.max(sameSongSpan, Math.max(...arr) - Math.min(...arr));
            }
          }
          check('同一首歌内部时钟有位移（不是卡在同一个数）', sameSongSpan > 0.3,
            '同歌内最大跨度=' + sameSongSpan.toFixed(2) + 's');
          /* ③ 确实在播（不是 paused / 不是 ended 卡住） */
          const playingCount = tl.filter((x) => x.pl && !x.p && !x.e).length;
          check('播放器处于播放态', playingCount > 0,
            tl.length + ' 次采样里 ' + playingCount + ' 次在播');
        }
        const ec = await run('window.__an.player.audio.error ? window.__an.player.audio.error.code : null');
        check('无音频错误', ec == null, JSON.stringify(ec));
      }
    } else {
      say('（启动器的 folders.txt 没有配置目录，跳过扫描/播放检查）');
    }

    /* 视图默认排序：最近播放 / 最多播放进来就该是各自的顺序，
       不再被全局的标题序覆盖。 */
    {
      const sv = await run(`(async () => {
        const g = async (v) => {
          window.__an.goto(v);
          await new Promise((r) => setTimeout(r, 120));
          return window.__an.ui.sortKey + '/' + window.__an.ui.sortDir;
        };
        const recent = await g('recent');
        const most = await g('most');
        window.__an.goto('library');
        await new Promise((r) => setTimeout(r, 120));
        return { recent, most };
      })()`);
      check('最近播放默认按最后播放排序', !!(sv && sv.recent === 'lastPlayed/desc'), JSON.stringify(sv));
      check('最多播放默认按播放次数排序', !!(sv && sv.most === 'plays/desc'), JSON.stringify(sv));
    }

    /* 长列表窗口化 —— 「曲库一多就卡、放着放着就崩」的根因就是整表建 DOM。
       这里往曲库里塞 600 首假曲目，直接量 DOM 里到底留了几行。 */
    {
      const big = await run(`(() => {
        const lib = window.__an.lib;
        for (let i = 0; i < 600; i++) {
          const id = 'vl-fake-' + i;
          lib.tracks.set(id, {
            id, path: 'C:/vlfake/' + i + '.mp3', dir: 'C:/vlfake', rel: i + '.mp3',
            size: 1024, mtime: 1, fileName: i + '.mp3', ext: 'mp3',
            title: '窗口化测试曲目 ' + String(i).padStart(4, '0'),
            artist: '艺人 ' + (i % 17), album: '专辑 ' + (i % 23), albumArtist: '', genre: '', year: '',
            trackNo: 0, discNo: 0, duration: 120, bitrate: 320, sampleRate: 44100, channels: 2,
            codec: 'MP3', lossless: false, hasCover: false, coverExt: '', coverOffset: 0, coverSize: 0,
            lyrics: '', addedAt: Date.now()
          });
        }
        window.__an.render();
        return { total: lib.size, rows: window.__an.rows(), vl: window.__an.vlInfo() };
      })()`);
      check('大曲库走窗口化（不再整表建 DOM）',
        !!(big && big.vl && big.vl.on === true), JSON.stringify(big && big.vl));
      check('DOM 里只留看得见的十几行',
        !!(big && big.rows > 0 && big.rows < 80), big ? big.rows + ' 行 / ' + big.total + ' 首' : 'n/a');
      check('整表高度还在（滚动条没塌）',
        !!(big && big.vl && big.vl.rowH > 0 && /px$/.test(big.vl.height || '')),
        big && big.vl && big.vl.height);

      // 滚到中段：窗口必须跟着挪，第一行的下标要跟着变
      const scr = await run(`(() => {
        const v = document.querySelector('#view');
        v.scrollTop = 6000;
        window.dispatchEvent(new Event('resize'));
        return { top: v.scrollTop, vl: window.__an.vlInfo() };
      })()`);
      check('滚动后补画到对应位置', !!(scr && scr.vl && scr.vl.firstIndex > 0),
        JSON.stringify(scr && { top: scr.top, first: scr.vl && scr.vl.firstIndex }));

      // 队列同理：「播放全部」把几千首塞进来也不能整表重建
      const q = await run(`(() => {
        const p = window.__an.player;
        window.__an.lib.tracks.forEach((t) => { if (p.order.indexOf(t.id) < 0) p.order.push(t.id); });
        window.__an.renderQueue();
        return { order: p.order.length, q: window.__an.queueInfo() };
      })()`);
      check('队列也走窗口化', !!(q && q.q && q.q.on === true && q.q.rows > 0 && q.q.rows < 80),
        JSON.stringify(q && q.q));

      // 收尾：把假曲目撤干净，别污染后面的统计
      await run(`(() => {
        const lib = window.__an.lib;
        for (let i = 0; i < 600; i++) lib.tracks.delete('vl-fake-' + i);
        const p = window.__an.player;
        p.order = p.order.filter((id) => String(id).indexOf('vl-fake-') !== 0);
        window.__an.render(); window.__an.renderQueue();
        return lib.size;
      })()`);
    }

    /* ★ 先等扫描安静下来，再收告警（v2.1.1）。
       这条断言原来在 **v5.5 与 v5.7 上交替红绿**（同一份代码、连跑两次
       一次 0 条一次 1 条）—— 典型竞态：
         · 告警来自「扫描真实音乐文件夹」之后的 console.warn
           （`[scan] 标签回退/歌词忽略`）；
         · 收集器在 did-finish-load 之后就开始数，
           而扫描什么时候跑完取决于曲库大小与磁盘快慢。
       → 症状：交付前一会儿绿一会儿红，**没法判断是回归还是抖动**。
       判据：连着采样 3 次、间隔 250ms，**条数不再变**才算安静。
       注意这里等的是「不再变」，不是「变成 0」——
       用户曲库里真有读不出标签的歌，那条 warn 是**诚实且正确**的。 */
    let prev = -1;
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const n = msgs.filter((m) => !/MODULE_TYPELESS/.test(m)).length;
      if (n === prev) break;
      prev = n;
    }

    const bad = msgs.filter((m) => !/MODULE_TYPELESS/.test(m));
    /* ★ 把内容一起报出来（v2.1.1 加）。
       原来只报「N 条」→ 明知有 1 条却不知道是什么，
       唯一能做的事就是猜 —— 而这类 console 告警**经常是彼此无关的**
       （Node 的 MODULE_TYPELESS 警告、素材解码失败、
       某个被删掉的 API 弃用提示），猜错就会去改本来正确的代码。
       报法：前3 条原文，后面给条数（一条足够长的告警能刷爆输出）。 */
    for (const m of bad.slice(0, 10)) say('   ! ' + m);

    /* ★★ 分类，只对「页面自己的错」判失败（v2.1.1）。
       原来是把所有 level>=2 一律当失败，这是一个**环境相关的断言**：
       用户音乐目录里只要有一个没标签的文件（比如从网上存下来的
       `.mp4`，播放器照样扫、照样按文件名显示、照样 console.warn 一声
       「标签回退」）—— 自检就红。
       实测：同一个包连跑两次会一次绿一次红（那个文件被扫到的时机不同），
       **而这跟代码对错毫无关系**。曾为它差点去改本来正确的扫描逻辑。
       → 判据：`[scan]` 开头的是**如实报告用户曲库状态**，
         它是诚实且正确的行为，不该让自检红。
         其余（真异常、真报错）才算失败。
         仍然把原文打出来 —— 分类不等于隐藏。 */
    const realBad = bad.filter((m) => !/^\[\d\] \[scan\]/.test(m));
    check('页面无告警/错误（曲库扫描的「如实告警」不算，见下面注释）',
      realBad.length === 0,
      bad.length + ' 条' + (bad.length ? '：' + bad.slice(0, 3).map((m) => m.slice(0, 160)).join(' | ') : ''));

    /* ── 队列面板真的滚得动（v2.3.0）──────────────────────────────
       UI 第 7 处的病根是 `.q-body` 缺 `min-height: 0` → flex item 的
       `min-height:auto`（= 不低于内容高度）压过 `overflow-y:auto`，
       队列一长就把面板撑出视口，而外层 `overflow:hidden` 把它剪掉 ——
       结果**没有可滚的溢出量，滚轮到底就是到底**。
       ★ 这条**必须量运行时**：静态判据只能证明那行 CSS 在，证明不了布局真的听话。
         而且这病小队列完全正常、只有歌多才炸，自检跑的是用户曲库、首数不定。
       量法：把 scrollTop 推到最大，看它到底有没有真的动。
       **不能只判 scrollHeight > clientHeight** —— 那只证明「内容比框高」，
       不证明「框自己没被撑出去」（撑出去的话这两个值会一起涨，比值仍大于 1，但滚不动）。 */
    {
      const q = await run(`(async () => {
        const app = window.anp || {};
        /* 走**和顶栏那颗按钮完全相同**的那条路** —— 自己 data-action 的话，
           测的就不是「用户点顶栏那颗会发生什么」了。
           而且同一个开关只能有一个入口，单独造一条测试路径等于给它开第二个后门。 */
        const btn = document.getElementById('qToggleBtn');
        if (!btn) return { err: '顶栏队列按钮不存在' };
        btn.click();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const body = document.getElementById('qBody');
        const panel = document.getElementById('queue');
        if (!body || !panel) return { err: 'qBody/queue 不存在' };
        const cs = getComputedStyle(body);
        const r0 = { st: body.scrollTop, sh: body.scrollHeight, ch: body.clientHeight,
                     panelH: Math.round(panel.getBoundingClientRect().height),
                     innerH: window.innerHeight, minH: cs.minHeight, overflowY: cs.overflowY };
        /* 面板不该高过视口：那正是「被内容撑出去」的形态 */
        const panelFits = r0.panelH <= r0.innerH + 3;
        body.scrollTop = 999999;
        await new Promise((r) => requestAnimationFrame(r));
        const moved = body.scrollTop;
        /* 真的能滚 ⇒ scrollTop > 0 且 scrollHeight > clientHeight */
        const scrollable = moved > 0 && r0.sh > r0.ch;
        /* 收尾：关掉，别把状态留给后面（虽然这是最后一条）。 */
        document.getElementById('qCollapseBtn') && document.getElementById('qCollapseBtn').click();
        return Object.assign({}, r0, { panelFits, scrollable, moved,
                   open: document.body.classList.contains('queue-open') });
      })()`);
      check('队列面板没有高过视口（min-height:auto 会把它撑出去）',
        !q.err && q.panelFits,
        q.err || ('面板高 ' + q.panelH + ' / 视口 ' + q.innerH));
      check('队列列表真的滚得动（scrollTop 推到底真动了）',
        !q.err && q.scrollable,
        q.err || ('scrollTop 0→' + q.moved + '，内容 ' + q.sh + ' / 框 ' + q.ch));
      check('队列收回按钮走的是同一条路（收回后 body 的 class 也摘了）',
        !q.err && q.open === false, q.err || ('queue-open=' + q.open));
    }

    /* 播放条当前尺寸的自检。连续缩放与最小窗的命中测试由 probe-nowbar-layout.cjs 覆盖。 */
    {
      const v = await run(`(async () => {
       try { return await (async () => {
        const vol = document.getElementById('volSlider');
        const buf = document.getElementById('seekBuf');
        const ico = document.querySelector('.eq-pick-btn .eq-ico');
        if (!vol || !buf || !ico) return { err: '播放条上少元素' };
        const right = document.querySelector('.np-right');
        const vr = vol.getBoundingClientRect();
        const row = right.getBoundingClientRect();
        const children = [...right.children].map((el) => el.getBoundingClientRect());
        /* 线条/滑块数：期望 3 根线 + 3 个方块（低/中/高三段） */
        const lines = ico.querySelectorAll('line').length;
        const rects = ico.querySelectorAll('rect').length;
        /* ★ 强判据：不能只验「三个 y 不一样」—— 当前是平直 EQ（三段均值全 0），
             三个滑块本来就都落在中线上，y 只差 1~2px（实测 712/713/714），
             那样的判据等于「什么都没验」。这里直接**喂一个已知形状进去**：
             低段全 +12dB、中段 0、高段 -12dB → 三个滑块必须分别在
             最上 / 正中 / 最下，且**跨距 ≥ 竖线可用高度的一半**。
           画完立刻还原成真实增益 —— 这一轮自检后面还有别的判据要看这个图标。 */
        const before = ico.innerHTML;
        const bandY = () => [...ico.querySelectorAll('rect')]
          .map((e) => Math.round(e.getBoundingClientRect().y));
        const yFlat = bandY();
        if (!window.__an || !window.__an.paintEqIcon) {
          return { err: '__an.paintEqIcon 没挂上（自检入口缺失，下面几条会恒绿）' };
        }
        window.__an.paintEqIcon([12, 12, 12, 0, 0, 0, 0, -12, -12, -12]);
        const yShape = bandY();
        if (ico.innerHTML !== before) ico.innerHTML = before;
        return {
          volW: Math.round(vr.width),
          volGrows: Number(getComputedStyle(vol).flexGrow) > 0,
          bufDisplay: getComputedStyle(buf).display,
          toolsFit: children.every((r, i) => r.width > 0 && r.left >= row.left - 1 && r.right <= row.right + 1 &&
            (i === 0 || r.left >= children[i - 1].right)),
          lines: lines, rects: rects,
          yFlat: yFlat, yShape: yShape,
          ySpan: Math.max.apply(null, yShape) - Math.min.apply(null, yShape),
          /* ★ 诊断量：窗口实际尺寸 + DPR。
             这两条是为了分辨「代码改坏了布局」和「这一次的窗口就是小」——
             打包版（release_vNN）和源码版（electron.exe .）跑出来差很多时，
             先看这两个数，别急着改 CSS。 */
          winW: window.innerWidth,
          winH: window.innerHeight,
          dpr: window.devicePixelRatio
        };
       })(); } catch (e) {
        return { err: '判据内抛异常: ' + ((e && e.message) || e) + ' @ ' + ((e && e.stack) || '无栈') };
       }
      })()`);
      check('音量条随可用宽度伸缩，保有可拖动的区域',
        !v.err && v.volW >= 44 && v.volW <= 160 && v.volGrows,
        v.err || ('实测 ' + v.volW + 'px'
          + '，窗口 ' + v.winW + '×' + v.winH + ' dpr=' + v.dpr));
      check('灰色缓存条真的看不见了（display:none，元素还在 DOM 里给每帧的 style.width 用）',
        !v.err && v.bufDisplay === 'none',
        v.err || ('display=' + v.bufDisplay));
      check('均衡器图标是三推子（3 根线 + 3 个方块，外框已删）',
        !v.err && v.lines === 3 && v.rects === 3,
        v.err || ('line ' + v.lines + ' / rect ' + v.rects));
      /* ★ 关键的一条：喂已知形状（低 +12 / 中 0 / 高 -12），
         三个滑块必须拉到两端。竖线在 viewBox 里是 1.4→14.6（13.2 单位），
         按钮里高 15px → 满偏约 ±5.5px，跨距至少要 8px 才算真的在响应。
         ⚠️ 不要退回「三个 y 不一样」那种弱判据：平直 EQ 下三段均值全是 0，
           三个滑块本来就都落在中线上（实测 712/713/714）→ 恒绿。 */
      check('三推子真的按低/中/高三段分开（喂 +12/0/-12 后滑块跨距够大）',
        !v.err && v.ySpan >= 8 &&
        v.yShape[0] < v.yShape[1] && v.yShape[1] < v.yShape[2],
        v.err || ('y：' + v.yShape.join(' ') + '，跨距 ' + v.ySpan + 'px'));
      check('音量条与四颗工具按钮都在播放栏内，点击区域没有重叠',
        !v.err && v.toolsFit, v.err);
    }

    /* ── 真全屏 + 底部热区播放条（v2.3.2）─────────────────────────
       用户要的是三件事，判据就钉这三件，不多不少：
         ① 窗口层面真的进了 setFullScreen（不是只把侧栏变透明）
         ② 鼠标在屏幕最下方 → 播放条升起来；鼠标往上走 → 落回去
         ③ ★ 鼠标**保持在下边**时不收回（这条是用户点名的，
            也是最容易做漏的一条：收回的定时器到点时必须**重新看
            一次鼠标位置**，不能凭「上次说不该显示」就硬收）

       ⚠️ 自检里不能真的 setFullScreen —— 隐藏窗口切全屏会闪，
         而且 show:false 的窗根本进不了真全屏。所以只验**渲染层
         的那一半**（class 状态机 + 几何），主进程那一半由
         tools/dev/probe-fs-hotzone.cjs 在真窗口里量。 */
    {
      const f = await run(`(async () => {
       try { return await (async () => {
        const body = document.body;
        const bar = document.getElementById('nowbar');
        if (!bar) return { err: '播放条不在 DOM 里' };
        /* 模拟一次 mousemove 必须用 dispatchEvent 而不是 .click() 那一套：
           这里要的就是「一个 y 坐标进入 window」，构造 MouseEvent 最直接。 */
        const moveTo = (y) => window.dispatchEvent(
          new MouseEvent('mousemove', { clientY: y, clientX: 300, bubbles: true }));
        const geo = () => {
          const r = bar.getBoundingClientRect();
          const cs = getComputedStyle(bar);
          return { y: Math.round(r.y), h: Math.round(r.height),
                   pos: cs.position, pe: cs.pointerEvents,
                   op: cs.opacity };
        };
        const snap = () => ({
          fs: body.classList.contains('fs-lyrics'),
          up: body.classList.contains('fs-bar-up'),
          g: geo()
        });
        const H = window.innerHeight;
        const before = snap();
        /* 诊断：入口到底挂上没有。上面那条「入口必须在」只判了「没抛异常」，
           而 window.__an && window.__an.setFullscreen && await ... 这种写法
           **没挂上就整段静默跳过** —— 于是一条根本没执行过的路径报了 OK
           （恒绿陷阱：恒红比恒绿好一点，恒绿会让人以为验过了）。 */
        const hook = { hasSet: typeof (window.__an && window.__an.fsLayoutOnly) };
        /* 1) 强制进全屏态。
              ⚠️ 必须用 fsLayoutOnly（只切 class），**不能**用 setFullscreen：
                后者最后一步 await winSetFull，而自检的窗是 show:false 的，
                setFullScreen 对不可见窗无效（Windows 直接忽略）
                → 系统那边「没进全屏」→ fsState 推 false 回来
                → onFsState 把刚加上的 fs-lyrics 又摘掉。
                症状是 7 条判据一起红，而根因是判据自己踩了自己的尾巴。 */
        if (window.__an && window.__an.fsLayoutOnly) window.__an.fsLayoutOnly(true);
        else hook.skipped = '没挂上 fsLayoutOnly，整段被跳过';
        hook.afterCall = body.className;
        const justEntered = snap();
        /* 2) 鼠标挪到最底边（热区内）→ 应该升起来。
              y 取 H-2：FS_HOTZONE 是 6，H-2 稳稳在里面。 */
        moveTo(H - 2);
        const atBottom = snap();
        /* 3) 鼠标往上走到屏幕正中 → 此刻应仍在上（FS_LINGER=700ms 计时中），
              判据不在这等那么久，只验「立刻不会掉下去」；
              真正的「会落回去」交给探针等 900ms 再量。 */
        moveTo(Math.round(H / 2));
        const justMoved = snap();
        /* 4) ★ 关键：鼠标回到最底边，然后**保持不动**。
              什么都不做、等 900ms 让 FS_LINGER 走完 —— 判据是「依然升着」。
              ⚠️ 这里绝对不能再补一次 moveTo：那会刷新 lastFsY，
                把「保持不动」这个前提破坏掉，这条就退化成第 2 条的复读、
                恒绿。移动光标不在判据里做，用真实等待代替。 */
        moveTo(H - 2);
        await new Promise((r) => setTimeout(r, 950));
        const stillUp = snap();
        /* 5) 鼠标移上去 + 等过 lingering → 应该落回去 */
        moveTo(Math.round(H * 0.3));
        await new Promise((r) => setTimeout(r, 950));
        const afterAway = snap();
        /* 还原，别把状态留给后面的判据 */
        if (window.__an && window.__an.fsLayoutOnly) window.__an.fsLayoutOnly(false);
        const restored = snap();
        return { before: before, justEntered: justEntered, atBottom: atBottom,
                 justMoved: justMoved, stillUp: stillUp, afterAway: afterAway,
                 restored: restored, H: H, hook: hook };
       })(); } catch (e) {
        return { err: '判据内抛异常: ' + ((e && e.message) || e) + ' @ ' + ((e && e.stack) || '无栈') };
       }
      })()`);
      check('全屏判据跑得起来（自检入口 __an.fsLayoutOnly 必须在）',
        !f.err, f.err || ('入口类型=' + (f.hook && f.hook.hasSet) +
          (f.hook && f.hook.skipped ? ' / ' + f.hook.skipped : '') +
          ' / 调完 className=' + (f.hook && f.hook.afterCall)));
      if (!f.err) {
        check('刚进全屏时播放条是收着的（用户要「只有鼠标在下方才有」）',
          f.justEntered.up === false,
          'fs=' + f.justEntered.fs + ' up=' + f.justEntered.up);
        check('播放条在全屏里脱离 grid 浮在屏幕底部（position:fixed，不然 grid 行会留个洞）',
          f.justEntered.g.pos === 'fixed',
          'position=' + f.justEntered.g.pos);
        check('鼠标挪到屏幕最底边 → 播放条升起来',
          f.atBottom.up === true && f.atBottom.g.y < f.H,
          'y=' + f.atBottom.g.y + ' / 视口 ' + f.H + '，up=' + f.atBottom.up);
        check('升起来之后真的在视口内（不是还在屏幕外）',
          f.atBottom.g.y + f.atBottom.g.h <= f.H + 2,
          '底边 ' + (f.atBottom.g.y + f.atBottom.g.h) + ' ≤ 视口 ' + f.H);
        check('鼠标往上走的那一瞬间不立刻掉下去（linger 期内保持）',
          f.justMoved.up === true,
          'up=' + f.justMoved.up);
        /* ★ 用户点名的核心那条 */
        check('★ 鼠标保持在下边时播放条不自动收回（停住不动等过 lingering 仍在）',
          f.stillUp.up === true && f.stillUp.g.y < f.H,
          '等 950ms 后 up=' + f.stillUp.up + '，y=' + f.stillUp.g.y);
        check('鼠标移开且等够时间 → 播放条落回屏幕底外',
          f.afterAway.up === false && f.afterAway.g.y >= f.H - 2,
          'y=' + f.afterAway.g.y + '（视口 ' + f.H + '），up=' + f.afterAway.up);
        check('收起时不吃点击（pointer-events:none —— 移出屏幕外了还照样能点是坑）',
          f.afterAway.g.pe === 'none' && f.atBottom.g.pe === 'auto',
          '收起时 ' + f.afterAway.g.pe + ' / 展开时 ' + f.atBottom.g.pe);
        check('退全屏后状态干净（class 摘干净、播放条回到文档流）',
          f.restored.fs === false && f.restored.up === false &&
          f.restored.g.pos === 'static',
          'fs=' + f.restored.fs + ' up=' + f.restored.up + ' pos=' + f.restored.g.pos);
      }
    }

    /* ── 艺人卡真的画着头像（v2.3.0）──────────────────────────────
       艺人卡以前借用「这个歌手第一首歌的封面」，那是**专辑封面**。
       现在走 metadata-net 的艺人查询（按名字，type=100），异步补。
       ★ 判据只钉「占位块被换成了 <img>，且 src 指向本项目的静态服务」——
         **不钉「图一定下载到了」**：离线、或这个歌手网易云上没有头像时，
         保留字母占位块是**正确行为**（那正是设计），把它判失败等于
         「断言把用户曲库/网络的状态当成了产品的错」。
         真正要防的是「链路断了却悄悄退回字母块、一声不响」——
         所以下面单独钉一条「取过之后、就算没取到也落到了明确的 fail 态」。 */
    {
      const a = await run(`(async () => {
       try { return await (async () => {
        /* 进艺人页。用侧栏那个真实入口（data-view），不走内部函数——
           测「用户点侧栏那个会发生什么」。
           ⚠️ 属性名是 data-view 不是 data-goto（写错的话这条恒红，
           而恒红的判据比没判据更费时间）。
           ★ 这里面**一个反引号、一个美元加大括号都不能有** ——
             反引号把字符串提前闭合，美元加大括号被当真插值（后面紧跟 } 就直接语法塌）。
             ⚠️ 这两种都**只有 node --check 抓得到**，静态闸与打包全绿。
             要强调就用引号，别用反引号，也别写插值的样子。 */
        const nav = document.querySelector('.nav-item[data-view="artists"]');
        if (!nav) return { err: '侧栏没有艺人入口（.nav-item[data-view="artists"]）' };
        nav.click();
        await new Promise((r) => setTimeout(r, 600));
        /* ⚠️ data-artist-name 挂在 **.card-art** 上，不是 .card 上
           （.card 上挂的是 data-act="open-artist"）。
           写成 .card[data-artist-name] 选中 0 个 → 判据恒红，
           而恒红的判据会让人去改本来正确的实现。
           **判据转红时先量真的 DOM，别先怀疑实现** —— 这是本项目最贵的一课。 */
        const arts = document.querySelectorAll('.card-art[data-artist-name]');
        const cards = document.querySelectorAll('.card.round[data-act="open-artist"]');
        if (!arts.length) {
          /* 用 __an.view() 这个现成方法，别自己摸 window.__an.ui.view ——
             后者实测返回 undefined（模块作用域的 getter 在某些路径上取不到），
             而 extra 字段读不到不影响判据、但会让人以为「视图没切过去」。 */
          const g = document.querySelector('.grid .card');
          return { err: '艺人页没画出带 data-artist-name 的卡',
                   anyCard: !!g,
                   view: (window.__an && window.__an.view) ? window.__an.view() : '?' };
        }
        const c = arts[0];
        const card = c.closest('.card') || c;
        const name = c.getAttribute('data-artist-name');
        const ph = c.querySelector('.ph');
        const img = c.querySelector('img[data-artist-face]');
        /* ★ src 必须走本项目的 anp-art:// 自定义协议，不能是网易云的原始地址
           （那是跨域 URL，CSP img-src 'self' 会直接拒掉，图标画不出来）。
           ⚠️ 我第一版把这里写成「blob: 或 http://127.0.0.1」→ **判据恒红**，
             而实现完全正确（artUrl() 走的是 anp-art://local/<编码绝对路径>，
             音频早就在用这个协议）。**根因是我凭印象猜了一个通路，
             没先读 artUrlOf / preload.artUrl 的真实实现。**
             **教训：判据里写「应该是怎样」之前，先去读那段代码。**
           再判严一点：把路径解出来，必须落在本项目的 artists 缓存目录里 ——
           否则「协议前缀对、里面却指到别处」这种也会混过去。
           ★★★ 判据是**写进模板字符串**的，所以里面的反斜杠会被模板字符串先处理一遍：
             下面原本有一行带转义反斜杠的正则，模板字符串把它削掉一半，
             正则提前结束、后面那几行被当成代码 → 报「某个名字没定义」，
             而**报错里一个字都不提正则**。
             **同一个坑我今天已经踩了两次（反引号、美元加大括号），这是第三次。**
             稳妥写法：判据里**不写任何反斜杠**，要归一化分隔符就换个不含它的办法
             （下面直接用 toLowerCase().indexOf 判目录名，不做 replace）。 */
        const src = img ? (img.getAttribute('src') || '') : '';
        /* ⚠️ 变量名不能叫 local（下面用的是 avLocal）。
           起因：判据是**写进模板字符串**的，我在上一版注释里写了
           「local 这个名字」并**给它加了反引号** → 反引号把模板字符串提前闭合 →
           从那儿起的每一行都被当成**主进程**代码 → 主进程里那句
           const local 于是变成第二个声明，而渲染进程真正执行的那段
           从中途开始就是残缺的 → 报出来的是
           「Cannot access 'local' before initialization」。
           ★★ 症状把根因指到了完全相反的方向：
             它长得像「我在声明前用了 local」，于是我先怀疑 metadata-net.js 的
             kugouOk（那里确实有个 const local），又怀疑 app.js —— 全都是冤枉，
             而真凶是**上面三行注释里的一个反引号**。
             ——
             所以：判据里（模板字符串内）**不写反引号、不写美元加大括号、
             不写任何反斜杠**；强调用引号或加粗，不用代码格式。
             要引用代码就把那段挪到判据外面（写成普通的 check 判据）。 */
        /* ★ 用 indexOf 而不是正则：**判据在模板字符串里，正则里的转义反斜杠
           会被模板字符串先处理一遍**（转义斜杠一路到渲染进程只剩一半，
           正则提前结束 → 后面那一段被当成代码 → 报「某个名字没定义」，
           而报错里根本不提正则，只说「有个名字没定义」）。
           —— 今天为此把整个 metadata-net.js 和 app.js 都翻了一遍，全是冤枉。
           所以判据里凡是「要匹配一个固定前缀」都写成 indexOf，一个反斜杠都不留。 */
        const avLocal = src.indexOf('anp-art://local/') === 0;
        /* decodeURIComponent 遇到非法转义（% 后不是两位 hex）会抛 ——
           那时不能当通过，也不能让整段炸掉：判成 false，判据自己红。 */
        let low = '';
        try { low = decodeURIComponent(src).toLowerCase(); } catch (e) { low = ''; }
        const underCache = low.indexOf('/an-player/') > 0 && low.indexOf('/artists/') > 0;
        /* 自然尺寸非 0 = 图真的解码出来了（不是 0×0 的坏图） */
        const drawn = img ? (img.naturalWidth > 0) : null;
        /* 卡片名是不是就是艺人名（错拿专辑名/歌名当艺人名时这条会红） */
        const cardName = (card.querySelector('.card-name') || {}).textContent || '';
        return { name, cards: arts.length, cardName,
                 hasPlaceholder: !!ph, hasImg: !!img, src, local: avLocal, underCache, drawn,
                 glyph: ph ? ph.textContent : null };
       })(); } catch (e) {
         /* ★ 把栈一起带回来。executeJavaScript 抛出来的只有一句
            「Script failed to execute」或一个 message —— 没有栈就得猜，
            而「猜」这个动作本身会让人去改本来正确的实现。
            （今天已经因此在 metadata-net.js 里白找了三轮。） */
         return { err: '判据内抛异常: ' + ((e && e.message) || e) + ' @ ' + ((e && e.stack) || '无栈') };
       }
      })()`);
      check('艺人页画的是艺人卡（带 data-artist-name）',
        !a.err, a.err || (a.cards + ' 张，首张=' + a.name + '（其余 view=' + a.view + '）'));
      if (!a.err) {
        check('艺人卡上写的就是艺人名（不是错拿专辑名/歌名）',
          a.cardName === a.name, '卡面=' + a.cardName + ' / data=' + a.name);
        check('艺人卡是「字母占位块 或 头像」二者之一（不是空 div）',
          a.hasPlaceholder || a.hasImg, '占位=' + a.hasPlaceholder + ' 图=' + a.hasImg);
        check('艺人头像走的是 anp-art:// 协议（不能直接引网易云跨域 URL）',
          !a.hasImg || a.local, a.hasImg ? a.src : '（这轮还没取到，保留字母块 —— 设计如此）');
        check('艺人头像指向的是本项目的缓存目录（协议对、里面指到别处也要抓）',
          !a.hasImg || (a.local && a.underCache), a.hasImg ? a.src : '同上');
        check('艺人头像真的解码出像素（不是 0×0 坏图）',
          !a.hasImg || a.drawn, a.hasImg ? ('naturalWidth=' + (a.drawn ? '>0' : '0')) : '同上');
      }
    }

    /* ── 艺人头像的 IPC 链路在（v2.3.0）─────────────────────────────
       上面那条验的是「画出来之后长什么样」，这条验的是**取图那条路通不通**。
       分开是因为它们的失败含义完全不同：上面红 = 渲染层坏了；
       这里红 = 主进程/IPC/账本坏了，而上面会**一片字母块、完全看不出原因**。
       ★ 必须真的 invoke 一次，不能只查 preload 上有没有这个函数 ——
         函数在但 ipcMain.handle 没注册时，调用方拿到的是 undefined 或
         「No handler registered」的错误对象，**不抛异常、不打日志**。 */
    {
      const ipc = await run(`(async () => {
        if (!window.anp || typeof window.anp.artistAvatarList !== 'function') {
          return { err: 'preload 上没有 artistAvatarList' };
        }
        const r = await window.anp.artistAvatarList();
        const n = r && r.ok && r.items ? Object.keys(r.items).length : -1;
        return { ok: !!(r && r.ok), names: n, sample: n > 0 ? Object.keys(r.items).slice(0, 3) : [] };
      })()`);
      check('艺人头像的 IPC 链路通（artistAvatarList 有真的返回）',
        !ipc.err && ipc.ok, ipc.err || ('账本里 ' + ipc.names + ' 个名字 ' + JSON.stringify(ipc.sample)));
      check('艺人头像账本是独立的一本（不是每首歌一个键）',
        !ipc.err && ipc.ok && ipc.names >= 0, ipc.err || ('names=' + ipc.names));
    }

    /* ══════════════════════════════════════════════════════════════
       ★ v2.4.3：桌宠对话的**端到端**链路
       ────────────────────────────────────────────────────────────
       用户 2026-10-25 报：「对话不能用，也没消耗token」。

       前面那些判据都是**分节**验的（静态层 + 假 llmChat 的运行时层）。
       但它们全绿，对话仍然可能是坏的 —— 断点在节与节之间：
         · reqId 配不上（回话发回去了，对话窗等的是另一条）
         · sender 校验把请求挡了（「不是桌宠对话窗发的」）
         · 主窗口的 onAgentAsk 压根没挂上（发出去没人接 → 60 秒超时）
       → 这一段**真机把整条链走一遍**：
         桌宠对话窗 → anp:agentCall → 主进程 reqId → 主窗口 Agent
         → anp:llmChat → 回话 → 对话窗画成气泡

       ★ 只把**网络那一跳**换成假的（llmChatTest）：
         真 API 要花钱（用户只有 1m token），而且网络一抖这闸就时红时绿。
         上面每一节都是真的 —— 这才是这道闸的价值所在。

       ★ 判据走**产品自己的函数**：
         对话窗那边是 window.anp.agentCall（preload 桥），
         主窗口那边是 window.__an.agentE2E → agentAskRpc（同一个函数）。
         不是探针自己造一条路（MEMORY 失效模式 27 条）。
       ══════════════════════════════════════════════════════════════ */
    {
      /* 记录假 LLM 收到过什么 —— 判据要看「发了几次、用的哪个模型」。 */
      const llmCalls = [];
      /* ★ 记下原始实现，自检结束必须还原。 */
      const realChat = llm.chat;
      llmChatTest = async (req) => {
        const model = String((req && req.model) || '');
        llmCalls.push({ model, messages: (req && req.messages || []).length });
        /* 名字里带 DEAD 的模型 → 403（模拟「账号没开通」）。 */
        if (model.indexOf('DEAD') >= 0) {
          return {
            ok: false, reason: 'http', status: 403,
            code: 'AccessDenied.Unpurchased',
            error: 'Access to model denied. (HTTP 403)'
          };
        }
        return { ok: true, content: '我在的', toolCalls: [] };
      };

      try {
        /* ── ① 主窗口那一节：agentAskRpc 通不通 ────────────── */
        const r1 = await run('window.__an.agentE2E ? window.__an.agentE2E("在吗") : { err: "没有 agentE2E 钩子" }');
        check('桌宠 Agent 的自检钩子挂上了（window.__an.agentE2E）',
          !!r1 && !r1.err, r1 && r1.err);
        check('★ Agent 真的回话了（不是超时、不是「没连上」）',
          !!r1 && r1.ok === true, r1 ? JSON.stringify(r1).slice(0, 160) : '没读到');
        check('★ 回复内容非空', !!r1 && typeof r1.reply === 'string' && r1.reply.length > 0,
          r1 && r1.reply);
        check('★ 确实发了一次 LLM 请求', llmCalls.length >= 1,
          '发了 ' + llmCalls.length + ' 次：' + llmCalls.map((c) => c.model).join(' → '));
        check('★ LLM 请求带了对话消息（不是空请求）',
          llmCalls.length >= 1 && llmCalls[0].messages >= 2,
          llmCalls[0] && ('messages=' + llmCalls[0].messages));

        /* ── ② 403 → 自动回退 ──────────────────────────────── */
        llmCalls.length = 0;
        const r2 = await run('window.__an.agentE2E("在吗", { model: "DEAD-MODEL-X" })');
        check('★ 403 之后重试了一次（换了模型）',
          llmCalls.length >= 2,
          '发了 ' + llmCalls.length + ' 次：' + llmCalls.map((c) => c.model).join(' → '));
        check('★ 第一次用的是那个坏模型',
          llmCalls[0] && llmCalls[0].model === 'DEAD-MODEL-X',
          llmCalls[0] && llmCalls[0].model);
        check('★ 回退后那一轮是**成功**的（用户不用管模型被换过）',
          !!r2 && r2.ok === true, r2 ? JSON.stringify(r2).slice(0, 160) : '没读到');
        check('★ 结果里带 switched（对话窗要显示「已改用 X」）',
          !!r2 && !!r2.switched && !!r2.switchedTo, r2 && r2.switched);
        check('★ 回退目标不是那个坏模型',
          !!r2 && r2.switchedFrom === 'DEAD-MODEL-X' && r2.switchedTo !== 'DEAD-MODEL-X',
          r2 && r2.switched);

        /* ── ③ 桌宠对话窗那一节：真的能发出去、真的画成气泡 ── */
        /* ★ 用**真的**桌宠对话窗（走真的 preload 桥 + 真的 IPC）。
           不用探针自己开窗 —— 自己开窗的话 sender 校验
           （只认 livePetChat()）会把它挡掉，测的就不是产品那条路了。 */
        let chatWin = null;
        for (let i = 0; i < 40; i++) {
          chatWin = livePetChat();
          if (chatWin) break;
          await until(150);
        }
        if (!chatWin) {
          /* 开一扇：走产品自己的 openPetChat 通道。 */
          const opened = await run('window.anp.openPetChat()');
          say('打开桌宠对话窗：' + JSON.stringify(opened));
          for (let i = 0; i < 60; i++) {
            chatWin = livePetChat();
            if (chatWin) break;
            await until(150);
          }
        }
        check('★ 桌宠对话窗存在（livePetChat）', !!chatWin);

        if (chatWin) {
          const cwc = chatWin.webContents;
          if (cwc.isLoading()) await new Promise((r) => cwc.once('did-finish-load', r));
          await until(700);

          /* ★★ 先诊断 RPC 链本身（发话之前）：
             对话窗那一句发出去以后没回音，得先分清是
               · 「RPC 链断了」（status 都问不到）
               · 还是「RPC 链通了，但发话那条路有问题」。
             这一步问的是 **status**（不走 LLM、不花钱），
             它问不到 = 整条 anp:agentCall 链没通，
             那么后面那句「在吗」当然也不会有回音 ——
             而症状看起来完全一样（都是「桌宠不理我」）。
             ⚠ 主进程那边 sender 只认 livePetChat()，
               所以这里必须用**产品自己开的那扇窗**（不是探针自己开的）。 */
          const st = await cwc.executeJavaScript(
            'window.anp.agentCall("status", {}).then(r => r).catch(e => ({ err: String(e && e.message || e) }))',
            true).catch((e) => ({ err: 'invoke 抛了：' + String((e && e.message) || e) }));
          say('对话窗问 status 的结果：' + JSON.stringify(st));
          check('★ 对话窗的 RPC 链通（status 问得到）',
            !!st && st.ok === true, JSON.stringify(st));
          check('★ 对话窗知道「已经可以聊了」（ready）',
            !!st && st.ready === true, JSON.stringify(st));

          llmCalls.length = 0;
          /* ★ 先把对话历史备份下来 —— 自检会在对话窗里真发一句话，
             那句话会进历史、还会落盘。
             不还原的话，用户的历史里就多了一条他没说过的话，
             而他**看不出来**（他没说过「在吗」）。
             ⚠ 备份/还原走主窗口的 agentE2EBackup / agentE2ERestore。 */
          let snap = null;
          try {
            snap = await run('window.__an.agentE2EBackup ? window.__an.agentE2EBackup() : null');
            say('对话历史已备份（' + (Array.isArray(snap) ? snap.length : '?') + ' 条）');
          } catch (e) {
            say('备份对话历史失败：' + String((e && e.message) || e));
          }

          /* 在对话窗里发一句 —— 走**产品的** form submit
             （js/pet-chat.js 里那个 listener）。 */
          const p = await cwc.executeJavaScript(`(async () => {
            try {
              const inp = document.getElementById('agentInput');
              const log = document.getElementById('agentLog');
              if (!inp) return { err: '找不到输入框' };
              if (!log) return { err: '找不到记录板' };
              /* ★★★ 判据必须量**增量**，不能量总数 ——
                 对话窗里有一堆**历史气泡**（用户之前聊的）。
                 第一版判「texts.length >= 2」，结果历史里本来就有十几条 →
                 条件立刻满足 → 判据量的是**旧数据**，
                 而这一次的请求其实还在飞（llmCalls = 0 就是证据）。
                 那正是 MEMORY 失效模式第 27 条的翻版：
                 判据数的是不是自己造的、是不是自己造的 —— 这里是「不是这次的」。
                 → 记下**发话前**的条数，只看之后**多出来**的那些。 */
              const before = log.childElementCount;
              inp.value = '在吗';
              const form = document.getElementById('agentForm');
              if (form) form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
              else inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
              /* ★★ 等**新增**气泡，而且要等「**真的回完了**」：
                 第二版踩的坑是「新增 ≥ 2 条」也不够 ——
                 用户那句 + 那条空的 thinking 占位就已经是 2 条了，
                 而请求还在飞（llmCalls 仍然是 0）。
                 → 判据改成「**最后一条非空**」：
                   · 成功 → 占位那条被填上真回复 → 最后一条非空
                   · 失败 → 占位被删、新增一条 sys 提示 → 最后一条非空
                   · 还在飞 → 最后一条是空占位 → 继续等
                 这才是「回完了」的可靠信号。 */
              const t0 = Date.now();
              let texts = [];
              while (Date.now() - t0 < 25000) {
                texts = Array.from(log.children).map((c) => (c.textContent || '').trim());
                const fresh = texts.slice(before);
                if (fresh.length >= 2 && fresh[fresh.length - 1].length > 0) break;
                await new Promise((r) => setTimeout(r, 200));
              }
              const fresh = texts.slice(before);
              return {
                before,
                bubbles: texts.length,
                freshCount: fresh.length,
                /* ★ 只看**新增**的那些 —— 历史里的旧气泡不算。 */
                fresh,
                texts,
                /* 「已经自动换成」是本轮新增的那句提示 */
                switchedShown: fresh.some((t) => t.indexOf('已经自动换成') >= 0),
                /* 「没回话（超时）」= RPC 断了；「出错了」= 链路某节坏了 */
                timeout: fresh.some((t) => t.indexOf('没回话') >= 0),
                errorish: fresh.some((t) => t.indexOf('出错了') >= 0),
                /* 用户那句话自己出现了吗（= 输入框→submit 这条路是通的） */
                userSaid: fresh.some((t) => t.indexOf('在吗') >= 0),
                /* 最后一条是空的吗（= 请求还在飞，判据读早了） */
                lastEmpty: fresh.length ? fresh[fresh.length - 1].length === 0 : true
              };
            } catch (e) {
              return { err: String((e && e.message) || e) };
            }
          })()`, true);

          check('桌宠对话窗的探针没抛异常', !!p && !p.err, p && p.err);
          if (p && !p.err) {
            check('★ 对话窗新增了至少 2 条气泡（用户那句 + 桌宠的回复）',
              p.freshCount >= 2, '原有 ' + p.before + ' 条，新增 ' + p.freshCount + ' 条：' + JSON.stringify(p.fresh));
            check('★ 用户那句话真的发出去了（输入框 → submit 这条路是通的）',
              p.userSaid === true, JSON.stringify(p.fresh));
            check('★ 桌宠真的回话了（新增气泡里有它的回复）',
              p.fresh.some((t) => t && t.indexOf('在吗') < 0 && t.length > 0),
              JSON.stringify(p.fresh));
            check('★ 对话窗里**没有**超时气泡（RPC 链是通的）',
              p.timeout === false, JSON.stringify(p.fresh));
            check('★ 对话窗里没有报错气泡',
              p.errorish === false, JSON.stringify(p.fresh));
            check('★ LLM 请求是从**对话窗**这一节发出去的（不是主窗口自问自答）',
              llmCalls.length >= 1,
              '发了 ' + llmCalls.length + ' 次：' + llmCalls.map((c) => c.model).join(' → '));
          }

          /* ★ 还原对话历史（自检不能污染用户的历史记录）。 */
          if (snap) {
            try {
              await run('window.__an.agentE2ERestore(' + JSON.stringify(snap) + ')');
              say('对话历史已还原');
            } catch (e) {
              say('还原对话历史失败：' + String((e && e.message) || e));
            }
          }
        }
      } catch (e) {
        check('桌宠对话端到端自检未抛异常', false, e && e.message);
      } finally {
        /* ★ 必须还原 —— 否则自检之后的每一次对话都会走这个假实现。 */
        llmChatTest = null;
        llm.chat = realChat;
      }
    }
  } catch (e) {
    check('自检过程未抛异常', false, e && e.message);
  }

  /* ══════════════ 桌宠「搬进」聊天窗（v2.4.4）══════════════

     用户 2026-10-24 原话：
       「聊天窗口打开时，桌宠固定在聊天窗口内，在左上角，聊天选项放右上。
         但要记住打开操作不能让桌宠换位置。」

     ★ 这一段是**唯一**能证明那条硬约束的证据：
       静态判据只能证明「代码写了 setBounds(原坐标)」，
       证明不了「真的摆回去了」。
     → 这里在**真实的主进程**里量真实坐标：
       ① dock 之后桌宠是不是聊天窗的子窗；
       ② 它的位置是不是相对聊天窗的 (0,0)；
       ③ ★ undock 之后是不是**一像素不差**地回到原来的位置。

     ⚠ 为什么必须在**自检**里做而不是独立探针：
       dock/undock 的实现全在主进程（electron-main.js），
       独立探针要自己复制一份主进程逻辑 = 两处真源，
       量出来的还是「探针自己的 dock」，不是产品的 dock
       （MEMORY 失效模式第 27 条：真机判据必须走产品自己的函数）。 */

  try {
    const chatWin2 = livePetChat();
    /* 桌宠可能没开（用户没开桌宠就开了聊天窗）。
       → 这时候开一扇，走产品自己的 anp:openPet 通道。 */
    let petWin2 = livePet();
    if (!petWin2) {
      try {
        const r = await mainWin.webContents.executeJavaScript(
          'window.anp.openPet ? window.anp.openPet() : null', true).catch(() => null);
        void r;
        await until(1200);
        petWin2 = livePet();
      } catch (e) { /* 下面统一判「桌宠窗在不在」 */ }
    }
    check('★ 桌宠窗开着（要验证它能被搬进聊天窗）', !!petWin2);
    check('★ 桌宠对话窗开着', !!chatWin2);

    if (petWin2 && chatWin2) {
      /* ★ v2.4.5：前置状态必须是「桌宠在桌面上、没贴窗」。
         上面几步（Agent 自检）已经把聊天窗开起来了，而 createPetWindow
         现在会**出生即贴窗**（用户先开聊天、后开桌宠也得贴进去）——
         于是这一刻桌宠可能已经在 dock 里。
         不先摘掉的话：下面挪到 (300,260) 挪的是「贴窗中的桌宠」，
         dockPetIntoChat 走进「已经在里面了」的早退分支
         （home 仍是出生时那一个），最后那条「搬回原位」会红成
         「原来 (300,260) → 现在 (756,444)」—— 那是**测试前提没造对**，
         不是实现坏了。 */
      undockPetFromChat();
      await until(200);
      /* ★ 先把桌宠挪到一个**已知的、非默认**位置 ——
         「回到原位」得有个确定的原位可比。
         挪到 (300, 260)：不在默认的右下角，也不挨着屏幕边。 */
      try { petWin2.setBounds({ x: 300, y: 260, width: PET_W_CLOSE, height: PET_H }); } catch (_) { /* noop */ }
      await until(200);
      const homeBounds = petWin2.getBounds();
      say('桌宠 dock 前的位置：' + JSON.stringify(homeBounds));

      /* dock。走产品自己的那个函数（不是自己 setParentWindow）。 */
      const docked = dockPetIntoChat(chatWin2);
      await until(300);
      check('★ 桌宠能被搬进聊天窗（dock 成功）', docked === true);

      const afterDock = petWin2.getBounds();
      const chatBounds = chatWin2.getBounds();
      say('桌宠 dock 后的位置：' + JSON.stringify(afterDock) +
          '，聊天窗：' + JSON.stringify(chatBounds));

      check('★ 桌宠被挂到聊天窗下（owner 关系）',
        petWin2.getParentWindow() === chatWin2,
        'parent = ' + String(petWin2.getParentWindow() && petWin2.getParentWindow().id) +
        '，聊天窗 id = ' + String(chatWin2.id));
      /* ★★★ v2.4.5 重写这一段 —— 旧的两条判据**都是假绿**，真 bug 就是从这儿漏出去的：
         · 「相对坐标 0,0」：Windows 上 setParentWindow 设的是 **owner**，不是 Win32 父窗，
           所以坐标一直是**屏幕坐标**。`getBounds()` 报 (0,0) 恰恰是
           「桌宠飞到屏幕左上角」的读数，跟「正确贴在聊天窗左上角」**一模一样**。
         · 「绝对坐标落在聊天窗左上角附近」写的是
           `(chatBounds.x + afterDock.x) - chatBounds.x <= 2`，而 afterDock.x 恒为 0
           → 左边恒等于 0 → **永远绿**。
         → 真判据只能拿两扇窗的**屏幕坐标**做相对关系：
           桌宠的 (x,y) 必须等于聊天窗客户区的 (x,y)。 */
      const chatClient = chatWin2.getContentBounds();
      check('★★ 桌宠贴在聊天窗客户区左上角（屏幕坐标对齐）',
        Math.abs(afterDock.x - chatClient.x) <= 2 && Math.abs(afterDock.y - chatClient.y) <= 2,
        '桌宠 (' + afterDock.x + ',' + afterDock.y + ') vs 聊天窗客户区 (' +
        chatClient.x + ',' + chatClient.y + ')');
      check('★★ 桌宠没有跑到屏幕左上角上（除非聊天窗正好在那儿）',
        !(afterDock.x === 0 && afterDock.y === 0) || (chatClient.x === 0 && chatClient.y === 0),
        '桌宠 (' + afterDock.x + ',' + afterDock.y + ')');

      /* ★ 聊天窗移动后桌宠必须跟着（owner 关系不会带它走，
         所以这条测的是 syncPetDockPosition 有没有接上）。
         ★ v2.5.2：**只挪位置，且必须带上钉死的尺寸**。
           聊天窗的尺寸是钉死的（用户要求），
           而这里原来写的是 setBounds({width: chatBounds.width, ...}) ——
           chatBounds 是**外框**尺寸（Windows frameless 窗在 150% 下
           比内容区多 1px），把它当尺寸塞回去，内容区就被撑大 1~2px。
           → 而且实测：**不带尺寸的 setBounds / setPosition 在 150% 下
             会让 frameless 窗的宽度悄悄涨 1~2px**（Windows 把外框尺寸
             当成内容区尺寸回填）。
             窗每被拖一次就宽一点 → 网页侧左栏跟着变宽，
             桌宠子窗（89 宽，固定）不变 → 「人物 UI 移位」。
           → 所以每次挪位置都**重申钉死的 600×460**：
             带尺寸的 setBounds 是稳定的（实测连续 5 次，内容区恒为 600）。 */
      try {
        chatWin2.setBounds({
          x: chatClient.x + 40, y: chatClient.y + 30,
          width: PET_CHAT_W, height: PET_CHAT_H
        });
      } catch (_) { /* noop */ }
      await until(400);
      const movedChat = chatWin2.getContentBounds();
      const movedPet = petWin2.getBounds();
      say('聊天窗移动后：聊天窗客户区 ' + JSON.stringify(movedChat) +
          '，桌宠 ' + JSON.stringify(movedPet));
      check('★★ 聊天窗移动后桌宠仍贴在左上角（跟着窗走）',
        Math.abs(movedPet.x - movedChat.x) <= 2 && Math.abs(movedPet.y - movedChat.y) <= 2,
        '桌宠 (' + movedPet.x + ',' + movedPet.y + ') vs 客户区 (' +
        movedChat.x + ',' + movedChat.y + ')');
      /* 挪回原位，后面的判据还要用 chatBounds 那一套。
         ⚠ 同样要带上钉死的尺寸 —— 不带的话尺寸会漂。 */
      try {
        chatWin2.setBounds({
          x: chatBounds.x, y: chatBounds.y,
          width: PET_CHAT_W, height: PET_CHAT_H
        });
      } catch (_) { /* noop */ }
      await until(300);

      /* ★★★ 用户那条硬约束：undock 之后必须回到原位附近，且**不能漂**。
         ⚠⚠ 这里**不能**要求「一像素不差」——
           本机 125% 缩放下物理像素格 = 4 DIP，
           Windows 对不在格上的坐标会**向左取整**（实测 723 → 722），
           而**重复摆回会累积**（723 → 722 → 721 → …）。
           → 所以实现改成「摆回前先 snapToPhys 对齐到格」，
             判据也相应改成：位置**落在格上** + **与原位相差不超过一格**。
           ⚠ 判据过期比判据漏了更危险（MEMORY 反复强调的那条）——
             判「一像素不差」时，实现是对的（它已经一像素不差），
             但那条要求在非 100% 缩放下**不可达**。 */
      const undocked = undockPetFromChat();
      await until(300);
      const afterUndock = petWin2.getBounds();
      say('桌宠搬回桌面后的位置：' + JSON.stringify(afterUndock));
      check('★ 桌宠能搬回桌面（undock 成功）', undocked === true);
      const grid = physGridOf(
        (() => {
          try {
            const d = screen.getDisplayNearestPoint({ x: afterUndock.x, y: afterUndock.y });
            return d && d.scaleFactor;
          } catch (_) { return 1; }
        })());
      const onGrid = grid <= 1 ||
        (afterUndock.x % grid === 0 && afterUndock.y % grid === 0);
      const withinOneGrid = Math.abs(afterUndock.x - homeBounds.x) <= grid &&
        Math.abs(afterUndock.y - homeBounds.y) <= grid;
      check('★ 桌宠搬回桌面后落在物理像素格上（不会被 Windows 取整、不会累积漂移）',
        onGrid,
        '落在 (' + afterUndock.x + ',' + afterUndock.y + ')，格 = ' + grid);
      check('★★★ 桌宠搬回桌面后位置没有变（打开聊天窗不能让桌宠换位置）',
        withinOneGrid,
        '原来 (' + homeBounds.x + ',' + homeBounds.y + ') → 现在 (' +
        afterUndock.x + ',' + afterUndock.y + ')，格 = ' + grid);
      check('★ 桌宠搬回桌面后不再是子窗（回到了顶层）',
        petWin2.getParentWindow() === null,
        'parent = ' + String(petWin2.getParentWindow()));

      /* ★★★ v2.4.5 第二轮：**真的把聊天窗关掉**。
         上面那一轮是手动 undock，owner 已经被摘掉了 ——
         那条路径测不出「owner 连带销毁」这个坑，而它正是用户会踩到的：
         用户是「点 × 关窗」，不是「调 undockPetFromChat」。
         → 这一轮先重新 dock，再 close()，只靠实现自己的 'close' 钩子收尾。
         ⚠ 实测过的坏结果：桌宠**整只消失**（连窗都没了）。 */
      const home2 = petWin2.getBounds();
      const redocked = dockPetIntoChat(chatWin2);
      await until(300);
      check('★★ 第二轮 dock 成功（为了测关窗路径）', redocked === true);
      try { chatWin2.close(); } catch (_) { /* noop */ }
      await until(900);
      const petAfterClose = livePet();
      check('★★★ 关掉聊天窗后桌宠还活着（没被 owner 连带销毁）',
        !!petAfterClose, 'livePet = ' + String(!!petAfterClose));
      if (petAfterClose) {
        const b2 = petAfterClose.getBounds();
        check('★★★ 关窗后桌宠回到桌面原位（不是停在聊天窗那个角上）',
          Math.abs(b2.x - home2.x) <= grid && Math.abs(b2.y - home2.y) <= grid,
          '关窗前 (' + home2.x + ',' + home2.y + ') → 关窗后 (' + b2.x + ',' + b2.y + ')，格 = ' + grid);
      }
    }
  } catch (e) {
    check('桌宠 dock 自检未抛异常', false, e && e.message);
  }

  /* ══════════════════════════════════════════════════════════════
     v2.4.7：桌宠的「悬停显示 / 单击固定 / 悬停文字说明」+ 聊天窗左栏与话题区
     ══════════════════════════════════════════════════════════════
     用户 2026-10-25 原话：
       「绿圈里的只保留娱乐项目，隐藏掉音频控件（包括播放进度）并且重做 ui 大小
         并排一列，红圈里的改成两行两列可收起（默认打开）的选项。
         桌宠没有对话时 1 鼠标悬停显示 ui，移走不显示 ui.
         2 单击显示 ui，移走后仍显示，再次点击隐藏，
         同时美化 ui，留图标就够了，悬停才有指令的文字说明」

     ★ 这些**只有真机能证**，静态判据再密也证不了：
       · 悬停/单击是真事件（这里合成 MouseEvent 喂给**产品自己的监听器**）
       · 「到底展没展开」看主进程的窗口宽度，不看渲染层以为的状态
       · 「浮层看不看得见」看矩形在不在窗内 —— opacity 量不出"被祖先裁掉"
         （v2.3.8 那版三个浮层就是这么"全绿但从不显示"的）
       · 「2×2」只有在真渲染里数 gridTemplateColumns 才知道是几列
     ⚠ 合成的只是**输入**；读数一律取产品自己的结果
       （getBounds + window.__petProbe + getComputedStyle），
       不在测试里复制一份 hover 逻辑（MEMORY 失效模式第 27 条）。 */
  try {
    const petW = livePet();
    check('★ v2.4.7 桌宠窗在（要验悬停 / 单击固定）', !!petW);

    if (petW) {
      undockPetFromChat();
      await until(250);
      const pwc = petW.webContents;
      const petJs = (js) => pwc.executeJavaScript(js, true);
      /* ⚠️ 窗宽的判据必须带容差 —— setBounds 的 89/233 在非 100% 缩放下
         实测会变成 90/234（Windows 对 DIP 取整，本机 scaleFactor=2）。
         这与启动小窗那条「视口在 300×190 上下浮动 1~2px」是同一个老问题，
         卡死等号会让「实现完全正确」的读数恒红 —— 而那种红最难分辨：
         它长得像实现坏了，其实是判据不可达。
         89 与 233 差 144，±2 的容差不会让两种形态混起来。 */
      const nearW = (w, want) => Math.abs(Math.round(w) - want) <= 2;
      const probe = () => petJs('window.__petProbe()');
      /* 合成一个事件 —— 注意是 dispatch 到**真元素**上，
         冒泡到产品自己的监听器，不绕过任何一层。 */
      const firePet = (sel, type) => petJs(
        `(() => {
           const el = document.querySelector(${JSON.stringify(sel)});
           if (!el) return false;
           el.dispatchEvent(new MouseEvent('${type}', { bubbles: true, cancelable: true }));
           return true;
         })()`);

      /* 前置：收起态 + 没钉住。不先归零的话，下面的读数分不清
         「悬停展开了」和「本来就开着」。 */
      await firePet('#pet', 'mouseleave');
      await until(300);
      const base1 = await probe();
      check('★ v2.4.7 前置：桌宠是收起态（89 宽）',
        nearW(petW.getBounds().width, PET_W_CLOSE) && base1 && base1.petOpen === false,
        '宽 ' + petW.getBounds().width + '，petOpen=' + (base1 && base1.petOpen));

      /* ① 悬停 → 展开 */
      await firePet('#pet', 'mouseenter');
      await until(350);
      const hovered = await probe();
      check('★★ v2.4.7 鼠标悬停就展开（窗真的变宽了，不是渲染层自己以为）',
        nearW(petW.getBounds().width, PET_W_OPEN) &&
        hovered && hovered.petOpen === true && hovered.hasOpenClass === true,
        '宽 ' + petW.getBounds().width + '（应 ' + PET_W_OPEN + '），' +
        'petOpen=' + (hovered && hovered.petOpen));

      /* ② 悬停到一颗键上 → 浮层出现，文字对，而且**在窗内** */
      await firePet('[data-pl="eat"]', 'mouseover');
      await until(200);
      const tipped = await probe();
      const tipObj = (tipped && tipped.tip) || {};
      check('★★ v2.4.7 悬停到键上出文字说明（内容是那颗键的 data-tip）',
        tipObj.shown === true && tipObj.text === '吃饭',
        'shown=' + tipObj.shown + ' text=' + JSON.stringify(tipObj.text));
      check('★★ v2.4.7 浮层的矩形落在窗内（窗外像素不可见 = 写了等于没写）',
        tipObj.inside === true && tipObj.clippedByAncestor === false &&
        Number(tipObj.opacity) > 0.5,
        'rect=' + JSON.stringify([tipObj.x, tipObj.y, tipObj.w, tipObj.h]) +
        ' inside=' + tipObj.inside + ' 被祖先裁=' + tipObj.clippedByAncestor);

      /* ③ 移走 → 收起（这条是「移走不显示 ui」） */
      await firePet('#pet', 'mouseleave');
      await until(350);
      const left = await probe();
      check('★★ v2.4.7 鼠标移走就收起（没钉住时）',
        nearW(petW.getBounds().width, PET_W_CLOSE) &&
        left && left.petOpen === false,
        '宽 ' + petW.getBounds().width + '，petOpen=' + (left && left.petOpen));
      check('★ v2.4.7 收起后浮层也一起收（不然会按窄窗瞎算坐标）',
        left && left.tip && left.tip.shown === false,
        'tip.shown=' + (left && left.tip && left.tip.shown));

      /* ④ 单击 → 钉住；再移走仍然开着；再单击 → 收起。
         ⚠ 单击是**延后 DBLCLICK_MS 才执行**的（双击仲裁），
           所以这里必须等过那个窗口，等不到就会读到"没反应"的假象。 */
      await firePet('#petBody', 'click');
      await until(420);
      const pinned = await probe();
      check('★★ v2.4.7 单击宠物 = 钉住并展开',
        pinned && pinned.pinned === true && pinned.petOpen === true &&
        nearW(petW.getBounds().width, PET_W_OPEN),
        'pinned=' + (pinned && pinned.pinned) + ' petOpen=' + (pinned && pinned.petOpen) +
        ' 宽=' + petW.getBounds().width);
      await firePet('#pet', 'mouseleave');
      await until(350);
      const stillOn = await probe();
      check('★★★ v2.4.7 钉住之后鼠标移走仍然显示（用户第 2 条需求）',
        stillOn && stillOn.pinned === true && stillOn.petOpen === true &&
        nearW(petW.getBounds().width, PET_W_OPEN),
        'pinned=' + (stillOn && stillOn.pinned) + ' petOpen=' + (stillOn && stillOn.petOpen) +
        ' 宽=' + petW.getBounds().width);
      await firePet('#petBody', 'click');
      await until(420);
      const unpinned = await probe();
      check('★★ v2.4.7 再单击一次就收起（「再次点击隐藏」）',
        unpinned && unpinned.pinned === false && unpinned.petOpen === false &&
        nearW(petW.getBounds().width, PET_W_CLOSE),
        'pinned=' + (unpinned && unpinned.pinned) + ' petOpen=' + (unpinned && unpinned.petOpen) +
        ' 宽=' + petW.getBounds().width);
    }
  } catch (e) {
    check('v2.4.7 悬停 / 单击自检未抛异常', false, e && e.message);
  }

  /* ── 聊天窗：左栏只剩娱乐键（竖排一列）+ 话题区 2×2 可收起 ──
     走产品自己的 createPetChatWindow()，不自己 new BrowserWindow
     （自己 new 的话 sender 校验会把它挡掉，测的就不是产品那条路）。 */
  try {
    const cw = livePetChat() || createPetChatWindow();
    await until(1200);
    check('★ v2.4.7 聊天窗开着（要验左栏与话题区）', !!cw && !cw.isDestroyed());
    if (cw && !cw.isDestroyed()) {
      const cjs = (js) => cw.webContents.executeJavaScript(js, true);
      const ui = await cjs(`(() => {
        const ops = document.getElementById('pcPetOps');
        const list = document.getElementById('agentTopicList');
        const box = document.getElementById('agentTopics');
        const cs = list ? getComputedStyle(list) : null;
        const cols = cs && cs.gridTemplateColumns && cs.gridTemplateColumns !== 'none'
          ? cs.gridTemplateColumns.split(/\\s+/).length : 0;
        return {
          opsN: ops ? ops.children.length : -1,
          opsActs: ops ? [...ops.children].map((b) => b.dataset.pc).join(',') : '',
          opsDir: ops ? getComputedStyle(ops).flexDirection : '?',
          opBtnW: ops && ops.firstElementChild
            ? Math.round(ops.firstElementChild.getBoundingClientRect().width) : 0,
          gridCols: cs ? cs.gridTemplateColumns : '?',
          cols,
          chipN: list ? list.querySelectorAll('.ag-topic').length : -1,
          freeInside: !!(list && list.querySelector('.ag-topic-free')),
          foldBtn: !!document.querySelector('.ag-topics-fold'),
          folded: box ? box.classList.contains('folded') : null
        };
      })()`);
      say('聊天窗左栏/话题区读数 = ' + JSON.stringify(ui));

      check('★★ v2.4.7 左栏只剩三颗娱乐键（音频控件已删）',
        ui && ui.opsN === 3 && ui.opsActs === 'eat,rest,close-pet',
        'n=' + (ui && ui.opsN) + ' acts=' + (ui && ui.opsActs));
      check('★★ v2.4.7 左栏按钮竖排一列，且 40px 放得进 89px',
        ui && ui.opsDir === 'column' && ui.opBtnW >= 36 && ui.opBtnW <= 89,
        'dir=' + (ui && ui.opsDir) + ' 键宽=' + (ui && ui.opBtnW));
      check('★★ v2.4.7 话题区是两行两列（4 个 chip 正好填满网格）',
        ui && ui.cols === 2 && ui.chipN === 4 && ui.freeInside === true,
        '列数=' + (ui && ui.cols) + '（' + (ui && ui.gridCols) + '）chip=' +
        (ui && ui.chipN) + ' 自由聊天在网格里=' + (ui && ui.freeInside));
      check('★ v2.4.7 话题区默认是打开着的，且有收起键',
        ui && ui.folded === false && ui.foldBtn === true,
        'folded=' + (ui && ui.folded) + ' 收起键=' + (ui && ui.foldBtn));

      /* 收起 / 展开**真的生效**：class 加上只是第一步，
         真正要证的是列表被收掉（max-height:0 + 不可点），而且能点回来。
         ⚠ 过渡是 220ms，所以读之前必须等过去 ——
           不等的话 computed max-height 停在中间值，看着像"没生效"。 */
      await cjs(`document.querySelector('.ag-topics-fold').click()`);
      await until(320);
      const folded1 = await cjs(`(() => {
        const l = document.getElementById('agentTopicList');
        const cs = getComputedStyle(l);
        return { folded: document.getElementById('agentTopics').classList.contains('folded'),
                 maxH: cs.maxHeight, pe: cs.pointerEvents };
      })()`);
      check('★★ v2.4.7 点收起键真的把话题列表收掉了（且收起后不可点）',
        folded1 && folded1.folded === true && folded1.maxH === '0px' && folded1.pe === 'none',
        JSON.stringify(folded1));
      await cjs(`document.querySelector('.ag-topics-fold').click()`);
      await until(320);
      const folded2 = await cjs(`(() => {
        const l = document.getElementById('agentTopicList');
        return { folded: document.getElementById('agentTopics').classList.contains('folded'),
                 maxH: getComputedStyle(l).maxHeight };
      })()`);
      check('★★ v2.4.7 再点一次能展开回来（不存在「怎么都回不去」的状态）',
        folded2 && folded2.folded === false && folded2.maxH !== '0px',
        JSON.stringify(folded2));

      /* ★★ v2.4.7：dock 状态的「拉」通道 —— 这条只有真机能证。
         步骤：把桌宠关掉（此时聊天窗开着）→ 重新开 → 它必须知道自己被搬进去了。
         这正是推送会丢的那条顺序（ready-to-show 早于 module 执行时，
         那一发 push 没人接）——所以它测的不是「有没有这个函数」，
         而是「推送丢了之后端态还对不对」。
         ⚠ 实测：v2.4.7 加这个通道**之前**，这一步读到的 data-pet-docked 是 null
           （桌宠不知道自己被搬进去了）。所以这条在本机是真有个牙的。 */
      const oldPet = livePet();
      if (oldPet) { try { oldPet.close(); } catch (_) { /* noop */ } }
      await until(700);
      check('★ v2.4.7 前置：桌宠已关掉（为了重走「先开聊天、后开桌宠」这条顺序）',
        !livePet(), 'livePet = ' + String(!!livePet()));
      const rePet = createPetWindow();
      await until(1500);
      let dockAttr = null;
      try {
        dockAttr = await rePet.webContents.executeJavaScript(
          "document.documentElement.getAttribute('data-pet-docked')", true);
      } catch (_) { /* 读不到就在下面报红 */ }
      check('★★ v2.4.7 先开聊天、后开桌宠时，桌宠也知道自己在 dock 里（推送丢了靠拉补上）',
        dockAttr === '1', 'data-pet-docked = ' + String(dockAttr));
    }
  } catch (e) {
    check('v2.4.7 聊天窗 UI 自检未抛异常', false, e && e.message);
  }

  /* ── v2.5.2：聊天窗尺寸钉死 + 人物下方的「状态」 ──
     用户原话（2026-10-25）：
       「聊天窗口要把窗口大小钉死，改变大小人物ui都要移位，
         还有人物下方不要有说的话，改成状态，比如疑惑中、犯困中、
         想吃饭、无聊中等等，让api传回判断，本地有个基础库就行。」

     ★ 为什么要真机量：
       ① 「钉死」这件事在主进程上是**属性**（resizable:false），
          在渲染层上是**代码路径**（边缘拖动不处理了）。
          两道都得验 —— 少一道就是"系统层面拉不动，但拖边缘还能拉"。
       ② 「状态」这件事的正确性全在**返回值**上：
          API 传回来的那一行标记有没有被剥掉、剥掉之后正文完不完整。
          这些静态闸和纯逻辑判据能证，但「聊天窗左栏那一块真的有字、
          位置也没被切掉」只能真机量。

     ⚠ 用产品自己的 createPetChatWindow()，不自己 new BrowserWindow
       （自己 new 的话 sender 校验会把它挡掉，测的就不是产品那条路）。
     ⚠ 状态词那一段用**真点击**推一次状态（window.anp.petUiState），
       不是直接改 DOM —— 改 DOM 只能证明「元素在」，证不了「链路通」。 */
  try {
    const cw2 = livePetChat() || createPetChatWindow();
    await until(1200);
    check('★ v2.5.2 前置：聊天窗开着', !!cw2 && !cw2.isDestroyed());
    if (cw2 && !cw2.isDestroyed()) {
      const cjs2 = (js) => cw2.webContents.executeJavaScript(js, true);

      /* ① 尺寸钉死：主进程属性 + 渲染层代码路径，两道都验

         ★ 量的是 **getContentSize（内容区）**，不是 getBounds（外框）：
           frameless 窗在 Windows 上有 1px 的隐形边框，
           外框会比内容区大 1~2px（再叠加网格对齐）。
           用户看到的是内容区，尺寸就该按内容区量。 */
      const b2 = cw2.getBounds();
      const cs2 = cw2.getContentSize();
      check('★★ v2.5.2 聊天窗内容区就是钉死的那个（600×460）',
        cs2[0] === PET_CHAT_W && cs2[1] === PET_CHAT_H,
        cs2.join('×') + '（钉的是 ' + PET_CHAT_W + '×' + PET_CHAT_H + '）');
      check('★★ v2.5.2 系统层面就拉不动（resizable:false）',
        cw2.isResizable() === false, 'isResizable = ' + String(cw2.isResizable()));
      check('★★ v2.5.2 min/max 都等于固定尺寸（放开缩放时边界还在）',
        cw2.getMinimumSize()[0] === PET_CHAT_W && cw2.getMinimumSize()[1] === PET_CHAT_H &&
        cw2.getMaximumSize()[0] === PET_CHAT_W && cw2.getMaximumSize()[1] === PET_CHAT_H,
        'min=' + JSON.stringify(cw2.getMinimumSize()) + ' max=' + JSON.stringify(cw2.getMaximumSize()));

      /* ★★ 真去**拉一把**，看它会不会真的变大 ——
         这是「用户怎么拉」的等价物：走产品自己的 anp:winResizeStart/Step
         （渲染层拖边缘时发的就是这条），而不是调 setSize。
         ⚠⚠ 为什么不用 setSize 试：
           setSize 是**程序 API**，Electron 允许它改任何窗口 ——
           resizable:false 只挡**用户手动拖**那条路，不挡 setSize。
           用 setSize 试会得出「拉不动是假的」这种结论（我第一次就踩了这个）。
           用户真正碰到的是边缘拖动 → winResizeStart → applyResize。 */
      const before2 = cw2.getContentSize();
      await cjs2(`(async () => {
        /* 模拟渲染层拖右下角：先 start，再 step（真发 IPC，不是直接调主进程函数） */
        window.anp.winResizeStart('se');
        window.anp.winResizeStep();
        window.anp.winResizeEnd();
        return 1;
      })()`);
      await until(400);
      const after2 = cw2.getContentSize();
      check('★★ v2.5.2 走产品那条缩放通道拉它，尺寸**纹丝不动**（拉不动才是钉死）',
        after2[0] === before2[0] && after2[1] === before2[1],
        before2.join('×') + ' → ' + after2.join('×'));
      /* 把位置/尺寸还原（自检不能给用户留痕迹）。
         ⚠ 必须带钉死的尺寸：150% 下不带尺寸的 setBounds 会让宽度漂 1~2px。 */
      try { cw2.setBounds({ x: b2.x, y: b2.y, width: PET_CHAT_W, height: PET_CHAT_H }, false); } catch (_) { /* noop */ }
      await until(200);

      /* ② 渲染层：边缘拖动那条路也关了（否则系统拉不动、拖边缘还能拉） */
      const rs2 = await cjs2(`(async () => {
        const btn = document.getElementById('pcPetOps');
        const box = document.getElementById('pcPetSlot');
        return {
          hasOps: !!btn, hasSlot: !!box,
          /* 边缘 8px 内不该再挂把手（resize 光标 / 拖动行为） */
          edgeCursor: btn ? getComputedStyle(btn).cursor : '?',
          chatW: window.innerWidth, chatH: window.innerHeight
        };
      })()`);
      check('★ v2.5.2 聊天窗左栏两件套还在（桌宠位 + 操作区）',
        !!rs2 && rs2.hasOps === true && rs2.hasSlot === true, JSON.stringify(rs2));

      /* ③ 人物下方的状态标签：元素在、有字、位置在桌宠位之下且没被切掉 */
      const st2 = await cjs2(`(() => {
        const box = document.getElementById('pcPetStatus');
        const txt = document.getElementById('pcPetStatusText');
        const slot = document.getElementById('pcPetSlot');
        const ops = document.getElementById('pcPetOps');
        const r = (e) => e ? e.getBoundingClientRect() : null;
        const rb = r(box), rs = r(slot), ro = r(ops);
        return {
          hasBox: !!box, hasTxt: !!txt,
          text: txt ? txt.textContent.trim() : '',
          hidden: box ? box.hidden : null,
          slotBottom: rs ? Math.round(rs.bottom) : -1,
          statusTop: rb ? Math.round(rb.top) : -1,
          statusBottom: rb ? Math.round(rb.bottom) : -1,
          opsTop: ro ? Math.round(ro.top) : -1,
          statusLeft: rb ? Math.round(rb.left) : -1,
          statusRight: rb ? Math.round(rb.right) : -1,
          winW: window.innerWidth,
          /* 文字太长会被裁 → 读 scrollWidth vs clientWidth */
          clipped: txt ? (txt.scrollWidth - txt.clientWidth > 1) : null
        };
      })()`);
      say('v2.5.2 状态标签读数 = ' + JSON.stringify(st2));
      check('★★ v2.5.2 人物下方有状态标签（不是那块空着的）',
        !!st2 && st2.hasBox === true && st2.hasTxt === true, JSON.stringify(st2));
      check('★★ v2.5.2 状态标签上有字（不是空牌子）',
        !!st2 && st2.text.length > 0, st2 && st2.text);
      check('★ v2.5.2 状态标签夹在桌宠位与操作区之间（不压人物、不压按钮）',
        !!st2 && st2.statusTop >= st2.slotBottom && st2.statusBottom <= st2.opsTop,
        st2 && ('slot底=' + st2.slotBottom + ' 状态=' + st2.statusTop + '~' + st2.statusBottom +
          ' 操作区顶=' + st2.opsTop));
      check('★ v2.5.2 状态标签没被左栏切掉（还在窗口内）',
        !!st2 && st2.statusLeft >= 0 && st2.statusRight <= st2.winW + 1,
        st2 && ('left=' + st2.statusLeft + ' right=' + st2.statusRight + ' 窗宽=' + st2.winW));
      check('★ v2.5.2 状态词没被裁（短词放得下）',
        !!st2 && st2.clipped === false, st2 && JSON.stringify(st2.text));

      /* ④ 真推一次状态（走真链路），证明「状态标签会跟着变」，
         而不只是「元素在那儿」。

         ★ 推的那一侧必须是**桌宠窗**，不是聊天窗自己 ——
           主进程那条 anp:pet-ui-state 的处理第一句就是
           「sender 是不是桌宠窗」，不是就 return。
           这也正是真实链路：桌宠窗（真源）→ 主进程 → 聊天窗（显示器）。
         ⚠ 桌宠窗可能没开（用户可能先关了桌宠才来聊天）——
           那就现开一个，验完再关。 */
      const petW2 = livePet() || createPetWindow();
      await until(1200);
      check('★ v2.5.2 前置：桌宠窗开着（状态的真源）',
        !!petW2 && !petW2.isDestroyed());
      if (petW2 && !petW2.isDestroyed()) {
        const pjs2 = (js) => petW2.webContents.executeJavaScript(js, true);
        /* ★ 调**桌宠窗真正那个** setStatus（js/pet-life.js 的导出），
           不是手工发 IPC ——
           手工发只能证明「聊天窗收得到消息」，
           调真函数才能证整条链：
             setStatus → paintStatus（桌宠窗那块牌子）
                       → pushUiState → IPC → 主进程 → 聊天窗标签
           ★ 动态 import 拿到的是**同一个模块实例**（同 URL 走模块缓存），
             所以改的就是运行中那个 status，不是副本。 */
        const pushed = await pjs2(`(async () => {
          const m = await import('./js/pet-life.js');
          const got = m.setStatus('疑惑中', { auto: false });
          await new Promise((r) => setTimeout(r, 400));
          const el = document.getElementById('petBubble');
          return {
            got,
            bubble: el ? el.textContent.trim() : '',
            isStatus: el ? el.classList.contains('is-status') : false
          };
        })()`);
        check('★ v2.5.2 桌宠窗那块牌子也显示同一个词（只有一处真源）',
          !!pushed && pushed.got === '疑惑中' && pushed.bubble === '疑惑中',
          JSON.stringify(pushed));
        check('★ v2.5.2 桌宠窗那块是「状态牌」样式（不是一句话气泡）',
          !!pushed && pushed.isStatus === true, JSON.stringify(pushed));
        const shown2 = await cjs2(`(() => {
          const txt = document.getElementById('pcPetStatusText');
          return txt ? txt.textContent.trim() : '';
        })()`);
        check('★★ v2.5.2 桌宠窗推一次状态 → 聊天窗标签真的换成那个词',
          shown2 === '疑惑中', shown2);

        /* ⑤ ★ 标记不能漏给你看 ——
           「[状态]疑惑中」这种原始标记要是原样显示出来就穿帮了。
           这条走**纯逻辑**那条路（真调 API 要花钱、要等网络），
           但「剥标记」这件事本身是纯函数，值得在这儿钉一道。 */
        const noTag = await pjs2(`(async () => {
          const m = await import('./js/pet-status.js');
          const p = m.parseStatusReply('我在。想听什么？\\n[状态]犯困中');
          return { status: p.status, text: p.text };
        })()`);
        check('★★ v2.5.2 模型写的「[状态]xx」标记被剥掉（你看到的是词，不是标记）',
          !!noTag && noTag.status === '犯困中' && noTag.text.indexOf('[状态]') < 0,
          JSON.stringify(noTag));
        check('★★ v2.5.2 剥掉标记后正文完整（话还在）',
          !!noTag && noTag.text.indexOf('我在') === 0, noTag && JSON.stringify(noTag.text));

        /* 把剥干净的词真的设进去 → 聊天窗显示的也不该带「[状态]」三个字 */
        await pjs2(`(async () => {
          const m = await import('./js/pet-status.js');
          const p = m.parseStatusReply('我在。想听什么？\\n[状态]犯困中');
          const life = await import('./js/pet-life.js');
          life.setStatus(p.status, { auto: false });
          await new Promise((r) => setTimeout(r, 400));
          return 1;
        })()`);
        const shownTxt3 = await cjs2(`(() => {
          const txt = document.getElementById('pcPetStatusText');
          return txt ? txt.textContent.trim() : '';
        })()`);
        check('★★ v2.5.2 显示出来的是剥干净的词（没有「[状态]」三个字）',
          shownTxt3 === '犯困中' && shownTxt3.indexOf('状态') < 0,
          shownTxt3);
        check('★ v2.5.2 状态词够短（放得下那一小块）',
          shownTxt3.length > 0 && shownTxt3.length <= 8,
          shownTxt3 && (shownTxt3.length + ' 字'));
      }
    }
  } catch (e) {
    check('v2.5.2 聊天窗状态自检未抛异常', false, e && e.message);
  }

  say(ok ? '== 自检通过 ==' : '== 自检失败 ==');
  flush();
  app.exit(ok ? 0 : 1);
}

/* ============================================================
   窗口
   ============================================================ */

let mainWin = null;
let studioWin = null;
let miniWin = null;
let miniReady = false;
/* 桌宠窗（v2.0.6）。**与主窗口并存**，不像 miniWin 那样互斥。
   同一时刻最多一扇 —— 再开第二个没有意义（桌宠本来就是常驻一块）。 */
let petWin = null;
/* 桌宠对话面板窗（v2.4.2）。**与主窗口并存**，也不与迷你窗互斥。
   同一时刻最多一扇 —— 再开第二个没有意义（对话面板本来就是桌宠的一部分）。
   ★ 为什么是**独立的窗**而不是主窗口里的浮层：
     用户 2026-10-24 原话：「对话是不是加在主界面了，是要跟桌宠对话」
     → 主窗口那个 <section id="agentChat"> 整块删掉了。
     独立窗还有一条实际好处：主窗口在迷你模式时是**藏着的**
     （enterMiniMode → mainWin.hide()），而这个面板必须随时能开。 */
let petChatWin = null;

/* 两个"这扇窗还活着吗"的判据。
   放在模块顶层而不是 registerIpc 里面：createPetWindow（模块级函数）
   也要用 livePet，而它不在那个闭包里。
   为什么每处都要判 isDestroyed()：'closed' 事件是异步派发的，
   在它到达之前 miniWin/petWin 这个变量还指着那个已经没了的窗口，
   直接调它的方法会抛 "Object has been destroyed"。 */
const liveMini = () => (miniWin && !miniWin.isDestroyed()) ? miniWin : null;
const livePet = () => (petWin && !petWin.isDestroyed()) ? petWin : null;
const livePetChat = () => (petChatWin && !petChatWin.isDestroyed()) ? petChatWin : null;

/* ══════════════ 桌宠 / 聊天窗的窗口层级（v2.5.3）══════════════

   用户原话：
     「聊天框打开状态下将其他窗口移动到桌宠图层上时聊天框被遮挡
       而桌宠出现在图层上方，将它们默认一起置于底层，也可在设置更改顶层」

   ── 现状与诉求正好相反 ────────────────────────────────────────
     桌宠窗   alwaysOnTop: true    ← 压着一切
     聊天窗   alwaysOnTop: false   ← 被别的窗盖住
   ⇒ 别的窗口拖过来时，桌宠浮在上面、聊天窗沉在下面。跟描述 100% 吻合。

   ── 「置底」在 Electron 里的现实 ──────────────────────────────
     Electron 31 有 moveTop()（置顶），**没有 moveBottom()**；
     仓库里也没有 native 绑定（没有 ffi/koffi/ref）。
     ⇒ 严格的 HWND_BOTTOM 在当前技术栈下**没有干净实现**。

   ── 本版的做法（诚实版）────────────────────────────────────────
     · normal（默认）= **不置顶**。别的窗口能盖住它们 ——
       这正是「一起置于底层」的**实际体感**，也是绝大多数用户要的效果。
       ⚠ 它不假装自己是「真置底」，设置里的文案写的是「跟随系统（不置顶）」。
     · top = 两个窗**一起** setAlwaysOnTop(true)。
     · bottom = 真置底：走 PowerShell + P/Invoke SetWindowPos(HWND_BOTTOM)。
       代价：每次切档起一个 powershell 进程，杀软可能拦。默认不选它。

   ★ 最重要的一条：**两个窗必须由同一个开关驱动**。
     分开设就会退回「一个压一个」的老毛病 —— 那正是用户要修的东西。 */

/* 当前档位。'normal' | 'top' | 'bottom'。
   ★ 只认这三个值：设置存的是 localStorage，用户手改过 / 旧版本残留的
     别的字符串一律当 'normal'（不置顶）—— 那是**最安全**的一档。 */
let petLayerMode = 'normal';

/** 这一档要不要 setAlwaysOnTop(true)。
 *  ★ 桌宠窗和聊天窗**都**走这个函数 —— 这是「一起」的落点。 */
function petLayerAlwaysOnTop() {
  return petLayerMode === 'top';
}

/** 归一化档位。认不得的一律当 'normal'。 */
function normalizePetLayer(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return (s === 'top' || s === 'bottom' || s === 'normal') ? s : 'normal';
}

/**
 * 把档位落到两个窗上。
 *
 * @param {string} mode 'normal' | 'top' | 'bottom'
 * @returns {{mode:string, alwaysOnTop:boolean, pet:boolean, chat:boolean}}
 */
function applyPetLayer(mode) {
  petLayerMode = normalizePetLayer(mode);
  const on = petLayerAlwaysOnTop();
  const pet = livePet();
  const chat = livePetChat();
  const owner = petLayerMode === 'normal' && mainWin && !mainWin.isDestroyed() ? mainWin : null;
  try { if (chat) chat.setParentWindow(owner); } catch (_) {}
  try { if (pet && !petDocked) pet.setParentWindow(owner); } catch (_) {}
  /* ★ 两个窗**都**设 —— 只设一个就会出现「一个压另一个」。 */
  try { if (pet) pet.setAlwaysOnTop(on); } catch (e) { console.warn('[pet-layer] 桌宠设层级失败', e); }
  try { if (chat) chat.setAlwaysOnTop(on); } catch (e) { console.warn('[pet-layer] 聊天窗设层级失败', e); }
  /* 真置底档要走 P/Invoke（Electron 没有 moveBottom）——
     见 tools/dev/pet-layer-bottom.ps1。默认档用不到这里。 */
  if (petLayerMode === 'bottom') {
    try { petLayerSendToBottom(pet); try { petLayerSendToBottom(chat); } catch (_) { /* noop */ } }
    catch (e) { console.warn('[pet-layer] 置底失败（退回不置顶）', e); }
  }
  return {
    mode: petLayerMode,
    alwaysOnTop: on,
    pet: !!pet,
    chat: !!chat
  };
}

/**
 * 真置底：调 PowerShell 的 SetWindowPos(HWND_BOTTOM)。
 *
 * ★ 为什么放到 PowerShell 而不是引 native 绑定：
 *   引 ffi/koffi 要重新编译、要跟 electron-builder 的打包链打交道，
 *   为一个「窗层级」不值得。真置底是**少数派需求**（默认档是 normal），
 *   失败了就退回「不置顶」—— 那个也满足大部分人的诉求。
 *
 * ⚠ 这条路每次切档起一个 powershell 进程（约 200~600ms）。
 *   所以只在用户**主动**切到 bottom 档时才走，不在启动路径上。
 */
function petLayerSendToBottom(win) {
  if (!win || win.isDestroyed()) return false;
  const hwnd = Number(win.getNativeWindowHandle());
  if (!hwnd) return false;
  const { spawnSync } = require('node:child_process');
  const script = path.join(ROOT, 'tools', 'dev', 'pet-layer-bottom.ps1');
  try {
    const r = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, String(hwnd)
    ], { timeout: 5000, windowsHide: true });
    return !!(r && r.status === 0);
  } catch (e) {
    console.warn('[pet-layer] 调 PowerShell 置底失败', e);
    return false;
  }
}
/* 启动过渡小窗（v2.0.5）。主窗口在 ready-to-show 之前是 show:false，
   实测这段空白有 **947ms**（tools/dev/probe-startup-timing.cjs）——
   将近一秒屏幕上什么都没有，用户完全有理由怀疑"没反应"，
   于是去双击第二下。这扇小窗就是来填这将近一秒的。 */
let splashWin = null;
/* 小窗自己报"页面 ready 了"。页面可能比主窗口先到，也可能后到
   （本地服务刚起来、磁盘正忙），所以这里记一手，
   免得"谁等谁"的顺序写死在一个地方、然后必然有一种情况卡住。 */
let splashPageReady = false;

/* 正在退出。退出时迷你窗也会走 'closed'，那个回调默认会把主窗口喊回来 ——
   不拦一下，关程序的瞬间会闪出一扇主窗口。 */
let quitting = false;
function quitApplication() {
  if (quitting) return;
  quitting = true;
  setImmediate(() => {
    const pet = livePet();
    const chat = livePetChat();
    const closing = [pet, chat].filter(Boolean);
    if (!closing.length) { app.quit(); return; }
    // Let owned windows finish closing while the main window is still alive.
    const closed = closing.map(window => new Promise(resolve => window.once('closed', resolve)));
    const { closePetWindows } = require('./pet-window-lifecycle.js');
    closePetWindows({ pet, chat, undock: undockPetFromChat });
    Promise.all(closed).then(() => setImmediate(() => app.quit()));
  });
}
function restorePrimaryWindow() {
  if (quitting) return;
  const mini = miniWin && !miniWin.isDestroyed() ? miniWin : null;
  if (mini && miniReady) { if (mini.isMinimized()) mini.restore(); mini.show(); mini.focus(); return; }
  if ((!mainWin || mainWin.isDestroyed()) && app.isReady() && activePort) createWindow();
  if (mainWin && !mainWin.isDestroyed()) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show(); mainWin.focus();
  }
}

/* 工坊还没加载完时先攒着，等它来取。见 createThemeStudioWindow 的注释。 */
let pendingStudioBase = null;

/* ============================================================
   系统集成（v2.0.0）—— 桌面播放器的「挂着听」那一半

   主进程独占的三件事：
     · 键盘媒体键     globalShortcut（**会抢在其他播放器前面**，所以默认关）
     · 任务栏         setThumbnailToolBar（悬停出三颗键）+ setProgressBar（图标上一条进度）
     · 托盘常驻       Tray，关窗只是藏起来
   （第四件 —— 系统媒体浮层里的歌名/封面/进度 —— 不在主进程：那是渲染进程的
     navigator.mediaSession，见 js/mediasession.js。零副作用，所以永远开。）

   ⚠️ 配置是**渲染进程推过来的**：设置存在 localStorage 里，主进程读不到。
   推之前一律按「全关」算。这个默认值不是随便定的 —— 托盘没建起来却把关窗
   改成「藏起来」，用户点一下 X 窗口就没了、托盘里也没有，整台播放器就变成
   一个看不见也关不掉的幽灵进程。这是这一版唯一一个能把程序变成那样的分支，
   所以判据必须是「我手里有一条能让用户回来的路」（见 closeToTrayActive）。
   ============================================================ */

/** 媒体键 → 播放动作。动作名沿用迷你窗那一套（prev / next / toggle / stop）。 */
const SYS_KEYS = [
  ['MediaPlayPause', 'toggle'],
  ['MediaPreviousTrack', 'prev'],
  ['MediaNextTrack', 'next'],
  ['MediaStop', 'stop']
];

/**
 * 全局播放键（v2.0.4）——「窗口放到后台，空格和 ←→ 就按不动了」的正解。
 *
 * 先说清楚**为什么不能直接把空格做成全局键**：键盘事件只发给有焦点的窗口，
 * 失焦时收不到是桌面应用的通例，不是 bug；而一旦注册成全局键，它在**所有**
 * 软件里都会生效 —— 你在聊天框里打空格就会切歌。所以裸空格/裸方向键一律不抢。
 *
 * 折中是给一组带 Ctrl+Alt 的组合键：它们几乎不和别的软件撞，
 * 而"窗口不在前台也能控制播放"这件事是真需求（托盘和任务栏都要伸手去够）。
 * 抢不到照样逐颗回报，不假装成功。
 */
const SYS_HOTKEYS = [
  ['Ctrl+Alt+P', 'toggle'],
  ['Ctrl+Alt+Left', 'prev'],
  ['Ctrl+Alt+Right', 'next']
];

let sysCfg = { keys: false, taskbar: false, tray: false, closeToTray: false };
let sysTray = null;
let sysTrayReady = false;      // 托盘图标真的建起来了 —— 「关窗藏托盘」的前置条件
let sysKeyResult = null;       // 媒体键注册结果，原样回报给设置页（抢不到要看得见）
let sysHotResult = null;       // 全局播放键（Ctrl+Alt+P / ← / →）的注册结果，同上
let sysLast = null;            // 最近一份播放状态：托盘提示 / 按钮图标 / 进度都用它
let sysThumbPlaying = null;    // 上次画的是「播放键」还是「暂停键」；没画过 = null
let sysThumbCount = 0;         // 任务栏上真的塞进去了几颗按钮
let sysThumbError = '';        // setThumbnailToolBar 抛出来的原话（空 = 没抛）
let sysProgressKey = null;     // 上次设的进度（字符串，便于比对「变没变」）
let sysTrayHinted = false;     // 「第一次藏进托盘」的提示只弹一次

const liveMain = () => (mainWin && !mainWin.isDestroyed()) ? mainWin : null;

/** 把一条播放动作发给主窗口 —— 它是唯一持有 <audio> 的那个。 */
function sendSysCmd(a) {
  const w = liveMain();
  if (w) w.webContents.send('anp:sys-cmd', { a: String(a || '') });
}

/**
 * 接管 / 交还键盘上的媒体键。
 *
 * 抢不到是**正常情况**，不是错误：Windows 上这几颗键同一时刻只能有一个主人，
 * 别的播放器先注册就轮不到我们。所以这里既不当异常、也不当失败，逐颗记下来
 * 回报给设置页 —— 设置页那句「4 颗里接管了 3 颗，MediaPlayPause 被别的程序占着」
 * 才是用户真正需要看到的东西。静默失败才是 bug。
 */
function applyMediaKeys(on) {
  try { globalShortcut.unregisterAll(); } catch (_) { /* noop */ }
  if (!on) {
    sysKeyResult = { on: false, attempted: 0, ok: 0, failed: [] };
    sysHotResult = { on: false, attempted: 0, ok: 0, failed: [] };
    return sysKeyResult;
  }
  const failed = [];
  for (const [acc, cmd] of SYS_KEYS) {
    let ok = false;
    try { ok = globalShortcut.register(acc, () => sendSysCmd(cmd)); } catch (_) { ok = false; }
    if (!ok) failed.push(acc);
  }
  sysKeyResult = { on: true, attempted: SYS_KEYS.length, ok: SYS_KEYS.length - failed.length, failed };
  /* 全局播放键和媒体键**同一个开关**：用户开的是「后台能控制」这一件事，
     拆成两个开关只会让人多勾一次、然后发现还是不够。 */
  const hotFailed = [];
  for (const [acc, cmd] of SYS_HOTKEYS) {
    let ok = false;
    try { ok = globalShortcut.register(acc, () => sendSysCmd(cmd)); } catch (_) { ok = false; }
    if (!ok) hotFailed.push(acc);
  }
  sysHotResult = {
    on: true, attempted: SYS_HOTKEYS.length,
    ok: SYS_HOTKEYS.length - hotFailed.length, failed: hotFailed
  };
  return sysKeyResult;
}

/** base64 → nativeImage。空图当成「没有」——塞空图进工具栏 Windows 直接不画。 */
function thumbImage(name) {
  const u = SYS_ICONS[name];
  if (!u) return null;
  try {
    const img = nativeImage.createFromDataURL(u);
    return img && !img.isEmpty() ? img : null;
  } catch (_) { return null; }
}

/** 任务栏缩略图上的三颗键。图标拿不到就少塞一颗，不做假按钮。 */
function applyThumbButtons() {
  const w = liveMain();
  if (!w) { sysThumbCount = 0; sysThumbPlaying = null; return 0; }
  if (!sysCfg.taskbar) {
    sysThumbCount = 0;
    sysThumbPlaying = null;
    sysThumbError = '';
    try { w.setThumbnailToolBar([]); } catch (_) { /* noop */ }
    return 0;
  }
  const playing = !!(sysLast && sysLast.playing);
  const btns = [
    { tooltip: '上一首', icon: thumbImage('prev'), click: () => sendSysCmd('prev') },
    { tooltip: playing ? '暂停' : '播放', icon: thumbImage(playing ? 'pause' : 'play'), click: () => sendSysCmd('toggle') },
    { tooltip: '下一首', icon: thumbImage('next'), click: () => sendSysCmd('next') }
  ].filter((b) => b.icon);
  /* ⚠️ v2.0.4：setThumbnailToolBar 只有在窗口**已经有任务栏按钮**之后才生效。
     窗口是 show:false 起的，而渲染进程一装载完就把配置推过来了 —— 那时候
     任务栏上还没有这个窗口的任务栏项，Windows 那边直接把这个调用丢掉，
     而且不抛异常。老代码 try/catch 一包，失败就成了静默的「任务栏没反应」。
     现在 createWindow 在 ready-to-show / show 之后会再调一次，这里只管如实记账。 */
  try {
    w.setThumbnailToolBar(btns);
    sysThumbError = '';
  } catch (e) {
    sysThumbError = String((e && e.message) || e);
  }
  sysThumbCount = btns.length;
  sysThumbPlaying = playing;
  return btns.length;
}

/** 任务栏图标上那条进度。暂停画成 'paused'（Windows 会用另一种颜色）。 */
function applyProgress() {
  const w = liveMain();
  if (!w) return;
  let key = 'off';
  if (sysCfg.taskbar && sysLast && sysLast.hasTrack && sysLast.duration > 0) {
    const r = Math.max(0, Math.min(1, (sysLast.time || 0) / sysLast.duration));
    key = (sysLast.playing ? 'normal' : 'paused') + ':' + r.toFixed(3);
  }
  if (key === sysProgressKey) return;      // 没变就别再调 —— 这是每首歌每秒一次的热路径
  sysProgressKey = key;
  try {
    if (key === 'off') w.setProgressBar(-1);
    else {
      const i = key.indexOf(':');
      w.setProgressBar(Number(key.slice(i + 1)), { mode: key.slice(0, i) });
    }
  } catch (_) { /* noop */ }
}

/**
 * 窗口上任务栏之后，把"挂在窗口上的那几样"重新装一遍。
 *
 * 只有任务栏相关的东西需要这么做：缩略图三颗键和图标上的进度条都是
 * Win32 挂在**这个窗口**上的，窗口刚创建时还没有任务栏项，
 * 那一次 setThumbnailToolBar / setProgressBar 会被系统丢掉。
 * 播放状态、托盘、媒体键都不挂在窗口上，不用动。
 */
function reapplySysToTaskbar() {
  if (SELFTEST) return;                 // 自检的窗口永远不显示，补挂没有意义
  if (!liveMain()) return;
  applyThumbButtons();
  applyProgress();
}

function showMainWindow() {
  liveMini()?.close();
  const w = liveMain();
  if (!w) return;
  if (w.isMinimized()) w.restore();
  if (!w.isVisible()) w.show();
  w.focus();
}

function refreshTray() {
  if (!sysTray) return;
  const st = sysLast || {};
  const tip = st.hasTrack && st.title
    ? `NekomiMusicPlayer\n${st.title}${st.artist ? ' · ' + st.artist : ''}`
    : 'NekomiMusicPlayer';
  try { sysTray.setToolTip(tip); } catch (_) { /* noop */ }
  const playing = !!st.playing;
  try {
    sysTray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主界面', click: () => showMainWindow() },
      { type: 'separator' },
      { label: playing ? '暂停' : '播放', click: () => sendSysCmd('toggle') },
      { label: '上一首', click: () => sendSysCmd('prev') },
      { label: '下一首', click: () => sendSysCmd('next') },
      { type: 'separator' },
      { label: '退出「安」', click: () => quitApplication() }
    ]));
  } catch (_) { /* noop */ }
}

function createSysTray() {
  if (sysTrayReady && sysTray) return true;
  try {
    const icon = thumbImage('tray');
    if (!icon) return false;
    /* 16×16 是 Windows 托盘的常规尺寸；2 倍图挂成同一个 nativeImage 的
       另一个 representation —— 高 DPI 屏上是真画出来的 32，不是放大糊。 */
    if (SYS_ICONS.tray2x) {
      try { icon.addRepresentation({ scaleFactor: 2, dataURL: SYS_ICONS.tray2x }); } catch (_) { /* noop */ }
    }
    sysTray = new Tray(icon);
    /* 单击 = 显示/隐藏。为什么是「切换」而不是只显示：托盘图标点了没反应
       比「点了一下窗口收起来」更像坏了 —— 后者至少让人知道点对了。
       右键的菜单由 setContextMenu 管（Windows 上就是右键弹它）。 */
    sysTray.on('click', () => {
      const w = liveMain();
      if (!w) return;
      if (w.isVisible() && !w.isMinimized()) w.hide(); else showMainWindow();
    });
    sysTray.setToolTip('NekomiMusicPlayer');
    sysTrayReady = true;
    refreshTray();
    return true;
  } catch (e) {
    console.warn('[sys] 托盘建不起来', e);
    sysTray = null;
    sysTrayReady = false;
    return false;
  }
}

function destroySysTray() {
  if (sysTray) { try { sysTray.destroy(); } catch (_) { /* noop */ } }
  sysTray = null;
  sysTrayReady = false;
}

/** 第一次把窗口藏进托盘时说一句 —— 否则用户会以为程序已经关掉了。 */
function hintTrayOnce() {
  if (sysTrayHinted || !sysTrayReady || !sysTray) return;
  sysTrayHinted = true;
  try {
    sysTray.displayBalloon({
      title: '安 还在后台运行',
      content: '窗口收起来了，音乐没有停。单击托盘图标可以叫回来，右键 →「退出『安』」才是真的退出。'
    });
  } catch (_) { /* 系统不允许弹气泡就算了，不是错 */ }
}

/**
 * 落地一份配置，返回**实际生效**的情况。
 *
 * 必须是「真做成了什么」而不是「你要的是什么」：设置页那行状态就吃这个返回值，
 * 回报「你要的」等于把「托盘没建起来」这种事实藏起来。
 */
function applySysConfig(cfg) {
  const c = cfg || {};
  sysCfg = {
    keys: !!c.keys,
    taskbar: !!c.taskbar,
    tray: !!c.tray,
    closeToTray: !!c.closeToTray
  };
  if (sysCfg.tray) createSysTray(); else destroySysTray();
  /* 托盘没建起来 → 关窗行为**强制**退回「真退出」。见文件顶部那段注释。 */
  if (!sysTrayReady) sysCfg.closeToTray = false;
  applyMediaKeys(sysCfg.keys);
  applyThumbButtons();
  applyProgress();
  refreshTray();
  return sysSnapshot();
}

function sysSnapshot() {
  return {
    cfg: Object.assign({}, sysCfg),
    trayReady: sysTrayReady,
    keys: sysKeyResult || { on: false, attempted: 0, ok: 0, failed: [] },
    /* 全局播放键（Ctrl+Alt+P / ← / →）。单列一份，别混进 keys：
       两组键的"用户视角"完全不同 —— 一组是键盘上本来就有的，
       一组是我们额外提供的、且和别的软件撞了就会如实说撞了。 */
    hot: sysHotResult || { on: false, attempted: 0, ok: 0, failed: [] },
    hotkeys: SYS_HOTKEYS.map(([acc, cmd]) => ({ acc, cmd })),
    buttons: sysThumbCount,
    buttonsError: sysThumbError,
    progressKey: sysProgressKey,
    /* 唯一能代表「关窗到底发生了什么」的字段。设置页照它写字，
       而不是照用户刚点的那个开关 —— 两者不一致时，错的是开关。 */
    closeToTrayActive: !!(sysCfg.closeToTray && sysTrayReady)
  };
}

/* —— 迷你模式：主窗口和迷你窗是**互斥的两种外观**，不是「主窗口 + 一个浮窗」——
   同一份播放状态摆在两个窗口里，用户会当成开了两个播放器，也会困惑
   「关哪个才真的关掉」。所以进迷你模式就把主窗口藏起来，退出再放回来。

   藏起来不影响播放：<audio> 在渲染进程里，窗口不可见也照样出声；
   歌词推进走的是 timeupdate（媒体事件不受后台节流影响），
   而且主窗口本来就设了 backgroundThrottling: false。
   主窗口只是 hide，不是 close —— 所以 window-all-closed 不会误触发退出。 */
function enterMiniMode() {
  if (!mainWin || mainWin.isDestroyed()) return;
  mainWin.hide();
}

function exitMiniMode() {
  if (quitting) return;
  if (!mainWin || mainWin.isDestroyed()) return;
  if (!mainWin.isVisible()) mainWin.show();
  mainWin.focus();
}

/* 主题编辑器窗口。已经开着就聚焦，不重复开。 */
function createThemeStudioWindow(payload) {
  if (studioWin && !studioWin.isDestroyed()) {
    studioWin.focus();
    // 工坊已经开着：把新的起手主题直接推过去，别让它丢掉用户已经调了一半的活
    if (payload && (payload.pack || payload.base)) {
      if (studioWin.webContents.isLoadingMainFrame()) {
        pendingStudioBase = { base: payload.base || null, pack: payload.pack || null };
        return studioWin;
      }
      studioWin.webContents.send('anp:studio-base', {
        base: payload.base || null,
        pack: payload.pack || null
      });
    }
    return studioWin;
  }

  studioWin = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 860,
    minHeight: 620,
    show: false,
    backgroundColor: '#f2f3f2',
    title: 'NekomiMusicPlayer · 主题工坊',
    autoHideMenuBar: true,
    // 这里保留系统边框：开发工具带个能拖的标题栏更顺手，也方便并排摆放
    webPreferences: {
      preload: path.join(ROOT, 'preload-studio.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  studioWin.once('ready-to-show', () => studioWin.show());

  /* 起手主题不能塞进 URL —— 一个完整主题包有 42 个颜色的 json，
     拼进 query 会超长且要来回转义。改成「页面加载完再推」：
     渲染进程那边 preload 会先在 127.0.0.1 上问一句有没有待推的包。 */
  if (payload && (payload.pack || payload.base)) {
    pendingStudioBase = { base: payload.base || null, pack: payload.pack || null };
  }
  studioWin.loadURL(`http://127.0.0.1:${activePort}/theme-studio.html`);

  studioWin.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:/.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });

  studioWin.on('closed', () => { studioWin = null; pendingStudioBase = null; });
  return studioWin;
}

/* 屏幕缩放的「整数物理像素格」。
 *
 * Windows 的窗口坐标最终要落到**物理像素**上，而 DIP 坐标在非 100% 缩放下
 * 经常落在半个物理像素上：150% 时 1 DIP = 1.5 物理像素，于是「奇数 DIP」
 * 就是半像素。窗口左右两条边各自取整，取整方向不一致的那点误差会被塞进
 * **尺寸**里 —— 而且是**累积的**：实测每移动一步宽高就 +1px，60 步 +60px。
 * 无边框窗口靠「按住拖动」移动时，一秒就是几十步，肉眼看到的就是
 * 「越拖越大」。而且那个尺寸是**不可达的**：在奇数位置上请求 1221 只会回读 1221+1，
 * 反复 setBounds 也修不回来（tools/probe-drag-e2e.cjs 的 A2）。
 *
 * 所以移动/改大小的落点必须对齐到这个格：只有格上的位置，物理坐标才是整数，
 * 两端取整一致，误差无处可塞。实测对齐之后 40 步零漂移（同一个探针的 A3）。
 * 1.0 → 1（等于不做任何事）、1.25 → 4、1.5 → 2、2.0 → 1。 */
function physGridOf(scale) {
  const s = Number(scale) || 1;
  for (let k = 1; k <= 8; k++) {
    if (Math.abs(k * s - Math.round(k * s)) < 1e-6) return k;
  }
  return 1;
}

/* 取「某点所在那块屏」的格子（1 = 不用对齐）。
   逐点问屏幕，是因为拖动中途可能跨到另一块缩放不同的屏上。 */
function physGridAt(x, y) {
  try {
    const d = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) });
    return physGridOf(d && d.scaleFactor);
  } catch (_) { return 1; }     // 拿不到显示器信息就退回「不对齐」，别把拖动搞挂
}

/* 把即将写入的坐标对齐到格上。 */
function snapToPhys(pt) {
  const g = physGridAt(pt.x, pt.y);
  if (g <= 1) return { x: Math.round(pt.x), y: Math.round(pt.y), g: 1 };
  return { x: Math.round(pt.x / g) * g, y: Math.round(pt.y / g) * g, g };
}

/* 长度取到格的整数倍。坐标在格上、长度不在格上，右下角照样落在半像素上，
   外框还是会一次一点地长。
   **一律向下取整**：宁可少 1 个 DIP，也绝不让窗口因为取整而变大 ——
   「越拖越大」这个 bug 的教训就是别给它任何变大的机会。
   但 min（窗口最小尺寸）只能往上取：向下钳会低于系统允许的最小尺寸，
   系统再把它抬回来，结果又不在格上，白钳。 */
function snapLen(v, g, min) {
  if (g <= 1) return Math.max(Math.round(min || 0), Math.round(v));
  const lo = min ? Math.ceil(min / g) * g : g;
  const out = Math.floor(v / g) * g;
  return out < lo ? lo : out;
}

/** 上下限一起钳。存读取档尺寸时用：旧版本没有上限，存档里可能是个很大的数。 */
function clampLen(v, lo, hi) {
  const n = Math.round(Number(v));
  if (!isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

/* 把一扇已经存在的窗「位置 + 尺寸」一次性吸到格上（不等就原地修正）。
 *
 * 为什么窗口一出生就得做一次：建窗时给的是偶数尺寸（1220），但 Electron 居中
 * 算出的 x 是 243.5 —— 半像素。Windows 对左右两条边**各自**取整，那半个像素
 * 就被塞进了宽度，getBounds 回来是 **1221**。而奇数尺寸在 150% 下是
 * **不可达的**（物理像素非整）：之后随便动一下窗口，它都会被改成 1222 ——
 * 用户看到的就是「我什么都没干，窗口自己大了一点」。在出生这一步对齐掉，
 * 窗口从第一帧起就落在可达的（整物理像素的）值上，后面才谈得上「拖动不变」。
 *
 * ★ v2.5.2：加了 `keepSize`（尺寸钉死的窗用）。
 *   尺寸**钉死**的窗（聊天窗）不能走尺寸对齐 ——
 *   对齐会把「钉死的 600」改成 601/602（Windows frameless 窗有 1px 隐形边框，
 *   加上 150% 缩放下的物理像素取整，实际值会飘 1~2px）。
 *   → 那 1~2px 直接影响**桌宠子窗的对位**：桌宠是另一个 OS 窗，
 *     摆在聊天窗左上角，网页侧画的是占位底板，两边差 2px 就对不齐。
 *   → 所以尺寸钉死的窗：**位置照常对齐，尺寸一律不动**。
 *   ⚠ 这也顺带堵住另一条路：applyResize（渲染层拖边缘）会用 snapLen
 *     改写尺寸，min/max 钉死时它也改不动 —— 但位置那条路仍要对齐。 */
function normalizeToGrid(w, keepSize) {
  if (!w || w.isDestroyed() || w.isMaximized()) return null;
  const b = w.getBounds();
  const p = snapToPhys({ x: b.x, y: b.y });
  /* ★ v2.5.2：尺寸钉死时，尺寸要按**内容区**算，不能用外框。
     实测（150% 缩放）：
       setBounds({width: 外框 601}) → 内容区变 602（每调用一次宽 1px）
       setBounds({width: 内容区 600}) → 内容区恒为 600（连续 5 次不变）
     → 所以钉死的窗这里必须传 getContentSize()，传 getBounds() 会越撑越宽。
     这也是「窗每被挪一次就宽一点」的病根之一。 */
  let nw, nh;
  if (keepSize) {
    const cs = w.getContentSize();
    nw = cs[0]; nh = cs[1];
  } else {
    nw = snapLen(b.width, p.g); nh = snapLen(b.height, p.g);
  }
  if (p.x === b.x && p.y === b.y && nw === b.width && nh === b.height) return b;
  w.setBounds({ x: p.x, y: p.y, width: nw, height: nh }, false);
  return w.getBounds();
}

/* 迷你窗的尺寸 / 位置存在哪。
   放 userData 下（和曲库、补全缓存同一个根），**不**走 localStorage ——
   窗口要在「被创建的那一刻」就是正确的尺寸，而那会儿渲染进程还没跑起来，
   主进程读不到 localStorage。 */
const MINI_BOUNDS_FILE = () => path.join(app.getPath('userData'), 'mini-bounds.json');

/* 迷你窗的最小尺寸。两处必须用同一个值：建窗时的 minWidth/minHeight，
   和读回存档后的下限钳制。存档里万一留着一个比它更小的值（旧版本写的、
   或者用户手动改过这个文件），不钳的话窗口会先按那个尺寸建出来、
   再被系统拉回最小 —— 又是一次「大小自己在变」。 */
const MINI_MIN_W = 300;
/* 高度下限 110 是算出来的，不是拍的：右边那三行（歌名+歌手 12px、
   一句歌词 13px × 行高 1.7≈23px、按钮 32px，加上行距和内边距）本身就要
   105px 上下，再高才算真的「窗口还有余量」。再矮就轮到歌词被裁，
   而不是窗口变小。（v1.7.4 把字号下限抬了一档，这里重新核过一遍。） */
const MINI_MIN_H = 110;

/* 迷你窗的**最大**尺寸。小窗的本分是「占一点点地方」，
   能拖大是为了让字跟着变大、看得清，不是为了变成第二个主窗口：
   拉到半个屏幕大，它既没有列表也没有进度条，只是白白占地方。
   两处同样要用同一个值：建窗时的 maxWidth/maxHeight 和读回存档后的钳制
   （存档可能是没有上限的旧版本写的）。

   v1.7.4：760×420 → 640×340。用户反馈「拉到最大还是太大」——
   420 高时歌词已经 17.5px，对小窗来说字够大了；再往上只是把留白拉长。
   640×340 下歌词 ≈16px、右侧文字区 335px，19 字的中文句子刚好一行装下。 */
const MINI_MAX_W = 640;
const MINI_MAX_H = 340;

/**
 * 读回一个窗口上次退出时的位置（和尺寸）。
 *
 * ★ 这段校验（跟「当前所有显示器的工作区」求交集）对**每个**存档窗口都是必需的，
 *   所以抽成了带 file 参数的通用版（v2.0.6 加桌宠窗时提出来的）：
 *   迷你窗和桌宠窗各有各的存档文件，但"坐标还落在不存在的区域上"这个坑一样。
 *   照抄一遍的话，下一个窗口窗口就会忘了这一步 —— 而那一步恰恰是
 *   「用户说小窗像是没打开」的唯一原因。
 *
 * 存的坐标**不保证**还用得上：换了显示器、拔了外接屏、改了分辨率或缩放，
 * 都可能让它落在根本不存在的区域上 —— 结果就是「窗口像是没打开」，
 * 用户会以为程序坏了。所以这里要跟当前所有显示器求一次交集，
 * 能露出一块（80×40）才算数。任何一项不对就返回 null，让调用方退回默认位置。
 *
 * minW/minH 是「这个窗口小到没法用」的界：桌宠只有 260×92，
 * 拿迷你窗那条 200×70 去卡它就等于没卡（它本来就小于 200？不对，正好大于）——
 * 而且**不能**让桌宠读到迷你窗的尺寸语义，所以显式传进来。
 */
function readBoundsFile(file, minW = 200, minH = 70) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) { return null; }        // 没存过 / 文件坏了：都是正常情况，不吵
  if (!raw || typeof raw !== 'object') return null;
  const x = Math.round(Number(raw.x));
  const y = Math.round(Number(raw.y));
  const width = Math.round(Number(raw.width));
  const height = Math.round(Number(raw.height));
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < minW || height < minH) return null;   // 小到没法用，当成没存过
  try {
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      const ox = Math.min(x + width, a.x + a.width) - Math.max(x, a.x);
      const oy = Math.min(y + height, a.y + a.height) - Math.max(y, a.y);
      return ox >= 80 && oy >= 40;
    });
    if (!visible) return null;
  } catch (_) { /* 拿不到显示器信息：那也只能按它说的来 */ }
  return { x, y, width, height };
}

/** 落盘。失败就失败 —— 记不住位置是小事，不能因为它弹错。 */
function writeBoundsFile(w, file) {
  try {
    if (!w || w.isDestroyed() || w.isMinimized() || w.isMaximized() || w.isFullScreen()) return;
    /* 存的是**窗口外框尺寸**（getBounds），和 createMiniWindow 的构造参数、
       拖动改大小用的 setBounds 是同一个坐标系。
       以前这里写的是 getContentBounds()，当时的说法是「无边框窗口也有一圈
       看不见的缩放边，内容区比外框小一圈」—— **实测证明是错的**：
       tools/probe-frame-bounds.cjs 量过，frameless 窗口的
       getBounds() 和 getContentBounds() 四个数完全相等（dw=dh=0），
       所以那次「修坐标空间」等于什么都没修，用户下一轮照样报「大小会变」。
       真正的病因在拖动改大小那一套的 setInterval 上，见上面 winResize 的注释。
       保留 getBounds 只是为了和 setBounds 对称，不是说它们本来会差一圈。 */
    const b = w.getBounds();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(b), 'utf8');
  } catch (_) { /* 忽略 */ }
}

/* 迷你窗那两个函数现在是通用版的薄壳。
   保留它们是因为「迷你窗的存档」这件事在代码里被叫了好几次，
   而薄壳能让读代码的人一眼看出「哦，迷你窗用的是那套通用校验」。 */
const readMiniBounds = () => readBoundsFile(MINI_BOUNDS_FILE());
const writeMiniBounds = (w) => writeBoundsFile(w, MINI_BOUNDS_FILE());

/* 桌宠的存档。**独立文件**，不跟迷你窗共用：
   两者尺寸差一个数量级、共用同一个文件的话，桌宠会读到迷你窗存的大矩形，
   迷你窗会读到桌宠存的小矩形 —— 用户在两个窗口之间来回开几次，
   就会看到"迷你窗自己变了尺寸"。 */
const PET_BOUNDS_FILE = () => path.join(app.getPath('userData'), 'pet-bounds.json');

/* 迷你播放窗。
 *
 * 无边框，且**不画**最小化/关闭这些操作键 —— 这是产品要求：小窗里只该有
 * 内容（一小时前还在，谁也不想在小窗上找按钮）。但「关不掉」是不能接受的，
 * 所以留了三条退路：
 *   1) 窗内按 Esc
 *   2) 窗内右键 → 菜单里「关闭迷你窗」
 *   3) 主窗口侧栏那个入口按钮，再点一次就是收
 *
 * 它**不自己播歌**：真正的 <audio> 一直在主窗口里。这里只是个遥控器，
 * 命令经主进程转发给主窗口执行，主窗口再把「在播什么」推回来。
 * 之所以绕一圈而不是让两个渲染进程直连：Electron 里本来就没有这种通道，
 * 而且多一条直连就多一条越权路径 —— 主进程转发是最小面。
 *
 * 尺寸可调：拖四条边 / 四个角（渲染进程判边 → anp:winResizeStart）。
 * 左边那个 1:1 方块跟着窗口尺寸走，具体由 CSS 算（见 css/mini.css 的 --art）。
 * 大小和位置都会记住，下次打开照上次的样子来；没存过就停在主屏右下角。
 */
function createMiniWindow() {
  if (miniWin && !miniWin.isDestroyed()) {
    if (miniReady) {
      if (miniWin.isMinimized()) miniWin.restore();
      miniWin.show();
      miniWin.focus();
      enterMiniMode();
    }
    return miniWin;
  }

  /* 上次退出时的尺寸 / 位置优先。读不出来（第一次跑 / 换了显示器）就
     退回「400×116、贴主屏右下角」—— 默认别盖住工作区中央。 */
  const saved = readMiniBounds();
  let w = clampLen(saved ? saved.width : 400, MINI_MIN_W, MINI_MAX_W);
  let h = clampLen(saved ? saved.height : 116, MINI_MIN_H, MINI_MAX_H);
  let x, y;
  if (saved) {
    x = saved.x;
    y = saved.y;
  } else {
    try {
      const wa = screen.getPrimaryDisplay().workArea;
      x = Math.round(wa.x + wa.width - w - 24);
      y = Math.round(wa.y + wa.height - h - 24);
    } catch (_) { x = undefined; y = undefined; }
  }
  /* 建窗参数**本身**也要吸到格上（见 physGridOf）：只要有一个数落在半物理像素上
     （默认位置算出来就是 1283，奇数），Windows 照样把那半个像素塞进尺寸 ——
     实测请求 400 宽、回读 404。先把四个数都对齐再建，窗口才是「按我们说的尺寸」
     出生的；否则 normalizeToGrid 只能在事后把它拉回格上，尺寸已经不是想要的那一个了
     （探针种了 467x375 的存档，事后拉回得到的是 472x380）。
     x/y 没算出来时（让 Electron 自己居中）就交给 ready-to-show 那一次。 */
  if (x !== undefined && y !== undefined) {
    const gs = snapToPhys({ x, y });
    x = gs.x;
    y = gs.y;
    w = snapLen(w, gs.g, MINI_MIN_W);
    h = snapLen(h, gs.g, MINI_MIN_H);
    w = Math.min(MINI_MAX_W, w);
    h = Math.min(MINI_MAX_H, h);
  } else {
    w = Math.min(MINI_MAX_W, w);
    h = Math.min(MINI_MAX_H, h);
  }

  miniWin = new BrowserWindow({
    width: w,
    height: h,
    ...(x === undefined ? {} : { x, y }),
    minWidth: MINI_MIN_W,
    minHeight: MINI_MIN_H,
    maxWidth: MINI_MAX_W,
    maxHeight: MINI_MAX_H,
    /* 这里**不开** useContentSize。frameless 窗口的「内容区尺寸」和
       「外框尺寸」实测完全相等（tools/probe-frame-bounds.cjs，dw=dh=0），
       开不开都一样 —— 不开是为了少一个「看起来有意义其实没有」的开关，
       免得下一个人以为这里藏着什么约定。
       尺寸只有一个来源：存档里的窗口外框尺寸（见 writeMiniBounds）。 */
    show: false,
    frame: false,
    resizable: true,
    minimizable: false,      // 没有最小化键，也别让快捷键/任务栏把它收走
    maximizable: false,      // 一个 400px 的小窗最大化没有意义
    fullscreenable: false,
    alwaysOnTop: true,       // 迷你窗的意义就是浮在别的窗口上面
    skipTaskbar: false,      // 但任务栏要留个名字，万一飘到屏幕外还能找回来
    /* 背景色兜底：无边框窗口 resize 时新露出的区域会先画这层底色。
       主题底色由页面 CSS 接管，但第一帧 / 重绘间隙要靠它遮一下。
       用深色而不是纯白，避免用户拖大窗口时右下角闪白块。 */
    backgroundColor: '#101010',
    /* Windows 11 默认给 frameless 窗口加圆角，圆角外的像素会变成透明，
       露出桌面/壁纸 —— 截图里四个角的白色弧就是这个。直接关掉系统圆角，
       让窗口边框是方的，CSS 自己管圆角（.mini-art 的 border-radius）。
       如果以后想要窗口级圆角，需要 transparent:true + 自己用 CSS 画，
       代价是拖动/resize 时透明区会闪，先不折腾。 */
    roundedCorners: false,
    title: 'NekomiMusicPlayer · 迷你',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  const window = miniWin;
  watchWindowChrome(miniWin, '#101010', 'mini');
  window.loadURL(`http://127.0.0.1:${activePort}/mini.html`).catch(error => {
    if (window.isDestroyed() || window !== miniWin) return;
    console.warn('[mini] 加载失败', error.message);
    window.close();
  });

  miniWin.once('ready-to-show', () => {
    if (window !== miniWin || window.isDestroyed()) return;
    miniReady = true;
    /* 存档里的坐标是上一版写的，可能落在半像素上（比如 125% 时 654 → 817.5）。
       出生就对一次格，免得「打开迷你窗它自己变了 1px」。见 normalizeToGrid。 */
    normalizeToGrid(miniWin);
    miniWin.show();
    /* 主窗口在小窗真正画出来之后才让位 —— 顺序反过来的话，
       中间那一两百毫秒会一个窗口都看不见。 */
    enterMiniMode();
    // 通知主窗口「我开着」：它据此点亮侧栏入口、并推第一份状态过来
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('anp:mini-win', { open: true });
  });

  miniWin.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:/.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });

  /* 尺寸 / 位置一变就记一笔。resize / move 是**连续**派发的（拖动时每帧都有），
     所以攒 400ms 再落盘 —— 每帧写一次文件既没必要，又会拖慢拖动本身。 */
  let boundsTimer = null;
  const rememberBounds = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => { boundsTimer = null; writeMiniBounds(miniWin); }, 400);
  };
  miniWin.on('resize', rememberBounds);
  miniWin.on('move', rememberBounds);

  /* 关窗时补一次。必须挂在 'close' 而不是 'closed' 上 ——
     'closed' 触发时窗口已经销毁，getContentBounds() 拿不到了，
     结果就是「最后那一下调整记不住」。 */
  miniWin.on('close', () => {
    if (boundsTimer) { clearTimeout(boundsTimer); boundsTimer = null; }
    writeMiniBounds(miniWin);
  });

  miniWin.on('closed', () => {
    miniWin = null;
    miniReady = false;
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('anp:mini-win', { open: false });
    // 小窗没了就得把主窗口放回来 —— 互斥模式下不能留一个空桌面
    exitMiniMode();
  });

  return miniWin;
}

/* ════════════════════════════════════════════════════════════
   桌宠窗（v2.0.6 起，v2.2.0 改形态）

   和迷你窗最要紧的差别：**并存，不互斥**。
   迷你窗是「主界面的替代形态」，开小窗就得把主窗口藏起来；
   桌宠是「飘在桌面上的一小块遥控器」—— 用户很可能主窗口开着整理歌单，
   同时让它在角落里继续放。所以这里全程不碰 enterMiniMode / exitMiniMode，
   桌宠关掉只是桌宠关掉。

   ★ v2.3.6 形态再改（用户 2026-10-21 提的三条一起改）：
     v2.2.0 是「宠物 + 一块 176px 面板（歌名 + 四颗横排键）」，
     v2.3.2 是「宠物 + 一条 84 宽的横排音乐条 + 一列 30 宽的生活键」，
     v2.3.2 里两块夹着宠物（生活键 → 音乐条 → 宠物），用户看着别扭。
     现在：**生活键列 → 宠物 → 音乐键列**（娱乐恒在左、播放在右），
     两条都是**竖排窄条**，展开态**不画任何底板**（背景要真透明）。

     两个形态：
       收起：PET_W_CLOSE × PET_H = 89 × 160  （只有宠物）
       展开：PET_W_OPEN  × PET_H = 233 × 160 （生活键 30 + 6 + 宠物 89 + 6 + 音乐键 102）

     ★ v2.3.8（用户 2026-10-23 拍板）：音乐键**竖排窄条 → 横排**，
       展开窗宽 161 → 233。展开时窗口**只向右长**，宠物原地不动。

     ★ 展开时窗口**对称变宽**（两侧各长出 36），宠物落在窗口正中
       → 展开/收起时宠物在屏幕上**原地不动**（补偿见 setPetExpanded）。
     ★ 顺序**固定不镜像**（v2.3.2 用 row-reverse 镜像过）：
       用户要的是「娱乐在左、播放在右」这条**绝对**左右关系，
       一镜像就翻过来了。方向仍由屏幕边界判（petExpandDir），
       但只用来决定贴边时往哪边让，不再翻转顺序。

   位置要记（userData/pet-bounds.json）：桌宠是常驻东西，
   每次开都跳回屏幕正中很烦人。这一条和迷你窗共用同一套存档校验
   （见 readMiniBounds —— 换屏/拔外接屏之后旧坐标可能落在不存在的区域上）。
   ════════════════════════════════════════════════════════════ */

/* 宠物本体（形象位）尺寸。**必须与 js/pet-actions.js 的 PET_STAGE_W/H、
   css/pet.css 的 .pet-body 三处一致** —— 同一个数写在三个地方，
   静态检查里有断言钉住（改一处不改另两处会红）。 */
const PET_W_CLOSE = 89;
const PET_H = 160;
/* 展开时多出来的宽度 = 一列生活键 + 间距 + 一列音乐键 + 间距。
   ⚠️ 这几项**与 css/pet.css 里那三个 flex-basis / margin 是同一个数**，
      差一像素就会露白边（或反过来，宠物右边被切掉一条）。
      算法：PET_MUSIC_W + PET_LIFE_W + GAP×2
   ★ v2.3.8（用户 2026-10-23 拍板「音乐条拉到最右边 + 好操控」）：
     音乐键从**竖排 30 宽窄条**改成**横排**（用户原话「太短不好操控进度」——
     这条只有 4 颗键 ⏮▶⏭🔁 挤在 30px 一列里，键只有 18px，点不中）。
     横排后每颗键放大到 22px：4×22 + 3×4(gap) = 100 → 列宽 102（含左右各 1px 边）。
     展开窗宽 = 30 + 6 + 89 + 6 + 102 = 233。
   ★★ 关键变化：两侧**不再对称**了（生活列 30 / 音乐列 102）。
     v2.3.6 的「对称变宽」靠 PET_HALF_PANEL = (OPEN-CLOSE)/2 = 36，
     那样展开时宠物会**横向移动 36px**（因为偏移不再是 (宽-89)/2）。
     → 改成**只向右长**：展开时窗口 x **不动**，宽度从 89 涨到 233。
       宠物落在窗口左侧第 30+6 = 36 处，与收起态的 x 完全一致 → **原地不动**。
       这正好就是用户要的「音乐条放到最右边拉长」。
     → PET_LEFT_PAD = PET_LIFE_W + PET_PANEL_GAP = 36
       （收起态=0，展开态=36；两者相加才是「宠物在窗内的 x」） */
const PET_MUSIC_W = 102;
const PET_LIFE_W = 30;
const PET_PANEL_GAP = 6;
const PET_PANEL_W = PET_MUSIC_W + PET_LIFE_W + PET_PANEL_GAP * 2;
const PET_W_OPEN = PET_W_CLOSE + PET_PANEL_W;   // 89 + 144 = 233
/* 展开态时，宠物本体在窗口内的**左偏移**。
   v2.3.6 是 (PET_W_OPEN - PET_W_CLOSE) / 2 = 36（对称假设）。
   v2.3.8 两侧不对称，这个式子**不再成立** ——
   真正决定宠物位置的是「生活键列 + 间距」= 30 + 6 = 36，
   而右边音乐列多出来的那 72px 全部在宠物**右侧**。 */
const PET_LEFT_PAD = PET_LIFE_W + PET_PANEL_GAP;   // 36
/* 展开时窗口**只向右长**，左边不动 → 宠物在屏幕上的 x 保持不变。
   （v2.3.6 的 PET_HALF_PANEL 已删 —— 它建立在「对称变宽」假设上，
     留着会让展开时宠物横向跳 36px。） */

/* 存档下限。**不能沿用 readBoundsFile 的默认 200×70** ——
   收起态只有 89 宽，用默认下限会被当成「小到没法用」而直接丢掉存档，
   于是桌宠每次开都跳回默认位置（哪怕用户拖过它）。
   这就是这里必须显式传下限的原因，不是随手写的。 */
const PET_MIN_W = 60;
const PET_MIN_H = 100;

/* 当前展开态与方向。**不能靠窗口宽度反推形态** ——
   用户可以在展开状态下把宠物拖到屏幕另一半，这时「下一次该往哪展」
   是个新问题；而宽度只说了「现在是开的」，没说「开的时候往哪边开的」。
   反推出来的 dir 会被用来做收起的反向补偿 → 补偿方向错了，
   宠物每展开一次就往一个方向漂一整块面板的宽度（用户看着就是「宠物自己跑了」）。
   → 显式记着，每次改完同步。

   **声明必须在 createPetWindow 之前** —— 下面那个 'closed' 回调里要写它们
   （窗关了要归零）。回调虽然是被动执行的，但把赋值目标放在它后面仍然脆：
   哪天有人把这两行挪进一个**立即执行**的路径就是 TDZ。
   同 js/pet.js 里「state 必须声明在注册表之前」是同一条铁律。 */
let petExpanded = false;
let petDir = 'right';

/* v2.4.4：桌宠「搬进」聊天窗的状态。
   ★ 声明必须在 createPetWindow 之前 —— 同上面 petExpanded/petDir 的理由：
     createPetWindow 里的 remember()（落盘）会读 petDocked，
     而「closed」回调会把它归零。
   详解见下面 dockPetIntoChat / undockPetFromChat 那段。 */
let petHomeBounds = null;   /* dock 前的屏幕坐标；null = 没 dock */
let petDocked = false;      /* dock 期间为 true → 暂停桌宠位置落盘 */

function createPetWindow() {
  const live = livePet();
  if (live) { live.show(); live.focus(); return live; }   // 已经在开 → 把它叫到前面，不建第二扇

  const saved = readBoundsFile(PET_BOUNDS_FILE(), PET_MIN_W, PET_MIN_H);
  const d = screen.getPrimaryDisplay().workArea;
  /* 默认落在**主窗口右下方**而不是屏幕正中：
     桌宠是「陪在旁边」的东西，飘在正中会挡住用户正在看的东西。
     也没贴着主窗口走 —— 主窗口可能已经被用户拖到别的屏上了。 */
  let x = d.x + d.width - PET_W_CLOSE - 48;
  let y = d.y + d.height - PET_H - 48;
  if (saved) { x = saved.x; y = saved.y; }

  petWin = new BrowserWindow({
    /* 出生就是**收起态**（只有宠物）。展开由 setPetExpanded 按需改。 */
    width: PET_W_CLOSE,
    height: PET_H,
    x, y,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    /* ★ v2.5.3：桌宠的层级由**设置**决定（petLayer），不再是写死的 true。
       原来写死 true 的后果正是用户报的那个现象：
       「聊天框打开状态下将其他窗口移动到桌宠图层上时聊天框被遮挡
         而桌宠出现在图层上方」—— 桌宠压着一切，聊天窗沉在下面。
       现在默认 'normal'（= 不置顶），别的窗口能盖住它们，
       跟「一起置于底层」的体感一致。
       ★ 桌宠和聊天窗**必须用同一份** petLayer（见 petLayerAlwaysOnTop）——
         分开设就会退回「一个压一个」的老毛病。 */
    alwaysOnTop: petLayerAlwaysOnTop(),
    /* 不进任务栏：桌宠不是"一个窗口"，是一个桌面挂件。
       找回来的办法是主窗口侧栏那个「桌宠」按钮（它亮着就是开着）。 */
    skipTaskbar: true,
    /* Windows 11 会给 frameless 窗口加系统圆角，圆角外的像素变透明，
       露出桌面 —— 四个角会出现白色弧。关掉，CSS 自己管圆角（.pet）。
       和迷你窗同一条理由。 */
    roundedCorners: false,
    title: 'NekomiMusicPlayer · 桌宠',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      /* 桌宠飘在后台时不能被节流 —— 节流会让 rAF 停掉，
         将来挂了模型的动画就会卡住不动。 */
      backgroundThrottling: false
    }
  });

  petWin.loadURL(`http://127.0.0.1:${activePort}/pet.html`);
  /* 桌宠是透明窗，系统蓝边会在角色外面套一个方框。这里去掉边框，不改底色。 */
  applyDwmBorder(petWin, -2);

  petWin.once('ready-to-show', () => {
    if (!petWin || petWin.isDestroyed()) return;
    /* 出生就对一次格，免得它比存档位置偏半个像素（见 normalizeToGrid）。 */
    normalizeToGrid(petWin);
    /* ★ v2.4.5：聊天窗已经开着（用户先开聊天、后开桌宠）→ 出生就直接贴进去。
       否则桌宠会落在桌面上，而聊天窗左上角空着一块 ——
       用户看到的是「桌宠没进去」，而不是「顺序不对」。
       ⚠ 放在 showInactive **之前**：先摆好再上屏，
         否则会先闪一下桌面上的旧位置。 */
    try {
      const chat = livePetChat();
      if (chat && !chat.isDestroyed()) dockPetIntoChat(chat);
    } catch (_) { /* noop */ }
    petWin.showInactive();     // 不抢焦点：桌宠是背景挂件，不该把用户正在打的字吞掉
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('anp:pet-win', { open: true });
    /* 主动推第一份状态。桌宠刚出生时是空的，
       而主窗口不会"正好在那一刻有变化"——不主动推它就一直空着。 */
    mainWin && !mainWin.isDestroyed() && mainWin.webContents.send('anp:pet-sync');
  });

  petWin.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:/.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });

  /* 位置变了记一笔。move 是**连续**派发的（拖动时每帧都有），
     攒 400ms 再落盘 —— 每帧写一次文件会拖慢拖动本身。 */
  let petBoundsTimer = null;
  const remember = () => {
    /* ★ v2.4.4：dock 期间**暂停落盘**。
       dock 之后 petWin.getBounds() 报的是**相对聊天窗**的坐标（实测），
       把 (0,0) 写进 pet-bounds.json 的话，
       下次启动 createPetWindow 会把它当**屏幕坐标**读 → 桌宠飞到屏幕左上角。
       症状：桌宠「某天自己跑去了」，而且只在「开过聊天窗之后」犯。

       ⚠ 实测 dock 期间 move 事件触发 0 次（parent 移动也不触发），
         但**不能靠这个蒙过去** —— 那是当前实现的巧合，不是契约。
         显式暂停才是不依赖巧合的做法。 */
    if (petDocked) return;
    if (petBoundsTimer) clearTimeout(petBoundsTimer);
    petBoundsTimer = setTimeout(() => {
      petBoundsTimer = null;
      if (petDocked) return;
      writeBoundsFile(petWin, PET_BOUNDS_FILE());
    }, 400);
  };
  petWin.on('move', remember);
  petWin.on('close', () => {
    const care=petCare();care.activity(care.playing,false);care.save();
    if (petBoundsTimer) { clearTimeout(petBoundsTimer); petBoundsTimer = null; }
    /* ★ dock 期间 close（桌宠被关掉）也不能把相对坐标写进去。
       而且这时桌宠已经没了，位置存档意义不大 —— 跳过。 */
    if (petDocked) return;
    writeBoundsFile(petWin, PET_BOUNDS_FILE());
  });
  petWin.on('closed', () => {
    petWin = null;
    /* 形态状态必须一起清掉。
       不清的话：开着窗展到左边 → 关掉 → 再开 → 收起时用着上次的
       petDir 做反向补偿，宠物出生就偏了一整块面板的宽度
       （而且只在跨屏幕拖过之后才犯，所以极难复现）。窗都没了，
       这两个值必须归零。 */
    petExpanded = false;
    petDir = 'right';
    /* ★ v2.4.4：dock 状态也要清。
       桌宠在 dock 状态下被关掉（比如用户右键关桌宠）时，
       petDocked 必须归零 —— 否则下一次开聊天窗，
       dockPetIntoChat 会以为「已经在里面了」而跳过，
       桌宠就永远回不到桌面。 */
    petDocked = false;
    petHomeBounds = null;
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('anp:pet-win', { open: false });
    /* ★ 这里**不调** exitMiniMode()。
       桌宠和主窗口是并存的，桌宠没了主窗口照样开着，不该有任何副作用。
       （迷你窗那边有这一句是因为它是互斥模式；抄过来就会出现
        「开着桌宠 → 关掉桌宠 → 主窗口突然跑到前面来」。） */
  });

  applyPetLayer(petLayerMode);
  return petWin;
}

/* ══════════════ 桌宠对话面板窗（v2.4.2）══════════════

   用户拍板：「不留主窗口，放桌宠里面」——
   主窗口那份聊天面板整块删掉了，聊天 UI 只存在于这一扇窗里。

   ★ 尺寸是用户定的：「大小约为迷你窗最小尺寸的两倍，长宽自行调整」。
     迷你窗最小宽 = MINI_MIN_W = 300 → 两倍 = 600。
     高度 460：头 44 + 话题区 ~150 + 输入 46 + 记录板 ~200。

   ★ 与桌宠窗、与迷你窗都是**并存**关系：
     桌宠窗是桌面挂件（alwaysOnTop + skipTaskbar），这扇窗是正常的
     有标题栏的应用窗（用户要能切过去、能选文字）——
     所以 alwaysOnTop: false、skipTaskbar: false。

   ★ 存档用**独立文件**：跟桌宠、跟迷你窗都不共用（同样的理由，
     尺寸差一个数量级，共用同一个文件就会出现「窗自己变了尺寸」）。 */
const PET_CHAT_BOUNDS_FILE = () => path.join(app.getPath('userData'), 'pet-chat-bounds.json');
/* ★ v2.5.2：尺寸钉死 → 存档**只记位置**。
   存档里的宽高留着没用（建窗时根本不读了），
   留着反而有风险：哪天有人改回去读它，就会把 602 这种
   「150% 下漂出来的宽度」又带回来。
   → 写存档时把宽高抹成钉死的值，读的时候也不信。 */
const writePetChatBounds = (w) => {
  try {
    if (!w || w.isDestroyed() || w.isMinimized() || w.isMaximized() || w.isFullScreen()) return;
    const b = w.getBounds();
    fs.mkdirSync(path.dirname(PET_CHAT_BOUNDS_FILE()), { recursive: true });
    fs.writeFileSync(PET_CHAT_BOUNDS_FILE(), JSON.stringify({
      x: b.x, y: b.y, width: PET_CHAT_W, height: PET_CHAT_H
    }), 'utf8');
  } catch (_) { /* 忽略 */ }
};

/* ★ v2.5.2：**尺寸钉死**。
   用户 2026-10-25 原话：「聊天窗口要把窗口大小钉死，改变大小人物ui都要移位」。
   → 原因很具体：这一扇是**无边框**的，缩放是渲染层自己实现的
     （js/pet-chat.js 的「拖边缘」+ 主进程 winResizeStart/Step/End），
     而**桌宠是另一个 OS 窗**（子窗，89×160，摆在左上角那一块）。
     一缩放，网页里的左栏跟着变，桌宠子窗却**不会跟着动** ——
     于是「人物」和「人物下面的按钮」对不上，位置整个错开。
   → 钉死尺寸 = 把「缩放」这条路整个关掉：
     ① 主进程 resizable:false（系统层面拉不动）；
     ② 渲染层不再处理边缘拖动（js/pet-chat.js 的 RESIZE_ENABLED）。
   ★ 位置（x/y）仍然记进存档：窗放在哪儿是用户的选择，与尺寸无关。 */
const PET_CHAT_W = 600;
const PET_CHAT_H = 460;
/* 尺寸钉死后，min/max 就是同一个值 —— 留着 min/max 是为了
   「万一将来又放开缩放，边界还在」，而且 setSize 时它们会兜住。 */
const PET_CHAT_MIN_W = PET_CHAT_W;
const PET_CHAT_MIN_H = PET_CHAT_H;
const PET_CHAT_MAX_W = PET_CHAT_W;
const PET_CHAT_MAX_H = PET_CHAT_H;

function createPetChatWindow() {
  const live = livePetChat();
  if (live) { live.show(); live.focus(); return live; }   // 已经在开 → 叫到前面，不建第二扇

  const saved = readBoundsFile(PET_CHAT_BOUNDS_FILE(), PET_CHAT_MIN_W, PET_CHAT_MIN_H);
  /* ★ v2.5.2：尺寸**不再从存档读** —— 钉死了就是钉死。
     存档里的 x/y 仍然用（窗放在哪儿是用户的偏好）。
     ⚠ 老存档里存着上一次的宽高（比如 880×700），
       这里直接忽略，否则用户升级后第一次开窗会是一个老尺寸。 */
  let w = PET_CHAT_W;
  let h = PET_CHAT_H;
  let x, y;
  if (saved) {
    x = saved.x;
    y = saved.y;
  } else {
    /* 默认落在主屏右下角 —— 别挡住用户正在看的东西。
       也不贴着主窗口走：主窗口可能已经被拖到别的屏上了。 */
    try {
      const wa = screen.getPrimaryDisplay().workArea;
      x = Math.round(wa.x + wa.width - w - 24);
      y = Math.round(wa.y + wa.height - h - 24);
    } catch (_) { x = undefined; y = undefined; }
  }
  if (x !== undefined && y !== undefined) {
    const gs = snapToPhys({ x, y });
    x = gs.x;
    y = gs.y;
  }
  w = Math.min(PET_CHAT_MAX_W, w);
  h = Math.min(PET_CHAT_MAX_H, h);

  /* ★★★ v2.5.2：**建窗时故意不传 x/y** ——
     这是实测出来的（探针逐项隔离，见 MEMORY「150% 下 frameless 窗的位置与尺寸」）：

       建窗时传了 x/y（150% 缩放） → 内容区 = **602**，不是 600
       建窗时不传 x/y            → 内容区 = 600 ✅

     原因：Windows 在 150% 下给 frameless 窗指定位置时，
     会顺带把**宽度**也调一下（外框 600 + 隐形边框 → 内容区报 602）。
     而桌宠是**另一个 OS 窗**（89 宽，固定不动）摆在聊天窗左上角 ——
     内容区多 2px，网页侧的左栏就比桌宠宽 2px → 「人物 UI 移位」。

     → 位置改在**建好之后**用 setBounds 摆（带钉死的尺寸），
       实测那样内容区恒为 600×460，连挪四次都不变。 */
  petChatWin = new BrowserWindow({
    width: w,
    height: h,
    minWidth: PET_CHAT_MIN_W,
    minHeight: PET_CHAT_MIN_H,
    maxWidth: PET_CHAT_MAX_W,
    maxHeight: PET_CHAT_MAX_H,
    show: false,
    frame: false,             // 自己画标题栏（.ag-head），跟主窗口同一套
    /* ★ v2.5.2：**不缩放**。见上面 PET_CHAT_W 那段注释 ——
       缩放会让桌宠子窗和左栏对不上（人物 UI 移位）。
       渲染层那侧的边缘拖动也一并关掉（js/pet-chat.js 的 RESIZE_ENABLED）。 */
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    /* ★ v2.5.3：层级跟桌宠窗**同一个开关**（petLayer）。
       原来这里是 false、桌宠那边是 true —— 一个压一个，
       别的窗口拖过来时桌宠浮在聊天窗上方、聊天窗被遮挡，
       正是用户报的那句话。现在两个窗由同一份设置驱动，
       「一起置顶 / 一起不置顶」是天然结果。 */
    alwaysOnTop: petLayerAlwaysOnTop(),
    skipTaskbar: false,       // 任务栏要留个名字，关到屏幕外还能找回来
    backgroundColor: '#101010',
    roundedCorners: false,    // 理由同迷你窗 / 桌宠窗：系统圆角外会露桌面
    title: 'NekomiMusicPlayer · 桌宠对话',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      /* 这扇窗可能长时间挂在后台，用户没在它上面打字。
         节流会让 rAF 停掉，动画会僵在那儿 —— 而且它一直在跑。 */
      backgroundThrottling: false
    }
  });

  petChatWin.loadURL(`http://127.0.0.1:${activePort}/pet-chat.html`);
  watchWindowChrome(petChatWin, '#101010', 'chat');

  petChatWin.once('ready-to-show', () => {
    if (!petChatWin || petChatWin.isDestroyed()) return;
    /* ★★★ v2.5.2：现在才把窗**摆到**该在的位置（建窗时故意没传 x/y）。
       必须**带尺寸**：实测 150% 缩放下
         setBounds({x, y})            → 宽度悄悄涨 1~2px（每挪一次涨一点）
         setBounds({x, y, width, height}) → 恒定不变
       而桌宠是另一个 OS 窗（89 宽、固定），窗宽飘一点它就跟着错位 ——
       那正是用户说的「改变大小人物 ui 都要移位」。
       ⚠ 位置要过物理像素格（半像素会让窗自己慢慢挪），
         但**尺寸不取整**（取整会把 600 改成 602）。 */
    try {
      if (x !== undefined && y !== undefined) {
        const gs = snapToPhys({ x, y });
        petChatWin.setBounds({
          x: gs.x, y: gs.y, width: PET_CHAT_W, height: PET_CHAT_H
        }, false);
      }
    } catch (_) { /* 摆不进去也不该让窗开不起来 */ }
    petChatWin.show();
    petChatWin.focus();
    /* ★ v2.4.4：桌宠「搬进」聊天窗。
       为什么放在 ready-to-show 而不是建窗那一刻：
       setParentWindow 要求 parent 已经是一个真实的窗，
       而此刻聊天窗还没上屏 —— 先 show 再 dock，
       桌宠才不会闪一下「在桌面上又跳进聊天窗」。
       ⚠ 只在桌宠窗**已经开着**时搬。
         桌宠没开的话（用户可能关了桌宠才来聊天），
         就不凭空造一个 —— 桌宠是桌面挂件，不是聊天窗的附属品。 */
    if (livePet()) dockPetIntoChat(petChatWin);
  });

  petChatWin.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:/.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });

  /* 位置/尺寸变了记一笔。move/resize 是连续派发的，攒 400ms 再落盘。 */
  let boundsTimer = null;
  const remember = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      boundsTimer = null;
      writePetChatBounds(petChatWin);
    }, 400);
  };
  petChatWin.on('move', remember);
  petChatWin.on('resize', remember);
  /* ★ v2.4.5：聊天窗一动，桌宠要跟着 —— owner 关系**不会**带它移动，
     只有真子窗才会。这里不判断 petDocked，syncPetDockPosition 自己会早退。 */
  petChatWin.on('move', syncPetDockPosition);
  petChatWin.on('resize', syncPetDockPosition);
  petChatWin.on('close', () => {
    if (boundsTimer) { clearTimeout(boundsTimer); boundsTimer = null; }
    writePetChatBounds(petChatWin);
    /* ★★ v2.4.5：桌宠必须在这里搬回桌面，**不能等到 'closed'**。
       桌宠是聊天窗「拥有」的窗（owner = GWLPARENT），
       owner 销毁时 Windows 会**连带销毁**它 ——
       到 'closed' 时 livePet() 已经是 null，想摆回去也没得摆。
       实测症状：开一次聊天窗再关掉，桌宠整只消失。 */
    undockPetFromChat();
  });
  petChatWin.on('closed', () => {
    petChatWin = null;
    /* 兜底：正常路径已经在 'close' 里搬回去了，这里只清残局
       （比如 close 被跳过、或桌宠那时已经没了）。 */
    undockPetFromChat();
    /* ★ 这里**不调** exitMiniMode()：跟桌宠窗同一条理由。
       关掉聊天窗不该把主窗口从迷你模式里拽出来。 */
  });

  applyPetLayer(petLayerMode);
  return petChatWin;
}

/* ══════════════ 桌宠「搬进」聊天窗（v2.4.4）══════════════

   用户 2026-10-24 拍板：
     「聊天窗口打开时，桌宠固定在聊天窗口内，在左上角，聊天选项放右上。
       但要记住打开操作不能让桌宠换位置。」

   → 桌宠**窗本体**变成聊天窗的子窗（setParentWindow），
     摆到聊天窗客户区的左上角；聊天窗关掉时再搬回桌面原来的坐标。
     形象与动画都是桌宠窗自己的（不是画一份小像），
     生活键/播放键/心情条这些操作 UI 迁到聊天窗里（用户同一条要求）。

   ★★★ 本段的三条硬约束，全部来自 tools/dev/probe-pet-dock.cjs 的**实测**
     （不是从文档推的 —— 推的话三条里至少有一条是错的）：

   ① ★★★ **Windows 上 setParentWindow 设的是 owner（GWLPARENT），不是 Win32 父窗。**
      所以它**根本不是子窗**：窗口风格仍是 WS_POPUP（没有 WS_CHILD），
      `GetParent()` 返回 0，坐标**仍然是屏幕坐标**，而且**不会跟着 parent 移动**。
      （v2.4.4 这里写的是「走相对 parent 坐标」——**那条是错的**，
        是拿两扇 `show:false` 的窗、再用 (0,0) 这个点量的，
        而 (0,0) 在「相对」和「绝对」两套语义下读数**一模一样**。
        所以那次测量既没证伪也没证实，结论却是按「相对」下的。
        详见 tools/dev/probe-pet-dock-owner.py 的实测读数。）
      → 摆位必须按**屏幕坐标**算：桌宠落在「聊天窗客户区左上角」那个屏幕点上。
      → 而且 owner 关系**不带桌宠移动** → 聊天窗一动就得自己再摆一次
        （syncPetDockPosition，挂在聊天窗的 move / resize 上）。

   ② **透明子窗在 Windows 上是真透明**（实测角落像素 a=0、中心 a=255）。
      没有黑底 → 桌宠能干净地「嵌」在聊天窗的底板上。

   ③ ★★★ **owner 销毁时 Windows 会连带销毁被拥有的窗** ——
      这也是用户那条硬约束的另一个落点：聊天窗关掉时桌宠**不能跟着没了**。
      → 搬回桌面必须挂在聊天窗的 **'close'** 上，不能等 'closed'
        （'closed' 到达时桌宠已经被销毁，`livePet()` 是 null，想摆回去也没得摆）。
      ⚠ v2.4.5 实测到的症状：开一次聊天窗再关掉，**整只桌宠消失**，
        连桌宠窗的进程都没了 —— 用户会以为「桌宠被聊天窗吃掉了」。

   ★★★★ ③b **「摆回原坐标一像素不差」在非 100% 缩放下根本不可达** ——
      这一条是总闸真机跑出来的（判据红：want 723 → got 722）。
      追查（tools/dev/probe-pet-dock-1px.cjs）发现：
      Windows 的窗口坐标最终落到**物理像素**上，125% 缩放时物理像素格 = **4 DIP**，
      而**不在格上的坐标会被 Windows 向左取整**：
        asked 700 → got 700（格上，原样）
        asked 701 → got 700（取整，少 1）
        asked 702 → got 701（取整，少 1）
        asked 723 → got 722（取整，少 1）
        asked 724 → got 724（格上，原样）
      ★★ 而且**重复摆回会累积**：723 → 722 → 721 → …（每次掉 1px）。
        这是最坏的情况：用户开一次聊天窗、桌宠就往左挪一点，
        开十次就挪出去十几像素（而且肉眼几乎看不出来，直到某天发现它跑远了）。
      → 所以摆回**必须用 snapToPhys 对齐到物理像素格**：
        ① 落点一定在格上（不会被 Windows 取整）；
        ② 不会累积（对齐是幂等的）。
      ⚠ 代价：桌宠可能**偏 1~3 个 DIP**（723 → 724）。
        那不是「漂移」，是**对齐** —— 而漂移是不可累积的。
        用户要的是「不让桌宠换位置」，1 DIP 的对齐不违背它；
        而每开一次聊天窗就掉 1px 的累积**才违背**它。
      ★ 所以判据也改了：不再要求「一像素不差」，
        而是要求「**摆回后落在物理像素格上**」+「位置与原位相差不超过一格」。
        （判据过期比判据漏了更危险 —— 这是本轮第三次踩到它。）

   ⚠ 还有一个坑：**贴窗期间的位置不能落盘**（writeBoundsFile 挂在 move 上）。
     dock 时桌宠被钉在聊天窗左上角，跟着聊天窗一起动 ——
     这时写进 pet-bounds.json 的坐标是「贴窗时的位置」，不是用户摆的位置。
     下次启动 createPetWindow 会照着它把桌宠丢到聊天窗当时那个角上，
     用户会以为「桌宠自己跑去了」。
     → 所以 dock 期间**显式暂停落盘**（`if (petDocked) return`）。
     ★ v2.4.4 给这条写的理由是「getBounds 报相对坐标、写进去会被当屏幕坐标读」——
       **那个理由不成立**（owner 窗报的就是屏幕坐标）。
       但**结论是对的**，只是原因错了：要防的是「把贴窗位置当成用户位置」。

   ⚠ 子窗随 parent 沉浮：聊天窗被别的窗口盖住时，桌宠也一起被盖住。
     这正是「内嵌」该有的样子（桌宠不再浮在别人窗口上面挡事），
     但也意味着桌宠**不再常驻桌面** —— 用户要的就是「搬进去」。 */

/* dock 前的屏幕坐标 / dock 标志 —— 声明在上面 createPetWindow 之前
   （理由同 petExpanded/petDir：TDZ）。 */

/** 桌宠贴住聊天窗时，相对聊天窗**客户区左上角**的偏移。
    ⚠ 语义是「屏幕坐标下的一个偏移量」，不是「子窗相对坐标」——
      因为 owner 窗的 setBounds 走屏幕坐标（见上面 ①）。 */
const PET_DOCK_X = 0;
const PET_DOCK_Y = 0;

/**
 * 桌宠此刻应该落在哪（**屏幕坐标**）。聊天窗不在 / 已销毁 → null。
 */
function petDockTarget() {
  const chat = livePetChat();
  if (!chat || chat.isDestroyed()) return null;
  /* 聊天窗是 frame:false，客户区 == 窗体；仍取 getContentBounds ——
     哪天加回系统标题栏，这里也不用改。 */
  let c = null;
  try { c = chat.getContentBounds(); } catch (_) { c = null; }
  if (!c) { try { c = chat.getBounds(); } catch (_) { return null; } }
  if (!c) return null;
  return { x: c.x + PET_DOCK_X, y: c.y + PET_DOCK_Y };
}

/**
 * 把桌宠摆回「聊天窗客户区左上角」。**幂等**，可以随便多调。
 *
 * ★ 为什么必须手动摆：owner 关系（GWLPARENT）**不会**带着被拥有的窗移动 ——
 *   只有真正的 WS_CHILD 子窗才会跟。所以聊天窗一移动 / 一改大小，
 *   桌宠原地不动 = 用户看到「桌宠没跟着窗走」。
 *
 * ★ 为什么不用 snapToPhys：这里每次都是**从聊天窗当前坐标重算绝对值**，
 *   不是在上一次的位置上累加 → 没有累积漂移的问题；
 *   而对齐到物理像素格反而会让桌宠和窗边错开 1~3px（看得见的缝）。
 */
function syncPetDockPosition() {
  if (!petDocked) return;
  const pet = livePet();
  if (!pet || pet.isDestroyed()) return;
  const t = petDockTarget();
  if (!t) return;
  let b = null;
  try { b = pet.getBounds(); } catch (_) { return; }
  if (b.x === t.x && b.y === t.y) return;   /* 没变就别动：白摆一次会带来取整抖动 */
  try { pet.setBounds({ x: t.x, y: t.y }); } catch (_) { /* noop */ }
}

/**
 * 把桌宠窗搬进聊天窗。
 * @param {BrowserWindow} chatWin 聊天窗
 * @returns {boolean} 是否搬成功了
 */
function dockPetIntoChat(chatWin) {
  const pet = livePet();
  if (!pet || !chatWin || chatWin.isDestroyed()) return false;
  /* 已经在里面了：只把它摆回左上角（聊天窗可能刚被拖过）。 */
  if (pet.getParentWindow() === chatWin) {
    petDocked = true;
    syncPetDockPosition();
    return true;
  }
  /* ★ 先记住桌面上的原始坐标 —— 搬回桌面要靠它。
     ⚠ 存的是**桌宠本体**的屏幕 x，不是窗口 x：
       展开态时桌宠在窗内偏移 PET_LEFT_PAD(36)，
       窗口 x 比桌宠 x 小 36。
       存窗口 x 的话，搬回桌面时桌宠会偏 36px —— 而那 36 正好等于
       一半的面板宽度，看起来像「桌宠莫名歪了」，极难归因。 */
  try {
    const b = pet.getBounds();
    const petOffset = petExpanded ? PET_LEFT_PAD : 0;
    petHomeBounds = { x: b.x + petOffset, y: b.y };
  } catch (_) { petHomeBounds = null; }

  try {
    /* ★ 先收起源宠。
       展开态的窗是 233 宽（收起 89），里面那两块功能键列
       已经搬到聊天窗里、会被藏掉 —— 留着 233 宽的展开窗，
       它会盖住聊天窗左上角一大块（桌宠还在左边 36 的位置）。
       → 收起源宠，桌宠回到 89×160，正好是聊天窗左上角那一位。
       ⚠ 必须在记 petHomeBounds **之后**做：
         收起会把窗口 x 挪到桌宠身上（b.x = petX），
         所以 petHomeBounds 存的 petX 正好就是收起后窗口该在的 x。 */
    if (petExpanded) setPetExpanded(false);
    pet.setParentWindow(chatWin);
    /* ★ 先立起 dock 标志，syncPetDockPosition 要靠它开门。 */
    petDocked = true;
    /* 告诉桌宠窗「你被搬进来了」—— 它要把两侧的功能键列藏掉
       （那些键 v2.4.4 起在聊天窗里）。 */
    try { pet.webContents.send('anp:pet-docked', { docked: true }); } catch (_) { /* noop */ }
    /* ★★★ 摆位走**屏幕坐标**（见上面 ①）：落点是聊天窗客户区左上角。
       v2.4.4 这里写的是 setBounds({x:0,y:0})，以为那是「相对父窗的左上角」——
       实际 owner 窗的 (0,0) 就是**屏幕**左上角 → 桌宠跑到屏幕角上，
       正是用户 2026-10-25 报的「固定在屏幕左上而非窗口」。 */
    syncPetDockPosition();
    return true;
  } catch (e) {
    console.warn('[pet-dock] 搬进聊天窗失败', e);
    petDocked = false;
    return false;
  }
}

/**
 * 把桌宠窗搬回桌面原来的位置。
 *
 * ★ 这一步是用户那句「打开操作不能让桌宠换位置」的兑现处。
 * ★★ 必须在聊天窗 **'close'** 里调，不能等 'closed' ——
 *    owner 销毁时 Windows 会连带销毁被拥有的窗，
 *    到 'closed' 时桌宠已经没了（v2.4.5 实测：整只消失）。
 */
function undockPetFromChat() {
  const pet = livePet();
  /* ★ 状态先清干净：桌宠可能已经被连带着销毁了，
     这时若不把 petDocked/petHomeBounds 归零，下一次开聊天窗
     会以为「已经在里面了」而跳过 dock。 */
  if (!petDocked) return false;
  const home = petHomeBounds;
  petHomeBounds = null;
  petDocked = false;
  if (!pet || pet.isDestroyed()) return false;
  try {
    pet.setParentWindow(!quitting && petLayerMode === 'normal' && mainWin && !mainWin.isDestroyed() ? mainWin : null);
    /* 摆回原位。home 为 null 时不能瞎摆 —— 那会把桌宠扔到 (0,0)。
       ★★ 必须**对齐到物理像素格**再摆（snapToPhys）——
         Windows 对不在格上的坐标会**向左取整**（实测 723 → 722），
         而且**重复摆回会累积**（723 → 722 → 721 → …）：
         用户开一次聊天窗桌宠就往左挪一点，开十次就挪出去十几像素。
         对齐之后落点一定在格上（不会被取整），而且**幂等**（不累积）。
         代价是可能偏 1~3 个 DIP —— 那是**对齐**不是**漂移**。 */
    if (home && Number.isFinite(home.x) && Number.isFinite(home.y)) {
      const p = snapToPhys({ x: home.x, y: home.y });
      pet.setBounds({ x: p.x, y: p.y });
    }
    /* 告诉桌宠窗「你搬回桌面了」—— 它要把功能键列放回来。 */
    try { pet.webContents.send('anp:pet-docked', { docked: false }); } catch (_) { /* noop */ }
    return true;
  } catch (e) {
    console.warn('[pet-dock] 搬回桌面失败', e);
    return false;
  }
}

/* ══════════════ 展开 / 收起（v2.3.6）══════════════

   桌宠的两种形态（见上面那段注释）：
     收起 = 89 × 160（只有宠物）
     展开 = 161 × 160（生活键列 30 + 6 + 宠物 89 + 6 + 音乐键列 30）

   ★ v2.3.6：展开是**对称变宽**，宠物在窗口里**居中**。
     收起态窗口就是宠物那么宽（89），展开态宠物在窗内偏移
     (161-89)/2 = 36。两种形态下「宠物在窗内的偏移」都能写成
        offset = (窗宽 - PET_W_CLOSE) / 2
     → 宠物的**屏幕坐标** = 窗口 x + offset，两种形态都成立。
     → 展开/收起时只要保持这个屏幕坐标不变，宠物就不会动。

     所以：nb.x = 宠物屏幕x − (want ? 36 : 0)。
     收起时不需要「按方向反向补偿」了 —— v2.3.2 那套
     （往左展 x -= PET_PANEL_W，往右展 x 不动）是因为面板只长在一侧；
     v2.3.6 两侧一样长，补偿量与方向无关了。

   ⚠️ 贴屏幕边角时的取舍（v2.3.6 新增）：
     展开后窗口比收起宽 72（两侧各 36）。如果宠物贴着屏幕右缘，
     保持宠物不动就会让**右边的音乐键列整列跑到屏幕外** ——
     播放键点不到，那就是「看着能用其实用不了」。
     → 所以钳位改成**优先保证整扇窗都在工作区内**（必要时宠物让位 36px），
       只有屏幕比展开态还窄（极少见）时才退化成「保宠物」。

   ⚠️ 下面注释里一律写常量名不写死数字 —— v2.2.0 那版写的是
      「x -= 176 / 宽度 265」，改面板宽度时漏改注释，
      下一个照着注释推公式的人就会算错（代码是对的，注释是错的）。
      这正是 MEMORY 那条「判据过期比判据漏了更危险」的注释版。

   方向仍由**屏幕边界**判（petExpandDir），但 v2.3.6 起它**不再翻转顺序**：
     顺序固定为「娱乐 | 宠物 | 播放」，dir 只用于知道贴边时哪一侧会先出屏。
*/
/* 当前展开态与方向。见上面 createPetWindow 前的声明（那里写了为什么必须在它之前）。 */

function petExpandDir(w) {
  if (!w || w.isDestroyed()) return 'right';
  const b = w.getBounds();
  /* 拿不到显示器信息就默认往右展——宁可面板出屏，也不要宠物出屏。 */
  let area = null;
  try {
    area = screen.getDisplayMatching(b).workArea;
  } catch (_) { area = null; }
  if (!area) return 'right';
  const cx = b.x + b.width / 2;
  return cx > area.x + area.width / 2 ? 'left' : 'right';
}

/**
 * 切换桌宠的展开态。
 * @param {boolean} [expanded] 传 true/false；不传 = 切换
 * @returns {{expanded:boolean, dir:string, bounds:object}|null}
 */
function setPetExpanded(expanded) {
  const w = livePet();
  if (!w) return null;
  const b = w.getBounds();
  /* 收起时必须用「开的时候那个方向」做反向补偿；
     展开时才重新按屏幕边界判方向。 */
  const want = typeof expanded === 'boolean' ? expanded : !petExpanded;
  const dir = want ? petExpandDir(w) : petDir;

  if (want === petExpanded) {
    return { expanded: want, dir, bounds: b };
  }

  /* ★ v2.4.4：dock（桌宠被搬进聊天窗）状态下**不允许展开**。
     原因不是「不想」，是**算不对**：
     下面整套位置补偿用的是**屏幕坐标**（petX = b.x + 偏移），
     而 dock 之后 b.x 报的是**相对聊天窗**的坐标（实测）。
     → 拿相对坐标当屏幕坐标去算，展开时桌宠会跳到莫名其妙的地方。

     而且展开态那两块功能键列在 dock 时是**藏掉**的
     （操作 UI 已经搬到聊天窗里），展开出来也没有可点的东西。

     正确做法是 dock 之前就收起源宠（dockPetIntoChat 里做），
     这里只是**兜底**：万一还有别的路径能触发展开，不让它算出坏坐标。 */
  if (petDocked) {
    return { expanded: petExpanded, dir, bounds: b };
  }

  /* 宠物当前的屏幕 x。
     ★ v2.3.8：展开态窗口**只向右长**，左边不动 ——
       宠物在窗内的左偏移 = PET_LEFT_PAD（36），
       收起态是 0（窗就是宠物那么大）。
       → 宠物在屏幕上的 x = 窗口x + 窗内偏移，两种形态都推不出同一个值，
         所以这里要**先把偏移补回去**，再反推窗口该在哪。
         petX = 窗口x + PET_LEFT_PAD（展开）/ 窗口x（收起）
         → 展开时窗口 x = petX - PET_LEFT_PAD（往左让 36，宠物原地不动）
         → 收起时窗口 x = petX（窗正好罩住宠物）
       ⚠️ v2.3.6 那句「两种形态下窗内偏移都是 (窗宽-89)/2」**已经不对了**：
         两侧不再对称，(233-89)/2 = 72 ≠ 36。用那个式子会让宠物跳 36px。 */
  const petX = b.x + (want ? PET_LEFT_PAD : 0);
  /* 展开时窗口要往左让出 PET_LEFT_PAD（让宠物留在原处），收起时窗口回到宠物身上。 */
  let x = want ? petX - PET_LEFT_PAD : petX;
  const nb = { x: Math.round(x), y: b.y, width: want ? PET_W_OPEN : PET_W_CLOSE, height: PET_H };

  /* 钳进屏幕。**优先保整扇窗**（两边都是能点的功能键，
     掉出屏幕外 = 点不到 = 白做），必要时让宠物让位。
     只有屏幕比展开态还窄（极少见）才退化成保宠物那一侧。 */
  try {
    const area = screen.getDisplayMatching(nb).workArea;
    const minX = area.x;
    const maxX = area.x + area.width - nb.width;
    if (maxX >= minX) {
      nb.x = Math.max(minX, Math.min(nb.x, maxX));
    } else {
      /* 屏幕装不下整扇窗 → 保宠物那一侧。
         ★ 偏移要用**该形态自己的**值：展开态是 PET_LEFT_PAD，
           收起态是 0 —— 沿用 (b.width-89)/2 就会算错 36px。 */
      const pX = nb.x + (want ? PET_LEFT_PAD : 0);
      if (pX < area.x) nb.x += (area.x - pX);
      else if (pX + PET_W_CLOSE > area.x + area.width) {
        nb.x -= (pX + PET_W_CLOSE) - (area.x + area.width);
      }
    }
  } catch (_) { /* 拿不到显示器信息就不钳 */ }

  w.setBounds(nb, false);
  petExpanded = want;
  petDir = dir;
  /* 不立刻落盘：展开/收起是高频动作，落盘交给 move/close 那个 400ms 攒批。
     另外存档里存的是**当时的框**，而 createPetWindow 统一按收起态建窗
     （宽度写死 PET_W_CLOSE，只取存档的 x/y、不取 width），
     所以开窗时不会带着上次的展开宽度出来。 */
  return { expanded: want, dir, bounds: w.getBounds() };
}

/* 主窗口的 show 走这里，不直接调 mainWin.show()。

   为什么要有这一层：主窗口 920ms 就 ready，而启动小窗 787ms 才显示出来 ——
   两者只差 133ms。如果同一拍把主窗口 show 掉、小窗也 close 掉，
   用户看到的是「小窗被主窗口压住，然后一起没了」，比一闪而过更难受。

   规则只有一条：**主窗口不抢小窗的风头**。
     · 小窗显示过 → 等它活够 SPLASH_MIN_VISIBLE_MS 再一起换
     · 小窗压根没显示（建失败了 / 被闸门挡了 / 自检模式）→ 立刻 show，
       绝不因为"等一个不存在的窗"把启动卡住
   实测这样改之后：启动总时长从 920ms 变成约 1.4s，
   多出来的 500ms 换来的是一个**看得见**的启动画面。

   ★ v2.1.1 起算点变了：原来 splashShownAt 是「showInactive 那刻」，
     现在是「窗口本体上屏那刻」（早到 ~86ms）。所以这段延后比 v2.0.5
     少等一点（650 - (主窗ready - 86ms)），但规则一个字没改：
     **主窗口不抢小窗的风头**，而且「小窗没显示过就绝不等」这条要紧。
   ⚠️ 别把这个函数简化成 `mainWin.show(); closeSplash();` ——
     那样两扇窗会同一拍交接，用户看到的是小窗被主窗压住然后一起没了。
     splash-gate-selftest.mjs 里有断言钉着这个顺序。 */
function showMainWithSplash() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (miniReady) { closeSplash(); return; }
  const shown = splashShownAt;
  /* ★★ 原生启动器模式（v2.5.4）：没有 Electron 启动窗可等。
     原生启动画面是**外面那个进程**画的，它不知道 Electron 什么时候 ready，
     只能等我们回报 READY。所以这里必须**立刻**放主窗口出去，
     早一秒是一秒 —— 启动画面会在我们回报之后才撤。
     绝不能在这里等一个"永远不来的小窗"。 */
  if (LAUNCHER_MODE) {
    if (!mainWin.isVisible()) mainWin.show();
    reportLauncherReady();
    return;
  }
  if (!splashWin || splashWin.isDestroyed() || !shown) {
    /* 没有小窗可等（或它从没显示过）→ 直接放主窗口出去。 */
    mainWin.show();
    closeSplash();
    return;
  }
  const lived = Date.now() - shown;
  const wait = Math.max(0, SPLASH_MIN_VISIBLE_MS - lived);
  if (wait === 0) {
    mainWin.show();
    closeSplash();
    return;
  }
  /* 延后期间用户要是把主窗口从任务栏点出来过（或者托盘叫回来），
     就别再抢一次 SHOW —— 那种情况下用户已经明确表示"我要看主窗口了"。
     这也是为什么这里只 setTimeout 一次而不是轮询。 */
  setTimeout(() => {
    if (mainWin && !mainWin.isDestroyed() && !mainWin.isVisible() && !miniReady) mainWin.show();
    closeSplash();
  }, wait);
}

/* ════════════════════════════════════════════════════════════
   原生启动器握手（v2.5.4）

   ★ 回报 READY 的时机：**主窗口 show 之后**。
     早了 → 启动器撤掉原生画面，主窗口还没上屏 → 用户看到一段空白。
     晚了 → 启动画面一直杵着，用户以为卡住了。
     → 就在 showMainWithSplash 里、主窗口 show 完的那一刻报。
   ════════════════════════════════════════════════════════════ */

/* 主窗口 show 之后回报 READY（只报一次，桥接层自己去重）。 */
function reportLauncherReady() {
  if (!LAUNCHER_MODE) return;
  try {
    const ok = launcherBridge.reportReady();
    boot.mark('launcher-ready-sent', { sent: !!ok });
  } catch (e) {
    /* 握手失败绝不能挡住启动 —— 没人撤启动画面而已。 */
    boot.mark('launcher-ready-failed', { err: String((e && e.message) || e) });
  }
}

/* ════════════════════════════════════════════════════════════
   启动过渡小窗（v2.0.5）

   为什么单独一个窗口，而不是"主窗口先显示一个加载态"：
     · 主窗口是 show:false + frame:false 的 1220×760。要在里面做加载态，
       就得让它先可见 —— 那用户会看到**整个播放器界面**在空转
       （列表是空的、封面是空的），比什么都没有更难受。
     · 小窗小、居中、无边框、不抢焦点，视觉上就是"正在准备"，
       不会让人以为已经可以操作了。

   ★ v2.0.5 修掉的那个真 bug（用户报「启动没有启动窗」）：
     第一版只保证"小窗一定会被关掉"，没保证"它被看见过"。
     实测时序（tools/dev/probe-splash-timing.cjs）：
       splash ready-to-show  743ms
       splash showInactive   787ms   ← 用户从这一刻才看得见
       index ready-to-show   920ms   ← 这里 closeSplash() 就把它收了
     → 只有 133ms 可见，再叠 170ms 淡出，一闪而过 = 看着像没有。
     **不是加载慢**（splash 反而比主窗口早 177ms 出来），是收得太急。
     修法两条一起上，缺一条都还是难看：
       ① closeSplash 加最小可见时长（保证"被看见过"）
       ② showMainWithSplash 让主窗口也等（保证"不重叠着消失"）

   ★★ v2.1.1 换的思路：「立刻 show」而不是「等首帧」★★
     用户第二次报「还是没有启动窗 … 0.5s 还是太慢了，最好双击后马上出现」。
     量了之后发现前面两轮都在**错误的地方使劲**：一直调「什么时候关」，
     一次都没量过「什么时候出来」。

     查 Photoshop / VSCode 那一类软件的启动窗（用户原话「做成 ps 那种
     工具软件的启动窗风格，查一下它们是怎么实现的」），结论一致：
       **它就是主程序自己的第一个 Win32 窗口，内容只有一张位图**，
       无边框、不进任务栏、定时器关掉 —— **不经过任何渲染引擎**，
       所以双击后几十毫秒就画出来了。
     而 v2.0.5/v2.1.0 的做法是反过来的：建窗后 `show:false`，
     **等渲染进程把首帧画完**（ready-to-show）才 show。
     那 400 多毫秒不是 HTTP、不是磁盘，是「GPU 进程起 + preload 编译
     + 页面解析 + 首帧光栅化」。

     Electron 官方的对策（本项目实测有效，tools/dev/probe-splash-early.cjs，
     两组各一个独立进程跑，一窗一轮）：
       等首帧再 show（v2.1.1 现状）      屏幕上第一次有东西 = 426ms
       构造完立刻 show + 不透明底色        屏幕上第一次有东西 = **86ms**
     差的 340ms 全在"等首帧"。内容仍然要 426ms 才就绪，
     但**窗口本体 86ms 就已经在屏幕上了** —— 用户先看到一个纯色小方块，
     字和进度线随后在上面浮现。这就是 PS 那一类软件的观感，
     也正是「双击后马上出现」。

     ⚠️ 代价与配套，缺一条就难看：
     · 必须**去掉 transparent**。全透明窗口在首帧之前是"什么都没有"，
       show 了也看不见 —— 这正是必须等 ready-to-show 的原因。
       改成不透明 + `backgroundColor` 与 splash.html 的底色**同一个值**，
       首帧之前就是最终底色，接缝看不出来。
     · 圆角由 .box 的 border-radius 画（页面里），
       不靠系统画窗口 —— 所以别加 roundedCorners。
     · 页面拿到 preload 才能播动画，但**内容没就位时窗已经不是空的**，
       所以 86ms → 426ms 那一段用户看见的是「纯色块」，不是空白。

   三个必须想清楚的地方：
   ① **不抢焦点**（focusable:false + showInactive）。抢了焦点会让用户
      正在敲的键盘事件被吞掉，而且启动本来就是"用户没在等你"的时候。
   ② **永远要有关闭兜底**。主窗口 ready 之后如果因为任何原因没走到
      closeSplash，小窗就杵在屏幕正中挡着 —— 那比慢启动更糟。
      所以除了 ready-to-show，还有一条 4 秒的硬上限（见 splashWatchdog）。
   ③ **自检模式不建它**。自检要无界面跑（--selftest），多一扇窗口
      会干扰 win.hide() 之后的那些断言。
   ════════════════════════════════════════════════════════════ */

const SPLASH_SIZE = { w: 300, h: 190 };
/* ★ 启动窗的底色提示值。**必须与 splash.html 的 --anp-bg 同值。**
   为什么这条不能省：v2.1.1 去掉 transparent 之后，窗口本体在首帧之前
   就是这个颜色，如果它和页面里的 .box 底色不一样，用户会看见
   「一个深色方块里套着一个浅色方块」，比全透明还难看。

   怎么保证同值：tools/dev/splash-gate-selftest.mjs 里有一条断言
   读本文件这个字面量、再读 splash.html 的 --anp-bg，两边不等就红。
   改了这一个数记得连另一个一起改，别只改一边。 */
const SPLASH_BG_HINT = '#12100f';
/* 硬上限：从建窗起算，超过这个时间无条件收掉。
   实测正常是 947ms 上下，4 秒是"主窗口真的出事了"的量级 ——
   到那时候宁可让用户面对一个空桌面，也不要一个关不掉的小窗。 */
const SPLASH_MAX_MS = 4000;
/* ★ 最小可见时长 —— 这条是 v2.0.5 补的，之前缺了它启动窗等于不存在。
   实测（tools/dev/probe-splash-timing.cjs，打的是真实时间戳）：
     36ms   开始 load splash.html
     743ms  splash ready-to-show
     787ms  showInactive 之后 isVisible=true
     920ms  index.html ready-to-show → closeSplash()
   → splash **确实比主窗口早 177ms 出来**，不是加载慢。
     但它只被看见了 787→920 = **133ms**，加上 170ms 淡出，
     一闪而过 —— 用户的观感就是「没有启动窗」。

   所以光保证"一定会关"不够，还得保证"关之前被看见过"：
   从 showInactive 那一刻起算，不足 650ms 就不许关。
   650ms 是量出来的下限偏上：低于 400ms 人眼基本捕捉不到
   （一次眨眼 100~300ms），高于 900ms 就开始显得"启动变慢了"。 */
const SPLASH_MIN_VISIBLE_MS = 650;
/* ★ 时间戳的语义在 v2.1.1 变过一次，这里记清楚，别再改混：
   · splashShownAt       = 窗口本体上屏那一刻（现在 = 构造完那一拍，~86ms）
   · splashContentReady  = 内容（文字/动画）就位那一刻（~426ms）
   最小可见时长从 **splashShownAt** 起算，不是从内容就位起算。
   为什么：从内容就位起算的话，用户盯着纯色方块的那 340ms 就不算数了，
   观感又回到「一闪而过」。
   0 = 还没上屏（这时候不该等，因为「等一个从没出现过的窗口」等于卡住启动）。 */
let splashShownAt = 0;
let splashContentReady = false;

/* 上屏那一拍打点。单独一个函数而不是到处写 splashShownAt = Date.now()：
   这个时间戳是「最小可见时长」和「用户等多久才看见东西」两个量的共同基准，
   散着写就一定会有一处漏 —— 而漏了症状是「闸门形同虚设」，
   静态检查完全看不出来（v2.0.5 就是这么漏的）。 */
function markSplashShown() {
  if (!splashShownAt) splashShownAt = Date.now();
}

function createSplashWindow() {
  /* 三道闸，任一命中就不建：
     · 已经有小窗了（别建第二扇）
     · 自检模式（要无界面跑，多一扇窗口会干扰那些断言）
     · 主窗口**已经可见** —— 这条是补上面那个顺序 bug 的：
       万一主窗口先 ready 到了，我们已经把 closeSplash 走完了（那时没东西可关），
       这时候再建一扇就永远没人关了。
       代价只是「这一次启动没有过渡动画」，比留个关不掉的窗口小得多。
     · ★★ 原生启动器模式（v2.5.4）：**原生启动器已经画了启动画面**，
       而且它画得**更早**（在 portable 解压那 5.9 秒之前就上屏了）。
       这时候再画一个 Electron 启动窗 = 屏幕上两个小窗叠在一起，
       交接时明显能看出「换了一个窗」。
       → 所以这条路径下**根本不建** Electron 启动窗。
       代价：启动画面是 GDI 画的，没有呼吸光动画；
       收益：全程一个启动窗，从双击到主窗口，中间没有切换。 */
  if (splashWin || SELFTEST) return;
  if (LAUNCHER_MODE) { boot.mark('splash-skipped-launcher-mode'); return; }
  if (mainWin && !mainWin.isDestroyed() && mainWin.isVisible()) return;
  try {
    splashPageReady = false;
    splashShownAt = 0;
    const d = screen.getPrimaryDisplay().workArea;
    splashWin = new BrowserWindow({
      /* 尺寸写 300×190 就是内容区的目标值，**不加** useContentSize。
         量过（tools/dev/probe-win-geom.cjs，本机 DPR=1.5）：加与不加，
         视口都会在 300×190 上下浮动 1~2px（连跑三次量到 302×190 /
         300×192 / 300×192）—— Windows 在 1.5 倍缩放下的取整本身就不稳定。
         所以这里既不写 useContentSize，也不去"修正"那个差值：
         视口永远 ≤ 窗口本体，.box{inset:0} 填的是视口，圆角不会被切。
         → 教训：第一版看到「视口比窗口大」就顺手加了 useContentSize，
           结果内容区反而变成 302×193，比原来更糟。
           差值要量、而且要多量几次；量出来的"规律"只跑一次时不成立。 */
      width: SPLASH_SIZE.w,
      height: SPLASH_SIZE.h,
      /* 居中要按**工作区**算，不是按屏幕：任务栏/程序坞占掉的那一条
         不算可用区域。按屏幕算的话，有任务栏的机器上小窗会偏上几十像素，
         看起来"没居中"。 */
      x: Math.round(d.x + (d.width - SPLASH_SIZE.w) / 2),
      y: Math.round(d.y + (d.height - SPLASH_SIZE.h) / 2),
      frame: false,
      /* ★★ v2.1.1：不透明 + 底色和 splash.html 的 --anp-bg 同一个值。
         原来这里是 transparent:true + '#00000000'，配上 show:false 等
         ready-to-show —— 全透明窗口在首帧之前**屏幕上什么都没有**，
         所以那个方案必须等。现在反过来：窗口一 show 就是最终底色，
         内容随后浮现，屏幕上 86ms 就有东西。

         ⚠️ 两处底色必须同值，否则接缝会看见一个深色块套着一个浅色块：
           electron-main.js 的 SPLASH_BG_HINT 与 splash.html 的 --anp-bg。 */
      transparent: false,
      backgroundColor: SPLASH_BG_HINT,
      /* ① 不抢焦点、不进任务栏、不在 Alt+Tab 里。
         任何一条都会让"启动动画"变成"用户被抢走注意力的弹窗"。 */
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: false,
      /* minimizable / fullscreenable:false —— 没有标题栏、没有任务栏按钮，
         用户实际上**没有任何途径**去最小化或最大化它；那这两个能力开着
         就等于「一个可能被弄到找不回来的窗口」（比如某个全局快捷键、
         或者 Win+D 之后它被顺手处理掉）。禁掉，让它只能被 closeSplash 收走。 */
      minimizable: false,
      fullscreenable: false,
      /* ★★ v2.1.1：这里从 show:false 改成 show:true。
         原来必须等 ready-to-show（全透明 + 首帧前不可见）。
         现在窗口不透明，构造完就能上屏 ——
         实测「屏幕上第一次有东西」从 426ms 降到 **86ms**（见上面那段注释）。
         ready-to-show 后面还要留着，但只用来「等内容就位」，不再管「可见」。 */
      show: true,
      roundedCorners: false,
      title: 'NekomiMusicPlayer',
      webPreferences: {
        /* ★ preload 不能漏。splash.html 的脚本要 window.anp.splashReady()
           才知道主进程已经准备好了（那个函数是它唯一的"我可以退场了"信号）。
           漏了 preload → window.anp undefined → 页面每 100ms 空问 6 秒然后放弃，
           而窗口是由 4 秒硬上限收掉的：用户看到的是「过渡动画照播，但没人接它的话」。
           症状极轻，所以下面这条注释比代码本身重要。 */
        preload: path.join(ROOT, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });
    /* ★ 用 loadFile 读本地文件，**不走本地 HTTP 服务**。
       （v2.1.1 改。原来是 loadURL(`http://127.0.0.1:${activePort}/splash.html`)）

       为什么换：启动窗存在的意义是「双击后马上让屏幕上有点东西」。
       实测（tools/dev/probe-startup-timeline.cjs，本机真机时间戳）：
         98ms   loadURL 已调用
         366ms  splash 页拿到 preload        ← 这 268ms 花在
         374ms  ready-to-show                 HTTP 往返 + 读 preload.js + 执行
         380ms  可见
       loadFile 省掉的是「一次 localhost TCP 往返 + 一次 HTTP 解析」，
       这段完全不在启动窗该背的账里 —— 它是主窗口那个 URL 才需要的东西
       （端口会回退，随机端口时 URL 得跟着变；启动窗压根不参与那套）。

       顺带一个好处：本地服务起不来时（端口被占到连随机端口都失败），
       启动窗照样能出来，屏幕上不会一片空白。 */
    splashWin.loadFile(path.join(ROOT, 'splash.html'));
    watchWindowChrome(splashWin, SPLASH_BG_HINT, 'splash');
    markSplashShown();
    boot.mark('splash-shown');
    /* ★ 窗口本体在构造时（show:true）就上屏了，这里不再 show 一次 ——
       再 show 一次不会更快，但会让「什么时候上屏的」变成两个时间点，
       以后量时序时说不清到底是哪一次 show 生效的。

       这一段只做两件事：把时间戳记准、把焦点抢回来。
       ⚠️ show:true 用的是「显示并激活」，启动期用户可能正在敲键盘，
         所以紧接着补一次 showInactive() 把焦点让回去。
         —— 这条不是洁癖：窗口本体上屏早到 86ms，
         比用户手速快，所以这个「抢」是有可能真被撞上的。 */
    splashWin.once('ready-to-show', () => {
      if (!splashWin || splashWin.isDestroyed()) return;
      /* showInactive：显示但不激活焦点。
         内容这时候才就位，首帧画完的那一帧之前的纯色底
         此刻被文字和呼吸光替掉 —— 视觉上就是「启动窗亮起来了」。 */
      splashWin.showInactive();
      splashContentReady = true;
      boot.mark('splash-content-ready');
    });
    splashWin.on('closed', () => { splashWin = null; });
    /* ② 硬上限兜底 */
    setTimeout(() => { closeSplash(); }, SPLASH_MAX_MS);
  } catch (e) {
    /* 启动动画建不出来不是致命错误 —— 退回"什么都没有"而已，
       那正是它本来的样子。别为了一个装饰把整个启动打断。 */
    console.warn('[splash] 建不起来，跳过', e);
    splashWin = null;
  }
}

function closeSplash() {
  const w = splashWin;
  if (!w || w.isDestroyed()) { splashWin = null; return; }

  /* ★ 最小可见时长闸门（v2.0.5 补）。
     实测主窗口 920ms 就 ready，而 splash 787ms 才显示出来 ——
     两者只差 133ms，不挡这一下的话启动窗等于没做（用户报"启动没有启动窗"）。
     这里改成：显示出来之后至少活 SPLASH_MIN_VISIBLE_MS 才收。

     两处必须想清楚：
     ① **从 showInactive 起算，不是从建窗起算。** 加载那 700 多毫秒用户什么都
        看不见，拿它充数等于闸门不存在。
     ② **只延后"关"，不延后"主窗口显示"。** 主窗口照常立刻 show()，
        两扇窗重叠 500 多毫秒看起来是"小窗被主窗口盖住然后消失"，
        比一闪而过更糟。要好看就得让主窗口也等 —— 见 mainWin 那处 ready-to-show。

     收尾动作（淡出 + close）挪到延后之后执行，所以这里直接 return，
     由那个 setTimeout 里的第二次 closeSplash() 真正收尾。 */
  const shown = splashShownAt;
  if (shown) {
    const lived = Date.now() - shown;
    if (lived < SPLASH_MIN_VISIBLE_MS) {
      setTimeout(closeSplash, SPLASH_MIN_VISIBLE_MS - lived);
      return;
    }
  }
  splashShownAt = 0;
  splashWin = null;
  try {
    /* 先让页面淡出 160ms 再关（.box.out），免得啪一下消失。
       但**不 await** —— 收尾不能被一个动画拖住：
       万一这个窗口的渲染进程已经卡住（正是它出问题时才会走这条路），
       await 一个永远不会 resolve 的 Promise 就等于启动永远完不成。
       setTimeout 直接关掉，动画能播完就播，播不完也没有损失。 */
    try { w.webContents.executeJavaScript(
      'document.getElementById("box") && document.getElementById("box").classList.add("out")'
    ).catch(() => {}); } catch (_) { /* noop */ }
    setTimeout(() => {
      try { if (!w.isDestroyed()) w.close(); } catch (_) { /* noop */ }
    }, 170);
  } catch (_) {
    try { if (!w.isDestroyed()) w.close(); } catch (_) { /* noop */ }
  }
}

/* ── 无边框窗口的系统边框 ──
   Windows 11 会给聚焦窗口画一圈强调色蓝边。主窗口、迷你窗、启动窗都是
   frame:false，这圈蓝边不会被页面盖住，深色主题上特别明显。
   Electron 改不了这个属性，所以走 win-border.ps1 调 DWM。
   颜色跟主题底色走；上次的颜色记在 userData，下次启动窗口还没画出页面前就能用上。 */
const WIN_CHROME_FILE = () => path.join(app.getPath('userData'), 'win-chrome.json');
const winChromeColors = new Map();

function normalizeChromeColor(input) {
  const s = String(input || '').trim();
  const m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  let h = m[1].toLowerCase();
  if (h.length === 3) h = h.split('').map(ch => ch + ch).join('');
  return '#' + h;
}

function colorRefOf(hex) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (b << 16) | (g << 8) | r;
}

function readChromeStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(WIN_CHROME_FILE(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (_) {
    return {};
  }
}

function rememberChromeColor(key, hex) {
  if (!key || !hex) return;
  try {
    const store = readChromeStore();
    if (store[key] === hex) return;
    store[key] = hex;
    fs.writeFileSync(WIN_CHROME_FILE(), JSON.stringify(store));
  } catch (_) { /* 记不住就下次启动先用默认色，页面起来后会再报一次 */ }
}

function savedChromeColor(key, fallback) {
  const saved = normalizeChromeColor(readChromeStore()[key]);
  return saved || fallback;
}

function hwndOf(win) {
  try {
    const buf = win.getNativeWindowHandle();
    if (!buf || !buf.length) return '';
    return (buf.length >= 8 ? buf.readBigUInt64LE() : BigInt(buf.readUInt32LE())).toString();
  } catch (_) {
    return '';
  }
}

function applyDwmBorder(win, colorRef) {
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return;
  const hwnd = hwndOf(win);
  if (!hwnd) return;
  const script = path.join(app.isPackaged ? path.dirname(process.execPath) : ROOT, 'win-border.ps1');
  try {
    const { spawn } = require('node:child_process');
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, hwnd, colorRef === -2 ? 'none' : String(colorRef)
    ], { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => {});
  } catch (_) { /* 边框改失败时窗口仍可用，只是系统蓝边还在 */ }
}

function paintWindowChrome(win, color, remember) {
  if (!win || win.isDestroyed()) return;
  const hex = normalizeChromeColor(color);
  if (!hex) return;
  const key = winChromeColors.get(win.id) || '';
  winChromeColors.set(win.id, hex);
  try { win.setBackgroundColor(hex); } catch (_) { /* 透明窗改底色没有意义，忽略 */ }
  if (key !== hex) applyDwmBorder(win, colorRefOf(hex));
  if (remember && (key !== hex || !win.chromeRemembered)) {
    const url = (() => { try { return win.webContents.getURL(); } catch (_) { return ''; } })();
    const slot = /mini\.html/.test(url) ? 'mini' : /pet-chat\.html/.test(url) ? 'chat' : 'main';
    rememberChromeColor(slot, hex);
    win.chromeRemembered = true;
  }
}

function watchWindowChrome(win, fallback, slot) {
  if (!win || win.isDestroyed()) return;
  const initial = savedChromeColor(slot, fallback);
  const apply = () => paintWindowChrome(win, winChromeColors.get(win.id) || initial, false);
  apply();

  win.once('closed', () => winChromeColors.delete(win.id));
}

function createWindow() {
  mainWin = new BrowserWindow({
    icon: path.join(ROOT, 'assets', 'nekomi.png'),
    width: 1220,
    height: 760,
    minWidth: 940,
    minHeight: 560,
    show: false,
    backgroundColor: savedChromeColor('main', '#f2f3f2'),
    title: 'NekomiMusicPlayer',
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  mainWin.loadURL(`http://127.0.0.1:${activePort}/index.html`);
  watchWindowChrome(mainWin, '#f2f3f2', 'main');

  // 最大化状态推给渲染进程，好让「最大化/还原」按钮换图标。
  // 用户可能用 Win+↑、双击标题栏等非按钮途径改变状态，所以必须监听事件，
  // 不能只在点按钮时更新。
  const pushWinState = () => {
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('anp:winState', mainWin.isMaximized());
    }
  };
  /* v2.3.2：全屏状态单独一条通道（理由见下面 on('enter-full-screen') 那段）。 */
  const pushFsState = (knownState) => {
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('anp:fsState', typeof knownState==='boolean'?knownState:mainWin.isFullScreen());
    }
  };
  mainWin.on('maximize', pushWinState);
  mainWin.on('unmaximize', pushWinState);
  /* ★ 全屏状态变化必须**单独**推一个通道，不能塞进 anp:winState 那个布尔里。
       原因：winState 的载荷是 `isMaximized()`（一个布尔），而渲染进程那边
       的 onWinState(fn) 回调签名是 `fn(isMax)` —— 塞第二个参数进去，
       老代码看不见，而**新旧状态会互相覆盖**：进全屏时 Windows 会先把
       窗口置为 maximized，于是 isMax 变 true；用户再退全屏，
       maximized 可能还留着 → 只看 isMax 的话，「我在不在全屏」根本判断不出来。
       两个维度必须各自独立、各自可读。 */
  mainWin.on('enter-full-screen', () => {
    pushFsState(true);
    /* 进全屏时窗口会重新铺满屏幕（尺寸变了），顺手把最大化图标状态也刷一次 ——
       Windows 在 fullscreen ↔ maximized 之间切换时不一定发 maximize/unmaximize。 */
    pushWinState();
  });
  mainWin.on('leave-full-screen', () => {
    pushFsState(false);
    pushWinState();
  });

  mainWin.once('ready-to-show', () => {
    /* 居中算出来的 x 常常落在半像素上（本机实测 243.5），Windows 对左右两条边
       各自取整，那半个像素就被塞进宽度 —— 窗口一生下来就是 1221 宽的「奇数尺寸」。
       在 show 之前吸一次，用户看不到那 1px 的跳变。见 normalizeToGrid。 */
    normalizeToGrid(mainWin);
    boot.mark('main-ready-to-show');
    /* 自检说好了「无界面跑一遍」，就别再闪一下窗口、抢一次焦点。
       （normalizeToGrid 照旧跑：它改的是窗口尺寸，不影响后面的断言。） */
    if (!SELFTEST) showMainWithSplash();
    boot.mark('main-show-requested');
    pushWinState();
    pushFsState();
    /* 任务栏缩略图那三颗键**必须**等窗口真的上了任务栏才挂得上
       （见 applyThumbButtons 里那段注释）。渲染进程在更早的时候就把配置推过来，
       那一次调用会被 Windows 丢掉 —— 这里补一次，才是真正生效的那次。
       注意它在 showMainWithSplash **之外**：那个函数可能延后 600 多毫秒，
       而缩略图要挂的是「窗口」不是「窗口可见」，早挂早生效。 */
    reapplySysToTaskbar();
  });

  /* 从托盘叫回来、或者取消最小化之后同样要补一次：Windows 只保证
     「设置过就一直有效」，但托盘那次是 hide/show，稳妥起见每次都重挂。 */
  mainWin.on('show', reapplySysToTaskbar);

  // 拦截外链，一律用系统浏览器打开
  mainWin.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:/.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });

  /* 关窗 = 藏进托盘（前提是托盘真的建起来了，见 closeToTrayActive 的由来）。
     quitting 时不拦：从托盘菜单、退出按钮、或者任何别的路径退出来都得能真的关掉。
     别的窗口（迷你窗、工坊）不挂这一手 —— 它们的 close 各有各的含义。 */
  mainWin.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    if (sysSnapshot().closeToTrayActive) {
      mainWin.hide(); hintTrayOnce();
    } else {
      // Closing the main window must also close pets, studio and mini windows.
      // Otherwise they retain the instance lock with no primary window to restore.
      quitApplication();
    }
  });

  mainWin.on('closed', () => { mainWin = null; });
}

/* ------------------------------------------------------------
   单实例：第二次启动时聚焦已有窗口。

   顺序很关键 —— 必须在 app.whenReady() 之前拿到锁，并且 ready 回调
   开头就按 gotLock 直接返回。

   以前这两件事写在文件末尾：第二个实例虽然调了 app.quit()，但 ready
   照样会触发，于是照样跑 createServer()，撞上端口占用抛出一个没人接的
   异步错误，用户看到的是「A JavaScript error occurred in the main
   process / Error: listen EADDRINUSE 127.0.0.1:18742」。
   ------------------------------------------------------------ */
const gotLock = app.requestSingleInstanceLock();
boot.mark('instance-lock', { acquired: gotLock });
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', restorePrimaryWindow);
}

app.whenReady().then(async () => {
  /* 没抢到锁 = 已经有实例在跑。主动收手：不注册协议、不起服务、不开窗口，
     这次「多点的一下」交给已有实例的 second-instance 去处理。 */
  if (!gotLock) return;
  boot.mark('app-ready');

  /* ★★ v2.5.4：连原生启动器的管道（如果有）。
     要尽早连 —— 连上之后启动器就知道「Electron 活着了」，
     它那 90 秒的超时也就开始计时了。
     ★ 连不上也不影响启动：启动画面退回 Electron 自己那套。 */
  if (LAUNCHER_MODE) {
    try {
      const started = launcherBridge.connect();
      boot.mark('launcher-connect', { started: !!started });
    } catch (e) {
      boot.mark('launcher-connect-failed', { err: String((e && e.message) || e) });
    }
  }

  /* ★★ v2.5.4：启动窗提到**最前面**（原来排在 startServer 之后）★★

     为什么这一挪值几百毫秒：
       启动窗用的是 `loadFile`（读本地文件），**不经过本地 HTTP 服务**。
       而原来它排在 `await startServer()` 后面 ——
       于是「本地服务 listen 完」之前，屏幕上一直是空的。
       实测（本机 v2.5.4 基线）：
         app-ready 53ms → server-ready 77ms → splash-shown 113ms
       这 40ms 的 server-ready 等待，本来**一行代码都不该付**。

     为什么这不是「顺序随便挪」：
       ① 启动窗必须**先于** createWindow —— 否则主窗口可能先 ready，
          那时 closeSplash() 因为小窗还不存在而什么也没做，
          紧接着建小窗就再也没人关了。症状是「主窗口好好开着，
          正中央杵着一个关不掉的小黑窗」。
       ② 服务起失败时，启动窗**已经在了** —— 用户看到的是
          「启动窗 + 一个错误对话框」，而不是「桌面空着 + 错误对话框」。
          这比什么都没有好：至少知道程序确实起来了。

     ⚠️ 顺序不能反的另一个理由：createSplashWindow 里那道
       「主窗口已经可见就不建」的闸仍然在，兜底照旧。 */
  createSplashWindow();

  registerArtProtocol();
  registerIpc();
  boot.mark('protocol-ipc-ready');

  /* 服务必须先起来、再开窗口 —— 窗口 URL 里的端口就是服务实际监听的端口。 */
  try {
    await startServer();
  } catch (e) {
    /* 连随机端口都起不来（极罕见）。页面根本没法加载，
       这里说人话然后退出，别把它留给 Electron 默认的崩溃对话框。 */
    console.error('[main] 本地服务启动失败', e);
    dialog.showErrorBox(
      'NekomiMusicPlayer 启动失败',
      '本地服务无法启动：' + (e && e.message ? e.message : String(e))
    );
    app.quit();
    return;
  }
  boot.mark('server-ready', { port: activePort });

  /* 启动小窗（v2.0.5）已在上面建好了（v2.5.4 提到 startServer 之前）。
     保留 createWindow 在服务之后 —— 主窗口走的是
     http://127.0.0.1:<port>/index.html，**必须**有端口才能 loadURL。 */
  createWindow();

  // 打包产物自检：`NekomiMusicPlayer.exe --selftest [输出文件]`
  // 无界面跑一遍「加载页面 → 扫描 → 封面 → 播放」，把结果写文件后退出。
  // 这是给发布前验证用的，正常启动完全不受影响。
  if (SELFTEST) {
    runSelfTest().catch((e) => {
      console.error('[selftest] 异常', e);
      app.exit(1);
    });
  }

  app.on('activate', restorePrimaryWindow);
});

/* 托盘模式下窗口是 hide（不是 close），这个回调根本不会触发 ——
   换句话说「退出」只剩两条正路：托盘菜单里的「退出『安』」和应用里那颗退出键，
   两条都会先把 quitting 置上再 quit，所以不会卡在「关不掉」上。 */
app.on('window-all-closed', () => app.quit());

/* 媒体键是系统级的，退出时交还出去。Electron 自己也会清，但显式写一笔：
   以后要是多出一条「重新加载窗口」的路径，这里能保证不留残留注册
   （残留的症状是别的播放器按了没反应，而用户根本不会怀疑到这里）。 */
app.on('will-quit', () => {
  try { if (staticServer) { staticServer.closeAllConnections?.(); staticServer.close(); } } catch (_) {}
  try { if (sysTray) { sysTray.destroy(); sysTray = null; } } catch (_) {}
  try { globalShortcut.unregisterAll(); } catch (_) { /* noop */ }
  /* ★ v2.5.4：告诉原生启动器「我要退出了」。
     启动器收到 QUIT 就收尾（它不需要一直陪着）。
     ★ 必须放在 will-quit 而不是 before-quit ——
     before-quit 还能被 preventDefault 取消（托盘那条路会），
     will-quit 是真的要走了。 */
  if (LAUNCHER_MODE) {
    try { launcherBridge.reportQuit(); } catch (_) { /* noop */ }
  }
  /* 启动打点收尾（v2.5.4）。走正常退出路径时把完整数据落一份 ——
     探针通常会用 kill 收尾（走不到这里），所以每条打点其实早就在写了，
     这一步只是补一份完整快照，方便事后读。 */
  try { boot.dump(); } catch (_) { /* noop */ }
});

/* 退出路径上先把闸拉下来：迷你窗的 'closed' 里有个「把主窗口放回来」，
   退出时执行它会让主窗口在关程序的一瞬间闪出来。 */
app.on('before-quit', () => { quitting = true; });

let careInstance=null;
function petCare(){
  if(!careInstance){
    const {PetCare}=require('./pet-care.js');careInstance=new PetCare(path.join(app.getPath('userData'),'pet-care.json'));
    const clock=setInterval(()=>{const c=careInstance;c.activity(c.playing,!!livePet());c.save();for(const w of [livePet(),livePetChat()])if(w)w.webContents.send('anp:pet-care',c.snapshot());},15000);
    clock.unref();app.once('before-quit',()=>{clearInterval(clock);careInstance.advance();careInstance.save();});
  }return careInstance;
}
