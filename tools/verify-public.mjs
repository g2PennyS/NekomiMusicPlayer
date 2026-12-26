import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { root, pkg, publicManifest, sourceEntries } from './source-files.mjs';

const source = sourceEntries();
const manifest = publicManifest();
const lock = JSON.parse(source['package-lock.json']);
assert.equal(pkg.productName, 'NekomiMusicPlayer');
assert.equal(pkg.build.productName, pkg.productName);
assert(source[pkg.main].includes("app.setAppUserModelId('" + pkg.build.appId + "')"));
assert.equal(pkg.version, lock.version);
assert.equal(pkg.name, lock.name);
assert.deepEqual(pkg.devDependencies, lock.packages[''].devDependencies);
assert(source[pkg.main] && source[pkg.build.win.icon]);
assert(source['README.txt'].includes(pkg.version) && source['CHANGELOG.md'].includes(pkg.version));
for (const command of Object.values(manifest.scripts)) {
  for (const [,file] of command.matchAll(/\bnode (tools\/\S+\.(?:mjs|cjs))/g)) {
    assert(source[file], '缺少命令文件 ' + file);
  }
}
for (const [,file] of source['README.md'].toString().matchAll(/\]\(([^)]+)\)/g)) {
  if (!file.startsWith('http')) assert(source[file], '文档链接失效 ' + file);
}
function node(args, options={}) {
  const run = spawnSync(process.execPath, args, {cwd:root, stdio:'inherit', ...options});
  if (run.error) throw run.error;
  assert.equal(run.status, 0, args.join(' '));
}
let count = 0;
for (const [name,data] of Object.entries(source)) {
  if (!/\.[cm]?js$/.test(name)) continue;
  if (name.startsWith('js/')) {
    try {
      node(['--input-type=module','--check'], {input:data, stdio:['pipe','inherit','inherit']});
    } catch (error) {
      console.error(name);
      throw error;
    }
  } else node(['--check', name]);
  count++;
}
console.log('OK', Object.keys(source).length, '份发布文件，', count, '份脚本语法正确');
for (const script of ['verify-profile.cjs','check-listening.mjs','verify-listening-mix.mjs','check-atlas.mjs',
  'verify-lyric-layout.mjs','verify-lyric-motion.mjs']) {
  node(['tools/dev/' + script]);
}
