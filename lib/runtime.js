/*
 * Where files are, for both ways XploBox runs:
 *
 *   from source   files next to server-enhanced.js; data in XPLOBOX_DATA_DIR or the app folder
 *   as one exe    files are embedded in the executable and read from memory with Node's
 *                 single-executable asset API (nothing is unpacked to disk); data in the
 *                 user's own settings folder
 */
'use strict';

const path = require('path');
const os = require('os');

let sea = null;
try { sea = require('node:sea'); } catch { /* Node before 20.12 */ }
const packaged = !!(sea && sea.isSea());

// Embedded file by name ("dist/app.js"). Only in the packaged exe.
const asset = (name) => Buffer.from(sea.getRawAsset(name));

// Per-user folder for settings: %APPDATA%\XploBox on Windows.
function userDataDir(env = process.env, platform = process.platform) {
  if (platform === 'win32') return path.win32.join(env.APPDATA || path.win32.join(os.homedir(), 'AppData', 'Roaming'), 'XploBox');
  if (platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'XploBox');
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'xplobox');
}

const hasAsset = (name) => packaged && sea.getAssetKeys().includes(name);

module.exports = { packaged, asset, hasAsset, userDataDir };
