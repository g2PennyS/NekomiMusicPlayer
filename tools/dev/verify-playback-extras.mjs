import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { verifyListeningDesk } from './verify-listening-desk.mjs';
import { verifySoundBookmarks } from './verify-sound-bookmarks.mjs';
import { verifyAtlas } from './verify-atlas.mjs';
import { verifySimple } from './verify-simple.mjs';

// node tools/dev/verify-playback-extras.mjs [path to the portable exe [--launcher]]
const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), 'anp-playback-'));
const music = path.join(temp, 'music');
const disc = path.join(music, 'Disc 2');
await mkdir(disc, { recursive: true });
for (const [name, seconds] of [['Z', 12], ['B', 11], ['A', 10]]) {
  const sampleRate = 8000;
  const dataSize = seconds * sampleRate * 2;
  const wave = Buffer.alloc(44 + dataSize);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20); // PCM mono, 16 bit
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(sampleRate, 24);
  wave.writeUInt32LE(sampleRate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(dataSize, 40);
  // Non-silent PCM makes the spectrum probe distinguish actual audio levels
  // from the baseline dots. Output stays muted by the Electron launch flag.
  for (let i = 0; i < seconds * sampleRate; i++) {
    const t = i / sampleRate;
    const tone = Math.sin(t*2*Math.PI*220) + .4*Math.sin(t*2*Math.PI*(490+15*t));
    wave.writeInt16LE(Math.round(4500*tone),44+i*2);
  }
  await writeFile(path.join(name === 'B' ? disc : music, name + '.wav'), wave);
}
await writeFile(path.join(music, 'fragment.wav'), Buffer.alloc(512));
await writeFile(path.join(disc, '.hidden.wav'), Buffer.alloc(5000));
await writeFile(path.join(disc, 'notes.txt'), Buffer.alloc(5000));

const portProbe = createServer();
await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
const { port } = portProbe.address();
await new Promise((resolve) => portProbe.close(resolve));
const portable = process.argv[2];
const args = [
  '--mute-audio', '--disable-gpu', '--disable-gpu-compositing',
  '--user-data-dir=' + path.join(temp, 'profile'), '--remote-debugging-port=' + port
];
const binary = portable ? path.resolve(portable) : path.join(root, 'node_modules/electron/dist/electron.exe');
const auto = portable && process.argv.includes('--auto-launcher');
const launcher = portable && (auto || process.argv.includes('--launcher'));
const proc = launcher
  ? spawn(path.join(path.dirname(binary), 'NekomiMusicPlayer-Launcher.exe'),
    [...(auto ? [] : ['--target', binary]), ...args.flatMap((arg) => ['--target-arg', arg])], { cwd: root, stdio: 'ignore' })
  : spawn(binary, portable ? args : [root, ...args], { cwd: root, stdio: 'ignore' });
proc.on('error', (error) => console.error(error));
const exit = new Promise((resolve) => proc.once('exit', resolve));
let ws;
const pending = new Map();
let nextId = 0;
async function send(method, params) {
  const result = new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return Promise.race([result, delay(5000, null, { ref: false }).then(() => { throw Error(method + ' timed out'); })]);
}
async function waitFor(read, label, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw Error(label);
}
async function run(expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}
const check = (condition, name) => { assert.ok(condition, name); console.log('OK ' + name); };
const dom = () => {
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const click = (selector) => $(selector).click();
  const action = (name) => click('[data-action="' + name + '"]');
  const input = (selector, value) => {
    const field = $(selector);
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const find = (value) => {
    if (!$('#lyrics').classList.contains('open')) action('toggle-lyrics');
    action('lyric-options');
    action('find-in-lyrics');
    input('#lyFindInput', value);
  };
  return { $, $$, click, action, input, find, ...window.__an };
};
const evaluate = (fn) => run('(' + fn.toString() + ')((' + dom.toString() + ')())');
async function capture(name) {
  if (!process.env.ANP_TEST_CAPTURE) return;
  await run('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await delay(280);
  await send('Page.captureScreenshot', { format: 'png' });
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(temp, name + '.png'), Buffer.from(data, 'base64'));
}

try {
  const target = await waitFor(async () => {
    const targets = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) })
      .then((res) => res.json()).catch(() => []);
    return targets.find((tab) => tab.type === 'page' && /\/index\.html(?:[?#]|$)/.test(tab.url));
  }, 'Player window not found', 20000);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.onmessage = ({ data }) => {
    const result = JSON.parse(data);
    if (!pending.has(result.id)) return;
    const { resolve, reject } = pending.get(result.id);
    pending.delete(result.id);
    if (result.error) reject(Error(result.error.message)); else resolve(result.result);
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  await send('Page.navigate', { url: target.url.split('?')[0] + '?test=1' });
  await waitFor(() => run('Boolean(window.__an && document.querySelector("#qCount"))'), 'Player did not finish loading');
  const scan = await run(`window.__an.lib.settings.autoMetaOnPlay=false;
    window.__an.lib.settings.lyricWordHighlight=false;
    window.__an.lib.saveSettings();
    window.__an.addFolder(${JSON.stringify(music)}); window.__an.scan();`);
  await waitFor(() => run('window.__an.count() >= 3'), 'Test library did not scan: ' + JSON.stringify(scan));
  check(await evaluate(({ $, $$, lib, goto }) => {
    if (!$('#playlistItems .nav-row')) lib.createPlaylist('导航测试组');
    const row = $('#playlistItems .nav-row');
    const queries = ['albums', 'artists', 'subfolders'];
    const originals = queries.map(name => lib[name]);
    const calls = [0, 0, 0];
    queries.forEach((name, i) => { lib[name] = (...args) => { calls[i]++; return originals[i].apply(lib, args); }; });
    try {
      const dimensions = [['albums', 1], ['artists', 1], ['folders', 2]];
      return row && lib.size === 3 && dimensions.every(([view, count]) => {
        goto(view);
        return $$('#view .card').length === count && $('[data-count="' + view + '"]').textContent === String(count)
          && $('#nav [data-view="' + view + '"]').classList.contains('active')
          && $('#playlistItems .nav-row') === row;
      }) && calls.every(count => count === 1);
    } finally {
      queries.forEach((name, i) => { lib[name] = originals[i]; });
      goto('library');
    }
  }), '扫描嵌套目录并过滤无效文件，切换视图只构建一次分组');
  const ids = await evaluate(({ lib, player }) => {
    const tracks = lib.all().sort((a, b) => b.duration - a.duration).slice(0, 3);
    tracks[0].lyrics = '[00:00.00]开头\n[00:01.00]到了回声\n[00:03.00]又见回声';
    tracks[1].lyrics = '只有纯文字\n另一行';
    player.setQueue(tracks.map((t) => t.id), 0, true);
    return tracks.map((t) => t.id);
  });
  await waitFor(() => run('window.__an.player.audio.duration > 4 && window.__an.player.playing'), 'Audio did not start');
  await evaluate(({ player }) => { player.setFadeMs(0); player.pause(); });

  await evaluate(({ find }) => find('回声'));
  await capture('lyric-search');
  check(await evaluate(({ $, $$, player }) => {
    const hits = $$('[data-ly-find-index]');
    if (hits.length !== 2 || !hits[1].textContent.endsWith('0:03')) return false;
    const rect = hits[1].getBoundingClientRect();
    if (!hits[1].contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return false;
    hits[1].click();
    return !$('#ask').classList.contains('open') && Math.abs(player.audio.currentTime - 3) < 0.1;
  }), '查找重复歌词并跳转到选中的时间戳');
  check(await evaluate(({ $, action, player }) => {
    action('toggle-remaining-time');
    return $('#tCur').textContent.startsWith('−') && $('#tCur').getAttribute('aria-pressed') === 'true'
      && JSON.parse(localStorage.getItem('anplayer.settings.v1')).showRemainingTime
      && player.audio.currentTime >= 3;
  }), '剩余时间立即切换并保存');
  check(await evaluate(({ $, $$, action, input, click, lib, player, toggleLyrics }) => {
    toggleLyrics(false);
    action('toggle-queue');
    const snapshot = player.order.join(',');
    action('save-queue-playlist');
    input('#ask .ask-input', '验证队列');
    click('[data-ask="ok"]');
    return Promise.resolve().then(() => {
      const list = lib.playlists.find((p) => p.name === '验证队列');
      document.querySelector('[data-view="playlist"][data-arg="' + list.id + '"]').click();
      const shown = $$('#view .row').map((row) => row.dataset.id).join(',');
      return shown === snapshot && list.trackIds.join(',') === snapshot && player.order.join(',') === snapshot;
    });
  }), '另存队列后歌单显示和播放队列顺序一致');

  check(await evaluate(async ({ $, $$, click, input, lib, player, goto }) => {
    goto('library');
    const track = lib.get(player.currentId);
    click('#view .row[data-id="' + track.id + '"] [data-act="menu"]');
    $$('#menu .menu-item').find((item) => item.textContent.includes('编辑歌曲信息')).click();
    input('[data-ti-tags]', ' 粵語，通勤，粤语 ');
    click('[data-ti="save"]');
    input('#searchInput', '通勤');
    const { TOOLS } = await import('./js/agent.js');
    const data = JSON.parse(TOOLS.list_tracks.call({ lib }, { tag: '粤语' }).msg);
    await new Promise((resolve) => setTimeout(resolve, 180));
    return $$('#view .row').map((row) => row.dataset.id).join(',') === track.id
      && data.tracks.some((t) => t.id === track.id && t.tags.includes('通勤'));
  }), '本地标签去重并同时供曲库和桌宠查询');
  await evaluate(({ action }) => action('sleep-menu'));
  await capture('sleep-menu');
  check(await evaluate(({ $, $$, action, player }) => {
    const entries = $$('#menu .menu-item');
    entries.find((item) => item.textContent.includes('30 分钟')).click();
    if (player.sleepMode !== 30 || !$('#sleepBtn').classList.contains('on')) return false;
    action('sleep-menu');
    $$('#menu .menu-item').find((item) => item.textContent.includes('取消定时')).click();
    return !player.sleepMode && !$('#sleepBtn').classList.contains('on');
  }), '睡眠定时可以启用和取消');
  await evaluate(({ $$, action, player }) => {
    player.setRepeat('one');
    action('sleep-menu');
    $$('#menu .menu-item').find((item) => item.textContent.includes('播完这首')).click();
    player.seek(player.audio.duration - 0.1);
    player.play();
  });
  check(await waitFor(() => run(`(() => { const p = window.__an.player; return !p.sleepMode &&
    p.audio.ended && !p.playing && p.currentId === ${JSON.stringify(ids[0])}; })()`), 'Track timer did not stop'),
  '播完当前曲目停止，覆盖单曲循环');
  await evaluate(({ player }) => {
    player.setRepeat('off');
    player.seek(1);
    player.play();
    player.setSleepTimer(0.004);
  });
  check(await waitFor(() => run(`(() => { const p = window.__an.player; return !p.sleepMode &&
    p.audio.paused && p.audio.currentTime > 1 && p.order.length === 3; })()`), 'Countdown did not pause'),
  '定时到点后暂停并保留当前进度及队列');
  await evaluate(({ player, input }) => {
    input('#searchInput', '');
    player.setFadeMs(600);
    player.play();
    player.setSleepTimer(0.002);
    player.next({ user: true });
  });
  check(await waitFor(() => run(`(() => { const p = window.__an.player; return !p.sleepMode &&
    p.currentId === ${JSON.stringify(ids[1])} && p.audio.duration === 11 && p.audio.paused; })()`), 'Track transition lost its audio source'),
  '定时在切歌时到点，保留正确音源并停在暂停状态');
  check(await evaluate(({ $, $$, find, player, click }) => {
    const time = player.audio.currentTime;
    find('纯文字');
    const ok = $('#lyFindStatus').textContent.includes('无时间轴')
      && $$('.ly-find-hit').length === 1 && !$('[data-ly-find-index]')
      && player.audio.currentTime === time;
    click('#ask .ask-foot button');
    return ok;
  }), '无时间轴的歌词可查找且不跳转');

  await send('Page.reload', {});
  await waitFor(() => run('Boolean(window.__an && document.querySelector("#tCur")?.getAttribute("aria-pressed") === "true")'), 'Saved preference did not reload');
  check(await evaluate(({ $$, lib, goto, setQuery }) => {
    const list = lib.playlists.find((p) => p.name === '验证队列');
    if (!list?.keepOrder) return false;
    goto('playlist', list.id);
    const ordered = $$('#view .row').map((row) => row.dataset.id).join(',') === list.trackIds.join(',');
    goto('library');
    setQuery('通勤');
    return ordered && $$('#view .row').length === 1;
  }), '重新加载后保留歌单曲序、时间偏好和歌曲标签');
  await verifySoundBookmarks({ check, run, evaluate, waitFor, capture, send });
  await verifyAtlas({ check, run, evaluate, waitFor, capture, send });
  await verifySimple({ check, run, evaluate, waitFor, capture, send });
  await verifyListeningDesk({ check, run, evaluate, waitFor, capture, send });
} finally {
  if (ws?.readyState === WebSocket.OPEN) {
    await run('void window.anp.quitApp()').catch(() => {});
    ws.close();
  }
  await Promise.race([exit, delay(3500)]);
  if (proc.exitCode === null) proc.kill();
  console.log('临时测试资料 ' + temp);
}
