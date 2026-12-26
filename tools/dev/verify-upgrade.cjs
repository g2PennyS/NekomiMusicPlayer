// Two fresh Chromium sessions, with a temporary appData root and a shared origin.
// Never open the user's actual profile, media directories or network services.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname,'../..');

async function test() {
  const {spawn} = require('node:child_process');
  const http = require('node:http');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'nekomi-upgrade-'));
  const server = http.createServer((req,res)=>{
    if (req.url === '/') {
      res.writeHead(200, {'Content-Type':'text/html;charset=utf-8'});
      return res.end('<!doctype html><meta charset="utf-8"><title>Profile test</title>');
    }
    if (!/^\/(?:js\/[a-z0-9-]+|charset)\.js$/.test(req.url)) {
      res.writeHead(404); return res.end();
    }
    const file = path.join(root,req.url);
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {'Content-Type':'text/javascript;charset=utf-8'});
    res.end(fs.readFileSync(file));
  });
  try {
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    for (const stage of ['seed','upgrade','reopen']) {
      const profile = path.join(temp,stage==='seed'?'an-player':'NekomiMusicPlayer');
      fs.mkdirSync(profile,{recursive:true});
      const env = {...process.env, NEKOMI_TEST_DIR:temp, NEKOMI_TEST_STAGE:stage,
        NEKOMI_TEST_ORIGIN:'http://127.0.0.1:'+server.address().port};
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(require('electron'),[__filename,'--disable-gpu','--mute-audio','--user-data-dir='+profile],
        {env,cwd:root,windowsHide:true,stdio:'inherit',timeout:25000});
      const status = await new Promise((resolve,reject)=>child.once('error',reject).once('exit',resolve));
      assert.equal(status,0,stage);
    }
    console.log('OK 旧存档、升级和再次启动共用既有目录，歌单和偏好保持一致');
  } finally {
    server.close();
    fs.rmSync(temp,{force:true,recursive:true,maxRetries:4});
  }
}

async function session() {
  const {app,BrowserWindow} = require('electron');
  const {NEKOMI_TEST_STAGE:stage, NEKOMI_TEST_DIR:temp, NEKOMI_TEST_ORIGIN:origin} = process.env;
  assert(temp && path.dirname(temp) === path.resolve(os.tmpdir()) && path.basename(temp).startsWith('nekomi-upgrade-'));
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
  const current = path.join(temp,stage==='seed'?'an-player':'NekomiMusicPlayer');
  // Simulate the default profile of each application under the fake appData root.
  app.commandLine.removeSwitch('user-data-dir');
  app.setPath('appData',temp);
  app.setPath('userData',current);
  app.setPath('sessionData',current);
  if (stage !== 'seed') require('../../profile-path.js').configureProfile(app);
  for (const key of ['userData','sessionData']) assert.equal(app.getPath(key),path.join(temp,'an-player'));
  await app.whenReady();
  const win = new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  await win.loadURL(origin);
  if (stage==='seed') {
    await win.webContents.executeJavaScript(`
      localStorage.setItem('anplayer.settings.v1', JSON.stringify({volume:0.37, autoMetaOnPlay:false}));
      localStorage.setItem('anplayer.playlists.v1',JSON.stringify([{id:'saved',name:'旧歌单',trackIds:[]}]));
    `);
  } else {
    const state = await win.webContents.executeJavaScript(`(async()=>{
      const { Library } = await import('/js/library.js');
      const lib = new Library();
      lib.load();
      const state = [lib.settings.volume,lib.playlists.find(p=>p.id==='saved')?.name,lib.settings.simpleMode];
      lib.settings.simpleMode=true;
      lib.saveSettings();
      return state;
    })()`);
    assert.deepEqual(state,[0.37,'旧歌单',stage==='reopen']);
  }
  win.webContents.session.flushStorageData();
  win.destroy();
  app.quit();
}
if (process.versions.electron) session().catch(err=>{console.error(err);require('electron').app.exit(1);});
else test().catch(err=>{console.error(err);process.exitCode=1;});
