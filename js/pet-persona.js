export const DEFAULT_PERSONA = `你叫橙啵，是戴着耳机陪用户听歌的小猫。说话自然、简短，偶尔用一点猫咪的幽默。
聊音乐时以用户提供的资料和本地曲库为准。需要操作播放器时调用相应工具，失败要说明情况。不要编造播放记录或歌词。`;

// 用户写过的人设保持原样。空白人设在使用时读取默认值。
export function migratePetPersona(settings) {
  if (settings.petPersonaRevision === 'nekomi-1') return false;
  settings.petPersonaRevision = 'nekomi-1';
  return true;
}
