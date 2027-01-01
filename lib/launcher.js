/*
 * Start of the packaged program (XploBox.exe). Not used when running from source.
 *
 * Double-click: start on 127.0.0.1 and open a window of its own (lib/app-window.js), or the normal
 * browser where that is not possible. Closing the window ends XploBox. A second double-click finds
 * the running copy and opens one more window. It never listens on the network unless started with
 * --lan.
 *
 * XploBox.exe is a window program, so Windows shows no console. What it prints is only seen when
 * another program reads it (XploBox --help | more); otherwise a small window shows it.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const { asset, packaged, userDataDir } = require('./runtime.js');
const { writePrivate } = require('./safe-file.js');
const { windowDir, openWindow, watchWindow, lockHeld } = require('./app-window.js');

const VERSION = require('../package.json').version;
const DEFAULT_PORT = 4444;

const HELP = `XploBox ${VERSION} - Easy MikroTik Manager

  XploBox                 start (this computer only) and open its window; closing it stops XploBox
  XploBox --browser       open it in your normal browser instead
  XploBox --no-browser    start in the background, without a window
  XploBox --port 5000     use this port from now on (default ${DEFAULT_PORT}, or the next free one)
  XploBox --lan           also allow phones and other computers on your network, this time only
                          (encrypted). To keep it on: Settings, Phones and other devices.
  XploBox --stop          stop the running copy
  XploBox --licenses      show the licences of the software inside
  XploBox --version       show the version

Settings folder: ${userDataDir()}  (change it with XPLOBOX_DATA_DIR)
`;

function parseArgs(argv) {
  const o = { browser: true, window: packaged && process.platform === 'win32', lan: false, port: null, action: 'start' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-browser') o.browser = false;
    else if (a === '--window') o.window = true;
    else if (a === '--browser') o.window = false;
    else if (a === '--lan') o.lan = true;
    else if (a === '--port' || a.startsWith('--port=')) {
      const v = a === '--port' ? argv[++i] : a.slice(7);
      if (!/^\d{1,5}$/.test(v || '') || +v < 1 || +v > 65535) throw new Error('--port needs a number from 1 to 65535');
      o.port = +v;
    } else if (a === '--stop') o.action = 'stop';
    else if (a === '--licenses') o.action = 'licenses';
    else if (a === '--version' || a === '-v') o.action = 'version';
    else if (a === '--help' || a === '-h' || a === '/?') o.action = 'help';
    else throw new Error(`Unknown option: ${a}`);
  }
  return o;
}

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// A question to the running copy: { status, body }, or null without an answer.
function ask({ port, id, https }, method, path) {
  return new Promise(resolve => {
    const req = (https ? require('https') : http).request({ host: '127.0.0.1', port, method, path, headers: { 'x-xplobox-instance': id }, timeout: 2000, rejectUnauthorized: false }, res => {
      let b = ''; res.setEncoding('utf8'); res.on('data', d => { if (b.length < 10000) b += d; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(b) || {} }); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); }); req.end();
  });
}
// Is the program on this port the copy that wrote running.json? (Not just any web server.)
const isOurs = async (r) => { const a = await ask(r, 'GET', '/api/health'); return !!a && a.status === 200 && a.body.instance === true; };

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Windows soon gives the number of an ended program to a new one. What has this number now?
function programName(pid) {
  const [cmd, args] = process.platform === 'win32' ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe'), ['/FI', `PID eq ${Number(pid)}`, '/FO', 'CSV', '/NH']]
    : ['ps', ['-p', String(Number(pid)), '-o', 'comm=,args=']];
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000, windowsHide: true });
  return String(r.stdout || '').trim().toLowerCase(); // '': not known
}

// The running copy, or null. Waits for one that is still starting (two quick double-clicks).
async function findRunning(file) {
  for (let i = 0; i < 40; i++) {
    const r = readJson(file);
    if (!r) { if (!fs.existsSync(file)) return null; await sleep(100); continue; } // being written
    if (r.port) return (await isOurs(r)) ? r : null;
    if (!alive(r.pid)) return null;
    await sleep(250);
  }
  return null;
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const p = spawn(cmd, args, { stdio: 'ignore', detached: true });
    p.on('error', () => console.log(`Open this address in your browser: ${url}`)); p.unref();
  } catch { console.log(`Open this address in your browser: ${url}`); }
}

// Windows gives a window program no place to print, unless another program reads its output.
// (Not isFIFO(): Node always answers "no" to that on Windows.)
function unheard() {
  if (process.platform !== 'win32' || process.stdout.isTTY) return false;
  try { return fs.fstatSync(1).isCharacterDevice(); } catch { return true; }
}
// Shows a text in a small window of its own, for want of a console.
async function message(title, text) {
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-')), 'message.html'), url = pathToFileURL(f).href;
  fs.writeFileSync(f, `<!doctype html><meta charset="utf-8"><title>XploBox</title><style>body{margin:0;padding:26px 30px;background:#0b1220;color:#e6edf7;font:15px/1.6 "Segoe UI",system-ui,sans-serif}h1{margin:0 0 12px;font-size:19px}pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.55 Consolas,monospace}</style><h1>${esc(title)}</h1><pre>${esc(text)}</pre>`);
  if (!(await openWindow(windowDir(process.env.XPLOBOX_DATA_DIR || userDataDir()), url, { size: '760,520' }))) openBrowser(url);
}
const say = (title, text) => (unheard() ? message(title, text) : console.log(text));

// First start of the program on a computer where XploBox was installed from source before: its
// settings come along. Not whether the network may open it: that stays a choice.
const ADOPTED = ['known-routers.json', 'notif-config.json', 'ai-config.json', 'ai-secret.key', 'routers', 'history', 'snapshots'];
function adopt(dir, from = path.join(os.homedir(), '.xplobox')) {
  if (!fs.existsSync(from) || ADOPTED.some(f => fs.existsSync(path.join(dir, f)))) return [];
  const taken = [];
  for (const f of ADOPTED) {
    try { if (fs.existsSync(path.join(from, f))) { fs.cpSync(path.join(from, f), path.join(dir, f), { recursive: true }); taken.push(f); } }
    catch { /* the program works without it */ }
  }
  return taken;
}

async function main(argv = process.argv.slice(2), attempt = 1) {
  const opt = parseArgs(argv);
  if (opt.action === 'help') return say('XploBox', HELP);
  if (opt.action === 'version') return say('XploBox', VERSION);
  if (opt.action === 'licenses') return say('Licences', packaged ? asset('licenses.txt').toString('utf8') : 'See node_modules.');

  const dir = process.env.XPLOBOX_DATA_DIR || userDataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (packaged && !process.env.XPLOBOX_DATA_DIR && opt.action === 'start' && attempt === 1 && adopt(dir).length) console.log('The settings of XploBox from source were taken over.');
  const runFile = path.join(dir, 'running.json'), configFile = path.join(dir, 'config.json');
  const urlOf = (r) => `${r.https ? 'https' : 'http'}://localhost:${r.port}`;

  const winDir = windowDir(dir);
  const show = async (url) => { const how = opt.window && await openWindow(winDir, url); if (!how) openBrowser(url); return how; };

  const again = () => { if (attempt >= 5) throw new Error(`Could not take over ${runFile}. Delete that file and try again.`); return main(argv, attempt + 1); };
  const before = readJson(runFile), running = await findRunning(runFile);
  if (opt.action === 'stop') {
    if (!running) return console.log('XploBox is not running.');
    // Asked politely it finishes a change it is making and saves its files. Checked above: it is our own copy.
    const gone = async (ms) => { for (const end = Date.now() + ms; Date.now() < end;) { await sleep(100); if (!alive(running.pid)) return true; } return false; };
    const asked = await ask(running, 'POST', '/api/stop');
    let up = !(asked && asked.status === 200 && await gone(11000));
    if (up) {
      const name = programName(running.pid);
      if (await isOurs(running) || name.includes('xplobox') || (packaged && name.includes(path.basename(process.execPath).toLowerCase()))) {
        try { process.kill(running.pid); } catch { /* just ended */ } up = !(await gone(5000));
      } else up = !name && alive(running.pid); // the number belongs to another program now
    }
    if (up) throw new Error('XploBox did not stop. Close its window.');
    try { if ((readJson(runFile) || {}).id === running.id) fs.unlinkSync(runFile); } catch { /* it removed the file itself */ }
    return console.log('XploBox was stopped.');
  }
  if (running) {
    if (opt.browser) {
      const a = await ask(running, 'POST', '/api/window');
      if (!a || a.status === 503) { // it is just stopping: wait, then start a new one
        for (const end = Date.now() + 12000; Date.now() < end && alive(running.pid);) await sleep(100);
        return again();
      }
      // The first window needs some seconds. Somebody who clicks again meanwhile wants one, not two.
      if (a.status === 200 && a.body.opening) return console.log('XploBox is just opening.');
    }
    console.log(`XploBox is already running: ${urlOf(running)}`);
    if (opt.lan && !running.lan) console.log('It was started without --lan. Stop it first (XploBox --stop), then start it with --lan.');
    if (opt.port && opt.port !== running.port) console.log(`It uses port ${running.port}. Stop it first (XploBox --stop) to change the port.`);
    if (opt.browser) await show(urlOf(running));
    return undefined;
  }

  // Claim the folder. Only one copy can create the file.
  const id = crypto.randomBytes(16).toString('hex'), idIn = (r) => (r || {}).id;
  if (idIn(readJson(runFile)) !== idIn(before)) return again(); // another copy started meanwhile
  try { fs.unlinkSync(runFile); } catch { /* none left behind by a crash */ }
  try { fs.writeFileSync(runFile, JSON.stringify({ pid: process.pid, id }), { flag: 'wx', mode: 0o600 }); }
  catch (e) { if (e.code === 'EEXIST') return again(); throw e; }
  await sleep(150);
  if (idIn(readJson(runFile)) !== id) return again();
  const release = () => { try { if ((readJson(runFile) || {}).id === id) fs.unlinkSync(runFile); } catch { /* nothing to clean */ } };
  process.on('exit', release);

  const config = readJson(configFile) || {};
  const saved = Number.isInteger(config.port) && config.port > 0 && config.port < 65536 ? config.port : null;
  const wanted = opt.port || saved || DEFAULT_PORT;
  // A HOST variable set for some other program must not open XploBox to the network.
  process.env.HOST = opt.lan ? '0.0.0.0' : '127.0.0.1';
  process.env.XPLOBOX_DATA_DIR = dir;
  const app = require('../server-enhanced.js');
  app.install(); // orderly stop, error log
  app.setInstanceId(id);

  // The wanted port, then the next free one, then whatever the system offers.
  let server;
  for (const port of [...Array.from({ length: 20 }, (_, i) => wanted + i).filter(p => p < 65536), 0]) {
    try { server = await app.start(port, process.env.HOST, { quiet: true }); break; }
    catch (e) { if (!['EADDRINUSE', 'EACCES'].includes(e.code)) throw e; if (port === wanted) console.log(`Port ${port} is used by another program. Trying the next one.`); }
  }
  const port = server.address().port, me = { pid: process.pid, id, port, lan: opt.lan, https: app.usingTls };
  fs.writeFileSync(runFile, JSON.stringify(me), { mode: 0o600 });
  if (opt.port) writePrivate(configFile, JSON.stringify({ ...config, port: opt.port }, null, 2));

  // Closing the window ends the program, like any other: unless it was started for the background,
  // a page is still open somewhere (phone, normal browser), or a router must be watched.
  let expected = 0, waiting = false, opening = opt.browser;
  app.setProgram({ expectWindow: () => { if (!opening) expected = Date.now() + 15000; return opening; } });
  const closed = async () => {
    if (waiting) return;
    waiting = true;
    while (Date.now() < expected || app.neededBy()) await sleep(500);
    waiting = false;
    if (!lockHeld(winDir)) app.stop(0);
  };

  app.announce(process.env.HOST, port);
  console.log(`\n  Settings folder:   ${dir}\n\n  To stop XploBox: ${opt.window && opt.browser ? 'close its window' : 'press Ctrl+C, or XploBox --stop'}.`);
  if (opt.browser) { const how = await show(urlOf(me)); if (how) watchWindow(winDir, closed, { seen: how === 'open' }); setTimeout(() => { opening = false; }, 3000).unref(); }
  return undefined;
}

module.exports = { main, parseArgs, findRunning, isOurs, adopt };

if (packaged || require.main === module) {
  process.title = 'XploBox';
  main().catch(async err => {
    console.error(`\nXploBox could not start: ${err.message}`);
    // Not for --stop: Setup is waiting for it.
    if (unheard() && !process.argv.includes('--stop')) { try { await message('XploBox could not start', err.message); } catch { /* nothing else to tell it with */ } }
    process.exit(1);
  });
}
