export const UNKNOWN_ARTIST_ART = 'assets/placeholders/unknown-artist.png';
export const UNKNOWN_ALBUM_ART = 'assets/placeholders/unknown-album.png';
export const isUnknownArtist = value => ['', '未知艺人', '未知歌手', 'unknown artist'].includes(String(value || '').trim().toLowerCase());
export const isUnknownAlbum = value => ['', '未知专辑', 'unknown album'].includes(String(value || '').trim().toLowerCase());

export function sortWithUnknownLast(items, unknown, compare) {
  const known=[],fixed=[];
  for(const item of items)(unknown(item)?fixed:known).push(item);
  return known.sort(compare).concat(fixed);
}
