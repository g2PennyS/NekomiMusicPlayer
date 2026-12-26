// Rebuild the static star field with "node tools/dev/atlas-sky.cjs".
// A single texture lets the library scroll and resize without a rendering loop.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const job = spawnSync(require('electron'), [__filename, '--disable-gpu'], { env, stdio: 'inherit', windowsHide: true });
  if (job.error) throw job.error;
  process.exit(job.status ?? 1);
}

const { nativeImage, app } = require('electron');
let seed = 114092;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
const table = Float32Array.from({ length: 65536 }, random);
const value = (x, y) => table[(x & 255) + ((y & 255) << 8)];
const ease = x => x * x * (3 - 2 * x);
function noise(x, y) {
  const i = Math.floor(x), j = Math.floor(y), a = ease(x - i), b = ease(y - j);
  return (1-b) * ((1-a) * value(i, j) + a * value(i+1, j)) +
    b * ((1-a) * value(i, j+1) + a * value(i+1, j+1));
}
function clouds(x, y) {
  let sum = 0, scale = .55;
  for (let i = 0; i < 7; i++) {
    sum += (noise(x, y) - .5) * scale;
    [x, y] = [1.7*x + 1.2*y, -1.2*x + 1.7*y];
    scale *= .56;
  }
  return sum;
}
const width = 1920, height = 1500;
const pixels = Buffer.alloc(width * height * 4);
const clamp = n => Math.min(255, Math.max(0, n));
const bell = r => Math.exp(-r * r);
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const u = x / width, v = y / height;
    const p = (x + y * width) * 4;
    const fog = clouds(6*u+2, 5*v-6), detail = clouds(17*u+fog*2, 17*v+fog*2);
    const lat = v + .74 * u - .86 + fog*.38 + detail*.13;
    const light = bell(lat * 4.1) * (1.2 + fog + detail);
    const vein = bell(lat * 16) * Math.max(.02, .48 + detail*1.6 + fog*.45);
    const dust = bell(lat*8) * bell((detail+fog)*8);
    const warm = bell((u-.22)*3) * bell((v-.7)*3);
    const cool = bell((u-.79)*2) * bell((v-.28)*2);
    const g = (random()-.5)*7 + light*(11-dust*5) + vein*50;
    pixels[p]   = clamp(39+g+cool*24+light*22+fog*13);
    pixels[p+1] = clamp(21+g+cool*24+light*22+detail*10+warm*6);
    pixels[p+2] = clamp(11+g+warm*28+light*(warm*17+3)+fog*12);
    pixels[p+3] = 255;
  }
}
for (let i=0; i<11800; i++) {
  const x = random()*width, y = random()*height;
  const large = i < 26, radius = large ? 25 : 5;
  const bright = large ? 210 : 30 + random()**3*136;
  const size = large ? 1.5 + random() : .52 + random()**3*.96;
  const gold = random() < .28;
  for (let j=Math.floor(y)-radius;j<=y+radius;j++) {
    if (j<0 || j>=height) continue;
    for (let k=Math.floor(x)-radius;k<=x+radius;k++) {
      if (k<0 || k>=width) continue;
      const p = (j*width + k)*4, dx = k-x, dy = j-y, r = (dx*dx + dy*dy)/(size*size);
      const l = bright * (Math.exp(-r) + (large ? .12*Math.exp(-r/35) +
        .48*Math.exp(-r/31)*(bell(dx*1.38)+bell(dy*1.38)) : 0));
      pixels[p] = clamp(pixels[p]+l*(gold?.6:1));
      pixels[p+1] = clamp(pixels[p+1]+l*.94);
      pixels[p+2] = clamp(pixels[p+2]+l*(gold?1:.84));
    }
  }
}
const out = nativeImage.createFromBitmap(pixels, { width, height });
fs.writeFileSync(path.resolve(__dirname, '../../assets/atlas-sky.jpg'), out.toJPEG(92));
app.exit(0);
