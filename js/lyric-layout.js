// Glyph geometry is calculated only when a line, font or viewport changes.
// Keep every cue index intact so wrapping cannot change singing timestamps.
const closing=/^[，。！？、；：,.!?;:）》】」』〕〉…)\]]/u;
const opening=/^[（《【「『〔〈(\[]$/u;
const latin=/^[\p{Script=Latin}\p{N}\p{M}'’-]+$/u;

export function layoutLyricGlyphs(ctx,cues,{maxWidth,maxHeight,preferredSize,family,weight=850,factors=null,gap=.015,maxRows=3}) {
  const width=Math.max(1,maxWidth),height=Math.max(1,maxHeight),preferred=Math.max(.5,preferredSize);
  ctx.font=`${weight} 1000px ${family}`;
  const measured=new Map();
  const units=cues.map((cue,i)=>{
    if(!measured.has(cue.text))measured.set(cue.text,ctx.measureText(cue.text).width/1000);
    return (measured.get(cue.text)*(factors?.[i]??1))+gap;
  });
  function wrap(size,limit=width){
    const result=[];let first=0;
    while(first<cues.length){
      let end=first,total=0;
      while(end<cues.length&&(total+units[end]*size<=limit||end===first)){total+=units[end]*size;end++;}
      if(end<cues.length&&end>first+1){
        if(latin.test(cues[end].text)&&latin.test(cues[end-1].text)){
          let word=end-1;while(word>first&&latin.test(cues[word-1].text))word--;
          if(word>first)end=word;
        }
        if(closing.test(cues[end]?.text||'')&&end>first+1){
          let safe=end-1;
          if(latin.test(cues[safe].text))while(safe>first&&latin.test(cues[safe-1].text))safe--;
          if(safe>first)end=safe;
          else if(latin.test(cues[end-1].text))end++;
          else end--;
        }
        if(opening.test(cues[end-1]?.text||'')&&end>first+1)end--;
      }
      result.push({first,end,width:units.slice(first,end).reduce((a,b)=>a+b,0)*size});first=end;
    }
    return result;
  }
  const lineHeight=Math.max(1.3,...(factors||[]).map(f=>f*1.12));
  const fits=(rows,size)=>rows.length<=maxRows&&rows.length*size*lineHeight<=height&&rows.every(r=>r.width<=width+.01);
  let size=preferred,rows=wrap(size);
  if(!fits(rows,size)){
    let lo=.01,hi=preferred;
    for(let i=0;i<18;i++){const mid=(lo+hi)/2;if(fits(wrap(mid),mid))lo=mid;else hi=mid;}
    size=lo;rows=wrap(size);
  }
  // Keep the chosen font size and row count, but use a balanced measure instead
  // of leaving one orphan glyph on the final line.
  if(rows.length>1){
    const count=rows.length;
    let lo=Math.min(width,units.reduce((a,b)=>a+b,0)*size/count),hi=width;
    for(let i=0;i<16;i++){
      const mid=(lo+hi)/2,trial=wrap(size,mid);
      if(trial.length>count||trial.some(row=>row.width>width+.01))lo=mid;else hi=mid;
    }
    const balanced=wrap(size,hi+.001);
    if(balanced.length===count&&fits(balanced,size))rows=balanced;
  }
  const cells=new Array(cues.length);
  rows.forEach((row,ri)=>{
    let x=-row.width/2;
    for(let i=row.first;i<row.end;i++){
      const advance=units[i]*size;
      cells[i]={x:x+advance/2,y:(ri-(rows.length-1)/2)*size*lineHeight,s:size*(factors?.[i]??1),width:advance,row:ri};
      x+=advance;
    }
  });
  return {cells,width:Math.max(0,...rows.map(r=>r.width)),height:rows.length*size*lineHeight,fontSize:size,rows:rows.length};
}
