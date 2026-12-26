import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const read = file => fs.readFileSync(path.join(root, file));
export const pkg = JSON.parse(read('package.json'));
export const out = path.resolve(root, pkg.build.directories.output);
export const base = pkg.productName + '-' + pkg.version;

function files(dir, extension) {
  return fs.readdirSync(path.join(root, dir), {withFileTypes: true})
    .filter(entry => entry.isFile() && entry.name.endsWith(extension))
    .map(entry => dir + '/' + entry.name).sort();
}

const sprites = ['drop.gif','stand.gif','drop.webp','stand.webp'];
export const runtime = [
  ...pkg.build.files.filter(name => !/[*!]/.test(name)),
  'js/package.json', ...files('js', '.js'), ...files('css', '.css'),
  ...['anim.js','decor.js','util.js','LICENSE','NOTICE.txt'].map(name => 'js/vendor/jizura/' + name),
  'assets/atlas-sky.jpg','assets/nekomi.ico','assets/nekomi.png','assets/nekomi.svg','assets/sleeve.svg',
  'assets/placeholders/unknown-artist.png','assets/placeholders/unknown-album.png',
  'assets/pet/pet-48.png','assets/pet/pet-96.png',
  ...sprites.flatMap(name => ['assets/pet/' + name, 'assets/pet/1x/' + name])
];
export const extras = [
  'win-border.ps1',
  'README.txt','LICENSE','THIRD_PARTY_NOTICES.md',
  '启动器/config.json','启动器/folders.txt','启动器/playlist.m3u'
];
export const publicFiles = [
  ...runtime,...extras,'.gitattributes','.gitignore','.github/ISSUE_TEMPLATE/bug_report.md','README.md','CHANGELOG.md',
  'package.json','package-lock.json','tools/release.mjs','tools/source-files.mjs','tools/verify-public.mjs',
  'tools/native/launcher/go.mod','tools/native/launcher/launcher.go','tools/native/launcher/launcher_test.go',
  'tools/art/generate.cjs','tools/art/package.json','tools/art/package-lock.json',
  ...['simple','night','idle','library','lyrics','atlas'].map(name => 'docs/screenshots/' + name + '.png'),
  ...[
    'atlas-sky.cjs','check-atlas.mjs','check-listening.mjs','verify-atlas.mjs','verify-listening-desk.mjs',
    'verify-listening-mix.mjs','verify-lyric-layout.mjs','verify-lyric-motion.mjs','verify-pet-bin.mjs',
    'verify-playback-extras.mjs','verify-profile.cjs','verify-simple.mjs','verify-smart-lyrics.cjs',
    'verify-sound-bookmarks.mjs','verify-upgrade.cjs','pkg-spot.mjs'
  ].map(name => 'tools/dev/' + name)
].sort();

// Publish only commands whose dependencies ship with the source archive.
export function publicManifest() {
  const manifest = structuredClone(pkg);
  manifest.build.directories.output = 'dist';
  const scripts = manifest.scripts;
  for (const name of ['check:rules','check:repairs','check:pet-status','clean:stale','clean:stale:check']) {
    delete scripts[name];
  }
  scripts.check = scripts.verify = 'node tools/verify-public.mjs';
  scripts['check:package'] = 'node tools/dev/pkg-spot.mjs && node tools/dev/verify-pet-bin.mjs dist';
  return manifest;
}

export function sourceEntries() {
  const entries = {};
  const baseDir = fs.realpathSync(root) + path.sep;
  for (const name of publicFiles) {
    const file = path.join(root,name);
    assert(!path.isAbsolute(name) && !name.split(/[\\/]/).includes('..') &&
      fs.realpathSync(file) === baseDir + path.normalize(name) && fs.lstatSync(file).isFile(), name);
    const data = name === 'package.json' ?
      Buffer.from(JSON.stringify(publicManifest(), null, 2) + '\n') : read(name);
    assert(data.length > 0, name);
    if (!/\.(png|gif|ico|webp|jpg)$/.test(name)) {
      const value = data.toString('utf8');
      assert(!/(?:[a-z]:[\\/]+Users[\\/]+(?!Public[\\/])|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bsk-[\w-]{24,}|\bgh[pousr]_[a-zA-Z0-9]{32,})/i.test(value), '请先排查可能的个人信息或凭据 ' + name);
      if (/^启动器\/(folders\.txt|playlist\.m3u)$/.test(name)) {
        assert(value.split(/\r?\n/).every(line => !line.trim() || line.trim().startsWith('#')), '不能分发个人曲库 ' + name);
      }
    }
    entries[name] = data;
  }
  assert.equal(Object.keys(entries).length, publicFiles.length);
  return entries;
}
