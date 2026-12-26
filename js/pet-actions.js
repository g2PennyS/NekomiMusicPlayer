// Original Nekomi animations. Rebuild via tools/art/generate.cjs.
// WebP uses 37 frames at 80 ms, GIF fallback uses 73 at 40 ms.

export const PET_STAGE_W = 89;
export const PET_STAGE_H = 160;
export const PET_ACTIONS = {
  stand: {
    label: '说话',
    file: 'stand.webp',
    gifFile: 'stand.gif',
    loop: true,
    whilePlaying: true
  },
  drop: {
    label: '落地',
    file: 'drop.webp',
    gifFile: 'drop.gif',
    loop: false,
    ms: 2960
  }
};
export const PET_IMG = {
  'stand.webp': { '1x': 'assets/pet/1x/stand.webp', '2x': 'assets/pet/stand.webp' },
  'drop.webp': { '1x': 'assets/pet/1x/drop.webp', '2x': 'assets/pet/drop.webp' },
  'stand.gif': { '1x': 'assets/pet/1x/stand.gif', '2x': 'assets/pet/stand.gif' },
  'drop.gif': { '1x': 'assets/pet/1x/drop.gif', '2x': 'assets/pet/drop.gif' }
};
