// Portable, bounded thumbnails rather than sending full-resolution artwork across windows.
export async function portableMiniCover(url){
  if(!url)return '';
  async function draw(source){
    const image=new Image();image.src=source;await image.decode();
    const scale=Math.min(1,640/Math.max(image.naturalWidth,image.naturalHeight));
    const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(image.naturalWidth*scale));canvas.height=Math.max(1,Math.round(image.naturalHeight*scale));
    canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
    return canvas.toDataURL('image/png');
  }
  // Embedded blob/data artwork is allowed by img-src but not connect-src.
  // Decode as an image first, without weakening the page's network policy.
  try{return await draw(url);}catch{}
  let local='';
  try{
    const response=await fetch(url);if(!response.ok)return '';
    local=URL.createObjectURL(await response.blob());return await draw(local);
  }catch{return '';}finally{if(local)URL.revokeObjectURL(local);}
}
