export const SCENE_PALETTES = {
  geometry: { bg:'#111b28', primary:'#ff9b88', secondary:'#67d8d3', text:'#f8f5ef' },
  particles: { bg:'#171d22', primary:'#ef5968', secondary:'#c59b57', text:'#faf2ed' },
  silk: { bg:'#15152d', primary:'#c3a0f5', secondary:'#80d7e8', text:'#f2edff' },
  orbital: { bg:'#101c2b', primary:'#ddbf81', secondary:'#638998', text:'#f8f3e7' },
  paper: { bg:'#f4ecd9', primary:'#b76147', secondary:'#949a89', text:'#3b352d' }
};
export const PALETTE_PRESETS = {
  dusk: { bg:'#201b32', primary:'#e8a1b0', secondary:'#9984d8', text:'#faf1fa' },
  forest: { bg:'#102823', primary:'#a9d9b0', secondary:'#56bdb7', text:'#effbf4' },
  sand: { bg:'#f4e9d5', primary:'#9d4f35', secondary:'#7b8e78', text:'#372e25' }
};
export function scenePalette(id, saved) {
  const defaults=SCENE_PALETTES[id];
  if(!defaults)return null;
  return Object.fromEntries(Object.entries(defaults).map(([key,value])=>[key,/^#[0-9a-f]{6}$/i.test(saved?.[key])?saved[key]:value]));
}
export function applyScenePalette(panel,id,saved) {
  const custom=!!saved&&!!SCENE_PALETTES[id];
  panel.toggleAttribute('data-scene-custom',custom);
  for(const key of ['bg','primary','secondary','text']) {
    if(custom)panel.style.setProperty('--scene-'+key,scenePalette(id,saved)[key]);
    else panel.style.removeProperty('--scene-'+key);
  }
  const palette=custom?scenePalette(id,saved):null;
  if(palette)panel.style.setProperty('--scene-on-accent',contrastInk(palette.primary));
  else panel.style.removeProperty('--scene-on-accent');
}

export function contrastInk(hex) {
  const values=hex.slice(1).match(/../g).map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
  const luminance=values[0]*.2126+values[1]*.7152+values[2]*.0722;
  return (luminance+.05)/.05 >= 1.05/(luminance+.05)?'#000000':'#ffffff';
}
