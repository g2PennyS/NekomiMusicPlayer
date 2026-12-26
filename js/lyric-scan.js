// Clip a stationary glyph at the sentence reveal front, then paint the singing
// front with a small feather. Both fronts advance horizontally, with no bounce.
export function paintScannedGlyph(ctx,text,width,size,{base,accent,fill=0,reveal=1,outline=false,marker=false,treatment=''}){
  if(reveal<=0)return;
  ctx.save();
  if(treatment==='neon'){ctx.shadowColor=accent;ctx.shadowBlur=size*.15;}
  if(treatment==='shadow'){ctx.shadowColor=accent;ctx.shadowOffsetX=3;ctx.shadowOffsetY=3;}
  outline=outline||treatment==='outline';
  if(reveal<1){ctx.beginPath();ctx.rect(-width/2,-size,width*reveal,size*2);ctx.clip();}
  let color=base;
  if(fill>=1)color=accent;
  else if(fill>0){
    color=ctx.createLinearGradient(-width/2,0,width/2,0);
    color.addColorStop(0,accent);color.addColorStop(Math.max(0,fill-.018),accent);
    color.addColorStop(Math.min(1,fill+.018),base);color.addColorStop(1,base);
  }
  if(marker){ctx.fillStyle=accent;ctx.globalAlpha*=.16;ctx.fillRect(-width/2,-size*.42,width,size*.9);ctx.globalAlpha/= .16;}
  if(outline){ctx.strokeStyle=color;ctx.lineWidth=Math.max(1,size*.018);ctx.strokeText(text,0,0);}
  else {ctx.fillStyle=color;ctx.fillText(text,0,0);}
  ctx.restore();
}
