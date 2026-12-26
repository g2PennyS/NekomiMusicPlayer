const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
if (!process.versions.electron) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'anp-smart-lyrics-'));
  const env = { ...process.env, ANP_SMART_LYRICS_TEST: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const result = spawnSync(path.join(root, 'node_modules/electron/dist/electron.exe'),
      [__filename, '--mute-audio', '--disable-gpu'], { env, stdio: 'inherit', windowsHide: true, timeout: 65000 });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
} else {
  const { app, dialog } = require('electron');
  const temp = process.env.ANP_SMART_LYRICS_TEST;
  app.setPath('userData', path.join(temp, 'profile'));
  const music = path.join(temp, 'music');
  fs.mkdirSync(music);
  const wave = Buffer.alloc(44 + 8000 * 2 * 8);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
  for (const name of ['A', 'B']) fs.writeFileSync(path.join(music, name + '.wav'), wave);
  const ttml = `<tt xmlns="http://www.w3.org/ns/ttml"
    xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
    xmlns:itunes="http://music.apple.com/lyric-ttml-internal">
    <head><metadata><itunes:iTunesMetadata><itunes:translations><itunes:translation>
      <itunes:text for="L1">副标题</itunes:text>
    </itunes:translation></itunes:translations></itunes:iTunesMetadata></metadata></head>
    <body><div begin="1s" end="7s">
      <p begin="1.4s" end="3s" itunes:key="L1" ttm:agent="v1">
        <span begin="1.4s" end="1.6s">蓝</span> <span begin="2s" end="2.5s">色</span>
        <span ttm:role="x-roman">lan se</span><span ttm:role="x-bg">和声</span>
      </p>
      <p begin="4s" dur="1s" ttm:agent="v2">第二句</p>
    </div></body></tt>`;
  fs.writeFileSync(path.join(music, 'A.ttml'), ttml);
  fs.writeFileSync(path.join(music, 'B.ttml'), '<tt><body>');
  fs.writeFileSync(path.join(music, 'B.lrc'), '[00:01.00]旧格式回退');
  const manual = path.join(temp, 'manual.ttml');
  fs.writeFileSync(manual, ttml.replace('第二句', '手动导入'));
  const showOpenDialog = dialog.showOpenDialog;
  dialog.showOpenDialog = (...args) => args.at(-1)?.filters?.some(filter => filter.extensions.includes('ttml'))
    ? Promise.resolve({ canceled: false, filePaths: [manual] }) : showOpenDialog(...args);

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const timeout = setTimeout(() => { console.error('测试超时'); app.exit(1); }, 50000);
  let started = false;
  app.on('browser-window-created', (_event, win) => {
    const load = win.loadURL.bind(win);
    win.loadURL = (address, ...args) => load(/\/index\.html(?:[?#]|$)/.test(address)
      ? address.split('?')[0] + '?test=1' : address, ...args);
    win.webContents.on('did-finish-load', async () => {
      if (started || !win.webContents.getURL().includes('/index.html')) return;
      started = true;
      const run = expression => win.webContents.executeJavaScript(expression, true);
      const click = (action, extras = '') => run(`document.querySelector('[data-action="${action}"]${extras}').click()`);
      const until = async (expression, label) => {
        for (let i = 0; i < 140; i++) {
          const value = await run(expression);
          if (value) return value;
          await wait(60);
        }
        throw Error(label);
      };
      try {
        await until('!!window.__an', '播放器没有加载');
        await run(`__an.lib.settings.autoMetaOnPlay = false;
          __an.lib.settings.lyricWordHighlight = false;
          __an.lib.settings.lyricLayout = 'scroll';
          __an.lib.saveSettings(); __an.addFolder(${JSON.stringify(music)}); __an.scan()`);
        await until('__an.count() === 2', '临时曲库没有完成扫描');
        const [a, b] = await run("__an.lib.all().sort((a, b) => a.title.localeCompare(b.title)).map(t => t.id)");

        await run(`(async () => {
          const { saveManualTrackTags } = await import('./js/music-memory.js');
          const ids = ${JSON.stringify([a, b])};
          ids.forEach(id => saveManualTrackTags(__an.lib.get(id), '通勤'));
          __an.lib.toggleLike(ids[0]);
        })()`);
        await click('new-smart-playlist');
        const fields = "document.querySelector('#smartPlaylistForm').elements";
        assert.equal(await run(`(() => {
          const bounds = document.querySelector('#smartPlaylistForm').getBoundingClientRect();
          return bounds.top >= 0 && bounds.bottom <= innerHeight && document.activeElement === ${fields}.title;
        })()`), true);
        assert.equal(await run(`(() => {
          const e = ${fields};
          e.title.value = '通勤 · 未播收藏'; e.liked.checked = true;
          e.tag.value = '通勤'; e.history.value = 'unplayed'; e.order.value = 'plays'; e.limit.value = '1';
          e.tag.dispatchEvent(new Event('input', { bubbles: true }));
          return document.querySelector('#smartPlaylistCount').textContent;
        })()`), '匹配 1 首');
        await run("document.querySelector('#smartPlaylistForm').requestSubmit()");
        assert.deepEqual(await run("Array.from(document.querySelectorAll('#view .row'), row => row.dataset.id)"), [a]);
        await click('play-all');
        await until('__an.player.audio.duration > 0', '歌单无法播放');
        await run('__an.player.setFadeMs(0); __an.player.pause();');
        assert.deepEqual(await run('__an.player.order'), [a]);
        assert.match(await run("document.querySelector('#viewSub').textContent"), /0 首/);
        await click('edit-smart-playlist');
        await run(`${fields}.history.value = 'recent'; document.querySelector('#smartPlaylistForm').requestSubmit()`);
        assert.deepEqual(await run("Array.from(document.querySelectorAll('#view .row'), row => row.dataset.id)"), [a]);
        console.log('OK 智能歌单规则预览、播放后自动更新、编辑和队列保留');

        await click('toggle-lyrics');
        await until("__an.ui.lyrics[0]?.format === 'ttml'", '同名 TTML 没有载入');
        assert.deepEqual(await run(`(async () => {
          const line = __an.ui.lyrics[0];
          const { createCuePlan } = await import('./js/lyric-timing.js');
          const plan = createCuePlan(line, __an.ui.lyrics[1], 8, 800, true);
          return [line.text, line.t, line.words.find(w => w.text === '蓝').end,
            ...plan.groups.map(group => Number(group.end.toFixed(2))),
            ...[...document.querySelectorAll('[data-lyric="0"] .ly-ttml-aux')].map(el => el.textContent),
            document.querySelector('[data-lyric="1"]').dataset.voice];
        })()`), ['蓝 色', 1.4, 1.6, 0.2, 1.1, 'lan se', '副标题', '和声', 'alternate']);
        await run('__an.lib.settings.lyricWordHighlight = true; __an.seek(1.7)');
        await until("document.querySelector('[data-lyric=\"0\"] .ly-word-lit')?.textContent === '蓝'", '逐字高亮没有显示');
        await run('__an.seek(4.1); __an.lib.settings.lyricWordHighlight = false');
        assert.equal(await run("document.querySelector('[data-lyric=\"0\"] .translation').textContent"), '副标题');
        assert.deepEqual(await run(`(async () => {
          const { parseTTML } = await import('./js/lyric-ttml.js');
          const [line] = parseTTML('<tt><body><div begin="2s"><p begin="1s"><span begin="0s" end=".5s">甲</span><span begin="1s">乙</span></p></div></body></tt>');
          return [line.t, line.end ?? null, ...line.words.map(word => word.t)];
        })()`), [3, null, 3, 4]);
        await run(`__an.play(${JSON.stringify(b)})`);
        await until("__an.ui.lyrics[0]?.text === '旧格式回退'", '损坏 TTML 未回退到 LRC');
        await click('search-lyric');
        await until("__an.ui.lyrics[1]?.text === '手动导入'", '手动 TTML 没有载入');
        assert.equal(fs.readFileSync(path.join(music, 'B.lrc'), 'utf8'), '[00:01.00]旧格式回退');
        await click('lyric-repair-toggle');
        await click('lyric-shift', '[data-arg="1"]');
        await click('lyric-shift-apply');
        assert.equal(await run('__an.ui.lyrics[0].t'), 1.6);
        console.log('OK TTML 内外置字幕、对唱、逐字时段、LRC 回退和手动导入');

        await run('window.__beforeSmartLyricsReload = true');
        win.webContents.reload();
        await until('!window.__beforeSmartLyricsReload && !!window.__an && __an.count() === 2', '播放器没有重新加载');
        assert.deepEqual(await run(`(() => {
          const list = __an.lib.playlists.find(p => p.name === '通勤 · 未播收藏');
          return [list.rules.history, list.trackIds.length, ...__an.lib.playlistTracks(list.id).map(t => t.id)];
        })()`), ['recent', 0, a]);
        await run(`__an.play(${JSON.stringify(b)})`);
        await until("__an.ui.lyrics[0]?.t === 1.6 && __an.ui.lyrics[1]?.text === '手动导入'", '校时重载失败');
        await click('toggle-lyrics');
        await click('lyric-repair-toggle');
        await click('lyric-shift-restore');
        await until("__an.ui.lyrics[0]?.t === 1.4 && __an.ui.lyrics[1]?.text === '手动导入'", '没有恢复手动导入的 TTML');
        assert.equal(await run("__an.ui.lyrics[0].translations[0]"), '副标题');
        console.log('OK 歌单规则、手动 TTML、译文和校时结果重载');
        clearTimeout(timeout);
        app.exit(0);
      } catch (error) {
        console.error(error);
        clearTimeout(timeout);
        app.exit(1);
      }
    });
  });
  require('../../electron-main.js');
}
