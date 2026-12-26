// Rebuild Nekomi's original desktop character and the multi-resolution ICO.
// These authoring dependencies are never packaged in the player.
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { GIFEncoder, quantize, applyPalette } = require('gifenc');
const dir = path.resolve(__dirname, '../../assets');
const pet = path.join(dir, 'pet');
const svg = (content, w = 89, h = 160) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w * 4}" height="${h * 4}" viewBox="0 0 ${w} ${h}">${content}</svg>`);

async function icons() {
  const logo = fs.readFileSync(path.join(dir, 'nekomi.svg'));
  const sizes = [16,20,24,32,40,48,64,96,128,256];
  const index = Buffer.alloc(6 + 16 * sizes.length);
  index.writeUInt16LE(1,2);
  index.writeUInt16LE(sizes.length,4);
  const images = [];
  let offset = index.length;
  for (const [i, size] of sizes.entries()) {
    const png = await sharp(logo,{density:216}).resize(size).png().toBuffer();
    const pos = 6 + i*16;
    index[pos] = index[pos+1] = size % 256;
    index.writeUInt16LE(1,pos+4);
    index.writeUInt16LE(32,pos+6);
    index.writeUInt32LE(png.length,pos+8);
    index.writeUInt32LE(offset,pos+12);
    offset += png.length;
    images.push(png);
  }
  fs.writeFileSync(path.join(dir,'nekomi.png'),images.at(-1));
  fs.writeFileSync(path.join(dir,'nekomi.ico'), Buffer.concat([index,...images]));
}

const ink = '#183745', fur = '#fff1d8', peach = '#f9a677', teal = '#28988e';
function head(t, closed) {
  const angle = 5 * Math.sin(t*2);
  const eyes = [32,57].map(x => closed
    ? `<path d="M${x-3} 81 q3 -4 6 0" fill="none" stroke-width="2"/>`
    : `<ellipse cx="${x}" cy="79" rx="2.6" ry="3.8" fill="${ink}"/><circle cx="${x+.6}" cy="77.6" r=".93" stroke="none" fill="white"/>`).join('');
  return `<g transform="rotate(${angle} 44.5 86)" stroke="${ink}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">
    <path d="M10 79C6 25 83 25 79 79" fill="none" stroke-width="5"/>
    <path d="M14 74Q12 61 16 42Q18 38 34 54Q45 51 55 54Q71 38 73 42Q77 61 75 74Q83 100 45 101Q6 100 14 74Z" fill="${fur}"/>
    <path fill="${peach}" stroke="none" d="M19 61 20 48 29 57zM70 61 69 48 60 57zM35 54q2 9 5 8t2 -9M45 53q-1 8 2 8t5 -8"/>
    <g fill="${teal}"><rect x="5" y="69" width="13" height="21" rx="5"/><rect x="71" y="69" width="13" height="21" rx="5"/></g>
    <path d="M9 74v9M80 74v9" stroke="#a5ebd2"/>
    ${eyes}
    <g fill="#f3927b" opacity=".65" stroke="none"><ellipse cx="25" cy="85" rx="4" ry="2.4"/><ellipse cx="64" cy="85" rx="4" ry="2.4"/></g>
    <path d="M42.5 82h4l-2 2.5z" fill="${ink}"/><path d="M39 86q3 3 5.5 -1 2.5 4 5.5 1" fill="none" stroke-width="1.3"/>
    <path d="M19 87l-8 2m9 1 -7 4m57 -7 8 2m-9 1 7 4" stroke-width="1.3"/>
  </g>`;
}

function frame(phase, drop) {
  const t = phase * 2 * Math.PI;
  const elapsed = phase * 2.96;
  const fall = drop ? (elapsed < .5 ? -44 * (1 - (elapsed/.5)**2) :
    -Math.abs(Math.sin((elapsed-.5)*12)) * 16 * Math.exp(-5*(elapsed-.5))) : 0;
  const squash = drop ? .15 * Math.exp(-(((elapsed-.52)/.06)**2)) : 0;
  const bob = Math.sin(t*2)*1.6;
  const move = Math.sin(t)*5;
  const closed = (phase>.66 && phase<.73) || squash>.03;
  return svg(`<ellipse cx="44" cy="153" rx="30" ry="4" fill="#173444" opacity=".2"/>
    <g transform="translate(44.5 ${152+fall}) scale(${1+squash*.55} ${1-squash}) translate(-44.5 -152)">
      <g stroke="${ink}" stroke-width="1.9" stroke-linejoin="round">
        <path id="tail" d="M56 139 Q87 ${146+move} 80 ${118+move}" fill="none" stroke-linecap="round" stroke-width="10"/>
        <path d="M56 139 Q87 ${146+move} 80 ${118+move}" fill="none" stroke="${peach}" stroke-linecap="round" stroke-width="6"/>
        <ellipse cx="44.5" cy="144" rx="32" ry="8" fill="${ink}"/>
        <ellipse cx="44.5" cy="141" rx="32" ry="8" fill="#38626b"/>
        <path d="M29 96Q5 143 25 143h39q20 0 -4 -47Z" fill="${teal}"/>
        <rect x="26" y="94" width="37" height="14" rx="6" fill="${peach}"/>
        <circle cx="44.5" cy="110" r="4.5" fill="#f5ce73"/>
        <g fill="${fur}"><ellipse cx="30" cy="142" rx="8" ry="5"/><ellipse cx="59" cy="142" rx="8" ry="5"/></g>
        <path d="M32 119h25l2 18H30z" fill="${ink}"/>
        <circle cx="44.5" cy="128" r="5.5" fill="${peach}"/>
        <circle cx="44.5" cy="128" r=".7"/>
        <g fill="${fur}"><circle cx="29" cy="125" r="6"/><circle cx="60" cy="125" r="6"/></g>
      </g>
      <g transform="translate(0 ${bob})">${head(t,closed)}</g>
    </g>
    <g transform="translate(${61+move} ${7+phase*9})" opacity="${Math.sin(t/2)**2}" fill="${teal}" stroke="#f8ecda" stroke-width="1">
      <path d="M5 15V2l11 -2v13q-7 6 -7 0 0 -3 4 -3V5L8 6v11q-7 6 -7 0 0 -2 4 -2"/>
    </g>`);
}

async function sprite(name, scale) {
  const width=89*scale, height=160*scale;
  const folder = scale===2 ? pet : path.join(pet,'1x');
  const gif = GIFEncoder(), webp=[];
  for (let i=0; i<73; i++) {
    const raw = await sharp(frame(i / 73,name==='drop')).resize(width,height).ensureAlpha().raw().toBuffer();
    if (i%2===0) webp.push(raw);
    const data = new Uint8Array(raw);
    for(let k=3;k<data.length;k+=4) data[k]=data[k]<122?0:255;
    const palette=quantize(data,96,{format:'rgba4444',oneBitAlpha:true});
    const transparentIndex=palette.findIndex(p=>p[3]===0);
    const indexed=applyPalette(data,palette,'rgba4444');
    gif.writeFrame(indexed,width,height,{palette,delay:40,transparent:true,transparentIndex,dispose:2});
  }
  gif.finish();
  fs.writeFileSync(path.join(folder,name+'.gif'),gif.bytes());
  await sharp(Buffer.concat(webp), {raw:{width, height:height*webp.length, pageHeight:height,channels:4}})
    .webp({lossless:true,loop:0,delay:webp.map(()=>80)}).toFile(path.join(folder,name+'.webp'));
  const meta=await sharp(path.join(folder,name+'.webp'),{animated:true}).metadata();
  if (meta.pages!==37 || meta.pageHeight!==height) throw new Error('Unexpected animation size');
  console.log(name,width,height,meta.pages);
}
(async()=>{
  fs.mkdirSync(path.join(pet,'1x'),{recursive:true});
  await icons();
  if (process.argv.includes('--icons')) return;
  for(const size of [48,96]){
    const avatar = svg(`<g transform="translate(0 -28)">${head(0,false)}</g>`,89,89);
    await sharp(avatar).resize(size).png().toFile(path.join(pet,`pet-${size}.png`));
  }
  for(const n of ['stand','drop']) for(const scale of [1,2]) await sprite(n,scale);
})().catch(e=>{console.error(e);process.exitCode=1;});
