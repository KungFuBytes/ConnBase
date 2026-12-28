// Keep the Windows release distinct from local development builds.
const base = require('./electron-builder.json');
module.exports = {
  ...base,
  appId: 'org.connbase.desktop',
  extraMetadata: { ...base.extraMetadata, name: 'connbase-desktop' },
};
