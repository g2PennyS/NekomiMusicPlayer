import {layoutLyricGlyphs} from './lyric-layout.js';
const unit=n=>Math.max(0,Math.min(1,n));

export function gameAppearanceMs(duration, requestedMs) {
  // Keep time for the complete phrase and the exit even on rapid cuts.
  return Math.min(requestedMs, Math.max(0, duration) * 550);
}

function exitProgress(elapsed, duration) {
  const exitSeconds = Math.min(.34, duration * .22);
  return unit((elapsed - (duration - exitSeconds)) / Math.max(.001, exitSeconds));
}
export function gameLayout(ctx,cues,{w,h,preferred,family,index}) {
  const n=cues.length,mode=index%4;
  if(!n)return {cells:[],width:0,height:0,fontSize:0,rows:0,mode};
  const factors=cues.map((_,i)=>(i+index)%5<2?1.65:.85);
  let layout=layoutLyricGlyphs(ctx,cues,{maxWidth:w*.77,maxHeight:h*.62,preferredSize:Math.min(w*.17,h*.25)*Math.max(.65,Math.min(1.8,preferred/17)),family,factors,gap:.035});
  let cells=layout.cells.map(c=>({...c,angle:0}));
  if(mode===1&&n>1&&n<=10&&!cues.some(c=>/[a-z]/i.test(c.text))){
    const rows=n<=4?n:Math.ceil(n/2),columns=n<=4?1:2,s=Math.min(h*.62/(rows*1.22),w*.22);
    cells=cues.map((_,i)=>{const col=i<rows?0:1,row=i%rows,f=col===0?1.38:.85;ctx.font=`850 ${s*f}px ${family}`;return {x:(col-(columns-1)/2)*s*1.6,y:(row-(rows-1)/2)*s*1.5+(col?s*.45:0),s:s*f,width:ctx.measureText(cues[i].text).width+s*.04,row,angle:0};});
    layout.rows=rows;
  }else{
    cells.forEach((c,i)=>{
      if(mode===0){c.y+=(i%3-1)*c.s*.18;c.angle=(i%3-1)*.045;}
      if(mode===2){c.x+=(c.row%2?1:-1)*w*.055;c.angle=(i%2?1:-1)*.035;}
      if(mode===3){c.y+=c.x*.21;c.angle=-.07;}
    });
  }
  const left=Math.min(...cells.map(c=>c.x-c.width*.58)),right=Math.max(...cells.map(c=>c.x+c.width*.58));
  const top=Math.min(...cells.map(c=>c.y-c.s*.65)),bottom=Math.max(...cells.map(c=>c.y+c.s*.65));
  const scale=Math.min(1,w*.74/(right-left),h*.65/(bottom-top));
  cells.forEach(c=>{c.x=(c.x-(left+right)/2)*scale;c.y=(c.y-(top+bottom)/2)*scale;c.s*=scale;c.width*=scale;});
  return {cells,width:(right-left)*scale,height:(bottom-top)*scale,fontSize:layout.fontSize*scale,rows:layout.rows,mode};
}
export function gameCamera({elapsed,duration,appearanceMs,index=0,w=1000,h=600}) {
  const entrance = appearanceMs <= 0 ? 1 : unit(elapsed / Math.min(.7, appearanceMs / 1000));
  const arrive = 1 - (1 - entrance) ** 4;
  const exit = exitProgress(elapsed, duration);
  const throwDistance = exit ** 1.6;
  const hold = unit(elapsed / Math.max(.001, duration));
  const direction = index % 2 ? 1 : -1;
  const vertical = index % 4 === 1;
  const fade = exit * exit * (3 - 2 * exit);
  return {
    alpha: (.25 + .75 * arrive) * (1 - fade),
    x: direction * ((1 - arrive) * w * (vertical ? .07 : .26) - throwDistance * w * (vertical ? .13 : .48) + (hold - .5) * w * .025),
    y: (1 - arrive) * h * (vertical ? -.34 : .14) - throwDistance * h * (vertical ? .46 : .12),
    scale: (.5 + .5 * arrive) * (1 + hold * .075 + throwDistance * .65),
    angle: direction * ((1 - arrive) * .24 + throwDistance * .38) - (index % 4 === 3 ? .055 : 0),
    spread: 1, exit, selected: 'game', progress: entrance
  };
}
export function paintGameEcho(ctx,cues,cells,{elapsed,duration,family,accent,fg,reduced,width,height}) {
  if(reduced)return;
  const burst = 1 - unit(elapsed / Math.min(.65, duration * .55));
  const out = exitProgress(elapsed, duration);
  const energy = Math.max(burst, out);
  const layers = cues.length <= 24 && energy > .08 ? 3 : 1;
  ctx.save();ctx.textAlign='center';ctx.textBaseline='middle';ctx.strokeStyle=accent;ctx.lineWidth=1;
  for(let layer=layers;layer>=1;layer--){
    ctx.save();const k=1+layer*(.08+burst*.2+out*.15);ctx.scale(k,k);ctx.translate(-layer*(10+burst*25),layer*7);
    ctx.globalAlpha=.025+burst*.05+out*.025;
    for(let i=0;i<cues.length;i++){const c=cells[i];ctx.font=`850 ${c.s}px ${family}`;ctx.strokeText(cues[i].text,c.x,c.y);}
    ctx.restore();
  }
  // Radial traces and diamond shards make the cut legible without a full-screen flash.
  if (energy > .01) for (let i = 0; i < 14; i++) {
    const angle = i * Math.PI * 2 / 14 + elapsed * .12;
    const reach = 1.03 + (1 - burst + out) * .28;
    const x = Math.cos(angle) * (width / 2 + 18) * reach;
    const y = Math.sin(angle) * (height / 2 + 18) * reach;
    const length = 14 + energy * 30;
    ctx.strokeStyle = i % 3 ? fg : accent;
    ctx.fillStyle = accent;
    ctx.globalAlpha = energy * .64;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(angle) * length, y + Math.sin(angle) * length);
    ctx.stroke();
    if (i % 3 === 0) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.fillRect(-3, -3, 6, 6);
      ctx.restore();
    }
  }
  ctx.restore();
}
