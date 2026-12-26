const { chooseProfile, configureProfile } = require('../../profile-path.js');
const path = require('node:path');
const assert = require('node:assert/strict');

const root = path.resolve('sample-user');
const current = path.join(root, 'NekomiMusicPlayer');
const old = path.join(root, 'an-player');
const alternate = path.join(root, 'AnPlayer');
const override = path.join(root, 'custom');
const known = new Set();
const exists = name => known.has(name);
const add = dir => known.add(path.join(dir, 'Local Storage', 'leveldb'));
const select = options => chooseProfile({ root, current, exists, ...options });
assert.equal(select(), current);
add(alternate);
assert.equal(select(), alternate);
add(old);
assert.equal(select(), old);
assert.equal(select({ current: override }), override);
assert.equal(select({ explicit: true }), current);
add(current);
assert.equal(select(), current);

const fs = require('node:fs');
const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nek-profile-'));
try {
  const profile = path.join(temp, 'NekomiMusicPlayer');
  const legacy = path.join(temp, 'an-player');
  const storage = path.join(legacy, 'Local Storage', 'leveldb');
  fs.mkdirSync(storage, {recursive:true});
  const dirs = {appData:temp,userData:profile,sessionData:profile};
  const mock = {getPath:k=>dirs[k],setPath:(k,v)=>dirs[k]=v,commandLine:{hasSwitch:()=>false}};
  configureProfile(mock);
  assert.equal(dirs.userData, legacy);
  assert.equal(dirs.sessionData, legacy);
  assert.equal(fs.existsSync(profile),false);
  dirs.userData = profile;
  dirs.sessionData = override;
  configureProfile(mock);
  assert.equal(dirs.sessionData,override);
} finally {
  fs.rmSync(temp, {recursive:true,force:true});
}
console.log('OK 新存档、两种旧目录、显式路径、隔离会话及优先级');
