/*
 * Start of the packaged program (XploBox.exe). Not used when running from source.
 *
 * Double-click: start on 127.0.0.1, open the browser. A second double-click finds the running
 * copy and only opens the browser. It never listens on the network unless started with --lan.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { asset, packaged, userDataDir } = require('./runtime.js');
const { writePrivate } = require('./safe-file.js');

const VERSION = require('../package.json').version;
const DEFAULT_PORT = 4444;

const HELP = `XploBox ${VERSION} - Easy MikroTik Manager

  XploBox                 start (this computer only) and open the browser
  XploBox --no-browser    start without opening the browser
  XploBox --port 5000     use this port from now on (default ${DEFAULT_PORT}, or the next free one)
  XploBox --lan           also allow phones and other computers on your network, this time only.
                          Anyone on that network can then read the router password while you log in.
  XploBox --stop          stop the running copy
  XploBox --licenses      show the licences of the software inside
  XploBox --version       show the version

Settings folder: ${userDataDir()}  (change it with XPLOBOX_DATA_DIR)
`;

function parseArgs(argv) {
  const o = { browser: true, lan: false, port: null, action: 'start' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-browser') o.browser = false;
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

// A question to the running copy; its answer, or null.
function ask({ port, id, https }, method, path) {
  return new Promise(resolve => {
    const req = (https ? require('https') : http).request({ host: '127.0.0.1', port, method, path, headers: { 'x-xplobox-instance': id }, timeout: 2000, rejectUnauthorized: false }, res => {
      let b = ''; res.setEncoding('utf8'); res.on('data', d => { if (b.length < 10000) b += d; });
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(b) : null); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); }); req.end();
  });
}
// Is the program on this port the copy that wrote running.json? (Not just any web server.)
const isOurs = async (r) => ((await ask(r, 'GET', '/api/health')) || {}).instance === true;

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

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

async function main(argv = process.argv.slice(2), attempt = 1) {
  const opt = parseArgs(argv);
  if (opt.action === 'help') return console.log(HELP);
  if (opt.action === 'version') return console.log(VERSION);
  if (opt.action === 'licenses') return console.log(packaged ? asset('licenses.txt').toString('utf8') : 'See node_modules.');

  const dir = process.env.XPLOBOX_DATA_DIR || userDataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const runFile = path.join(dir, 'running.json'), configFile = path.join(dir, 'config.json');
  const urlOf = (r) => `${r.https ? 'https' : 'http'}://localhost:${r.port}`;

  const again = () => { if (attempt >= 5) throw new Error(`Could not take over ${runFile}. Delete that file and try again.`); return main(argv, attempt + 1); };
  const before = readJson(runFile), running = await findRunning(runFile);
  if (opt.action === 'stop') {
    if (!running) return console.log('XploBox is not running.');
    // Asked politely it finishes a change it is making and saves its files. Checked above: it is our own copy.
    const gone = async (ms) => { for (const end = Date.now() + ms; Date.now() < end;) { await sleep(100); if (!alive(running.pid)) return true; } return false; };
    const asked = await ask(running, 'POST', '/api/stop');
    let up = !(asked && await gone(11000));
    if (up) { try { process.kill(running.pid); } catch { /* just ended */ } up = !(await gone(5000)); }
    if (up) throw new Error('XploBox did not stop. Close its window.');
    try { if ((readJson(runFile) || {}).id === running.id) fs.unlinkSync(runFile); } catch { /* it removed the file itself */ }
    return console.log('XploBox was stopped.');
  }
  if (running) {
    console.log(`XploBox is already running: ${urlOf(running)}`);
    if (opt.lan && !running.lan) console.log('It was started without --lan. Stop it first (XploBox --stop), then start it with --lan.');
    if (opt.port && opt.port !== running.port) console.log(`It uses port ${running.port}. Stop it first (XploBox --stop) to change the port.`);
    if (opt.browser) openBrowser(urlOf(running));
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

  app.announce(process.env.HOST, port);
  console.log(`\n  Settings folder:   ${dir}\n\n  To stop XploBox: close this window, or press Ctrl+C.`);
  if (opt.browser) openBrowser(urlOf(me));
  return undefined;
}

module.exports = { main, parseArgs, findRunning, isOurs };

if (packaged || require.main === module) {
  process.title = 'XploBox';
  main().catch(err => {
    console.error(`\nXploBox could not start: ${err.message}`);
    process.exitCode = 1;
    // Started by double-click: keep the window open long enough to read the message.
    if (process.platform === 'win32' && process.stdin.isTTY && process.argv.length <= 2) {
      console.error('Press Enter to close this window.');
      process.stdin.resume(); process.stdin.once('data', () => process.exit(1));
    } else process.exit(1);
  });
}
