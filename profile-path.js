'use strict';
const fs = require('node:fs');
const path = require('node:path');

const PRODUCT = 'NekomiMusicPlayer';
const LEGACY = ['an-player', 'AnPlayer'];

// Never merge or copy browser databases. Pick one existing profile before the
// instance lock and session are created. An explicit profile always wins.
function chooseProfile({ root, current, explicit = false, exists = fs.existsSync }) {
  const fresh = path.join(root, PRODUCT);
  if (explicit || path.relative(fresh, current) !== '') return current;
  const marker = dir => exists(path.join(dir, 'Local Storage', 'leveldb'));
  if (marker(fresh)) return current;
  return LEGACY.map(name => path.join(root, name)).find(marker) || current;
}

function configureProfile(app) {
  const current = app.getPath('userData');
  const selected = chooseProfile({
    root: app.getPath('appData'), current,
    explicit: app.commandLine.hasSwitch('user-data-dir') || app.commandLine.hasSwitch('userDataDir')
  });
  if (selected !== current) {
    const defaultSession = path.relative(current, app.getPath('sessionData')) === '';
    app.setPath('userData', selected);
    if (defaultSession) app.setPath('sessionData', selected);
  }
}

module.exports = { chooseProfile, configureProfile };
