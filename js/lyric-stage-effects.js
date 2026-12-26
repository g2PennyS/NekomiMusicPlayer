import {gameCamera} from './lyric-stage-game.js';
export const STAGE_STYLES=['inherit','plain','outline','neon','shadow','duotone'];
export const STAGE_MOTIONS=['none','fade','rise','zoom','spread','tilt','ripple','flip','random'];
const clamp=n=>Math.min(1,Math.max(0,n));
export function stageMotionState({elapsed,duration,appearanceMs=800,motion='none',game=false,isolate=false,index=0,reduced=false,w,h}) {
  if(reduced)return {alpha:1,x:0,y:0,scale:1,angle:0,spread:1,exit:0};
  if(game && !isolate){
    const camera=gameCamera({elapsed,duration,appearanceMs,index,w,h});
    const entrance=stageMotionState({elapsed,duration,appearanceMs,motion,index,w,h});
    return {...camera,selected:entrance.selected,progress:entrance.progress,spread:entrance.spread,
      alpha:camera.alpha*entrance.alpha,y:camera.y+entrance.y,scale:camera.scale*entrance.scale,
      angle:camera.angle+entrance.angle};
  }
  const modes=['fade','rise','zoom','spread','tilt','ripple','flip'];
  const selected=motion==='random'?modes[(Math.imul(index+31,2654435761)>>>0)%modes.length]:motion;
  const progress = appearanceMs <= 0 ? 1 : clamp(elapsed / (appearanceMs / 1000));
  const settle = progress * progress * (3 - 2 * progress);
  const remaining = 1 - settle;
  return {
    alpha: selected === 'fade' ? .1 + .9 * progress ** 1.5 : 1,
    x: 0,
    y: selected === 'rise' ? remaining * Math.min(148, (h ?? 600) * .24) : 0,
    scale: selected === 'zoom' ? .28 + .72 * settle : 1,
    angle: selected === 'tilt' && progress < 1 ? -.42 * remaining : 0,
    spread: selected === 'spread' ? 1 + .48 * remaining : 1,
    exit: 0, selected, progress
  };
}
export function applyGlyphMotion(ctx,state,index,count,size) {
  const progress = state.progress ?? 1;
  if (progress >= 1) return;
  if (state.selected === 'ripple') {
    const wave = Math.sin(index * .85 - progress * 9);
    ctx.translate(0, wave * (1 - progress) * size * .62);
  }
  if (state.selected === 'flip') {
    const delay = index / Math.max(1, count - 1) * .22;
    const unfold = clamp((progress - delay) / (1 - delay));
    ctx.scale(1, .12 + .88 * unfold ** 1.25);
  }
}
export function applyStageMotion(ctx,state) {
  ctx.translate(state.x,state.y);ctx.rotate(state.angle);ctx.scale(state.scale,state.scale);ctx.globalAlpha*=state.alpha;
}
export function paintGameFrame(ctx,{width,height,elapsed,reduced=false,accent}) {
  if(reduced)return;
  const p=clamp(elapsed/.4);if(p>=1)return;
  ctx.save();ctx.strokeStyle=accent;ctx.globalAlpha*=.35*(1-p);ctx.lineWidth=1;
  const k=1.08+p*.12;ctx.strokeRect(-width*k/2-16,-height*k/2-14,width*k+32,height*k+28);ctx.restore();
}
