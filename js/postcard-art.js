import { cueClock } from './sound-bookmarks.js';
import { lyricGlyphs } from './lyric-timing.js';

const W = 1200, H = 1500;
const sans = '"Segoe UI","Microsoft YaHei",sans-serif';
const serif = '"Georgia","STZhongsong","SimSun",serif';
const mono = '"Consolas",monospace';

function fit(ctx, str, width) {
  if (ctx.measureText(str).width <= width) return str;
  const parts = lyricGlyphs(str);
  let left = 0, right = parts.length;
  while (left < right) {
    const mid = Math.ceil((left + right)/2);
    if (ctx.measureText(parts.slice(0,mid).join('') + '…').width <= width) left = mid;
    else right = mid - 1;
  }
  return parts.slice(0,left).join('') + '…';
}

function wrap(ctx, text, width) {
  const rows = [];
  for (const para of text.split(/\r?\n/)) {
    let line = '';
    for (const part of lyricGlyphs(para)) {
      if (line && ctx.measureText(line+part).width > width) {
        rows.push(line.trimEnd()); line = '';
      }
      line += part;
    }
    if (line.trim()) rows.push(line.trimEnd());
  }
  return rows;
}

export function paintPostcard(canvas, { style, text, title, artist, album, start, end, duration, image, sky, tint }) {
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext('2d', {alpha:false});
  const night = style === 'sky', film = style === 'film';
  const ink = film ? '#252f31' : night ? '#fff1cf' : '#212328';
  const dim = film ? '#665e52' : night ? '#c7dde2' : '#5b5e5f';
  const line = night ? '#fcecc564' : '#20252b44';
  const tone = tint || (night ? '#568887' : '#ce6946');
  function rect(x,y,w,h,fill,r=0) {
    c.fillStyle = fill; c.beginPath(); c.roundRect(x,y,w,h,r); c.fill();
  }
  function disc(x,y,r,fill) {
    c.fillStyle = fill; c.beginPath(); c.arc(x,y,r,0,Math.PI*2); c.fill();
  }
  function label(str,x,y,font,fill=ink,max=1020,align='left') {
    c.font = font; c.fillStyle = fill; c.textAlign = align;
    c.fillText(fit(c,String(str),max),x,y);
  }
  function picture(x,y,size,r=0) {
    c.save();
    c.beginPath(); c.roundRect(x,y,size,size,r); c.clip();
    if (image) {
      const side = Math.min(image.naturalWidth,image.naturalHeight);
      c.drawImage(image,(image.naturalWidth-side)/2,(image.naturalHeight-side)/2,side,side,x,y,size,size);
    } else {
      const g=c.createLinearGradient(x,y,x+size*.3,y+size);
      g.addColorStop(0,'#f8ddbb');g.addColorStop(.43,tone);g.addColorStop(1,'#122338');
      rect(x,y,size,size,g);
      disc(x+size*.62,y+size*.37,size*.15,'#fff3ca');
      for (let i=0;i<8;i++) {
        c.fillStyle = 'rgba(13,26,45,.22)';
        c.beginPath(); c.moveTo(x,y+size);
        for (let px=0;px<=size;px+=2) {
          c.lineTo(x+px,y+size*(.47+i*.067+Math.sin(px/size*6.4+i*.7)*.07));
        }
        c.lineTo(x+size,y+size); c.fill();
      }
    }
    c.restore();
  }
  function rules(y) {
    rect(85,y,1030,2,line);
    for (let i=0;i<3;i++) disc(1065+i*22,y-46,6,i===0 ? tone : ink);
  }
  if (night) {
    rect(0,0,W,H,'#0a1623');
    if (sky) c.drawImage(sky,-300,0,1920,H);
    const mask = c.createLinearGradient(0,400,0,H);
    mask.addColorStop(0,'#0d132000');mask.addColorStop(1,'#0b111fe8');
    rect(0,0,W,H,mask);
    const halo=c.createRadialGradient(600,463,220,600,463,480);
    halo.addColorStop(0,'#fbd7a848');halo.addColorStop(1,'#fbd7a800');
    rect(0,0,W,930,halo);
    c.strokeStyle='#ffedc377';c.lineWidth=2;
    for (const [w,h,angle] of [[327,327,0],[530,221,-.35],[472,179,.4],[264,264,0]]) {
      c.beginPath();c.ellipse(600,463,w,h,angle,0,Math.PI*2);c.stroke();
    }
    disc(114,601,13,ink);disc(873,283,11,ink);disc(310,308,7,ink);
    disc(600,463,246,ink);picture(600-242,463-242,484,242);
    label('S O U N D   O R B I T',85,95,'600 25px '+mono);
    label('✦    NEKOMI  /  MUSIC',1115,95,'600 25px '+mono,ink,480,'right');
  } else if (film) {
    rect(0,0,W,H,'#f5efdf');
    label('NEKOMI  /  MUSIC',85,95,'bold 36px '+sans);
    label('MEMORY    35 mm',1115,95,'28px '+mono,dim,500,'right');
    rect(0,148,W,671,'#161e24');
    for (let x=-12;x<W;x+=68) {
      rect(x,164,39,25,'#f5efdf',5);
      rect(x,777,39,25,'#f5efdf',5);
    }
    for (const x of [-283,322,927]) {
      picture(x,206,555,3);
      if (x!==322) rect(x,206,555,555,'#080e1d69');
    }
    rect(0,148,68,671,'#9429142c');
    label('▸  36A',915,863,'bold 25px '+mono,dim);
  } else {
    rect(0,0,W,H,'#f6f2e9');
    label('NEKOMI  /  MUSIC',85,93,'bold 35px '+sans);
    label('SIDE  A       33 ⅓  RPM',1115,93,'27px '+mono,dim,520,'right');
    rect(85,130,1030,2,line);
    c.save(); c.shadowColor='#160e183a';c.shadowBlur=28;c.shadowOffsetY=21;
    disc(746,505,290,'#191a20'); c.restore();
    const sheen=c.createConicGradient(-.2,746,505);
    for (const [i,col] of ['#1a1b1e','#63626a','#111214','#19191d','#141418','#47464c','#101014','#202126','#1a1b1e'].entries()) sheen.addColorStop(i/8,col);
    disc(746,505,287,sheen);
    c.lineWidth=2;c.strokeStyle='#0006';
    for (let r=105;r<287;r+=4) { c.beginPath();c.arc(746,505,r,0,Math.PI*2);c.stroke(); }
    disc(746,505,101,'#05060a');disc(746,505,96,tone);
    disc(746,505,31,'#ffffff44');disc(746,505,11,'#252827');
    c.save();c.translate(415,505);c.rotate(-.057);
    c.shadowColor='#13182a5c';c.shadowOffsetY=21;c.shadowOffsetX=9;c.shadowBlur=36;
    rect(-286,-286,572,572,'#fef6e6',5);
    c.shadowColor='transparent';picture(-285,-285,570,5);
    rect(-277,-285,6,570,'#fff3');rect(-271,-285,4,570,'#20212929');
    c.restore();
  }

  const phrase = text.trim() || title;
  const center = night ? 'center' : 'left', x = night ? 600 : 86;
  let size = 72, lines;
  for (;size>=34;size-=2) {
    c.font = `600 ${size}px ${film ? serif : sans}`;
    lines = wrap(c,phrase,1020);
    if (lines.length <= 5 && size*1.35*lines.length <= 277) break;
  }
  const clipped = lines.length>5;
  if (clipped) {
    lines = lines.slice(0,5);
    lines[4] = fit(c,lines[4],965) + '…';
  }
  const step = size*1.35;
  const base = 994 - step*(lines.length-1)/2 + size*.33;
  lines.forEach((line,i) => label(line,x,base+i*step,`600 ${size}px ${film ? serif : sans}`,ink,1030,center));
  if (!night) rect(85, 846, 69, 7, tone, 3);
  label(title,85,1215,'bold 44px '+sans);
  label([artist,album].filter(Boolean).join('   /   '),85,1277,'32px '+sans,dim,928);
  rules(1323);
  const segment = end != null ? cueClock(start)+'  —  '+cueClock(end) : cueClock(start);
  label(segment,85,1416,'bold 33px '+mono,ink,600);
  const a = 685, length = 430;
  const denom = Math.max(duration || 0,end || 0,start || 0,1);
  for(let i=0;i<=57;i++) {
    const h = i%5 ? 16 : 29;
    rect(a+i*length/57,1405-h/2,3,h,line);
  }
  if (duration>0) {
    const from = a+length*start/denom;
    rect(from-2,1384,Math.max(6,length*((end??start)-start)/denom),41,night ? ink : tone,3);
  }
  return { clipped };
}
