import {gameLayout,paintGameEcho} from './lyric-stage-game.js';
import {stageMotionState,applyStageMotion,paintGameFrame,applyGlyphMotion} from './lyric-stage-effects.js';
import J from './vendor/jizura/util.js';
import { lyricRevealFills } from './lyric-timing.js';
import { layoutLyricGlyphs } from './lyric-layout.js';
import { paintScannedGlyph } from './lyric-scan.js';
const geometryCache=new WeakMap();
const particleSeed=J.sid('anplayer-particle-field');
const landmarks = [
  { x: .19, y: .2, angle: -.15, size: .083, kind: 'cross' },
  { x: .83, y: .73, angle: .36, size: .118, kind: 'square' },
  { x: .75, y: .22, angle: .28, size: .066, kind: 'triangle' }
];

// Typography and geometry share the audio clock: seek is deterministic and pause
// freezes the camera as well as the particles. No additional timer or audio graph.
export function drawParticleStage(ctx, {w,h,time,elapsed,revealElapsed=elapsed,plan,index,preview,reduced,family,preferred=17,fontRevision=0,palette={},effects={},treatment=''}) {
  const {accent='#ef5968',white='#faf2ed',gold='#c59b57'}=palette;
  const t=reduced?0:time,seed=particleSeed;
  const rnd=(n,k=0)=>J.r(seed,n,k);
  ctx.save();
  for (const [i, mark] of landmarks.entries()) {
    const size = Math.min(w, h) * mark.size;
    ctx.save();
    ctx.translate(w * mark.x + Math.sin(t * .11 + i) * size * .3,
      h * mark.y + Math.cos(t * .13 + i) * size * .18);
    ctx.rotate(mark.angle + Math.sin(t * .15 + i) * .15);
    ctx.fillStyle = gold;
    ctx.globalAlpha = .17;
    if (mark.kind === 'cross') {
      const arm = size * .25;
      ctx.fillRect(-size, -arm, size * 2, arm * 2);
      ctx.fillRect(-arm, -size, arm * 2, size - arm);
      ctx.fillRect(-arm, arm, arm * 2, size - arm);
    } else if (mark.kind === 'triangle') {
      ctx.beginPath();
      ctx.moveTo(-size, -size * .66);
      ctx.lineTo(size, -size * .66);
      ctx.lineTo(0, size);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.fillRect(-size, -size, size * 2, size * 2);
    }
    ctx.restore();
  }
  for(let k=0;k<42;k++){
    const x=((rnd(k,1)+t*(.0015+rnd(k,2)*.003))%1)*w;
    const y=((rnd(k,3)-t*(.002+rnd(k,4)*.002))%1+1)%1*h;
    const r=(3+rnd(k,5)*12)*Math.min(w/800,1.4);
    ctx.save();ctx.translate(x,y);ctx.rotate(rnd(k,6)*6+t*.04);
    ctx.strokeStyle=k%3?white:gold;ctx.fillStyle=k%3?white:gold;
    const inTextBand = Math.abs(y / h - .46) < .16 && x > w * .15 && x < w * .85;
    ctx.globalAlpha = (k % 7 === 0 ? .48 : .12 + rnd(k, 7) * .18) * (inTextBand ? .55 : 1);
    ctx.lineWidth=1;
    const kind=k%6;
    if(kind===0){ctx.fillRect(-r*.28,-r,r*.56,r*2);ctx.fillRect(-r,-r*.28,r*2,r*.56);}
    else if(kind===1){ctx.beginPath();for(let p=0;p<8;p++){const a=p*Math.PI/4,v=p%2?r*.22:r;ctx.lineTo(Math.cos(a)*v,Math.sin(a)*v);}ctx.closePath();ctx.fill();}
    else if(kind===2){ctx.strokeRect(-r*2,-r*2,r*4,r*4);}
    else if(kind===3){for(let p=0;p<5;p++){const a=p*Math.PI*2/5;ctx.beginPath();ctx.arc(Math.cos(a)*r,Math.sin(a)*r,r*.72,0,Math.PI*2);ctx.stroke();}}
    else if(kind===4){ctx.rotate(Math.PI/4);ctx.fillRect(-r*.35,-r*.35,r*.7,r*.7);}
    else{ctx.beginPath();ctx.arc(0,0,r*1.8,0,Math.PI*2);ctx.stroke();ctx.globalAlpha*=.5;ctx.beginPath();ctx.moveTo(-r*4,0);ctx.lineTo(r*4,0);ctx.stroke();}
    ctx.restore();
  }
  // Fine viewfinder marks and roaming hairlines, rather than a progress bar.
  ctx.strokeStyle=white;ctx.lineWidth=1;ctx.globalAlpha=.22;
  for(const [x,y,sx,sy] of [[w*.055,h*.08,1,1],[w*.945,h*.08,-1,1],[w*.055,h*.89,1,-1],[w*.945,h*.89,-1,-1]]){
    ctx.beginPath();ctx.moveTo(x,y+sy*22);ctx.lineTo(x,y);ctx.lineTo(x+sx*22,y);ctx.stroke();
  }
  ctx.globalAlpha=.14;ctx.beginPath();ctx.moveTo(w*.08,h*(.28+Math.sin(t*.12)*.03));ctx.lineTo(w*.89,h*(.28+Math.sin(t*.12)*.03));ctx.stroke();
  if(preview){ctx.restore();return;}
  const cues=plan.cues,n=cues.length,mode=plan.atomic?0:index%3;
  const key=`${w}/${h}/${index}/${family}/${preferred}/${effects.game}/${fontRevision}`;
  let geometry=geometryCache.get(plan);
  if(!geometry||geometry.key!==key){
  const fontScale=Math.max(.65,Math.min(1.8,preferred/17));
  const size=Math.min(h*.22,w*.16)*fontScale;
    // Measure weighted glyph widths so Latin words and long credit lines also fit.
    const factors=cues.map((_,i)=>plan.atomic?1:mode===2?(i%3===0?1.65:.82):(i%4===0?1.25:1));
    const layout=effects.game?gameLayout(ctx,cues,{w,h,preferred,family,index}):layoutLyricGlyphs(ctx,cues,{maxWidth:w*.8,maxHeight:h*.5,preferredSize:size,family,factors,gap:.035});
  geometry={key,...layout};geometryCache.set(plan,geometry);
  }
  const {cells}=geometry;
  const widths=cells.map(cell=>cell.width||cell.s);
  const revealed=lyricRevealFills(plan,revealElapsed,widths,reduced);

  ctx.translate(w*.5,h*.46);
  const state=stageMotionState(effects);
  const spread = Math.min(state.spread, w * .94 / Math.max(1, geometry.width));
  if(effects.game&&!effects.isolate)paintGameFrame(ctx,{width:geometry.width,height:geometry.height,elapsed,reduced,accent});
  applyStageMotion(ctx,state);
  if(effects.game&&!effects.isolate)paintGameEcho(ctx,cues,cells,{elapsed,duration:plan.duration,family,accent,fg:white,reduced,width:geometry.width,height:geometry.height});
  // The oversize outlined echo is decorative and may extend beyond the viewport.
  if(!plan.atomic){
    ctx.save();ctx.rotate(-.12);ctx.translate(-w*.12,-h*.08);ctx.scale(2.7,2.7);ctx.globalAlpha=.035;ctx.strokeStyle=white;ctx.lineWidth=.7;
    for(let i=0;i<n;i++){const c=cells[i];ctx.save();ctx.translate(c.x,c.y);ctx.font=`850 ${c.s}px ${family}`;ctx.textAlign='center';ctx.textBaseline='middle';paintScannedGlyph(ctx,cues[i].text,widths[i],c.s,{base:white,accent:white,reveal:revealed[i],outline:true});ctx.restore();}
    ctx.restore();
  }
  ctx.textAlign='center';ctx.textBaseline='middle';
  for(let i=0;i<n;i++){
    const cue=cues[i],c=cells[i];
    ctx.save();ctx.translate(c.x*spread,c.y);ctx.rotate(c.angle||0);applyGlyphMotion(ctx,state,i,n,c.s);ctx.globalAlpha=state.alpha;ctx.font=`850 ${c.s}px ${family}`;
    paintScannedGlyph(ctx,cue.text,widths[i],c.s,{base:treatment==='duotone'&&i%4<2?accent:white,accent,reveal:revealed[i],treatment});ctx.restore();
  }
  ctx.restore();
  return {revealed:revealed.filter(value=>value>=1).length};
}
