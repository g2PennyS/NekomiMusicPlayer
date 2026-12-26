'use strict';

// Capture both windows before closing either. Detach the native owner relationship
// before destroying the chat owner, so Windows cannot destroy its pet implicitly.
function closePetWindows({ pet, chat, undock }) {
  if (pet && !pet.isDestroyed()) pet.hide();
  undock();
  if (chat && !chat.isDestroyed()) chat.close();
  if (pet && !pet.isDestroyed()) pet.close();
}

module.exports = { closePetWindows };
