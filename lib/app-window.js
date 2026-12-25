/*
 * A window of its own for the packaged program, like a normal Windows program: no address bar, no
 * tabs, no console. Microsoft Edge (part of Windows 10 and 11) or another Chromium browser draws it
 * in "app" mode, with a profile folder of its own: nothing of the user's normal browser is touched,
 * and its add-ons can't read the router password.
 *
 * Is the window open? While it is, the browser holds a lock in the profile folder. That is more
 * reliable than the process we started: a second window is handed over to the first process, and
 * Edge starts itself again when it was started as administrator.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function findBrowser(env = process.env, platform = process.platform, exists = fs.existsSync) {
  if (platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.ProgramW6432, env.LOCALAPPDATA].filter(Boolean);
    for (const p of ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe']) {
      for (const r of roots) { const f = path.win32.join(r, p); if (exists(f)) return f; }
    }
    return null;
  }
  const names = ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser', 'brave-browser'];
  for (const n of names) for (const d of String(env.PATH || '').split(':').filter(Boolean)) { const f = path.join(d, n); if (exists(f)) return f; }
  return null;
}

// Where the browser keeps the window's profile. A cache, so not in the folder that Windows copies between computers.
const windowDir = (dataDir, env = process.env) => (process.platform === 'win32' && !env.XPLOBOX_DATA_DIR && env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'XploBox', 'window') : path.join(dataDir, 'window'));

function lockHeld(dir) {
  if (process.platform === 'win32') {
    // Held open by the browser: writing to it is refused. One left behind by a power cut can be opened.
    try { fs.closeSync(fs.openSync(path.join(dir, 'lockfile'), 'r+')); return false; } catch (e) { return e.code !== 'ENOENT'; }
  }
  try { process.kill(Number(fs.readlinkSync(path.join(dir, 'SingletonLock')).replace(/^.*-/, '')), 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const windowArgs = (dir, url, size) => [
  `--app=${url}`, `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check',
  '--disable-background-mode', // the browser must end with its last window
  '--disable-background-networking', '--disable-sync', // this window only shows XploBox
  ...(size ? [`--window-size=${size}`] : []),
];

// Opens the page in its own window: 'open', 'unsure' (started, but no lock seen), or false when there
// is no suitable browser or it did not start.
async function openWindow(dir, url, { browser = findBrowser(), size, waitMs = 15000 } = {}) {
  if (!browser) return false;
  let ended = null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Only the first time: later the browser remembers the size the user chose.
    const p = spawn(browser, windowArgs(dir, url, size || (fs.existsSync(path.join(dir, 'Local State')) ? '' : '1280,840')), { stdio: 'ignore', detached: true });
    p.on('error', () => { ended = 'error'; }); p.on('exit', (code) => { ended = code === 0 ? 'handed over' : 'error'; }); p.unref();
  } catch { return false; }
  for (const end = Date.now() + waitMs; Date.now() < end; await sleep(100)) {
    if (lockHeld(dir)) return 'open';
    if (ended) break;
  }
  if (ended === 'handed over') await sleep(1000);
  // Without a lock but also without an error: a company rule may put the profile somewhere else. The window is there.
  return lockHeld(dir) ? 'open' : ended !== 'error' && 'unsure';
}

// Calls back when the last window was closed; never when none was seen.
function watchWindow(dir, onClosed, { seen = false, everyMs = 500 } = {}) {
  const timer = setInterval(() => { const open = lockHeld(dir); if (open) seen = true; else if (seen) { seen = false; onClosed(); } }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { findBrowser, windowDir, windowArgs, lockHeld, openWindow, watchWindow };
