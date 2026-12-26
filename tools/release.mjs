import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { zipSync, unzipSync } from 'fflate';
import { listPackage, extractFile } from '@electron/asar';
import { root, out, base, pkg, sourceEntries, runtime, extras } from './source-files.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const sums = files => Object.entries(files).map(([name,data]) => hash(data) + '  ' + name + '\n').join('');
const write = (name,bytes) => fs.writeFileSync(path.join(out, name), bytes);
const readOut = name => fs.readFileSync(path.join(out, name));
const source = sourceEntries();
fs.mkdirSync(out, {recursive:true});

function zip(name, files) {
  // The EXE already contains a compressed Electron runtime.
  const entries = Object.fromEntries(Object.entries(files).map(([key, data]) =>
    [key, [data, { level:key.endsWith('.exe') ? 0 : 6, mtime:new Date(2024,0,1) }]]));
  const data = zipSync(entries);
  write(name, data);
  const check = unzipSync(readOut(name));
  assert.deepEqual(Object.keys(check).sort(), Object.keys(files).sort());
  for (const [key, bytes] of Object.entries(files)) assert.equal(hash(check[key]),hash(bytes),key);
  console.log('OK', name, Object.keys(files).length, 'files', data.length, 'bytes');
  return data;
}

function checkBuild() {
  const archive = path.join(out,'win-unpacked','resources','app.asar');
  const entries = new Set(listPackage(archive).map(file => file.replaceAll('\\','/').replace(/^\//,'')));
  const packageInfo = JSON.parse(extractFile(archive, 'package.json'));
  for (const field of ['name','productName','version','main']) assert.equal(packageInfo[field],pkg[field],field);
  for (const file of runtime) {
    assert(entries.has(file), '包内缺少 ' + file);
    assert.equal(hash(extractFile(archive,path.normalize(file))),hash(source[file]),'请重新打包 ' + file);
  }
  for (const file of entries) {
    if (file === 'package.json' || runtime.includes(file)) continue;
    assert(runtime.some(name => name.startsWith(file+'/')), '包内多出未列入发布清单的文件 ' + file);
  }
  for (const file of extras) {
    assert.equal(hash(readOut('win-unpacked/' + file)), hash(source[file]), '请重新打包 ' + file);
  }
  console.log('OK app.asar',runtime.length,'files and',extras.length,'external files');
}

function buildLauncher(name) {
  const cwd = path.join(root, 'tools/native/launcher');
  const local = path.join(root, 'tools/native/go');
  const binary = path.join(local,'bin/go.exe');
  const bundled = fs.existsSync(binary);
  const env = {...process.env, GOOS:'windows', GOARCH:'amd64', CGO_ENABLED:'0'};
  if (bundled) Object.assign(env, {GOROOT:local, GOCACHE:path.join(root, 'tools/native/gocache')});
  for (const args of [
    ['test', './...'],
    ['build','-trimpath','-buildvcs=false','-ldflags','-s -w -H=windowsgui','-o',path.join(out,name),'.']
  ]) {
    const run = spawnSync(bundled ? binary : 'go', args, {cwd,env,stdio:'inherit',windowsHide:true});
    if (run.error) throw run.error;
    assert.equal(run.status,0,'Go launcher');
  }
}

const sourceName = base + '-source.zip';
const sourceZip = zip(sourceName, Object.fromEntries(Object.entries(source).map(([name,data]) => [base+'/'+name,data])));
if (!process.argv.includes('--source')) {
  checkBuild();
  const exe = base + '.exe';
  const launcher = pkg.productName + '-Launcher.exe';
  const binary = readOut(exe);
  assert.equal(binary.subarray(0,2).toString(), 'MZ', exe);
  buildLauncher(launcher);
  const programs = { [exe]:binary, [launcher]:readOut(launcher) };
  const zipName = base + '-win-x64.zip';
  const portable = zip(zipName, {
    ...programs,
    'README.txt': source['README.txt'],
    'LICENSE': source.LICENSE,
    'THIRD_PARTY_NOTICES.md': source['THIRD_PARTY_NOTICES.md'],
    'LICENSE.electron.txt': readOut('win-unpacked/LICENSE.electron.txt'),
    'LICENSES.chromium.html': readOut('win-unpacked/LICENSES.chromium.html'),
    'SHA256SUMS.txt': Buffer.from(sums(programs))
  });
  write('SHA256SUMS.txt',sums({...programs,[zipName]:portable,[sourceName]:sourceZip}));
  write('RELEASE_NOTES.md',source['CHANGELOG.md']);
  console.log('OK', out);
}
