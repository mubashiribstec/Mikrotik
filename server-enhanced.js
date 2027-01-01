const express = require('express');
const ssh2 = require('ssh2');
const path = require('path');
const fs = require('fs');
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { rateLimit } = require('express-rate-limit');
const QRCode = require('qrcode');
const { StringDecoder } = require('string_decoder');
const rosCommands = require('./lib/ros-commands.js');
const rosSafety = require('./lib/ros-safety.js');
const { createAuditLog } = require('./lib/audit-log.js');
const { createChangeLog } = require('./lib/change-log.js');

const APP_VERSION = require('./package.json').version;

// ========== NOTIFICATION CONFIG ==========

// XPLOBOX_DATA_DIR keeps settings outside the app folder (Docker volume, service installs).
// Router passwords are never stored; this file only holds notification settings.
const { packaged, asset, hasAsset, userDataDir } = require('./lib/runtime.js');
const DATA_DIR = process.env.XPLOBOX_DATA_DIR || (packaged ? userDataDir() : __dirname);
const NOTIF_CONFIG_PATH = path.join(DATA_DIR, 'notif-config.json');
const { registerAssistant } = require('./lib/ai-assistant.js');
const { createInternetLines } = require('./lib/internet-lines.js');
const { createVpnBackup } = require('./lib/vpn-backup.js');
const { createWifi } = require('./lib/wifi.js');
const { createQueues } = require('./lib/queues.js');
const { createPppoe } = require('./lib/pppoe.js');
const { createHotspot, TAG: HOTSPOT_TAG } = require('./lib/hotspot.js');
const { covers, overlaps, officePolicies, officeNets, natProblems } = require('./lib/ipsec.js');
const { rosNumber, pingTotals, pingCmd, connectionRegex, hostOf } = require('./lib/ros-text.js');
const { openConsole, localLinks } = require('./lib/mac-telnet.js');
const { createAccessRepair } = require('./lib/access-repair.js');
const { createSafeUndo, minutesWanted, minutesOf } = require('./lib/safe-undo.js');
const { createOpposites } = require('./lib/opposites.js');
const { createImpact, cutsOff, stopsInternet } = require('./lib/impact.js');
const help = require('./lib/help');
const { createFind } = require('./lib/find.js');
const { createAppUpdate } = require('./lib/app-update.js');
const { createInternetCheck } = require('./lib/internet-check.js');
const { createBedtime } = require('./lib/bedtime.js');
const { createSpeedTest } = require('./lib/speed-test.js');
const { writePrivate, readJson } = require('./lib/safe-file.js');
const { createRouterStore } = require('./lib/router-store.js');
const { createMonitor } = require('./lib/monitor.js');
const { createSettingsHistory, compare: compareSettings } = require('./lib/settings-history.js');
const { createLive } = require('./lib/live.js');
const { createNetworkAccess } = require('./lib/network-access.js');
const { createRights } = require('./lib/rights.js');
const { createUsers } = require('./lib/users.js');
const { createLogins, deviceName } = require('./lib/logins.js');
const { createLifecycle } = require('./lib/lifecycle.js');
const { problemReport } = require('./lib/problem-report.js');
const auditLog = createAuditLog(DATA_DIR); // terminal and AI assistant actions, secrets removed
const changeLog = createChangeLog(DATA_DIR, { rosError: (o) => rosError(o), rosErrorLine: (o) => rosErrorLine(o), rosEscape: (v) => rosEscape(v) }); // the commands behind every button
const lifecycle = createLifecycle({ dataDir: DATA_DIR, appDir: __dirname, version: APP_VERSION });
let notifConfigCache = null;

function loadNotifConfig() {
  if (notifConfigCache) return notifConfigCache;
  notifConfigCache = { type: 'none', telegram: { token: '', chatId: '' }, webhook: { url: '' }, thresholds: { cpu: 90, memory: 95 }, events: {}, ...readJson(NOTIF_CONFIG_PATH) };
  return notifConfigCache;
}

// Throws when the file can't be written: the caller reports it instead of claiming success.
function saveNotifConfig(cfg) {
  writePrivate(NOTIF_CONFIG_PATH, JSON.stringify(cfg, null, 2)); // holds a bot token
  notifConfigCache = cfg;
}

// ========== ROUTER IDENTITY PINS (trust on first use) ==========
// The first time XploBox connects to a router it shows the router's SSH host-key (or
// API-SSL certificate) fingerprint and asks the user to trust it. The pin is stored here;
// later logins with a different key are refused until the user re-accepts the new one.
// Keys are "<kind>:<host>:<port>"; values hold only public fingerprints.
const KNOWN_HOSTS_PATH = path.join(DATA_DIR, 'known-routers.json');
let knownHostsCache = null;
function loadKnownHosts() {
  return (knownHostsCache ||= readJson(KNOWN_HOSTS_PATH) || {});
}
const pinKey = (kind, host, port) => `${kind}:${String(host).trim().toLowerCase()}:${port}`;
function getPin(kind, host, port) { const p = loadKnownHosts()[pinKey(kind, host, port)]; return p && p.fingerprint || null; }
function savePin(kind, host, port, fingerprint) {
  const all = loadKnownHosts();
  all[pinKey(kind, host, port)] = { fingerprint, trustedAt: new Date().toISOString() };
  writePrivate(KNOWN_HOSTS_PATH, JSON.stringify(all, null, 2));
}
// OpenSSH-style fingerprint: "SHA256:" + unpadded base64 of the SHA-256 of the key blob.
const sshFingerprint = (keyBlob) => 'SHA256:' + crypto.createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '');

class HostKeyError extends Error {
  constructor(info) { super(info.status === 'changed' ? 'Router identity changed' : 'Router identity not yet trusted'); this.hostKey = info; }
}

// Decide whether a presented fingerprint is acceptable for this connection config.
// config.acceptFingerprint is the fingerprint the user just confirmed in the UI (login only).
function checkRouterIdentity(kind, config, port, fingerprint) {
  const pinned = getPin(kind, config.host, port);
  if (pinned && pinned === fingerprint) return null;
  if (pinned) {
    if (config.acceptFingerprint === fingerprint && config.replacePin === true) return null;
    return { kind, status: 'changed', fingerprint, previous: pinned };
  }
  if (config.acceptFingerprint === fingerprint) return null;
  return { kind, status: 'unknown', fingerprint };
}

// SSH algorithm sets. Modern = ssh2's defaults (curve25519/ECDH/DH-group14+-sha256,
// AES-GCM/CTR/ChaCha20, ed25519/ECDSA/RSA, SHA-2 and SHA-1 MACs). The legacy switch adds
// what very old RouterOS 6 builds may still need. Off unless the user turns it on.
const SSH_LEGACY_ALGORITHMS = {
  kex: { append: ['diffie-hellman-group14-sha1', 'diffie-hellman-group-exchange-sha1', 'diffie-hellman-group1-sha1'] },
  cipher: { append: ['aes128-cbc', 'aes192-cbc', 'aes256-cbc', '3des-cbc'] },
  serverHostKey: { append: ['ssh-dss'] },
  hmac: { append: ['hmac-md5'] },
};

// ---------- Outgoing notifications (item 15) ----------
// Webhook targets are checked twice: when saved (syntax, scheme, no credentials) and on
// every send (the resolved address, so a DNS name can't later point at this machine).
// Blocked: loopback, "this host", link-local (cloud metadata 169.254.169.254), multicast,
// broadcast. Private LAN addresses are allowed (Home Assistant, ntfy, Gotify on the LAN).
function blockedTargetAddress(addr) {
  const a = String(addr || '').toLowerCase().replace(/^::ffff:/, '');
  if (net.isIPv4(a)) {
    const o = a.split('.').map(Number);
    if (o[0] === 127 || o[0] === 0) return 'this computer';
    if (o[0] === 169 && o[1] === 254) return 'a link-local address';
    if (o[0] >= 224) return 'a multicast/broadcast address';
    return null;
  }
  if (net.isIPv6(a)) {
    if (a === '::1' || a === '::') return 'this computer';
    if (/^fe[89ab]/.test(a)) return 'a link-local address';
    if (/^ff/.test(a)) return 'a multicast address';
    return null;
  }
  return 'an unknown address';
}

function validateWebhookUrl(raw) {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  if (str.length > 500) throw badInput('Webhook URL is too long');
  let u;
  try { u = new URL(str); } catch { throw badInput('Webhook URL is not a valid URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw badInput('Webhook URL must start with https:// (or http:// for a device on your network)');
  if (u.username || u.password) throw badInput('Put credentials in the URL path or a token, not user:password@');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/(^|\.)localhost\.?$/i.test(host)) throw badInput('Webhook URL can\'t point at this computer');
  if (net.isIP(host)) { const why = blockedTargetAddress(host); if (why) throw badInput(`Webhook URL can't point at ${why}`); }
  return u.toString();
}

const TELEGRAM_TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const TELEGRAM_CHAT_RE = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

function httpPost(url, body) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error('invalid URL')); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 10000,
      // Check the address the name resolves to right before connecting (DNS rebinding).
      lookup: (hostname, opts, cb) => require('dns').lookup(hostname, opts, (err, address, family) => {
        if (err) return cb(err);
        const list = Array.isArray(address) ? address : [{ address, family }];
        const bad = list.map(x => blockedTargetAddress(x.address)).find(Boolean);
        if (bad) return cb(new Error(`refusing to send to ${bad}`));
        cb(null, address, family);
      }),
    }, res => {
      res.resume();
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300)
        ? resolve(res.statusCode)
        : reject(new Error(`the server answered HTTP ${res.statusCode}`)));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('no answer within 10 s')); });
    req.write(body); req.end();
  });
}

// Never puts the bot token or webhook URL into an error message (they're secrets).
async function sendNotification(msg) {
  const cfg = loadNotifConfig();
  if (cfg.type === 'telegram' && cfg.telegram.token && cfg.telegram.chatId) {
    try {
      await httpPost(`https://api.telegram.org/bot${cfg.telegram.token}/sendMessage`,
        JSON.stringify({ chat_id: cfg.telegram.chatId, text: `XploBox alert\n${msg}` }));
    } catch (e) { throw new Error(`Telegram: ${String(e.message).replace(cfg.telegram.token, '***')}`); }
  } else if (cfg.type === 'webhook' && cfg.webhook.url) {
    try { await httpPost(validateWebhookUrl(cfg.webhook.url), JSON.stringify({ text: msg, source: 'xplobox', ts: Date.now() })); }
    catch (e) { throw new Error(`Webhook: ${String(e.message).split(cfg.webhook.url).join('<webhook>')}`); }
  }
}

// Escape a value for embedding inside a RouterOS double-quoted string.
// Prevents breaking out of "..." via quotes or backslash.
// Also escapes $ (variable substitution), ? (console help) and control characters, so a
// value can never end the string, start a new command or pull in a variable.
function rosEscape(val) {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/\?/g, '\\?')
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// Validate a value is safe for an unquoted RouterOS token (alphanumeric + safe symbols).
// Use for interface names, usernames, profile names, etc.
function rosToken(val, maxLen = 64) {
  const s = String(val || '');
  if (!/^[a-zA-Z0-9._@\-]{1,64}$/.test(s) || s.length > maxLen) return null;
  return s;
}

const ipv4Re = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

// Normalise a MAC address to AA:BB:CC:DD:EE:FF, or null if it isn't one.
function normMac(val) {
  const s = String(val || '').trim().replace(/-/g, ':').toUpperCase();
  return /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(s) ? s : null;
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', false);
// An address is written in one way only. Otherwise /API/users or /api/users/ reaches a route past the checks that look at the address.
app.set('case sensitive routing', true); app.set('strict routing', true);

// Security headers. XploBox is same-origin only: no CORS headers are sent,
// so other websites open in the user's browser cannot call this API.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  next();
});

// DNS-rebinding and cross-site protection (item 11).
// A malicious website can point its own domain at 127.0.0.1 (or this computer's LAN IP)
// and make the browser talk to XploBox; the browser then sends that domain as Host.
// So only these Host names are served: IP addresses, localhost, this computer's name
// (and name.local), plus anything in XPLOBOX_ALLOWED_HOSTS (comma-separated, e.g. a DNS
// name you gave this computer). Requests that carry an Origin must come from the same
// host they are sent to.
const EXTRA_ALLOWED_HOSTS = String(process.env.XPLOBOX_ALLOWED_HOSTS || '')
  .split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
function hostnameOf(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) { const end = h.indexOf(']'); return end > 0 ? h.slice(1, end) : ''; }
  const parts = h.split(':');
  return parts.length > 2 ? h : parts[0]; // bare IPv6 without brackets: leave whole
}
function isAllowedHostHeader(hostHeader) {
  const name = hostnameOf(hostHeader);
  if (!name) return false;
  if (net.isIP(name)) return true;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  const me = require('os').hostname().toLowerCase();
  if (me && (name === me || name === `${me}.local` || name.split('.')[0] === me && name.endsWith('.local'))) return true;
  return EXTRA_ALLOWED_HOSTS.includes(name);
}
function isSameOrigin(originHeader, hostHeader) {
  try { return new URL(originHeader).host.toLowerCase() === String(hostHeader || '').toLowerCase(); }
  catch { return false; }
}
app.use((req, res, next) => {
  if (!isAllowedHostHeader(req.headers.host)) {
    return res.status(421).json({ error: `XploBox does not answer to the host name "${hostnameOf(req.headers.host) || '(none)'}". Open it by IP address or localhost, or add the name to XPLOBOX_ALLOWED_HOSTS.` });
  }
  const origin = req.headers.origin;
  if (origin && origin !== 'null' && !isSameOrigin(origin, req.headers.host)) {
    return res.status(403).json({ error: 'Cross-site request refused' });
  }
  if (origin === 'null' && req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(403).json({ error: 'Cross-site request refused' });
  }
  if (req.headers['sec-fetch-site'] === 'cross-site' && req.path.startsWith('/api/')) {
    return res.status(403).json({ error: 'Cross-site request refused' });
  }
  next();
});

app.use((req, res, next) => network.redirect(req, res, next));
app.use(lifecycle.middleware);
app.use(express.json({ limit: '2mb' }));
// Express 5 leaves req.body undefined when there is no body; handlers destructure it.
app.use((req, res, next) => { if (req.body === undefined || req.body === null) req.body = {}; next(); });

// Unguessable identifiers for sessions and background jobs.
function newSecureId() {
  return crypto.randomBytes(24).toString('base64url');
}

// Rate limiting for login (prevent brute force)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  message: { error: 'Too many login attempts. Please wait 15 minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
  // Only real failed attempts against a router (401) count. Rejected input (400), the
  // "do you trust this router's key?" question (409) and per-router locks (429) never
  // reach the router with a password, so they are not failures.
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.statusCode !== 401,
  skip: (req) => req.method !== 'POST',
});

// Rate limiting for all API calls — 600/min allows 5-sec polling on all screens.
// XPLOBOX_API_RATE_LIMIT raises it (the test suite fires thousands of requests).
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  limit: Math.max(60, parseInt(process.env.XPLOBOX_API_RATE_LIMIT, 10) || 600),
  message: { error: 'Too many requests, please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ========== SESSION & CONNECTION POOL ==========
const sessions = new Map();
const connections = new Map();

// A connection can be dead without anybody being told: the router restarted, a cable was pulled,
// or this computer got another address (after Quick Setup). Reading again after reconnecting is
// harmless; a change is never sent twice.
const linkLost = (message) => Object.assign(new Error(message), { linkLost: true });
const READS_ONLY = /^\/[a-z0-9 /-]+? print\b(?!.*\bfollow)/;
const stillMyAddress = (ip) => !ip || /^127\./.test(ip) || Object.values(require('os').networkInterfaces()).some(list => list.some(a => a.address === ip));

class RouterConnection {
  constructor(config) {
    this.config = config;
    this.conn = null;
    this.isConnected = false;
    this.lastActivity = Date.now();
    this._connectPromise = null; // mutex: prevents parallel connect races
  }

  async connect() {
    // If a connect is already in progress, wait for it instead of spawning another
    if (this._connectPromise) return this._connectPromise;

    this.noMenu = new Map(); this.noProplist = null; // after a restart the router can have new packages or another version
    this._connectPromise = new Promise((resolve, reject) => {
      const client = new ssh2.Client();
      let settled = false;

      const settle = (fn, arg) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this._connectPromise = null;
          fn(arg);
        }
      };

      const timer = setTimeout(() => {
        client.end();
        settle(reject, new Error('Connection timeout (30s)'));
      }, 30000);

      client.on('ready', () => {
        this.conn = client;
        client.setMaxListeners(0); // every running command listens for the end of the connection
        // Small packets go out at once: without this every command waits about 40 ms.
        client.setNoDelay(true);
        // The address the router sees XploBox connecting from (Access Control keeps it allowed).
        this.localAddress = normalizeIp(client._sock && client._sock.localAddress);
        this.isConnected = true;
        this.lastActivity = Date.now();
        settle(resolve);
      });

      client.on('error', (err) => {
        if (this.conn === client || !settled) { this.isConnected = false; this._connectPromise = null; }
        if (this.hostKeyProblem) return settle(reject, new HostKeyError(this.hostKeyProblem));
        settle(reject, new Error(`SSH Connection failed: ${err.message}`));
      });

      client.on('close', () => { // of an older connection: the new one is not affected
        if (this.conn === client || !settled) { this.isConnected = false; this._connectPromise = null; }
        // A router that is still starting closes the connection without an error.
        settle(reject, this.hostKeyProblem ? new HostKeyError(this.hostKeyProblem) : new Error('SSH Connection failed: the router closed the connection. It may still be starting; try again in a minute.'));
      });

      client.connect({
        host: this.config.host,
        port: this.config.port,
        username: this.config.username,
        password: this.config.password,
        readyTimeout: 30000,
        keepaliveInterval: 15000, // prevent RouterOS idle timeout
        keepaliveCountMax: 3,
        ...(this.config.legacyAlgorithms ? { algorithms: SSH_LEGACY_ALGORITHMS } : {}),
        // Host-key pinning: refuse unknown or changed keys unless the user accepted them.
        hostVerifier: (key) => {
          const fp = sshFingerprint(key);
          this.hostFingerprint = fp;
          this.hostKeyProblem = checkRouterIdentity('ssh', this.config, this.config.port, fp);
          if (this.hostKeyProblem) {
            // Key type (e.g. ssh-ed25519) so the user compares like with like in `ssh -v` output.
            try { const n = key.readUInt32BE(0); this.hostKeyProblem.keyType = key.subarray(4, 4 + n).toString('ascii').slice(0, 40); } catch {}
          }
          return !this.hostKeyProblem;
        },
      });
    });

    return this._connectPromise;
  }

  async execute(command) { return legacyAwareExecute(this, command); }

  drop() { const c = this.conn; this.conn = null; this.isConnected = false; if (c) { try { c.destroy(); } catch { /* already gone */ } } }
  async ready() {
    if (this.ended) throw linkLost('This login has ended');
    if (this.isConnected && !stillMyAddress(this.localAddress)) this.drop();
    if (!this.isConnected) await this.connect();
  }

  async _executeRaw(command, opts = {}) {
    await this.ready();
    try { return await this._run(command, opts); }
    catch (e) {
      if (!e.linkLost || this.ended || !READS_ONLY.test(command)) throw e;
      await this.ready();
      return this._run(command, opts);
    }
  }

  _run(command, { answer } = {}) {
    return new Promise((resolve, reject) => {
      const parts = [], errors = []; // joined as bytes: a letter can be split between two packets
      const client = this.conn;
      let stream = null, settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true; clearTimeout(timeout); client.removeListener('close', lost);
        fn(value);
      };
      // The connection can end while a command runs (logout, router restart): don't wait for the timeout.
      const lost = () => setImmediate(() => finish(reject, linkLost('The connection to the router was closed')));
      client.on('close', lost);
      // Never put the command in the message: it can hold a password.
      const timeout = setTimeout(() => {
        const silent = !parts.length && READS_ONLY.test(command);
        finish(reject, new Error('The router did not answer within 25 s'));
        if (silent && this.conn === client) this.drop(); // most likely a dead connection: the next command makes a new one
        else if (stream) stream.destroy();
      }, 25000);

      try {
        client.exec(command, (err, opened) => {
          if (err) {
            // SSH channel error — mark disconnected so next call reconnects
            if (this.conn === client) this.isConnected = false;
            const gone = /no response from server|not connected/i.test(err.message);
            if (!gone) setTimeout(() => client.end(), 30000).unref(); // other commands may still be running on it
            return finish(reject, gone ? linkLost('The connection to the router was closed') : err);
          }
          stream = opened;
          if (settled) { stream.destroy(); return; }
          // A command that asks "[y/N]" (backup load) gets its answer on stdin.
          if (answer) { try { stream.write(answer); } catch {} }

          stream.on('close', () => {
            this.lastActivity = Date.now();
            // RouterOS ends its lines with \r\n. Everything that reads the text expects \n.
            finish(resolve, (Buffer.concat(parts).toString() + Buffer.concat(errors).toString()).replace(/\r+\n/g, '\n'));
          });
          stream.on('data', (data) => { parts.push(data); });
          stream.stderr.on('data', (data) => { errors.push(data); });
        });
      } catch (e) { if (this.conn === client) this.isConnected = false; finish(reject, linkLost(`The connection to the router was closed (${e.message})`)); } // "Not connected"
    });
  }

  // Run a command and pass its output on as it arrives (terminal). Resolves to { stop } once
  // the router has accepted it; onClose fires exactly once when it has ended.
  async startStream(command, { answer, onData, onClose }) {
    await this.ready();
    return new Promise((resolve, reject) => {
      this.conn.exec(command, (err, stream) => {
        if (err) { this.isConnected = false; return reject(new Error('The router did not accept the command')); }
        if (answer) { try { stream.write(answer); } catch {} }
        const out = new StringDecoder('utf8'), errOut = new StringDecoder('utf8');
        stream.on('data', d => { this.lastActivity = Date.now(); onData(out.write(d)); });
        stream.stderr.on('data', d => onData(errOut.write(d)));
        stream.on('close', () => onClose());
        stream.on('error', () => {});
        // Ctrl+C first; closing the channel ends the command on the router as well.
        resolve({ stop: () => { try { stream.signal('INT'); } catch {} try { stream.close(); } catch {} } });
      });
    });
  }

  // Run a command that asks for confirmation on the console (e.g. /system backup load).
  async executeConfirmed(command) { return changeLog.watch(command, () => this._executeRaw(command, { answer: 'y\n' })); }

  // Read a file from the router over SFTP (part of RouterOS's SSH service).
  async readFile(remotePath, maxBytes = 64 * 1024 * 1024) {
    await this.ready();
    return new Promise((resolve, reject) => {
      this.conn.sftp((err, sftp) => {
        if (err) return reject(new Error('The router refused the file transfer (SFTP over SSH)'));
        const done = (e, v) => { try { sftp.end(); } catch {} e ? reject(e) : resolve(v); };
        sftp.stat(remotePath, (e1, st) => {
          if (e1) return done(new Error('The file is not on the router'));
          if (st.size > maxBytes) return done(new Error('The file is too large to download here'));
          sftp.readFile(remotePath, (e2, buf) => done(e2 ? new Error('Reading the file from the router failed') : null, buf));
        });
      });
    });
  }

  async close() {
    this.ended = true; // logged out: nothing connects again by itself
    this.isConnected = false;
    this._connectPromise = null;
    if (this.conn) {
      try { this.conn.end(); } catch {}
      this.conn = null;
    }
  }
}

// ========== ROUTEROS API CLIENT (port 8728 — alternative to SSH) ==========

// Protocol encoding
function _apiEncLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x4000) return Buffer.from([(n >> 8) | 0x80, n & 0xFF]);
  if (n < 0x200000) return Buffer.from([(n >> 16) | 0xC0, (n >> 8) & 0xFF, n & 0xFF]);
  return Buffer.from([(n >> 24) | 0xE0, (n >> 16) & 0xFF, (n >> 8) & 0xFF, n & 0xFF]);
}
function _apiDecLen(buf, pos) {
  const b = buf[pos];
  if ((b & 0x80) === 0x00) return { len: b, skip: 1 };
  if ((b & 0xC0) === 0x80) return { len: ((b & 0x3F) << 8) | buf[pos + 1], skip: 2 };
  if ((b & 0xE0) === 0xC0) return { len: ((b & 0x1F) << 16) | (buf[pos + 1] << 8) | buf[pos + 2], skip: 3 };
  return { len: ((b & 0x0F) << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3], skip: 4 };
}
function _apiEncWord(w) { const wb = Buffer.from(w, 'utf-8'); return Buffer.concat([_apiEncLen(wb.length), wb]); }
function _apiEncSentence(words) { return Buffer.concat([...words.map(_apiEncWord), Buffer.from([0])]); }

// Parse raw TCP stream into complete RouterOS API sentences
function _apiParseBuf(buf) {
  const sentences = [];
  let pos = 0;
  outer: while (pos < buf.length) {
    const start = pos;
    const words = [];
    while (true) {
      if (pos >= buf.length) { pos = start; break outer; }
      const { len, skip } = _apiDecLen(buf, pos);
      pos += skip;
      if (len === 0) { sentences.push(words); break; }
      if (pos + len > buf.length) { pos = start; break outer; }
      words.push(buf.slice(pos, pos + len).toString('utf-8'));
      pos += len;
    }
  }
  return { sentences, remaining: buf.slice(pos) };
}

// Undo rosEscape inside a quoted RouterOS string: \" \\ \$ \? \n \r \t.
const _ROS_UNESC = { n: '\n', r: '\r', t: '\t' };
function _readQuoted(s, i) { // s[i] === '"'; returns [value, indexAfterClosingQuote]
  let j = i + 1, str = '';
  while (j < s.length && s[j] !== '"') {
    if (s[j] === '\\' && j + 1 < s.length) { str += _ROS_UNESC[s[j + 1]] ?? s[j + 1]; j += 2; } else str += s[j++];
  }
  return [str, j + 1];
}

// Tokenize a RouterOS CLI command (handles quoted strings and [find ...] blocks)
function _cliTokenize(cmd) {
  const tokens = []; let i = 0; const s = cmd.trim();
  while (i < s.length) {
    while (i < s.length && s[i] === ' ') i++;
    if (i >= s.length) break;
    if (s[i] === '"') {
      const [str, next] = _readQuoted(s, i);
      tokens.push(str); i = next;
    } else if (s[i] === '[') {
      let depth = 0, j = i;
      while (j < s.length) { if (s[j] === '[') depth++; else if (s[j] === ']') { if (--depth === 0) { j++; break; } } j++; }
      tokens.push(s.slice(i, j)); i = j;
    } else {
      // key=value or key="value with spaces and \"escapes\"" → key=<unescaped value>
      let tok = '';
      while (i < s.length && s[i] !== ' ') {
        if (s[i] === '"') { const [str, next] = _readQuoted(s, i); tok += str; i = next; }
        else tok += s[i++];
      }
      tokens.push(tok);
    }
  }
  return tokens;
}

const _API_ACTIONS = new Set(['print', 'add', 'remove', 'set', 'enable', 'disable', 'flush', 'reset', 'run', 'export', 'move', 'cancel', 'monitor', 'unset', 'getall', 'make-static']);

// Settings written without a value on the command line. Without `fib` a RouterOS 7 routing
// table exists but is never used.
const _API_FLAGS = new Set(['fib', 'blackhole']);

// Conditions on yes/no properties: the command line says yes/no, the API says true/false.
const _apiBool = (k, v) => ['dynamic', 'disabled', 'running', 'active'].includes(k) ? String(v === 'yes' || v === 'true') : v;

function _cliToApi(cmd) {
  const tokens = _cliTokenize(cmd.trim());
  if (!tokens.length) return null;
  const pathTokens = []; let action = ''; let i = 0;
  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (_API_ACTIONS.has(t.toLowerCase()) && !t.startsWith('/')) { action = t.toLowerCase(); i++; break; }
    if (!t.startsWith('[') && !t.includes('=')) pathTokens.push(t);
    else break;
  }
  const rest = tokens.slice(i);
  const cleanParts = pathTokens.join(' ').replace(/^\/+/, '').split(/[\/ ]+/).filter(Boolean);
  if (action) cleanParts.push(action);
  const apiPath = '/' + cleanParts.join('/');
  const findToken = rest.find(t => /^\[find/i.test(t));
  if (findToken) {
    const inner = findToken.replace(/^\[find\s*/i, '').replace(/\]$/, '');
    const findQ = {}; const findRe = {};
    _cliTokenize(inner.replace(/^where\s+/i, '')).forEach(t => {
      const m = /^([a-z0-9.-]+)(~|=)(.*)$/i.exec(t);
      if (!m) return;
      if (m[2] === '~') findRe[m[1]] = m[3]; else findQ[m[1]] = m[3];
    });
    const afterFind = rest.filter(t => t !== findToken && t.includes('='));
    return { path: apiPath, params: [], findQuery: findQ, findRegex: findRe, setAfterFind: afterFind };
  }
  const params = [];
  for (const t of rest) {
    if (/^\d+$/.test(t)) params.push(`=numbers=${t}`);
    else if (/^\*[0-9A-Fa-f]+$/.test(t)) params.push(`=.id=${t}`);
    else if (t.includes('=')) { const eq = t.indexOf('='); params.push(`=${t.slice(0, eq)}=${t.slice(eq + 1)}`); }
    else if (t === 'detail') params.push('=detail=');
    else if (_API_FLAGS.has(t)) params.push(`=${t}=`);
  }
  return { path: apiPath, params, findQuery: null, setAfterFind: [] };
}

// Convert API rows → tabular text compatible with parseRouterOSOutput
function _apiRowsToTabular(rows) {
  if (!rows.length) return '';
  const allKV = rows.map(row => {
    const kv = {};
    for (const w of row) {
      if (!w.startsWith('=')) continue;
      const eq = w.indexOf('=', 1); if (eq === -1) continue;
      kv[w.slice(1, eq).toLowerCase().replace(/-/g, '_')] = w.slice(eq + 1);
    }
    return kv;
  });
  const keyList = []; const seen = new Set();
  for (const kv of allKV) for (const k of Object.keys(kv)) { if (!seen.has(k)) { seen.add(k); keyList.push(k); } }
  const widths = keyList.map(k => Math.min(Math.max(k.length, ...allKV.map(kv => (kv[k] || '').length)) + 2, 32));
  // Header: " #   " (5-char prefix) + padded column names
  let header = ' #   '; const colPos = {}; let pos = 5;
  for (let j = 0; j < keyList.length; j++) {
    colPos[keyList[j]] = pos;
    header += keyList[j].toUpperCase().replace(/_/g, '-').padEnd(widths[j]);
    pos += widths[j];
  }
  const lines = [header];
  for (let i = 0; i < allKV.length; i++) {
    const kv = allKV[i];
    const R = (kv.running === 'true' || kv.running === 'yes') ? 'R' : ' ';
    const X = (kv.disabled === 'true' || kv.disabled === 'yes') ? 'X' : ' ';
    let line = ` ${i} ${R}${X}`; // 5 chars for single-digit rows
    for (let j = 0; j < keyList.length; j++) {
      while (line.length < colPos[keyList[j]]) line += ' ';
      line += (kv[keyList[j]] || '').padEnd(widths[j]);
    }
    lines.push(line);
  }
  return lines.join('\n');
}

// Ping rows → the text the command line prints (each reply, then the totals).
function _apiPingToText(rows) {
  const get = (row, k) => (row.find(w => w.startsWith(`=${k}=`)) || '').slice(k.length + 2);
  const lines = rows.map(r => `    ${get(r, 'seq')} ${get(r, 'host')} ${get(r, 'size')} ${get(r, 'ttl')} ${get(r, 'time') || get(r, 'status') || 'timeout'}`);
  const last = rows[rows.length - 1];
  if (last) lines.push('    ' + ['sent', 'received', 'packet-loss', 'min-rtt', 'avg-rtt', 'max-rtt'].filter(k => get(last, k) !== '').map(k => `${k}=${get(last, k)}${k === 'packet-loss' ? '%' : ''}`).join(' '));
  return lines.join('\n');
}

// Convert single API row → key:value text compatible with parseRouterOSKeyValue
function _apiRowToKeyValue(row) {
  return row.filter(w => w.startsWith('=')).map(w => {
    const eq = w.indexOf('=', 1); if (eq === -1) return '';
    return `                   ${w.slice(1, eq)}: ${w.slice(eq + 1)}`;
  }).join('\n');
}

// RouterOS API low-level client
class RouterOSAPIClient {
  constructor(config) {
    this.config = config;
    this.host = config.host; this.port = config.apiPort || 8728;
    this.username = config.username; this.password = config.password;
    this.socket = null; this.buf = Buffer.alloc(0);
    this.pending = new Map(); this.tagSeq = 1;
  }

  async connect() {
    return new Promise((resolve, reject) => {
      // API-SSL (8729): TLS, with the router's certificate pinned like an SSH host key.
      // RouterOS uses self-signed certificates, so CA validation is replaced by the pin.
      const sock = this.config.apiSsl
        ? require('tls').connect({ host: this.host, port: this.port, rejectUnauthorized: false, servername: net.isIP(this.host) ? undefined : this.host })
        : net.createConnection(this.port, this.host);
      let settled = false;
      const done = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
      const timer = setTimeout(() => { sock.destroy(); done(reject, new Error('API connection timeout (30s)')); }, 30000);
      sock.on(this.config.apiSsl ? 'secureConnect' : 'connect', async () => {
        clearTimeout(timer);
        this.localAddress = normalizeIp(sock.localAddress);
        if (this.config.apiSsl) {
          const cert = sock.getPeerCertificate();
          if (!cert || !cert.fingerprint256) { sock.destroy(); return done(reject, new Error('API-SSL: the router sent no certificate')); }
          const fp = 'SHA256:' + cert.fingerprint256;
          this.fingerprint = fp;
          const problem = checkRouterIdentity('api-ssl', this.config, this.port, fp);
          if (problem) { sock.destroy(); return done(reject, new HostKeyError(problem)); }
        }
        this.socket = sock; sock.setKeepAlive(true, 15000);
        try { await this._login(); done(resolve); }
        catch (e) { sock.destroy(); done(reject, e); }
      });
      sock.on('data', (data) => {
        this.buf = Buffer.concat([this.buf, data]);
        const { sentences, remaining } = _apiParseBuf(this.buf);
        this.buf = remaining;
        for (const s of sentences) this._handle(s);
      });
      sock.on('error', (e) => done(reject, new Error(`RouterOS API: ${e.message}`)));
      sock.on('close', () => {
        for (const req of this.pending.values()) { clearTimeout(req.timer); req.reject(linkLost('The connection to the router was closed')); }
        this.pending.clear();
        done(reject, new Error('RouterOS API: the router closed the connection'));
        if (this.onClose) this.onClose();
      });
    });
  }

  async _login() {
    // Try new-style plaintext login (RouterOS 6.43+ / all RouterOS 7)
    try { await this._send(['/login', `=name=${this.username}`, `=password=${this.password}`]); return; } catch {}
    // Old-style MD5 challenge-response login
    const rows = await this._send(['/login']);
    const challWord = rows.flat().find(w => w.startsWith('=ret='));
    if (!challWord) throw new Error('API login: no challenge received');
    const hash = crypto.createHash('md5')
      .update(Buffer.concat([Buffer.from([0]), Buffer.from(this.password, 'utf-8'), Buffer.from(challWord.slice(5), 'hex')]))
      .digest('hex');
    await this._send(['/login', `=name=${this.username}`, `=response=00${hash}`]);
  }

  _handle(words) {
    const type = words[0];
    const tagWord = words.find(w => w.startsWith('.tag=')); if (!tagWord) return;
    const req = this.pending.get(tagWord.slice(5)); if (!req) return;
    const data = words.slice(1).filter(w => !w.startsWith('.tag='));
    if (type === '!re') { req.rows.push(data); }
    else if (type === '!done') { clearTimeout(req.timer); if (data.length) req.rows.push(data); /* =ret= of an old-style login or count */ req.resolve(req.rows); this.pending.delete(tagWord.slice(5)); }
    else if (type === '!trap' || type === '!fatal') {
      clearTimeout(req.timer);
      const msg = (data.find(w => w.startsWith('=message=')) || '=message=unknown error').slice(9);
      const e = new Error(msg); e.fromRouter = type === '!trap'; // the router answered: it doesn't know or allow this
      req.reject(e); this.pending.delete(tagWord.slice(5));
    }
  }

  async _send(words) {
    if (!this.socket || this.socket.destroyed) throw linkLost('The connection to the router was closed');
    const tag = String(this.tagSeq++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const silent = !this.pending.get(tag)?.rows.length && words[0].endsWith('/print');
        this.pending.delete(tag); reject(new Error('The router did not answer within 25 s'));
        if (silent && this.socket) this.socket.destroy(); // most likely a dead connection: the next command makes a new one
      }, 25000);
      this.pending.set(tag, { rows: [], resolve, reject, timer });
      this.socket.write(_apiEncSentence([...words, `.tag=${tag}`]));
    });
  }

  async sendCommand(words) { return this._send(words); }
  close() { if (this.socket) { try { this.socket.destroy(); } catch {} this.socket = null; } }
}

// RouterAPI Connection — same interface as RouterConnection, uses port 8728
class RouterAPIConnection {
  constructor(config) {
    this.config = config; this.client = null;
    this.isConnected = false; this.lastActivity = Date.now();
    this._connectPromise = null;
  }

  async connect() {
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = (async () => {
      const client = this.client = new RouterOSAPIClient(this.config);
      client.onClose = () => { if (this.client === client) this.isConnected = false; };
      try { await this.client.connect(); }
      catch (e) { this._connectPromise = null; this.hostFingerprint = this.client.fingerprint; throw e; }
      this.hostFingerprint = this.client.fingerprint;
      this.localAddress = this.client.localAddress;
      this.isConnected = true; this._connectPromise = null;
    })();
    return this._connectPromise;
  }

  drop() { const c = this.client; this.client = null; this.isConnected = false; if (c) c.close(); }
  async ready() {
    if (this.ended) throw linkLost('This login has ended');
    // A broken socket is known at once, but reported ("close") a moment later.
    if (this.isConnected && (this.client.socket?.destroyed || !stillMyAddress(this.localAddress))) this.drop();
    if (!this.isConnected) await this.connect();
  }
  async send(words) {
    await this.ready();
    try { return await this.client.sendCommand(words); }
    catch (e) {
      if (!e.linkLost || this.ended || !words[0].endsWith('/print')) throw e;
      await this.ready();
      return this.client.sendCommand(words);
    }
  }

  async execute(cmd) { return legacyAwareExecute(this, cmd); }
  async executeConfirmed(cmd) { return changeLog.watch(cmd, () => this._executeRaw(cmd)); }
  async readFile() { throw badInput('Downloading a file needs an SSH connection. Log in with SSH to download backups.'); }

  async _executeRaw(cmd) {
    await this.ready();
    this.lastActivity = Date.now();
    try {
      const put = /^:put \[(:len \[)?(\/[a-z0-9 /-]+?) (find|get)\b\s*([\s\S]*?)\](\])?$/.exec(cmd.trim());
      if (put && !!put[1] === !!put[5]) return await this._put(put);
      const echo = /^:put "([^"\\]*)"$/.exec(cmd.trim()); // "are you still there?"
      if (echo) { await this.send(['/system/identity/print']); return echo[1]; }
      const counted = /^(\/[a-z0-9 /-]+?) print count-only$/.exec(cmd.trim());
      if (counted) {
        const rows = await this.send(['/' + counted[1].slice(1).split(/[/ ]+/).join('/') + '/print', '=count-only=']);
        return (rows.flat().find(w => w.startsWith('=ret=')) || '=ret=0').slice(5);
      }
      const spec = _cliToApi(cmd.trim());
      if (!spec) return '';

      // Two-step: [find ...] → get .id → execute. The API has no regex query, so
      // key~"regex" conditions are applied here on the printed rows.
      const reKeys = Object.keys(spec.findRegex || {});
      if (spec.findQuery && (Object.keys(spec.findQuery).length > 0 || reKeys.length > 0)) {
        const printPath = spec.path.replace(/\/(set|remove|enable|disable|unset|make-static|run)$/, '/print');
        const qWords = [printPath, `=.proplist=${['.id', ...reKeys].join(',')}`];
        for (const [k, v] of Object.entries(spec.findQuery)) qWords.push(`?=${k}=${_apiBool(k, v)}`);
        let found = await this.send(qWords);
        for (const k of reKeys) {
          const re = new RegExp(spec.findRegex[k]);
          found = found.filter(row => { const w = row.find(x => x.startsWith(`=${k}=`)); return w ? re.test(w.slice(k.length + 2)) : false; });
        }
        if (!found.length) return '';
        for (const row of found) {
          const idW = row.find(w => w.startsWith('=.id=')); if (!idW) continue;
          await this.send([spec.path, `=.id=${idW.slice(5)}`, ...spec.setAfterFind.map(p => `=${p}`)]);
        }
        return '';
      }

      // Handle numbers=N (find by index, then execute by .id)
      const numParam = spec.params.find(p => p.startsWith('=numbers='));
      if (numParam && !spec.path.endsWith('/print')) {
        const idx = parseInt(numParam.slice(9));
        const printPath = spec.path.replace(/\/(set|remove|enable|disable|unset|make-static|run)$/, '/print');
        const found = await this.send([printPath, '=.proplist=.id']);
        if (idx >= found.length) return '';
        const idW = found[idx].find(w => w.startsWith('=.id=')); if (!idW) return '';
        const otherParams = spec.params.filter(p => !p.startsWith('=numbers='));
        await this.send([spec.path, `=.id=${idW.slice(5)}`, ...otherParams]);
        return '';
      }

      // Direct command
      const rows = await this.send([spec.path, ...spec.params]);
      if (/\/ping$/.test(spec.path)) return _apiPingToText(rows);
      if (/\/traceroute$/.test(spec.path)) {
        // Every refresh sends the whole table again, numbered by .section; the last one counts.
        const sectionOf = (row) => (row.find(w => w.startsWith('=.section=')) || '').slice(10);
        const last = rows.filter(row => sectionOf(row) === sectionOf(rows[rows.length - 1]));
        const get = (row, k) => (row.find(w => w.startsWith(`=${k}=`)) || '').slice(k.length + 2);
        return last.map((row, i) => ` ${i + 1} ${get(row, 'address') || '*'} ${get(row, 'loss')}% ${get(row, 'sent')} ${get(row, 'last')}${/^[\d.]+$/.test(get(row, 'last')) ? 'ms' : ''}`).join('\n');
      }
      if (!spec.path.endsWith('/print') && !spec.path.endsWith('/monitor')) return '';
      if (!rows.length) return '';
      // Single row → key-value format; multiple rows → tabular
      return rows.length === 1 ? _apiRowToKeyValue(rows[0]) : _apiRowsToTabular(rows);
    } catch (err) {
      return `failure: ${err.message}`;
    }
  }

  // The API has no scripting, so `:put [<menu> find …]`, `:put [:len [<menu> find …]]` and
  // `:put [<menu> get *1 prop]` are answered from a print.
  async _put([, len, menu, what, rest]) {
    const path = '/' + menu.replace(/^\/+/, '').split(/[/ ]+/).filter(Boolean).join('/') + '/print';
    if (what === 'get') {
      const [id, prop] = _cliTokenize(rest);
      const rows = await this.send([path, `?.id=${id}`]);
      if (!rows.length) return 'no such item';
      const w = rows[0].find(x => x.startsWith(`=${prop}=`));
      return w ? w.slice(prop.length + 2) : '';
    }
    const { findQuery, findRegex } = _cliToApi(`${menu} print [find ${rest}]`);
    const words = [path, ...Object.entries(findQuery).map(([k, v]) => `?${k}=${_apiBool(k, v)}`)];
    const rows = (await this.send(words)).filter(row => Object.entries(findRegex).every(([k, re]) => {
      const w = row.find(x => x.startsWith(`=${k}=`)); return w ? new RegExp(re).test(w.slice(k.length + 2)) : false;
    }));
    return len ? String(rows.length) : rows.map(row => (row.find(w => w.startsWith('=.id=')) || '').slice(5)).filter(Boolean).join(';');
  }

  async close() {
    this.ended = true;
    this.isConnected = false; this._connectPromise = null;
    if (this.client) { try { this.client.close(); } catch {} this.client = null; }
  }
}

// ========== CONNECTION BY MAC ADDRESS (lib/mac-telnet.js) ==========

// Same interface as RouterConnection, so every screen works. Commands share one console and run
// one after the other. What is typed and shown is not encrypted on the local network.
class RouterMacConnection {
  constructor(config) {
    this.config = config; this.console = null; this.live = new Set();
    this.isConnected = false; this.lastActivity = Date.now();
    this._connectPromise = null; this._reads = new Map();
  }
  async connect() {
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = this._open().then((con) => {
      this.console = con; this.isConnected = true; this.passwordAsked = con.passwordAsked;
      this.link = con.link; // the network card used: name, address, netmask, mac (kept up to date)
      con.onClose = () => { if (this.console === con) { this.isConnected = false; this.console = null; } };
    }).finally(() => { this._connectPromise = null; });
    return this._connectPromise;
  }
  async _open(prepare) {
    const { host, username, password, legacyAlgorithms } = this.config;
    if (typeof password !== 'string') throw new Error('Invalid or expired session');
    return openConsole({ mac: host, username, password, allowOldLogin: legacyAlgorithms }, prepare);
  }
  get localAddress() { return this.link ? this.link.address : null; }
  async execute(cmd) { return legacyAwareExecute(this, cmd); }
  async _executeRaw(cmd, { answer } = {}) {
    // Several screens asking the same question at once share one answer from the router.
    const read = !answer && /^\/[a-z0-9 /-]+ print(\s|$)/.test(cmd);
    const waiting = read && this._reads.get(cmd);
    if (waiting) return waiting;
    const run = (async () => {
      if (!this.isConnected) await this.connect();
      const out = await this.console.exec(cmd, { answer });
      this.lastActivity = Date.now();
      return out;
    })();
    if (read) { this._reads.set(cmd, run); run.catch(() => {}).finally(() => this._reads.delete(cmd)); }
    return run;
  }
  async executeConfirmed(cmd) { return changeLog.watch(cmd, () => this._executeRaw(cmd, { answer: 'y' })); }
  async startStream(cmd, { answer, onData, onClose }) {
    // On its own connection: a long ping would keep every other screen waiting.
    const con = await this._open((c) => { this.live.add(c); c.onClose = () => this.live.delete(c); });
    const run = con.exec(cmd, { answer, onData, timeoutMs: 0 });
    run.catch(() => {}).then(() => { con.close(); onClose(); });
    return { stop: () => run.stop() };
  }
  async readFile() { throw badInput('Downloading a file needs an SSH connection. You are connected by MAC address.'); }
  async close() { this.isConnected = false; const c = this.console; this.console = null; for (const x of [c, ...this.live]) if (x) x.close(); }
}
const isMac = (conn) => conn instanceof RouterMacConnection;

// ========== HELPERS ==========

// Sessions end after SESSION_IDLE_MS without a request, and SESSION_MAX_MS after login no
// matter what (a dashboard left open polls forever, so idle alone never ends it).
const SESSION_IDLE_MS = Math.max(5, parseInt(process.env.XPLOBOX_SESSION_IDLE_MIN, 10) || 120) * 60 * 1000;
const SESSION_MAX_MS = Math.max(1, parseFloat(process.env.XPLOBOX_SESSION_MAX_HOURS) || 12) * 3600 * 1000;
let monitor = null, live = null, network = null; // set further down, once everything they need exists
function sessionExpired(s, now = Date.now()) { return now - s.createdAt > SESSION_MAX_MS || now - s.lastActivity > SESSION_IDLE_MS; }

// Ends a session everywhere: router connection closed, router password wiped from memory,
// live-update sockets closed, per-session data dropped.
function endSession(sessionId, reason = 'Logged out') {
  if (monitor) monitor.detach(sessionId); // before the password is forgotten below
  const conn = connections.get(sessionId);
  if (conn) {
    try { conn.close(); } catch {}
    if (conn.config) { conn.config.password = null; conn.config.acceptFingerprint = undefined; }
  }
  sessions.delete(sessionId);
  connections.delete(sessionId);
  trafficHistory.delete(sessionId);
  statsHistory.delete(sessionId);
  if (live) live.end(sessionId, reason);
}

function getConnection(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) throw new Error('Invalid or expired session');
  if (sessionExpired(session)) { endSession(sessionId, 'Session expired'); throw new Error('Invalid or expired session'); }
  return connections.get(sessionId);
}

// One sweeper for all sessions (expired ones are also ended on their next request).
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (sessionExpired(s, now)) endSession(id, 'Session expired');
}, 60 * 1000).unref();

// ---------- Compatibility with routers configured before the rename ----------
// The product was renamed NetForge → XploBox (Dec 2026). Rules, address lists, scripts
// and schedulers that the old version created on a router are tagged "netforge-…".
// So that existing installs keep working (status shows them, unblock removes them):
//   • print output reports legacy tags under the new name;
//   • set/remove/enable/disable on [find …"xplobox-…"] also applies to the legacy tag.
// New items are always created with the xplobox- tag.
const ROS_TAG = 'xplobox-';
const ROS_LEGACY_TAG = 'netforge-'; // old product tag, kept only for migration

function legacyRenameText(text) {
  if (typeof text !== 'string' || !text.includes(ROS_LEGACY_TAG)) return text;
  // Tabular prints are parsed by column position: the new tag is one character
  // shorter, so pad after the renamed value to keep later columns aligned.
  if (/^\s*#\s/m.test(text)) {
    return text.split('\n').map(line => /^\s*\d/.test(line)
      ? line.replace(new RegExp(ROS_LEGACY_TAG + '(\\S*)', 'g'), (m, rest) => ROS_TAG + rest + ' '.repeat(ROS_LEGACY_TAG.length - ROS_TAG.length))
      : line.split(ROS_LEGACY_TAG).join(ROS_TAG)).join('\n');
  }
  return text.split(ROS_LEGACY_TAG).join(ROS_TAG);
}

function legacyRenameRow(row) {
  for (const k of Object.keys(row)) row[k] = legacyRenameText(row[k]);
  return row;
}

async function legacyAwareExecute(conn, cmd) {
  const out = await changeLog.watch(cmd, () => conn._executeRaw(cmd));
  const c = String(cmd);
  if (/\sprint(\s|$)/.test(c)) return legacyRenameText(out);
  // Only when the command's OWN action is set/remove/... on a [find] — not when such text
  // merely appears inside a quoted value (e.g. a netwatch script), which would re-run an add.
  if (c.includes(ROS_TAG) && /^\s*\/[^"=[\]]*?\s(set|remove|enable|disable|unset)\s+\[find\b/.test(c)) {
    const legacyCmd = c.replace(/\[find[^\]]*\]/, m => m.split(ROS_TAG).join(ROS_LEGACY_TAG));
    if (legacyCmd !== c) { try { await conn._executeRaw(legacyCmd); } catch {} }
  }
  return out;
}

// ---------- Structured printing (robust alternative to column parsing) ----------
// Flag letters RouterOS prints before the properties of a row.
const TERSE_FLAG_MAP = { X: 'disabled', R: 'running', D: 'dynamic', I: 'invalid', A: 'active', S: 'slave', H: 'hw_offload', B: 'blocked' };

const TERSE_SCRIPT_END = {
  on_event: / owner=\S* policy=| policy=\S+ run-count=| run-count=/, up_script: / (?:down-script|test-script|status|since)=/, down_script: / (?:up-script|test-script|status|since)=/,
  script: / status=\S+(?= |$)/, // of a DHCP client: XploBox's own contains ` gateway=…`
};

// Where a comment printed without quotes ends. It comes before the real properties and can hold
// text such as ` name=x`: a word that comes again further on (scripts aside) is still the comment.
function _commentEnd(rest) {
  const script = rest.search(/ (?:on-event|up-script|down-script|test-script|script|source|on-up|on-down|on-login|on-logout)=/);
  const keys = [...(script === -1 ? rest : rest.slice(0, script)).matchAll(/ (\.?[a-z0-9][a-z0-9.\-]*)=/g)];
  const end = keys.find((k, i) => k[1].startsWith('.') || !keys.slice(i + 1).some(x => x[1] === k[1]));
  return end ? end.index : script;
}

function _normKey(k) { return k.toLowerCase().replace(/-/g, '_'); }

// Parse `print terse` output: one record per line,
//   " 0 R  name=ether1 type=ether comment=\"my uplink\" mtu=1500"
// Values may be quoted (with \" escapes) or bare. Bare values run until the next " key=".
function parseTerse(output) {
  if (!output || !output.trim()) return [];
  const rows = [];
  for (const raw of output.split('\n')) {
    const line = raw.replace(/\r$/, '');
    // index, then optional flag groups such as "R", "X", "DAd", "+" (never contain '=')
    let m = line.match(/^\s*(\d+)((?:\s+[A-Za-z+*]{1,8}(?=\s))*)\s*/);
    // RouterOS 7 gives dynamic routes no number, only flags: "DAd dst-address=0.0.0.0/0 …"
    if (!m) { const f = line.match(/^\s*([A-Z][A-Za-z+*]{0,7}(?:\s+[A-Za-z+*]{1,8})*)\s+(?=[a-z0-9][a-z0-9.-]*=)/); if (f) m = [f[0], '', f[1]]; }
    if (!m) continue;
    const row = { numbers: m[1], _flags: (m[2] || '').replace(/\s+/g, '') };
    for (const f of Object.values(TERSE_FLAG_MAP)) row[f] = false;
    for (const ch of row._flags) if (TERSE_FLAG_MAP[ch]) row[TERSE_FLAG_MAP[ch]] = true;
    const seen = new Set();
    let i = m[0].length, group = ''; // `configuration.mode=ap .ssid=Home` means configuration.ssid
    const s = line;
    while (i < s.length) {
      while (s[i] === ' ') i++;
      const km = /^(\.?[a-z0-9][a-z0-9.\-]*)=/.exec(s.slice(i));
      if (!km) { const bare = /^\S+/.exec(s.slice(i)); if (!bare) break; i += bare[0].length; continue; } // a flag without a value (fib, blackhole)
      const full = km[1].startsWith('.') ? group + km[1] : km[1];
      if (full.includes('.')) group = full.slice(0, full.lastIndexOf('.'));
      const key = _normKey(full);
      i += km[0].length;
      let val = '';
      if (s[i] === '"') {
        i++;
        while (i < s.length && s[i] !== '"') {
          if (s[i] === '\\' && i + 1 < s.length) { val += s[i + 1]; i += 2; } else { val += s[i++]; }
        }
        i++;
      } else {
        const rest = s.slice(i);
        // Scripts are printed without quotes and contain ` name=…` themselves; what follows them is known.
        const next = key === 'comment' ? _commentEnd(rest) : rest.search(TERSE_SCRIPT_END[key] || / \.?[a-z0-9][a-z0-9.\-]*=/);
        val = next === -1 ? rest.trimEnd() : rest.slice(0, next);
        i += next === -1 ? rest.length : next;
      }
      // The first one counts: a script printed as a value can contain ` name=…` itself.
      if (!seen.has(key)) { seen.add(key); row[key] = val; }
    }
    rows.push(row);
  }
  return rows;
}

function _apiRowToObject(words, index) {
  const row = { numbers: String(index) };
  for (const w of words) {
    if (!w.startsWith('=')) continue;
    const eq = w.indexOf('=', 1); if (eq === -1) continue;
    const k = w.slice(1, eq); const v = w.slice(eq + 1);
    if (k === '.id') { row.id = v; continue; }
    row[_normKey(k)] = v;
  }
  for (const f of ['disabled', 'running', 'dynamic', 'invalid', 'active', 'slave']) {
    if (f in row) row[f] = row[f] === 'true' || row[f] === 'yes';
    else row[f] = false;
  }
  return row;
}

// The conditions of a print or find, e.g. `list="blocked" and comment~"^xplobox-"`.
function rosWhere({ where = null, match = null, staticOnly = false } = {}, prefix = '') {
  const conds = [
    ...Object.entries(where || {}).map(([k, v]) => `${k}="${rosEscape(v)}"`),
    ...Object.entries(match || {}).map(([k, re]) => `${k}~"${rosEscape(re)}"`),
    ...(staticOnly ? ['dynamic=no'] : []),
  ];
  return conds.length ? prefix + conds.join(' and ') : '';
}

// Print a RouterOS menu as an array of objects, over either SSH or the API.
//   await rosPrint(conn, '/interface', { where: { type: 'ether' } })
// Throws an Error carrying the router's message if the command fails.
//   match: { comment: '^xplobox-' }  → regular expression on a property
//   staticOnly: true                 → without the rows the router made itself
//   props: 'name,address'        → only these properties (the command line of RouterOS 6 has no `proplist`:
//                                  there everything is read and the rest is dropped here)
async function rosPrint(conn, menu, { where = null, match = null, staticOnly = false, stats = false, props = null } = {}) {
  const pathStr = menu.trim().replace(/\s+/g, ' ');
  if (conn instanceof RouterAPIConnection) {
    const words = ['/' + pathStr.replace(/^\/+/, '').split(/[\/ ]+/).join('/') + '/print'];
    if (stats) words.push('=stats=');
    if (props) words.push(`=.proplist=${props}`);
    if (where) for (const [k, v] of Object.entries(where)) words.push(`?${k}=${v}`);
    // "not dynamic" and never "dynamic=false": scripts, log lines and others don't have the property at all
    if (staticOnly || match) words.push('?dynamic=true', '?#!');
    const rows = (await conn.send(words)).map(_apiRowToObject).map(legacyRenameRow);
    return match ? rows.filter(r => Object.entries(match).every(([k, re]) => new RegExp(re).test(String(r[_normKey(k)] ?? '')))) : rows;
  }
  // A router without Wi-Fi writes an error in its own log for every question about Wi-Fi: ask once.
  if (conn.noMenu && conn.noMenu.has(pathStr)) throw Object.assign(new Error(conn.noMenu.get(pathStr)), { fromRouter: true });
  const ask = (p) => conn.execute(`${pathStr} print${stats ? ' stats' : ''} terse${p ? ` proplist=${p}` : ''}${rosWhere({ where, match, staticOnly }, ' where ')}`);
  const only = (rows) => { const keys = props.split(',').map(_normKey); return rows.map(r => Object.fromEntries(keys.filter(k => k in r).map(k => [k, r[k]]))); };
  // Asked once per connection, so that RouterOS 6 does not get a question it refuses.
  if (props) conn.noProplist ??= conn.execute(':put [/system resource get version]').then(v => /^\s*[1-6]\./.test(String(v)), () => false);
  if (props) conn.noProplist = await conn.noProplist;
  let out = await ask(conn.noProplist ? null : props);
  if (props && conn.noProplist && !rosError(out)) return only(parseTerse(out));
  if (props && !conn.noProplist && /^expected end of command/.test(String(out).trim())) {
    out = await ask(null);
    if (!rosError(out)) { conn.noProplist = true; return only(parseTerse(out)); }
  }
  if (rosError(out)) {
    const e = new Error(out.trim().split('\n')[0]); e.fromRouter = true;
    if (/^bad command name/.test(e.message)) (conn.noMenu ||= new Map()).set(pathStr, e.message);
    throw e;
  }
  return parseTerse(out);
}

// One property of one item, exactly as stored. `print` can't be trusted for scripts: they are
// printed without quotes, so their end can't be seen. Returns '' when there is no such item.
// where = null: a menu with one set of values, such as /ip cloud.
async function rosGet(conn, menu, where, prop, { lineEnds = false } = {}) {
  if (conn instanceof RouterAPIConnection) return String(((await rosPrint(conn, menu, { where }))[0] || {})[_normKey(prop)] ?? '');
  const out = await conn.execute(`:put [${menu} get ${where ? `[find ${rosWhere({ where })}] ` : ''}${prop}]`);
  if (rosError(out) || /^no such item/i.test(String(out).trim())) return '';
  const text = String(out).replace(/\r/g, '').replace(/\n$/, ''), breaks = text.split('\n').length - 1;
  if (!breaks || !lineEnds) return text;
  // lineEnds: the terminal ends every line with \r\n, so it doesn't show how the text itself does it (WinBox
  // writes \r\n, too). Its length tells.
  const len = parseInt(await conn.execute(`:put [:len [${menu} get [find ${rosWhere({ where })}] ${prop}]]`), 10);
  return len === Buffer.byteLength(text) + breaks ? text.replace(/\n/g, '\r\n') : text;
}

// Like rosPrint but returns [] instead of throwing (menu missing on this RouterOS version, etc.)
async function rosPrintSafe(conn, menu, opts) {
  try { return await rosPrint(conn, menu, opts); } catch { return []; }
}

// Parse RouterOS tabular print output.
// RouterOS format:
//   Flags: X - disabled, R - running
//    #   NAME              TYPE       MTU
//    0 R ether1            ether      1500
//    1   ether2            ether      1500
function parseRouterOSOutput(output) {
  if (!output || !output.trim()) return [];

  const lines = output.trim().split('\n').map(l => l.replace(/\r$/, ''));

  // Find the column-header line: first line that starts with optional spaces + '#'
  let headerIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*#/.test(lines[i])) {
      headerIdx = i;
      break;
    }
  }

  if (headerIdx === -1) {
    // No tabular header — fall through to key:value parser
    return parseRouterOSKeyValue(output);
  }

  const headerLine = lines[headerIdx];

  // Find position of '#' and record column start positions for every word after it
  const hashPos = headerLine.indexOf('#');
  const afterHash = headerLine.substring(hashPos + 1); // e.g. "   NAME   TYPE   MTU"
  const baseOffset = hashPos + 1;

  const columns = []; // { name: string, start: number }
  let inWord = false;
  let wordStart = 0;

  for (let c = 0; c < afterHash.length; c++) {
    if (afterHash[c] !== ' ') {
      if (!inWord) { inWord = true; wordStart = c; }
    } else {
      if (inWord) {
        inWord = false;
        columns.push({
          name: afterHash.substring(wordStart, c).toLowerCase().replace(/-/g, '_'),
          start: baseOffset + wordStart,
        });
      }
    }
  }
  if (inWord) {
    columns.push({
      name: afterHash.substring(wordStart).trim().toLowerCase().replace(/-/g, '_'),
      start: baseOffset + wordStart,
    });
  }

  const rows = [];

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    // Data rows start with optional spaces followed by a digit
    if (!/^\s*\d/.test(line)) continue;

    // Extract row index number
    const indexMatch = line.match(/^\s*(\d+)/);
    const rowIndex = indexMatch ? indexMatch[1] : '';

    // Extract flag characters (letters between the index and the first column)
    let flags = '';
    if (columns.length > 0 && indexMatch) {
      const flagsArea = line.substring(indexMatch[0].length, columns[0].start);
      flags = flagsArea.replace(/\s/g, '');
    }

    const row = {
      numbers: rowIndex,
      _flags: flags,
      running: flags.includes('R') ? 'true' : 'false',
      disabled: flags.includes('X') ? 'true' : 'false',
    };

    for (let j = 0; j < columns.length; j++) {
      const { name, start } = columns[j];
      const end = j + 1 < columns.length ? columns[j + 1].start : undefined;
      row[name] = (end !== undefined ? line.substring(start, end) : line.substring(start) || '').trim();
    }

    rows.push(row);
  }

  return rows;
}

// Parse RouterOS key: value output (e.g. /system resource print, /ip dns print)
function parseRouterOSKeyValue(output) {
  if (!output || !output.trim()) return [];

  const row = {}; let key = '', from = 0;
  for (const line of output.replace(/\r/g, '').split('\n')) {
    // New versions print a list with every next value on its own line, under the first one:
    //     servers: 1.1.1.1
    //              8.8.8.8
    const indent = line.search(/\S/);
    if (key && from && indent >= from && indent <= from + 1) { row[key] = [row[key], line.trim()].filter(Boolean).join(','); continue; }
    // Match lines like "   uptime: 1d2h3m" or "cpu-load: 5"
    // RouterOS keys are lowercase; this skips headers such as "Flags:" and "Columns:"
    const m = line.match(/^\s*([a-z][\w-]*):\s*(.*)$/);
    if (m) {
      key = m[1].toLowerCase().replace(/-/g, '_'); from = /^\s/.test(line) ? line.indexOf(':') + 1 : 0;
      row[key] = m[2].trim();
    }
  }
  return Object.keys(row).length > 0 ? [row] : [];
}

// ========== SHARED DATA FETCHERS ==========
// These are called by both REST handlers and the WebSocket broadcaster.

// "845.6MiB", "16.0KiB", "1.2GiB" or plain bytes (API mode) → bytes
function parseSize(v) {
  const m = String(v || '').trim().match(/^([\d.]+)\s*([KMGT]i?B)?$/i);
  if (!m) return 0;
  const mult = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[(m[2] || '').charAt(0).toUpperCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult);
}

// "1w2d03:04:05", "1d2h3m4s" or "03:04:05" → seconds, or 0 when it can't be read
function uptimeSeconds(text) {
  const t = String(text || ''), clock = /(\d+):(\d+):(\d+)$/.exec(t);
  let n = clock ? clock[1] * 3600 + clock[2] * 60 + Number(clock[3]) : 0;
  for (const [, v, u] of t.matchAll(/(\d+)([wdhms])/g)) n += v * { w: 604800, d: 86400, h: 3600, m: 60, s: 1 }[u];
  return n;
}

async function fetchSystemStats(conn, sessionId = null) {
  const output = await conn.execute('/system resource print');
  const kv = parseRouterOSKeyValue(output)[0] || {};

  const totalMemory = parseSize(kv.total_memory);
  const freeMemory = parseSize(kv.free_memory);
  const memoryUsed = totalMemory - freeMemory;
  const memoryPercent = totalMemory > 0 ? Math.round((memoryUsed / totalMemory) * 100) : 0;

  const totalHdd = parseSize(kv.total_hdd_space);
  const freeHdd = parseSize(kv.free_hdd_space);
  const hddUsed = totalHdd - freeHdd;
  const storagePercent = totalHdd > 0 ? Math.round((hddUsed / totalHdd) * 100) : 0;

  const cpuLoad = parseInt(kv.cpu_load) || 0;

  if (sessionId) {
    if (!statsHistory.has(sessionId)) statsHistory.set(sessionId, { cpu: new Array(28).fill(0), memory: new Array(28).fill(0) });
    const sh = statsHistory.get(sessionId);
    sh.cpu = [...sh.cpu.slice(1), Math.max(0, Math.min(100, cpuLoad))];
    sh.memory = [...sh.memory.slice(1), Math.max(0, Math.min(100, memoryPercent))];
  }

  const fmtMB = (b) => b >= 1073741824 ? `${(b/1073741824).toFixed(1)} GB` : `${(b/1048576).toFixed(0)} MB`;

  return {
    cpu: Math.max(0, Math.min(100, cpuLoad)),
    memory: Math.max(0, Math.min(100, memoryPercent)),
    storage: Math.max(0, Math.min(100, storagePercent)),
    uptime: kv.uptime || 'unknown',
    model: kv.board_name || '',
    version: kv.version || '',
    memoryDetail: totalMemory > 0 ? `${fmtMB(memoryUsed)} / ${fmtMB(totalMemory)}` : '',
    storageDetail: totalHdd > 0 ? `${fmtMB(hddUsed)} / ${fmtMB(totalHdd)}` : '',
    cpuCount: parseInt(kv.cpu_count) || 1,
    cpuHistory: statsHistory.get(sessionId)?.cpu || [],
    memoryHistory: statsHistory.get(sessionId)?.memory || [],
  };
}

const truthy = (v) => v === true || v === 'true' || v === 'yes';

// Legacy column parser rows use 'true'/'false' strings; normalise to the rosPrint shape.
function legacyRows(output) {
  return parseRouterOSOutput(output).map(r => ({ ...r, running: truthy(r.running), disabled: truthy(r.disabled) }));
}

// The rows of a menu. A menu this router doesn't have is an empty list; a lost connection is
// an error, so a screen never shows "nothing here" when the router could not be asked.
async function printRows(conn, menu, opts) {
  try {
    const rows = await rosPrint(conn, menu, opts);
    if (rows.length || conn instanceof RouterAPIConnection || (opts && (opts.where || opts.match || opts.staticOnly))) return rows;
  } catch (e) { if (!e.fromRouter) throw e; if (conn instanceof RouterAPIConnection || (conn.noMenu && conn.noMenu.has(menu))) return []; }
  const out = await conn.execute(`${menu} print${opts && opts.stats ? ' stats' : ''}`);
  return rosError(out) ? [] : legacyRows(out);
}

// "16 543 045" (how RouterOS writes big numbers), "1.2MiB" or plain digits → number
const toCount = (v) => parseSize(String(v ?? '').replace(/[\s,]/g, ''));

async function fetchInterfaces(conn) {
  const ifaces = await printRows(conn, '/interface');
  const statsRows = await rosPrintSafe(conn, '/interface', { stats: true });
  const addrRows = await printRows(conn, '/ip address');

  return ifaces.map(iface => {
    const stats = statsRows.find(s => s.name === iface.name) || iface;
    const addr  = addrRows.find(a => a.interface === iface.name && !a.disabled) || {};
    return {
      name:       iface.name || 'unknown',
      type:       iface.type || 'ether',
      status:     truthy(iface.running) ? 'up' : 'down',
      disabled:   truthy(iface.disabled),
      comment:    iface.comment || '',
      macAddress: iface.mac_address || '',
      mtu:        iface.actual_mtu || iface.mtu || '',
      address:    addr.address || '',
      util: 0,
      rxBytes: parseInt(String(stats.rx_byte || '').replace(/\s/g, '')) || 0,
      txBytes: parseInt(String(stats.tx_byte || '').replace(/\s/g, '')) || 0,
    };
  });
}

// Which interface owns the subnet containing `ip`? Uses the real prefix length.
function ifaceForIp(addresses, ip) {
  if (!ipv4Re.test(ip || '')) return null;
  const n = ipToInt(ip);
  for (const a of addresses) {
    const c = parseCidr(a.address);
    if (c && n >= c.net && n <= c.bcast) return a.interface;
  }
  return null;
}

async function fetchWanStatus(conn) {
  const [ifaces, addresses, listMembers, dhcpClients, pppoeClients, routes] = await Promise.all([
    printRows(conn, '/interface'),
    printRows(conn, '/ip address'),
    rosPrintSafe(conn, '/interface list member'),
    rosPrintSafe(conn, '/ip dhcp-client'),
    rosPrintSafe(conn, '/interface pppoe-client'),
    rosPrintSafe(conn, '/ip route', { where: { 'dst-address': '0.0.0.0/0' } }),
  ]);
  const byName = new Map(ifaces.map(i => [i.name, i]));

  const wan = new Map(); // name → { kind, gateway, dhcp, pppoe }
  const add = (name, info = {}) => {
    if (!name) return;
    wan.set(name, { ...(wan.get(name) || {}), ...Object.fromEntries(Object.entries(info).filter(([, v]) => v !== undefined && v !== '')) });
  };

  // 1. The router's own WAN interface list (defconf and Quick Setup both use it)
  for (const m of listMembers) if (!m.disabled && (m.list || '').toUpperCase() === 'WAN') add(m.interface);

  // 2. DHCP clients and PPPoE clients are internet connections by definition
  for (const d of dhcpClients) if (!d.disabled) add(d.interface, { kind: 'dhcp', dhcp: d.status || '', gateway: d.gateway, ip: d.address });
  const pppoeUnderlying = new Set();
  for (const p of pppoeClients) {
    if (p.disabled) continue;
    add(p.name, { kind: 'pppoe', pppoe: truthy(p.running) ? 'connected' : 'connecting', gateway: p.name });
    if (p.interface) pppoeUnderlying.add(p.interface);
  }

  // 3. Interfaces that carry a default route
  for (const r of routes) {
    // Only the main table says how a line reaches the internet; other tables hold XploBox's
    // (or the owner's) policy routes, which can point anywhere.
    if (r.disabled || r.routing_mark || (r.routing_table && r.routing_table !== 'main')) continue;
    const gw = (r.gateway || '').split(',')[0].trim();
    let iface = null;
    const imm = (r.immediate_gw || '').split('%');
    if (imm.length === 2) iface = imm[1];
    else if (byName.has(gw)) iface = gw;
    else iface = ifaceForIp(addresses, gw);
    // DHCP and PPPoE know their current gateway; a static route may be out of date.
    const known = wan.get(iface);
    if (iface) add(iface, { gateway: known && known.kind && known.gateway ? known.gateway : gw, routeActive: (known && known.routeActive) || r.active || (r._flags || '').includes('A') });
  }

  // 4. Fall back to naming conventions only when the router told us nothing
  if (!wan.size) {
    for (const i of ifaces) {
      const t = `${i.name} ${i.comment || ''}`.toLowerCase();
      if (/\bwan|isp|uplink|internet/.test(t) || /^(lte|pppoe)/.test(i.name)) add(i.name);
    }
  }

  // A PPPoE link rides on an ethernet port; show the PPPoE connection, not the raw port.
  for (const u of pppoeUnderlying) if (wan.has(u) && [...wan.keys()].some(k => k !== u)) wan.delete(u);

  return [...wan.entries()].map(([name, info], idx) => {
    const iface = byName.get(name) || {};
    const addr = addresses.find(a => a.interface === name && !a.disabled);
    let up = truthy(iface.running);
    if (info.kind === 'dhcp') up = up && info.dhcp === 'bound';
    if (info.kind === 'pppoe') up = info.pppoe === 'connected';
    return {
      name:      name || `WAN${idx + 1}`,
      status:    up ? 'up' : 'down',
      kind:      info.kind || (addr ? 'static' : 'unknown'),
      detail:    info.kind === 'dhcp' ? `DHCP ${info.dhcp || 'not running'}` : info.kind === 'pppoe' ? `PPPoE ${info.pppoe}` : (addr ? 'Static IP' : 'No address'),
      util:      0,
      ip:        addr?.address || info.ip || '—',
      gateway:   info.gateway || '',
      routeActive: !!info.routeActive,
      comment:   iface.comment || addr?.comment || '',
      weight:    1,
    };
  });
}

async function fetchFirewall(conn) {
  const isDrop = (r) => r && (r.action === 'drop' || r.action === 'reject');
  const [rules, stats, connOut] = await Promise.all([
    rosPrintWithIds(conn, '/ip firewall filter').catch(() => []), rosCounters(conn, '/ip firewall filter', ['packets']),
    conn.execute('/ip firewall connection print count-only').catch(() => ''),
  ]);
  const blocked = rules.filter(r => isDrop(r) && r.comment).map(r => r.comment);
  const droppedPackets = rules.filter(isDrop).reduce((sum, r) => sum + toCount((stats.get(r.id) || {}).packets), 0);
  return {
    blocked: blocked.length > 0 ? blocked : ['(No drop rules configured)'],
    activeConnections: parseInt(connOut, 10) || 0,
    droppedPackets,
  };
}

async function fetchBandwidth(conn) {
  const [queues, statsRows] = await Promise.all([rosPrintWithIds(conn, '/queue simple').catch(() => []), rosCounters(conn, '/queue simple', ['bytes', 'packets', 'dropped'])]);
  return queues.map(q => {
    const prio = parseInt(q.priority) || 8;
    const stats = statsRows.get(q.id) || {};
    const [rxBytes, txBytes] = String(stats.bytes || '').split('/').map(toCount);
    // RouterOS writes max-limit as upload/download (seen from the target device).
    const [up, down] = String(q.max_limit || '').split('/');
    return {
      name:     q.name || 'queue',
      target:   q.target || 'all',
      up:       up || 'unlimited',
      down:     down || 'unlimited',
      pcq:      /pcq/.test(q.queue || ''),
      priority: prio <= 3 ? 'high' : prio <= 5 ? 'normal' : 'low',
      util:     0,
      rxBytes:  rxBytes || 0,
      txBytes:  txBytes || 0,
      packets:  stats.packets || '0/0',
      dropped:  stats.dropped || '0/0',
    };
  });
}

async function fetchDhcpClients(conn) {
  const [clients, arpData, paused, limited] = await Promise.all([
    printRows(conn, '/ip dhcp-server lease'), printRows(conn, '/ip arp'), pausedMacs(conn), pausedMacs(conn, LIMIT_TAG),
  ]);

  return clients.map(client => {
    // expires-after format: "23h59m55s" or "3d23h..."
    let leaseHours = '24h';
    if (client.expires_after) {
      const d = parseInt(client.expires_after.match(/(\d+)d/)?.[1]) || 0;
      const h = parseInt(client.expires_after.match(/(\d+)h/)?.[1]) || 0;
      const w = parseInt(client.expires_after.match(/(\d+)w/)?.[1]) || 0;
      leaseHours = `${w * 168 + d * 24 + h}h`;
    }

    let vendor = 'Device';
    const arp = arpData.find(a => a.mac_address === client.mac_address);
    if (arp && arp.comment) vendor = arp.comment.substring(0, 20);

    // host-name comes from DHCP option 12 sent by the client; a lease comment is a user-given name
    const hostname = client.comment || client.host_name || '';

    return {
      id:       client.id || client.numbers,
      hostname,
      deviceName: client.host_name || '',
      vendor,
      ip:    client.address     || client.active_address || '0.0.0.0',
      mac:   client.mac_address || client.active_mac_address || '00:00:00:00:00:00',
      iface: client.server || client.interface || 'bridge',
      status: client.status || '',
      static: !(truthy(client.dynamic) || (client._flags || '').includes('D')),
      blocked: truthy(client.block_access),
      paused: paused.has(normMac(client.mac_address || client.active_mac_address)),
      limited: limited.has(normMac(client.mac_address || client.active_mac_address)), // paused by its data limit
      lease: leaseHours,
      tx: 0,
      rx: 0,
    };
  });
}

async function fetchWireless(conn) {
  // RouterOS 7 "wifi" first, then the older "wireless" package. Clients are in a separate table.
  for (const menu of ['/interface wifi', '/interface wireless']) {
    const rows = await printRows(conn, menu);
    if (!rows.length) continue;
    const registered = await rosPrintSafe(conn, `${menu} registration-table`);
    return rows.map(w => ({
      name: w.name || '',
      ssid: w.ssid || w['configuration.ssid'] || '',
      channel: w.channel || w['channel.frequency'] || w.frequency || '',
      band: w.band || w['channel.band'] || '',
      clients: registered.filter(c => c.interface === w.name).length,
      running: truthy(w.running),
      disabled: truthy(w.disabled),
      macAddress: w.mac_address || w.radio_mac || '',
      txPower: w.tx_power || w['configuration.tx_power'] || '',
    }));
  }
  return [];
}

async function fetchVpn(conn) {
  // The servers for L2TP, PPTP and OpenVPN: one settings page each, and a row per connected user.
  // RouterOS 7.17+ can have several OpenVPN servers, so that one may be a list.
  const server = async (menu) => {
    const out = await conn.execute(`${menu} server print`);
    if (rosError(out)) return { enabled: false, peers: 0 };
    const enabled = [...parseRouterOSOutput(out), ...parseRouterOSKeyValue(out)].some(x => truthy(x.enabled) || (x.numbers !== undefined && x.name && !truthy(x.disabled)));
    const peers = enabled ? (await rosPrintSafe(conn, menu)).filter(p => p.dynamic || p.running).length : 0;
    return { enabled, peers };
  };
  const [ifaces, peers, l2tp, pptp, ovpn] = await Promise.all([
    rosPrintSafe(conn, '/interface wireguard'), rosPrintSafe(conn, '/interface wireguard peers'),
    server('/interface l2tp-server'), server('/interface pptp-server'), server('/interface ovpn-server'),
  ]);
  return {
    wireguard: {
      enabled: ifaces.length > 0,
      interfaces: ifaces.map(wg => ({
        name: wg.name, port: parseInt(wg.listen_port) || 51820, disabled: truthy(wg.disabled),
        publicKey: wg.public_key || '', mtu: wg.mtu || '1420',
      })),
      peers: peers.map(p => {
        const host = p.current_endpoint_address || p.endpoint_address;
        return {
          interface: p.interface || '',
          name: p.comment || p.name || p.public_key?.substring(0, 8) || '(unnamed)',
          publicKey: p.public_key || '',
          allowedAddress: p.allowed_address || '',
          lastHandshake: p.last_handshake || 'never',
          rx: toCount(p.rx),
          tx: toCount(p.tx),
          enabled: !truthy(p.disabled),
          // A device that is in use says hello every two minutes. WireGuard has no "connected" of its own.
          connected: !truthy(p.disabled) && /\d/.test(p.last_handshake || '') && uptimeSeconds(p.last_handshake) <= 180,
          endpoint: host ? `${host}:${p.current_endpoint_port || p.endpoint_port || '51820'}` : '',
        };
      }),
    },
    l2tp, pptp, ovpn,
  };
}

// The log as rows. Over SSH the plain text is read, because a message may contain "key=value"
// text; depending on the version that is a table, or lines like
//   "10:15:02 system,info,account user admin logged in", with or without a date in front.
function parseLog(output) {
  const table = /^\s*#\s+TIME/m.test(output) ? parseRouterOSOutput(output) : [];
  if (table.length) return table.map(r => ({ time: r.time, topics: r.topics, message: r.message }));
  const rows = [];
  for (const line of String(output || '').split('\n')) {
    const m = /^\s*((?:\S+ )?\d{1,2}:\d{2}:\d{2})\s+([a-z0-9,;_-]+)\s+(.*?)\s*$/i.exec(line);
    if (m) rows.push({ time: m[1], topics: m[2], message: m[3] });
    else if (rows.length && /^\s{4,}\S/.test(line)) rows[rows.length - 1].message += ' ' + line.trim(); // wrapped line
  }
  return rows;
}

// about: a regular expression for the message
async function readLog(conn, about = '') {
  if (conn instanceof RouterAPIConnection) return rosPrint(conn, '/log', about ? { match: { message: about } } : {});
  return parseLog(await conn.execute(`/log print${rosWhere(about ? { match: { message: about } } : {}, ' where ')}`));
}

async function fetchLogs(conn) {
  const rows = await readLog(conn);
  return rows.slice(-50).reverse().map(r => {
    const topics = String(r.topics || 'system').split(/[,;]/).map(t => t.trim());
    return {
      time: r.time || '', topic: topics[0] || 'system',
      source: topics.includes('interface') ? 'interface' : topics.includes('dhcp') ? 'DHCP' : 'system',
      msg: String(r.message || '').substring(0, 300),
    };
  });
}

// Rolling traffic history per session (180 data-points = 15 min at 5s intervals)
const trafficHistory = new Map();
// CPU/memory history per session (28 points for sparklines)
const statsHistory = new Map();

async function fetchTraffic(sessionId, conn) {
  const ifaces = await printRows(conn, '/interface', { stats: true });
  const ifaceBytes = {};
  for (const iface of ifaces) if (iface.name) ifaceBytes[iface.name] = { rx: toCount(iface.rx_byte), tx: toCount(iface.tx_byte) };

  // The total is what goes through the internet line(s). Adding up every interface would count
  // the same packet at its port, its bridge and the internet port.
  const old = trafficHistory.get(sessionId);
  let wans = old && old.wans;
  if (!wans || Date.now() - old.wansAt > 60000) {
    wans = (await fetchWanStatus(conn).catch(() => [])).filter(w => w.ip).map(w => w.name);
    if (old) { old.wans = wans; old.wansAt = Date.now(); }
  }
  const counted = wans.some(n => ifaceBytes[n]) ? wans : Object.keys(ifaceBytes).filter(n => /^(ether|sfp|qsfp|combo|lte|wlan|wifi)/.test(n));
  const inTotal = [...counted].sort().join();
  const totalRx = counted.reduce((sum, n) => sum + (ifaceBytes[n] ? ifaceBytes[n].rx : 0), 0);
  const totalTx = counted.reduce((sum, n) => sum + (ifaceBytes[n] ? ifaceBytes[n].tx : 0), 0);

  const now = Date.now();

  if (!trafficHistory.has(sessionId)) {
    const perIface = {};
    for (const name of Object.keys(ifaceBytes)) {
      perIface[name] = { rx: new Array(180).fill(0), tx: new Array(180).fill(0), lastRx: ifaceBytes[name].rx, lastTx: ifaceBytes[name].tx };
    }
    trafficHistory.set(sessionId, {
      rx: new Array(180).fill(0),
      tx: new Array(180).fill(0),
      perIface,
      lastRx: totalRx,
      lastTx: totalTx,
      lastTime: now, wans, wansAt: now, inTotal,
    });
    return { rx: new Array(180).fill(0), tx: new Array(180).fill(0), perIface: {} };
  }

  const hist = trafficHistory.get(sessionId);
  const elapsed = Math.max(1, (now - hist.lastTime) / 1000);
  // A line was added or went away: start counting from here instead of showing a jump.
  if (hist.inTotal !== inTotal) { hist.lastRx = totalRx; hist.lastTx = totalTx; hist.inTotal = inTotal; }

  const rxKbps = Math.max(0, Math.round(((totalRx - hist.lastRx) * 8) / elapsed / 1024));
  const txKbps = Math.max(0, Math.round(((totalTx - hist.lastTx) * 8) / elapsed / 1024));

  hist.rx = [...hist.rx.slice(1), rxKbps];
  hist.tx = [...hist.tx.slice(1), txKbps];
  hist.lastRx = totalRx;
  hist.lastTx = totalTx;
  hist.lastTime = now;

  // Per-interface deltas
  const perIfaceOut = {};
  for (const [name, bytes] of Object.entries(ifaceBytes)) {
    if (!hist.perIface[name]) {
      hist.perIface[name] = { rx: new Array(180).fill(0), tx: new Array(180).fill(0), lastRx: bytes.rx, lastTx: bytes.tx };
    }
    const pi = hist.perIface[name];
    const irx = Math.max(0, Math.round(((bytes.rx - pi.lastRx) * 8) / elapsed / 1024));
    const itx = Math.max(0, Math.round(((bytes.tx - pi.lastTx) * 8) / elapsed / 1024));
    pi.rx = [...pi.rx.slice(1), irx];
    pi.tx = [...pi.tx.slice(1), itx];
    pi.lastRx = bytes.rx;
    pi.lastTx = bytes.tx;
    perIfaceOut[name] = { rx: pi.rx, tx: pi.tx };
  }

  return { rx: hist.rx, tx: hist.tx, perIface: perIfaceOut };
}

const WRONG_PASSWORD = /authentication|auth fail|cannot log in|invalid user name or password|login failure/i;
// Turn low-level connection errors into advice a non-technical user can act on.
function friendlyConnectError(err, { host, port, useApi, apiSsl, legacyAlgorithms, byMac }) {
  const m = String(err && err.message || err);
  if (byMac && err.noAnswer) return `No answer from ${host}. This computer must be on the same cable, switch or Wi-Fi as the MikroTik (not behind another router). Try a LAN port: by default the MikroTik only answers there. If Windows asks whether XploBox may use the network, allow it.`;
  if (byMac && err.oldLogin) return `${host} uses the old login of RouterOS before 6.43, which is easy to attack. Turn on "Old RouterOS (6.x) compatibility" if you trust everyone on this network, and update RouterOS afterwards.`;
  if (byMac && !/user name or password/i.test(m)) return m;
  const via = apiSsl ? `API-SSL (port ${port})` : useApi ? `the RouterOS API (port ${port})` : `SSH (port ${port})`;
  if (!useApi && !legacyAlgorithms && /no matching|handshake failed|unsupported .*algorithm/i.test(m)) {
    return `${host} only offers old SSH encryption. Turn on "Old RouterOS (6.x) compatibility" below, or better, update RouterOS (and set /ip ssh strong-crypto=yes).`;
  }
  if (apiSsl && /no certificate|SSL|TLS|alert|wrong version/i.test(m)) {
    return `API-SSL on ${host} did not complete a secure connection. The router needs a certificate assigned to the api-ssl service (IP → Services → api-ssl). Use SSH if unsure.`;
  }
  if (WRONG_PASSWORD.test(m)) return 'Wrong username or password.';
  if (/ECONNREFUSED/i.test(m)) return `${host} refused the connection. Check that ${via} is enabled on the MikroTik (IP → Services).`;
  if (/ETIMEDOUT|timed? ?out|EHOSTUNREACH|ENETUNREACH/i.test(m)) return `No answer from ${host}. Check the address and that this computer is on the same network as the MikroTik.`;
  if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return `Cannot find "${host}". Use the router's IP address, e.g. 192.168.88.1.`;
  if (/ECONNRESET|handshake|no matching/i.test(m)) return `${host} closed the connection during login. Check the port and that ${via} is enabled.`;
  return `Connection failed: ${m}`;
}

// ---------- Router discovery (MNDP, the protocol WinBox "Neighbors" uses) ----------
// Sends a discovery request to UDP 5678 and collects the MikroTik devices that answer.
function discoverRouters(timeoutMs = 3000) {
  const dgram = require('dgram');
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const extra = [];
    const finish = () => { for (const s of [sock, ...extra]) { try { s.close(); } catch {} } resolve([...found.values()]); };
    sock.on('error', finish);
    sock.on('message', (msg, rinfo) => {
      if (msg.length < 8 || msg.length > 1500) return;
      const dev = { ip: rinfo.address };
      let i = 4;
      while (i + 4 <= msg.length) {
        const type = msg.readUInt16BE(i); const len = msg.readUInt16BE(i + 2); i += 4;
        if (i + len > msg.length) break;
        const v = msg.subarray(i, i + len); i += len;
        if (type === 1 && len === 6) dev.mac = [...v].map(b => b.toString(16).padStart(2, '0')).join(':').toUpperCase();
        else if (type === 5) dev.identity = v.toString('utf8');
        else if (type === 7) dev.version = v.toString('utf8');
        else if (type === 8) dev.platform = v.toString('utf8');
        else if (type === 10 && len === 4) dev.uptimeSec = v.readUInt32LE(0);
        else if (type === 12) dev.board = v.toString('utf8');
        else if (type === 16) dev.interface = v.toString('utf8');
        else if (type === 17 && len === 4) dev.address = [...v].join('.');
      }
      if (!dev.identity && !dev.mac) return; // not an MNDP announcement
      // A router without an address still announces itself; it can be reached by MAC address.
      const ip = [dev.address || dev.ip].find(a => a !== '0.0.0.0') || '';
      if (!ip && !dev.mac) return;
      const before = found.get(dev.mac || ip);
      if (!before || !before.ip || ip) found.set(dev.mac || ip, { ...dev, ip });
    });
    sock.bind(5678, () => {
      try {
        sock.setBroadcast(true);
        sock.send(Buffer.alloc(4), 5678, '255.255.255.255');
      } catch {}
      // The line above leaves through one network card only; ask on the others as well.
      for (const l of localLinks()) {
        const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        extra.push(s); s.on('error', () => {});
        s.bind(5678, l.address, () => { try { s.setBroadcast(true); s.send(Buffer.alloc(4), 5678, l.send, () => {}); } catch {} });
        s.on('message', (m, r) => sock.emit('message', m, r)); // an answer sent straight to this card
      }
      setTimeout(finish, timeoutMs);
    });
  });
}

const discoverLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Please wait a moment before searching again.' } });

// Loopback = the browser runs on the same computer as XploBox.
const isLoopback = (a) => /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(String(a || ''));
// (Not when a proxy on this computer passes on what comes from elsewhere.)
function isLoopbackReq(req) { return isLoopback(req.socket && req.socket.remoteAddress) && !req.headers['x-forwarded-for'] && !req.headers.forwarded; }

// Discovery lists every MikroTik on the network, so it needs a session — except from this
// computer itself, where "Find my MikroTik" on the login page has no session yet.
app.get('/api/discover', discoverLimiter, async (req, res) => {
  const sid = req.headers['x-session-id'];
  if (!isLoopbackReq(req) && !(sid && sessions.has(sid))) {
    return res.status(401).json({ error: 'Log in first. (Searching without logging in only works on the computer running XploBox.)' });
  }
  try {
    const routers = await discoverRouters(3000);
    routers.sort((a, b) => (a.identity || '').localeCompare(b.identity || ''));
    res.json({ routers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== AUTH ENDPOINTS ==========

// Router address: IPv4, IPv6 or a DNS host name. Rejects spaces, URLs, ports, shell characters.
function isValidRouterHost(h) {
  if (typeof h !== 'string') return false;
  const s = h;
  if (!s || s.length > 253) return false;
  if (net.isIP(s)) return true;
  return /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/.test(s);
}

// Per-router limit on top of the per-client one: 8 failed logins to the same router in
// 15 minutes locks that router out of XploBox for the rest of the window, whoever is trying.
const TARGET_FAIL_LIMIT = 8;
const TARGET_FAIL_WINDOW = 15 * 60 * 1000;
const targetFailures = new Map(); // host -> [timestamps]
function noteTargetFailure(key) {
  const now = Date.now();
  const list = (targetFailures.get(key) || []).filter(t => now - t < TARGET_FAIL_WINDOW);
  list.push(now);
  targetFailures.set(key, list);
  if (targetFailures.size > 5000) targetFailures.delete(targetFailures.keys().next().value);
}
function targetLockedFor(key) {
  const now = Date.now();
  const list = (targetFailures.get(key) || []).filter(t => now - t < TARGET_FAIL_WINDOW);
  if (list.length < TARGET_FAIL_LIMIT) return 0;
  return TARGET_FAIL_WINDOW - (now - list[0]);
}

// All attempts, also those that never reach a password check: XploBox is not a tool to search a network with.
const connectLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: Math.max(60, (parseInt(process.env.XPLOBOX_API_RATE_LIMIT, 10) || 600) / 10), message: { error: 'Too many connection attempts. Please wait a few minutes and try again.' }, standardHeaders: true, legacyHeaders: false });

app.post('/api/login', connectLimiter, loginLimiter, async (req, res) => {
  try {
    const { port = 22, username, connectionType = 'ssh', apiPort = 8728 } = req.body || {};
    let { host, password } = req.body || {};

    // An empty password is allowed: older MikroTik devices ship with "admin" and no password.
    if (typeof host !== 'string' || !host || typeof username !== 'string' || !username || (typeof password !== 'string' && password !== undefined)) {
      return res.status(400).json({ error: 'Missing credentials: host and username are required' });
    }
    password = password || '';

    if (host.length > 255 || username.length > 255 || password.length > 255) {
      return res.status(400).json({ error: 'Invalid input length' });
    }

    const byMac = connectionType === 'mac';
    if (byMac) {
      const mac = normMac(host);
      if (!mac || parseInt(mac.slice(0, 2), 16) & 1) return res.status(400).json({ error: 'Enter the MAC address of the MikroTik, for example 48:A9:8A:12:34:56. It is on the sticker of the device.' });
      host = mac;
    } else if (normMac(host)) return res.status(400).json({ error: 'This is a MAC address. Choose the connection type "MAC address".' });
    else if (!isValidRouterHost(host)) {
      return res.status(400).json({ error: 'Router address must be an IP address (e.g. 192.168.88.1) or a host name.' });
    }
    const targetKey = host.trim().toLowerCase();
    const wait = targetLockedFor(targetKey);
    if (wait > 0) {
      return res.status(429).json({ error: `Too many failed logins to ${host}. Wait ${Math.ceil(wait / 60000)} minute(s) and try again.` });
    }

    const parsedPort    = parseInt(port,    10);
    const parsedApiPort = parseInt(apiPort, 10);
    if (!Number.isInteger(parsedPort)    || parsedPort    < 1 || parsedPort    > 65535) return res.status(400).json({ error: 'Invalid port number' });
    if (!Number.isInteger(parsedApiPort) || parsedApiPort < 1 || parsedApiPort > 65535) return res.status(400).json({ error: 'Invalid API port number' });

    if (!['ssh', 'api', 'api-ssl', 'mac'].includes(connectionType)) return res.status(400).json({ error: 'connectionType must be ssh, api, api-ssl or mac' });
    const { acceptFingerprint, replacePin, legacyAlgorithms } = req.body || {};
    if (acceptFingerprint !== undefined && (typeof acceptFingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/:=]{20,200}$/.test(acceptFingerprint))) {
      return res.status(400).json({ error: 'Invalid fingerprint' });
    }
    const useApi = connectionType === 'api' || connectionType === 'api-ssl';
    const apiSsl = connectionType === 'api-ssl';
    const trust = { acceptFingerprint, replacePin: replacePin === true };
    const config = byMac ? { host, username, password, legacyAlgorithms: legacyAlgorithms === true } : useApi
      ? { host, apiPort: parsedApiPort, apiSsl, username, password, ...trust }
      : { host, port: parsedPort, username, password, legacyAlgorithms: legacyAlgorithms === true, ...trust };
    const pinKind = useApi ? 'api-ssl' : 'ssh';
    const pinPort = useApi ? parsedApiPort : parsedPort;

    // Open the connection once and KEEP IT — don't open+close+open a second one
    const conn = byMac ? new RouterMacConnection(config) : useApi ? new RouterAPIConnection(config) : new RouterConnection(config);
    try {
      await conn.connect();
      const out = await conn.execute('/system identity print'); // verify credentials work
      if (useApi && /^failure:/.test(String(out).trim())) throw new Error(String(out).trim().slice(9));
    } catch (err) {
      try { conn.close(); } catch {}
      if (err instanceof HostKeyError) {
        // Not a failed password: the user has to look at the fingerprint and decide.
        const h = err.hostKey;
        const what = h.kind === 'ssh' ? 'SSH host key' : 'API-SSL certificate';
        return res.status(409).json({
          error: h.status === 'changed'
            ? `WARNING: the ${what} of ${host} has CHANGED since you last trusted it. This happens after a reset, a RouterOS reinstall or a new key, but it can also mean someone is intercepting the connection. Do not continue unless you know why it changed.`
            : `First connection to ${host}. Check the ${what} fingerprint before trusting it.`,
          hostKey: h,
        });
      }
      // Only a refused password counts towards the lock. A router that is switched off or restarting
      // must not lock its owner out for 15 minutes.
      const refused = WRONG_PASSWORD.test(String(err.message)) || err.level === 'client-authentication';
      if (refused) noteTargetFailure(targetKey);
      return res.status(refused ? 401 : 502).json({ error: friendlyConnectError(err, { host, port: pinPort, useApi, apiSsl, byMac, legacyAlgorithms: config.legacyAlgorithms }) });
    }

    // Login worked: remember the key the user accepted, and stop honouring the one-time
    // acceptance so a later reconnect only trusts the stored pin.
    let pinned = false;
    if (acceptFingerprint && conn.hostFingerprint === acceptFingerprint) {
      try { savePin(pinKind, host, pinPort, acceptFingerprint); pinned = true; }
      catch (e) { console.warn(`Could not save ${KNOWN_HOSTS_PATH}: ${e.message}`); }
    }
    config.acceptFingerprint = undefined; config.replacePin = false;

    targetFailures.delete(targetKey);
    const sessionId = newSecureId();
    const connPort = byMac ? null : useApi ? parseInt(apiPort) : parseInt(port);
    sessions.set(sessionId, {
      sessionId, host, port: connPort, username, connectionType, emptyPassword: password === '',
      createdAt: Date.now(), lastActivity: Date.now(), expiresAt: Date.now() + SESSION_MAX_MS,
      from: normalizeIp(req.socket.remoteAddress), device: deviceName(req.headers['user-agent']), browser: /^[\w-]{8,64}$/.test(String(req.headers['x-browser'])) ? String(req.headers['x-browser']) : '',
    });
    connections.set(sessionId, conn);
    if (safeUndo) safeUndo.recheck(conn);

    if (monitor && !byMac) monitor.attach(sessionId, conn, username).catch(e => console.warn(`Watching this router did not start: ${e.message}`));
    const warnings = [];
    if (connectionType === 'api') warnings.push('The RouterOS API on port 8728 is not encrypted: the password and all settings cross the network in plain text. Prefer SSH or API-SSL (8729).');
    if (byMac) warnings.push('Connected by MAC address. Your password was not sent, but what you do next is not encrypted on this network. Use "Fix access" to get normal access back, then log in with SSH.');
    if (byMac && conn.passwordAsked) warnings.push('This router asks for a new password. Set one in Users.');
    if (config.legacyAlgorithms && !byMac) warnings.push('Old RouterOS compatibility is on: weak SSH algorithms are allowed for this connection. Update RouterOS and turn it off when you can.');
    res.json({ sessionId, message: 'Connected successfully', router: byMac ? host : `${host}:${connPort}`, connectionType, hostFingerprint: conn.hostFingerprint || null, pinned, warnings, expiresAt: Date.now() + SESSION_MAX_MS });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/logout', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId || !sessions.has(sessionId)) return res.status(401).json({ error: 'No session' });

    // A change that did no harm is kept now. One that did is left to the router's own timer.
    const kept = !connections.has(sessionId) || await safeUndo.leave(connections.get(sessionId));
    endSession(sessionId, 'Logged out');
    res.json({ message: 'Logged out', ...(kept ? {} : { waiting: true }) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== PROTECTED API ENDPOINTS ==========
let safeUndo = null, impact = null; // set further down

app.use('/api/', apiLimiter);
// May this login change this? (lib/rights.js)
const liveSession = (req) => { const s = sessions.get(req.headers['x-session-id']); return s && !sessionExpired(s) ? s : null; };
const rights = createRights({ rosPrint: (...a) => rosPrint(...a), sessionOf: liveSession, connectionOf: (req) => getConnection(req.headers['x-session-id']), isHere: isLoopbackReq, network: () => network || {}, undoes: (conn, id) => safeUndo.pathsOf(conn, id) });
app.use(rights.middleware);
// What can go wrong with this change? Asked first, answered with 428 when there is a risk (lib/impact.js).
app.use((req, res, next) => impact(req, res, next));
// Keeps the RouterOS commands behind every button (lib/change-log.js). Before safe undo, to see its timer too.
app.use(changeLog.middleware({ sessionOf: (r) => { const s = sessions.get(r.headers['x-session-id']); return s && !sessionExpired(s) ? s : null; } }));
// Risky changes get a way back on the router first (lib/safe-undo.js).
const pageOf = (req) => (isLoopbackReq(req) ? '' : req.headers['x-session-id']); // a page on another device has to stay in reach too
app.use((req, res, next) => safeUndo.middleware({ connectionOf: (r) => getConnection(r.headers['x-session-id']), pageOf })(req, res, next));

// Touch session activity on every authenticated request
app.use('/api/', (req, res, next) => {
  const sessionId = req.headers['x-session-id'];
  if (sessionId) {
    const sess = sessions.get(sessionId);
    if (sess && !sessionExpired(sess)) { sess.lastActivity = Date.now(); if (connections.has(sessionId)) safeUndo.seen(connections.get(sessionId), sessionId); }
  }
  next();
});

app.get('/api/system-stats', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchSystemStats(getConnection(sessionId), sessionId));
  } catch (err) { sendError(res, err); }
});

app.get('/api/interfaces', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchInterfaces(getConnection(sessionId)));
  } catch (err) { sendError(res, err); }
});

app.get('/api/wan-status', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const data = await fetchWanStatus(getConnection(sessionId));
    res.json(data);
  } catch (err) { sendError(res, err); }
});

app.get('/api/firewall', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchFirewall(getConnection(sessionId)));
  } catch (err) { sendError(res, err); }
});

app.get('/api/bandwidth', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchBandwidth(getConnection(sessionId)));
  } catch (err) { sendError(res, err); }
});

app.get('/api/dhcp-clients', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const data = await fetchDhcpClients(getConnection(sessionId));
    res.json(data);
  } catch (err) { sendError(res, err); }
});

app.get('/api/wireless', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const data = await fetchWireless(getConnection(sessionId));
    res.json(data);
  } catch (err) { sendError(res, err); }
});

// Name and password of the Wi-Fi (lib/wifi.js). The password is only read when somebody asks to see it.
app.get('/api/wifi', setupGuard(async (req, res, conn) => { res.json(await wifi.view(conn)); }));
app.post('/api/wifi/password', setupGuard(async (req, res, conn) => { res.json(await wifi.password(conn, String(req.body.network ?? ''))); }));
app.post('/api/wifi/change', setupGuard(async (req, res, conn) => {
  const { network, name, password } = req.body;
  res.json(await wifi.change(conn, { network, name, password }, { mine: (req.risks || []).some(r => r.id === 'cut-wifi') }));
}));

app.get('/api/vpn', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchVpn(getConnection(sessionId)));
  } catch (err) { sendError(res, err); }
});

app.get('/api/logs', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchLogs(getConnection(sessionId)));
  } catch (err) { sendError(res, err); }
});

app.get('/api/scripts', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const scripts = await rosPrintWithIds(conn, '/system script');
    // The text of a script has line breaks, so over SSH it is read on its own.
    if (!(conn instanceof RouterAPIConnection)) {
      for (const s of scripts.filter(x => x.id)) {
        const source = await conn.execute(`:put [/system script get ${s.id} source]`);
        if (!rosError(source)) s.source = source.replace(/\r/g, '').replace(/\n+$/, '');
      }
    }

    const data = scripts.map(s => ({
      name: s.name || 'unknown',
      lastRun: s.last_started || 'never',
      runCount: parseInt(s.run_count) || 0,
      policy: s.policy || '',
      source: s.source || '',
      comment: s.comment || '',
    }));

    res.json(data.length > 0 ? data : []);
  } catch (err) { sendError(res, err); }
});

// /api/backups: see BACKUPS (item 16) below.

// ========== IP ADDRESSES ==========

app.get('/api/ip-addresses', setupGuard(async (req, res, conn) => {
  const rows = await rosPrintWithIds(conn, '/ip address');
  res.json(rows.map(a => ({
    id: a.id || '', address: a.address || '', network: a.network || '', interface: a.interface || '',
    disabled: !!a.disabled, dynamic: !!a.dynamic, comment: a.comment || '',
  })));
}));

app.post('/api/ip-addresses/add', setupGuard(async (req, res, conn) => {
  const { address, interface: iface, comment } = req.body;
  const addr = V.cidr(address, 'Address', { requirePrefix: true });
  const ifc = V.name(iface, 'Interface');
  await rosRun(conn, `/ip address add address=${addr} interface=${ifc}${comment ? ` comment=${V.text(comment, 'Comment')}` : ''}`, 'Add address');
  res.json({ success: true, message: 'IP address added' });
}));

// Body: { id, address } — address is what the user saw, checked before removing.
app.post('/api/ip-addresses/remove', setupGuard(async (req, res, conn) => {
  const { id, address } = req.body;
  await rosById(conn, '/ip address', 'remove', id, { check: { prop: 'address', value: V.cidr(address, 'Address') }, step: 'Remove address' });
  res.json({ success: true, message: 'IP address removed' });
}));

// ========== ROUTES ==========

app.get('/api/routes', setupGuard(async (req, res, conn) => {
  const rows = await rosPrintWithIds(conn, '/ip route');
  res.json(rows.map(r => ({
    id: r.id || '', destination: r.dst_address || '', gateway: r.gateway || '', distance: r.distance || '0',
    disabled: !!r.disabled, dynamic: !!r.dynamic, active: !!r.active, comment: r.comment || '',
  })));
}));

app.post('/api/routes/add', setupGuard(async (req, res, conn) => {
  const { destination, gateway, distance, comment } = req.body;
  const dst = V.cidr(destination, 'Destination');
  const gwRaw = String(gateway ?? '').trim();
  const gw = ipv4Re.test(gwRaw) ? gwRaw : V.name(gwRaw, 'Gateway (IP address or interface)');
  let cmd = `/ip route add dst-address=${dst} gateway=${gw}`;
  if (distance !== undefined && distance !== '') cmd += ` distance=${V.int(distance, 'Distance', 1, 255)}`;
  if (comment) cmd += ` comment=${V.text(comment, 'Comment')}`;
  await rosRun(conn, cmd, 'Add route');
  res.json({ success: true, message: 'Route added' });
}));

// Body: { id, destination } — checked against dst-address before removing.
app.post('/api/routes/remove', setupGuard(async (req, res, conn) => {
  const { id, destination } = req.body;
  await rosById(conn, '/ip route', 'remove', id, { check: { prop: 'dst-address', value: V.cidr(destination, 'Destination') }, step: 'Remove route' });
  res.json({ success: true, message: 'Route removed' });
}));

// ========== DNS ==========

app.get('/api/dns', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const output = await conn.execute('/ip dns print');
    const kv = parseRouterOSKeyValue(output)[0] || {};

    res.json({
      servers: (kv.servers || '').split(',').map(s => s.trim()).filter(Boolean),
      allowRemoteRequests: kv.allow_remote_requests === 'yes',
      cacheSize: parseInt(kv.cache_size) || 2048,
      cacheMaxTtl: kv.cache_max_ttl || '1w',
      comment: kv.comment || '',
    });
  } catch (err) { sendError(res, err); }
});

app.post('/api/dns/update', setupGuard(async (req, res, conn) => {
  const { servers, allowRemoteRequests, flush } = req.body;
  if (flush) {
    await rosRun(conn, '/ip dns cache flush', 'Flush DNS cache');
    return res.json({ success: true, message: 'DNS cache flushed' });
  }
  if (!Array.isArray(servers) || servers.length === 0 || servers.length > 10) throw badInput('Give 1 to 10 DNS servers');
  const list = servers.map(x => { const t = String(x).trim(); if (ipv4Re.test(t) || net.isIPv6(t)) return t; throw badInput(`DNS server "${t.slice(0, 50)}" is not an IP address`); });
  // Answering DNS for others is only safe together with the WAN port-53 drop (item 7).
  if (allowRemoteRequests) {
    const steps = [];
    await ensureDnsFoundation(conn, steps);
  }
  await rosRun(conn, `/ip dns set servers=${list.join(',')}${allowRemoteRequests ? '' : ' allow-remote-requests=no'}`, 'Save DNS servers');
  res.json({ success: true, message: 'DNS settings updated' });
}));

// ========== NAT ==========

app.get('/api/nat', setupGuard(async (req, res, conn) => {
  const rows = await rosPrintWithIds(conn, '/ip firewall nat');
  res.json(rows.map(r => ({
    id: r.id || '', chain: r.chain || '', action: r.action || '', protocol: r.protocol || '',
    srcAddress: r.src_address || '', dstAddress: r.dst_address || '', dstPort: r.dst_port || '',
    toAddresses: r.to_addresses || '', toPort: r.to_ports || '', inInterface: r.in_interface || '',
    outInterface: r.out_interface || '', inList: r.in_interface_list || '', outList: r.out_interface_list || '',
    disabled: !!r.disabled, dynamic: !!r.dynamic, comment: r.comment || '',
  })));
}));

app.post('/api/nat/add', setupGuard(async (req, res, conn) => {
  const { chain, action, protocol, srcAddress, dstAddress, dstPort, toAddresses, toPort, inInterface, outInterface, comment } = req.body;
  if (['masquerade', 'src-nat'].includes(action) && chain !== 'srcnat') throw badInput(`${action} works in the chain srcnat only`);
  if (['dst-nat', 'redirect'].includes(action)) {
    if (chain !== 'dstnat') throw badInput(`${action} works in the chain dstnat only`);
    // Without this, every website a device opens would end up at the router or at one device.
    if (!dstPort && !dstAddress && !(action === 'dst-nat' && inInterface)) throw badInput(`Give a port. Without one, ${action} would catch all traffic, and the internet stops for everybody`);
    if (action === 'dst-nat' && !toAddresses && !toPort) throw badInput('Give the address of the device this goes to');
  }
  let cmd = `/ip firewall nat add chain=${V.oneOf(chain, ['srcnat', 'dstnat'], 'Chain')} action=${V.oneOf(action, ['masquerade', 'src-nat', 'dst-nat', 'netmap', 'redirect', 'accept'], 'Action')}`;
  if (protocol)    cmd += ` protocol=${V.oneOf(protocol, ['tcp', 'udp', 'icmp'], 'Protocol')}`;
  if (srcAddress)  cmd += ` src-address=${V.addrOrRange(srcAddress, 'Source address')}`;
  if (dstAddress)  cmd += ` dst-address=${V.addrOrRange(dstAddress, 'Destination address')}`;
  if ((dstPort || toPort) && !protocol) throw badInput('Ports need a protocol (tcp or udp)');
  if (dstPort)     cmd += ` dst-port=${V.portList(dstPort, 'Destination port')}`;
  if (toAddresses) cmd += ` to-addresses=${V.addrOrRange(toAddresses, 'To address')}`;
  if (toPort)      cmd += ` to-ports=${V.portList(toPort, 'To port')}`;
  if (inInterface) cmd += ` in-interface=${V.name(inInterface, 'In interface')}`;
  if (outInterface) cmd += ` out-interface=${V.name(outInterface, 'Out interface')}`;
  if (comment)     cmd += ` comment=${V.text(comment, 'Comment')}`;
  await rosRun(conn, cmd, 'Add NAT rule');
  res.json({ success: true, message: 'NAT rule added' });
}));

// Body: { id, chain, action } — checked before removing.
app.post('/api/nat/remove', setupGuard(async (req, res, conn) => {
  const { id, action } = req.body;
  await rosById(conn, '/ip firewall nat', 'remove', id, { check: { prop: 'action', value: V.oneOf(action, ['masquerade', 'src-nat', 'dst-nat', 'netmap', 'redirect', 'accept', 'same', 'jump', 'return', 'passthrough', 'log', 'endpoint-independent-nat'], 'Action') }, step: 'Remove NAT rule' });
  res.json({ success: true, message: 'NAT rule removed' });
}));

// ========== DNS STATIC ENTRIES ==========

app.get('/api/dns/static', setupGuard(async (req, res, conn) => {
  const rows = await rosPrintWithIds(conn, '/ip dns static');
  res.json(rows.map(r => ({
    id: r.id || '', name: r.name || r.regexp || '', address: r.address || r.data || r.cname || '', ttl: r.ttl || '',
    type: r.type || 'A', disabled: !!r.disabled, matchSubdomain: r.match_subdomain === 'yes', comment: r.comment || '',
  })));
}));

app.post('/api/dns/static/add', setupGuard(async (req, res, conn) => {
  const { name, address, type = 'A', ttl, comment, matchSubdomain } = req.body;
  const host = V.hostname(name, 'Name');
  const t = V.oneOf(type, ['A', 'AAAA', 'CNAME'], 'Type');
  let value;
  if (t === 'A' && String(address || '').trim() === '0.0.0.0') { // the usual way to say "block this name"
    await blockDnsName(conn, host, comment ? String(comment).slice(0, 255) : '');
    return res.json({ success: true, message: `${host} is blocked` });
  }
  if (t === 'A') value = `address=${V.ipv4(address, 'Address')}`;
  else if (t === 'AAAA') { const a = String(address || '').trim(); if (!net.isIPv6(a)) throw badInput('Address must be an IPv6 address'); value = `address=${a} type=AAAA`; }
  else value = `cname=${V.hostname(address, 'CNAME target')} type=CNAME`;
  let cmd = `/ip dns static add name="${host}" ${value}`;
  if (matchSubdomain) cmd += ' match-subdomain=yes';
  if (ttl) cmd += ` ttl=${V.duration(ttl, 'TTL')}`;
  if (comment) cmd += ` comment=${V.text(comment, 'Comment')}`;
  await rosRun(conn, cmd, 'Add DNS entry');
  res.json({ success: true, message: `DNS entry for ${host} added` });
}));

// Body: { id, name } — checked before removing.
app.post('/api/dns/static/remove', setupGuard(async (req, res, conn) => {
  const { id, name } = req.body;
  await rosById(conn, '/ip dns static', 'remove', id, { check: { prop: 'name', value: String(name ?? '').slice(0, 253) }, step: 'Remove DNS entry' });
  res.json({ success: true, message: 'DNS entry removed' });
}));

// ========== MASQUERADE ==========

app.get('/api/masquerade', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const rules = await printRows(conn, '/ip firewall nat');

    const all = rules.filter(r => r.action === 'masquerade'), masq = all.find(r => !truthy(r.disabled)) || all[0];
    if (masq) {
      res.json({
        enabled: !truthy(masq.disabled),
        srcAddress: masq.src_address || '',
        outInterface: masq.out_interface || masq.out_interface_list || '',
        protocols: masq.protocol ? [masq.protocol] : [],
        comment: masq.comment || '',
      });
    } else {
      res.json({ enabled: false, srcAddress: '', outInterface: '', protocols: [], comment: '' });
    }
  } catch (err) { sendError(res, err); }
});

app.post('/api/masquerade/toggle', setupGuard(async (req, res, conn) => {
  const enabled = V.bool(req.body.enabled);
  const rules = (await rosPrintWithIds(conn, '/ip firewall nat', { where: { action: 'masquerade' } })).filter(r => !truthy(r.dynamic));
  if (!rules.length) throw conflict('There is no masquerade rule on this router. Add one with Quick Setup or NAT → Add.');
  const on = rules.filter(r => !truthy(r.disabled));
  // Sharing already on: a rule that is off was switched off by the owner, and stays off.
  const change = enabled ? (on.length ? [] : rules) : on;
  if (change.some(r => !r.id)) throw new Error('The NAT rules changed while they were read. Try again.');
  for (const r of change) await rosRun(conn, `/ip firewall nat set ${r.id} disabled=${enabled ? 'no' : 'yes'}`, 'Masquerade');
  const n = change.length;
  res.json({ success: true, changed: n, message: n ? `Internet sharing (masquerade) is ${enabled ? 'on' : 'off'}: ${n} rule${n === 1 ? '' : 's'} changed` : `Internet sharing (masquerade) was already ${enabled ? 'on' : 'off'}` });
}));

// ========== HOTSPOT ==========

app.get('/api/hotspot', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);

    const [hotspots, active, profiles] = await Promise.all([
      printRows(conn, '/ip hotspot'), rosPrintSafe(conn, '/ip hotspot active'), rosPrintSafe(conn, '/ip hotspot user profile'),
    ]);
    res.json({
      enabled: hotspots.some(h => !truthy(h.disabled)),
      activeUsers: active.length,
      profiles: profiles.map(p => p.name || 'default'),
    });
  } catch (err) { sendError(res, err); }
});

app.get('/api/hotspot/users', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const users = await rosPrintWithIds(conn, '/ip hotspot user');

    // Fetch active sessions to enrich with live IP and uptime
    const activeSessions = await rosPrintSafe(conn, '/ip hotspot active');

    const hsData = users.map(u => {
      const active = activeSessions.find(a => a.user === u.name);
      return {
        id:       u.id || '',
        name:     u.name || '',
        type:     'hotspot',
        profile:  u.profile || 'default',
        disabled: !!u.disabled,
        comment:  u.comment || '',
        address:  active?.address || '',
        uptime:   active?.uptime  || '',
        bytesIn:  toCount(active?.bytes_in),
      };
    });

    // Also merge PPPoE secrets so the PPPoE tab has data
    const [secrets, pppActive] = await Promise.all([rosPrintSafe(conn, '/ppp secret'), rosPrintSafe(conn, '/ppp active')]);
    const pppoeData = secrets.map(p => {
      const active = pppActive.find(a => a.name === p.name);
      return {
        id: p.name || '', name: p.name || '', type: 'pppoe', service: !p.service || p.service === 'any' ? 'any login' : p.service, profile: p.profile || 'default',
        disabled: truthy(p.disabled), comment: p.comment || '',
        address: active?.address || '', uptime: active?.uptime || '', bytesIn: 0,
      };
    });

    res.json([...hsData, ...pppoeData]);
  } catch (err) { sendError(res, err); }
});

app.post('/api/hotspot/user/add', setupGuard(async (req, res, conn) => {
  const { username, password, profile, comment } = req.body;
  if (!username) throw badInput('Username required');
  let cmd = `/ip hotspot user add name=${V.text(username, 'Username', 64)} password=${V.secret(password, 'Password', { min: 1, max: 64 })} profile=${profile ? V.name(profile, 'Profile') : 'default'}`;
  if (comment) cmd += ` comment=${V.text(comment, 'Comment')}`;
  await rosRun(conn, cmd, 'Add hotspot user');
  res.json({ success: true, message: 'Hotspot user added' });
}));

// Body: hotspot { id, name, type:'hotspot' } (id + name check) · pppoe { id: <secret name>, type:'pppoe' }
app.post('/api/hotspot/user/remove', setupGuard(async (req, res, conn) => {
  const { id, name, type } = req.body;
  if (type === 'pppoe') {
    const n = String(id ?? '');
    if (!n || n.length > 64) throw badInput('PPPoE user name required');
    const count = await conn.execute(`:put [:len [/ppp secret find name="${rosEscape(n)}"]]`);
    if (!(parseInt(count, 10) > 0)) throw conflict('That PPPoE user no longer exists on the router. Reload the list.');
    await rosRun(conn, `/ppp secret remove [find name="${rosEscape(n)}"]`, 'Remove PPPoE user');
  } else {
    await rosById(conn, '/ip hotspot user', 'remove', id, { check: { prop: 'name', value: String(name ?? '') }, step: 'Remove hotspot user' });
  }
  res.json({ success: true });
}));

// Login page, packages and vouchers: lib/hotspot.js
app.get('/api/hotspot/view', setupGuard(async (req, res, conn) => { res.json(await hotspot.view(conn)); }));
app.post('/api/hotspot/setup', setupGuard(async (req, res, conn) => { res.json(await hotspot.setup(conn)); }));
app.post('/api/hotspot/off', setupGuard(async (req, res, conn) => { res.json(await hotspot.off(conn)); }));
app.post('/api/hotspot/package', setupGuard(async (req, res, conn) => {
  const { id, name, down, up, devices } = req.body; res.json(await hotspot.savePackage(conn, { id: id && V.id(id), name, down, up, devices }));
}));
app.post('/api/hotspot/package/remove', setupGuard(async (req, res, conn) => { const { id, name } = req.body; res.json(await hotspot.removePackage(conn, { id: V.id(id), name })); }));
app.post('/api/hotspot/user/set', setupGuard(async (req, res, conn) => {
  const { id, name, password, package: pack, note, disabled } = req.body; res.json(await hotspot.setUser(conn, { id: V.id(id), name, password, package: pack, note, disabled }));
}));
app.post('/api/hotspot/user/disconnect', setupGuard(async (req, res, conn) => { res.json(await hotspot.disconnect(conn, { name: req.body.name })); }));
app.post('/api/hotspot/vouchers', setupGuard(async (req, res, conn) => { const { count, package: pack, hours, gb } = req.body; res.json(await hotspot.vouchers(conn, { count, package: pack, hours, gb })); }));
app.post('/api/hotspot/vouchers/clean', setupGuard(async (req, res, conn) => { res.json(await hotspot.clean(conn, { batch: typeof req.body.batch === 'string' ? req.body.batch : '' })); }));

// ========== PPPOE SERVER: lib/pppoe.js ==========

app.get('/api/pppoe', setupGuard(async (req, res, conn) => { res.json(await pppoe.view(conn)); }));
app.post('/api/pppoe/setup', setupGuard(async (req, res, conn) => { res.json(await pppoe.setup(conn, { place: String(req.body.place ?? '') })); }));
app.post('/api/pppoe/server', setupGuard(async (req, res, conn) => { res.json(await pppoe.server(conn, { id: V.id(req.body.id), on: V.bool(req.body.on) })); }));
app.post('/api/pppoe/remove', setupGuard(async (req, res, conn) => { res.json(await pppoe.remove(conn)); }));
app.post('/api/pppoe/package', setupGuard(async (req, res, conn) => { const { id, name, down, up } = req.body; res.json(await pppoe.savePackage(conn, { id: id && V.id(id), name, down, up })); }));
app.post('/api/pppoe/package/remove', setupGuard(async (req, res, conn) => { const { id, name } = req.body; res.json(await pppoe.removePackage(conn, { id: V.id(id), name })); }));
app.post('/api/pppoe/customer/add', setupGuard(async (req, res, conn) => { const { name, password, package: pack, note } = req.body; res.json(await pppoe.addCustomer(conn, { name, password, package: pack, note })); }));
app.post('/api/pppoe/customer/set', setupGuard(async (req, res, conn) => { const { id, name, password, package: pack, note } = req.body; res.json(await pppoe.setCustomer(conn, { id: V.id(id), name, password, package: pack, note })); }));
app.post('/api/pppoe/customer/pause', setupGuard(async (req, res, conn) => { const { id, name, disabled } = req.body; res.json(await pppoe.pause(conn, { id: V.id(id), name, disabled: V.bool(disabled) })); }));
app.post('/api/pppoe/customer/remove', setupGuard(async (req, res, conn) => { const { id, name } = req.body; res.json(await pppoe.removeCustomer(conn, { id: V.id(id), name })); }));
app.post('/api/pppoe/customer/disconnect', setupGuard(async (req, res, conn) => { res.json(await pppoe.disconnect(conn, { name: req.body.name })); }));

// ========== SCRIPT EXECUTION ==========

const scriptExecutions = new Map();

app.post('/api/scripts/execute', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { scriptName } = req.body;
    if (!scriptName || typeof scriptName !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(scriptName)) {
      return res.status(400).json({ error: 'Invalid script name format' });
    }
    // Verify the script actually exists on the router before running
    const conn = getConnection(sessionId);
    const existing = await printRows(conn, '/system script');
    if (!existing.some(s => s.name === scriptName)) {
      return res.status(404).json({ error: `Script "${scriptName}" not found on router` });
    }

    const executionId = newSecureId();
    const execution = {
      executionId, scriptName, status: 'running',
      output: '', exitCode: null, startedAt: Date.now(), sessionId,
    };
    scriptExecutions.set(executionId, execution);

    (async () => {
      try {
        execution.output = await conn.execute(`/system script run [find name="${rosEscape(scriptName)}"]`);
        const failed = rosError(execution.output);
        if (!execution.output) execution.output = '(script completed — no output)';
        execution.status = failed ? 'error' : 'done';
        execution.exitCode = failed ? 1 : 0;
      } catch (err) {
        execution.output = `Error: ${err.message}`;
        execution.status = 'error';
        execution.exitCode = 1;
      }
    })();

    res.json({ executionId, status: 'queued' });
  } catch (err) { sendError(res, err); }
});

app.get('/api/scripts/:executionId/output', (req, res) => {
  try {
    const execution = scriptExecutions.get(req.params.executionId);
    if (!sessions.has(req.headers['x-session-id'])) return res.status(401).json({ error: 'Invalid session' });
    if (!execution || execution.sessionId !== req.headers['x-session-id']) return res.status(404).json({ error: 'Execution not found' });

    const elapsed = Date.now() - execution.startedAt;
    res.json({
      executionId: execution.executionId,
      status: execution.status,
      output: execution.output,
      exitCode: execution.exitCode,
      elapsed,
    });

    if (elapsed > 600000) scriptExecutions.delete(req.params.executionId);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== TRAFFIC & DIAGNOSTICS ==========

app.get('/api/traffic', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const data = await fetchTraffic(sessionId, getConnection(sessionId));
    // Slice by requested range: 1m=12pts(60s), 5m=60pts, 15m=180pts(default)
    const range = req.query.range || '5m';
    const pts = range === '1m' ? 12 : range === '5m' ? 60 : 180;
    const slice = arr => arr.slice(-pts);
    const perIfaceSliced = {};
    for (const [name, pi] of Object.entries(data.perIface || {})) {
      perIfaceSliced[name] = { rx: slice(pi.rx), tx: slice(pi.tx) };
    }
    res.json({ rx: slice(data.rx), tx: slice(data.tx), perIface: perIfaceSliced });
  } catch (err) { sendError(res, err); }
});

// Most active devices right now: open connections per LAN address from the router's
// connection table, plus the bytes those open connections have carried so far
// (orig-bytes = sent by the device, repl-bytes = received). Not a live speed.
app.get('/api/top-talkers', setupGuard(async (req, res, conn) => {
  const [leases, conns] = await Promise.all([printRows(conn, '/ip dhcp-server lease'), printRows(conn, '/ip firewall connection')]);
  const byIp = new Map();
  for (const c of conns) {
    const ip = hostOf(c.src_address);
    if (!ipv4Re.test(ip)) continue;
    const e = byIp.get(ip) || { connections: 0, up: 0, down: 0 };
    e.connections++; e.up += rosNumber(c.orig_bytes); e.down += rosNumber(c.repl_bytes);
    byIp.set(ip, e);
  }
  const data = leases.filter(l => l.address && byIp.has(l.address)).map(l => ({
    ip: l.address, mac: l.mac_address || '', host: l.comment || l.host_name || '', ...byIp.get(l.address),
  })).sort((a, b) => (b.up + b.down) - (a.up + a.down) || b.connections - a.connections).slice(0, 5);
  res.json(data);
}));

// ---------- Safe search (one-click) ----------
// Answers Google and YouTube look-ups with their "forced SafeSearch / Restricted" address.
// Only works for devices that use the router for DNS (the DNS foundation redirects plain
// DNS to it); browsers using DNS-over-HTTPS bypass it.
const SAFE_SEARCH_TAG = 'xplobox-safesearch';
const SAFE_SEARCH_HOSTS = [
  ['www.google.com', '216.239.38.120'], ['google.com', '216.239.38.120'],
  ['www.youtube.com', '216.239.38.120'], ['m.youtube.com', '216.239.38.120'], ['youtube.com', '216.239.38.120'],
];
app.get('/api/dns/safe-search', setupGuard(async (req, res, conn) => {
  const rows = await rosPrintSafe(conn, '/ip dns static');
  res.json({ enabled: rows.some(r => r.comment === SAFE_SEARCH_TAG) });
}));
app.post('/api/dns/safe-search', setupGuard(async (req, res, conn) => {
  const enabled = V.bool(req.body.enabled, 'enabled');
  await rosRun(conn, `/ip dns static remove [find comment="${SAFE_SEARCH_TAG}"]`, 'Remove safe-search entries');
  if (enabled) {
    const steps = [];
    await ensureDnsFoundation(conn, steps);
    try {
      for (const [name, addr] of SAFE_SEARCH_HOSTS) {
        await rosRun(conn, `/ip dns static add name="${name}" address=${addr} type=A comment="${SAFE_SEARCH_TAG}"`, `Safe search ${name}`);
      }
    } catch (err) {
      try { await conn.execute(`/ip dns static remove [find comment="${SAFE_SEARCH_TAG}"]`); err.message += ' (partial changes were removed)'; } catch {}
      throw err;
    }
  }
  try { await conn.execute('/ip dns cache flush'); } catch {}
  res.json({ success: true, enabled });
}));


// Public liveness check: deliberately no version number (don't help anyone fingerprint it).
// The packaged program asks with its own random id to tell its running copy from any other server.
let instanceId = process.env.XPLOBOX_INSTANCE || null;
const isOwner = (req) => !!instanceId && req.headers['x-xplobox-instance'] === instanceId;
// The built-in help (lib/help): the same for everybody, also before a login.
app.get('/api/help', (req, res) => { res.set('Cache-Control', 'no-cache'); res.json({ articles: help.forPage() }); });
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), ...(isOwner(req) ? { instance: true } : {}) });
});
// `XploBox --stop` and stop.bat: Windows has no polite way to end a program from outside.
app.post('/api/stop', (req, res) => {
  if (!isOwner(req)) return res.status(404).json({ error: 'Unknown API endpoint' });
  res.json({ stopping: true }); lifecycle.stop();
});

// Only as XploBox.exe (lib/launcher.js): no console to close, so the page can end the program.
let program = null;
// A second double-click opens one more window: don't stop in this moment.
app.post('/api/window', (req, res) => {
  if (!isOwner(req) || !program) return res.status(404).json({ error: 'Unknown API endpoint' });
  res.json({ ok: true, opening: !!program.expectWindow() });
});
app.post('/api/app/stop', (req, res) => {
  const sid = req.headers['x-session-id'];
  if (!sid || !sessions.has(sid)) return res.status(401).json({ error: 'Invalid session' });
  if (!program || !isLoopbackReq(req)) return res.status(403).json({ error: 'XploBox can only be stopped on the computer it runs on.' });
  res.json({ stopping: true }); lifecycle.stop();
});
// Why the program must go on after its window was closed; '' when nobody needs it.
const neededBy = () => (live && live.wss.clients.size ? 'page' : monitor && monitor.keeps() ? 'watching' : '');

app.get('/api/app-info', (req, res) => {
  const sid = req.headers['x-session-id'];
  if (!sid || !sessions.has(sid)) return res.status(401).json({ error: 'Invalid session' });
  res.json({ app: 'XploBox', version: APP_VERSION, kind: appUpdate.kind, canStop: !!program && isLoopbackReq(req) });
});
const appUpdate = createAppUpdate({ current: APP_VERSION, packaged });
// Only when somebody presses "Look for a new version". See lib/app-update.js.
app.get('/api/app-update', async (req, res) => {
  const sid = req.headers['x-session-id'];
  if (!sid || !sessions.has(sid)) return res.status(401).json({ error: 'Invalid session' });
  try { return res.json(await appUpdate.look()); } catch (err) { return sendError(res, err); }
});

// What to send when something doesn't work: see lib/problem-report.js. Shown to the user, sent nowhere.
app.get('/api/problem-report', setupGuard(async (req, res, conn, session) => {
  const [r, ident] = await Promise.all([conn.execute('/system resource print'), conn.execute('/system identity print')].map(p => p.then(t => parseRouterOSKeyValue(t)[0] || {}, () => ({}))));
  res.json({ text: problemReport({
    version: APP_VERSION, packaged, uptimeSeconds: process.uptime(), errors: lifecycle.errors(), changes: changeLog.list({ router: session.host, limit: 200 }),
    router: { model: r.board_name, version: r.version, architecture: r.architecture_name, connection: session.connectionType }, known: [session.host, session.username.length > 3 && session.username !== 'admin' ? session.username : '', ident.name],
  }) });
}));

// ========== ROUTEROS UPDATES ==========

function parseVersion(v) {
  const m = String(v || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  return m ? [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3] || '0', 10)] : null;
}
function versionNewer(a, b) { // is a newer than b?
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

async function readUpdateInfo(conn, { check = false } = {}) {
  if (check) {
    let out = await conn.execute('/system package update check-for-updates once');
    if (rosError(out)) out = await conn.execute('/system package update check-for-updates');
  }
  const upd = parseRouterOSKeyValue(await conn.execute('/system package update print'))[0] || {};
  const rb = parseRouterOSKeyValue(await conn.execute('/system routerboard print'))[0] || {};
  const installed = upd.installed_version || '';
  const latest = upd.latest_version || '';
  return {
    channel: upd.channel || 'stable',
    installed,
    latest,
    status: upd.status || '',
    updateAvailable: !!latest && versionNewer(latest, installed),
    firmware: { current: rb.current_firmware || '', upgrade: rb.upgrade_firmware || '', upgradeAvailable: !!rb.upgrade_firmware && versionNewer(rb.upgrade_firmware, rb.current_firmware) },
  };
}

app.get('/api/system/update', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await readUpdateInfo(getConnection(sessionId), { check: req.query.check === '1' }));
  } catch (err) { sendError(res, err); }
});

// Download and install the latest RouterOS. The MikroTik reboots when done (about 2-5 minutes).
app.post('/api/system/update/install', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    if (req.body.confirm !== true) return res.status(400).json({ error: 'Confirmation required' });
    const conn = getConnection(sessionId);
    const info = await readUpdateInfo(conn, { check: true });
    if (!info.updateAvailable) return res.json({ success: false, message: `RouterOS ${info.installed} is already the latest (${info.channel} channel).` });

    // Safety net first: a binary backup and a text export snapshot.
    const backup = await runSafetyBackup(conn, 'xplobox-before-update');
    if (!backup.ok && req.body.withoutBackup !== true) {
      return res.status(409).json({ error: `Not updated: the safety backup could not be saved (${backup.out}). Often the MikroTik's storage is full: delete old files under Backup and try again.`, backupFailed: true });
    }
    try { await takeConfigSnapshot(conn, sessionId, `before RouterOS ${info.latest}`); } catch {}

    // Install reboots the router, so the command may never return. A refusal comes back at once.
    const refused = await Promise.race([
      conn.execute('/system package update install').then(out => (rosError(out) ? rosErrorLine(out) : (/ERROR:.*/.exec(out) || [null])[0]), () => null),
      new Promise(done => setTimeout(done, 4000, null)),
    ]);
    if (refused) return res.status(500).json({ error: `The MikroTik did not start the update: ${refused}` });
    res.json({ success: true, message: `Installing RouterOS ${info.latest}. The MikroTik will reboot; reconnect in about 3 minutes.`, backupName: backup.ok ? backup.name : null, backupEncrypted: backup.ok ? backup.encrypted : null });
  } catch (err) { sendError(res, err); }
});

// ========== INTERFACE TOGGLE ==========

// The interface XploBox reaches the router through can't be disabled from here:
// that would cut this very connection (lockout).
app.post('/api/interfaces/toggle', setupGuard(async (req, res, conn) => {
  const { name, disable } = req.body;
  const n = V.name(name, 'Interface');
  if (V.bool(disable)) {
    const ownIf = await interfaceForRouterAddress(conn, sessions.get(req.headers['x-session-id']));
    if (ownIf && ownIf === n) throw conflict(`"${n}" carries this XploBox connection. Disabling it would disconnect you. Use another port or WinBox if you really need to.`);
  }
  const action = V.bool(disable) ? 'disable' : 'enable';
  const count = await conn.execute(`:put [:len [/interface find name="${n}"]]`);
  if (!(parseInt(count, 10) > 0)) throw badInput(`No interface named "${n}"`);
  await rosRun(conn, `/interface ${action} [find name="${n}"]`, `${action} ${n}`);
  res.json({ success: true, message: `Interface "${n}" ${action}d` });
}));

// Which router interface owns the address XploBox connected to (null if unknown).
async function interfaceForRouterAddress(conn, session) {
  try {
    if (session && session.connectionType === 'mac') {
      const at = (await rosPrintSafe(conn, '/interface')).filter(i => String(i.mac_address || '').toUpperCase() === session.host);
      const bridge = at.find(i => i.type === 'bridge');
      if (bridge || !at.length) return bridge ? bridge.name : null;
      return ((await rosPrintSafe(conn, '/interface bridge port')).find(p => p.interface === at[0].name) || {}).bridge || at[0].name;
    }
    if (!session || !ipv4Re.test(session.host)) return null;
    const rows = await rosPrintSafe(conn, '/ip address');
    const hit = rows.find(r => String(r.address || '').split('/')[0] === session.host);
    if (!hit) return null;
    // A bridge port can't be told apart cheaply; report the address's interface.
    return hit.interface || null;
  } catch { return null; }
}

// ========== INTERFACES — RENAME & MAC RESET ==========

app.post('/api/interfaces/rename', setupGuard(async (req, res, conn) => {
  const { name, newName } = req.body;
  const from = V.name(name, 'Interface');
  const to = V.name(newName, 'New name');
  const count = await conn.execute(`:put [:len [/interface find name="${from}"]]`);
  if (!(parseInt(count, 10) > 0)) throw badInput(`No interface named "${from}"`);
  await rosRun(conn, `/interface set [find name="${from}"] name="${to}"`, 'Rename interface');
  res.json({ success: true, message: `Renamed ${from} → ${to}` });
}));

app.post('/api/interfaces/reset-mac', setupGuard(async (req, res, conn) => {
  const n = V.name(req.body.name, 'Interface');
  const count = await conn.execute(`:put [:len [/interface ethernet find name="${n}"]]`);
  if (!(parseInt(count, 10) > 0)) throw badInput(`"${n}" is not an Ethernet port`);
  await rosRun(conn, `/interface ethernet reset-mac-address [find name="${n}"]`, 'Reset MAC address');
  res.json({ success: true, message: `MAC address reset for ${n}` });
}));

// ========== SCRIPTS — ADD/REMOVE ==========

const SCRIPT_POLICIES = ['ftp', 'reboot', 'read', 'write', 'policy', 'test', 'password', 'sniff', 'sensitive', 'romon'];
app.post('/api/scripts/add', setupGuard(async (req, res, conn) => {
  const { name, source, policy } = req.body;
  const n = V.name(name, 'Script name');
  if (typeof source !== 'string' || !source.trim()) throw badInput('Script source required');
  if (source.length > 30000) throw badInput('Script is too long (max 30000 characters)');
  const pols = String(policy || 'read,write,policy,test').split(',').map(x => x.trim()).filter(Boolean);
  if (!pols.length || pols.some(x => !SCRIPT_POLICIES.includes(x))) throw badInput(`Policy must be a list of: ${SCRIPT_POLICIES.join(', ')}`);
  // Source is stored literally: rosEscape also escapes $ so variables aren't expanded now.
  const exists = parseInt(await conn.execute(`:put [:len [/system script find name="${n}"]]`), 10) > 0;
  const body = `policy=${pols.join(',')} source="${rosEscape(source)}"`;
  if (exists) await rosRun(conn, `/system script set [find name="${n}"] ${body}`, 'Update script');
  else await rosRun(conn, `/system script add name="${n}" ${body}`, 'Add script');
  res.json({ success: true, message: `Script "${n}" ${exists ? 'updated' : 'saved'}` });
}));

app.post('/api/scripts/remove', setupGuard(async (req, res, conn) => {
  const n = V.name(req.body.name, 'Script name');
  const count = await conn.execute(`:put [:len [/system script find name="${n}"]]`);
  if (!(parseInt(count, 10) > 0)) throw conflict(`Script "${n}" no longer exists. Reload the list.`);
  await rosRun(conn, `/system script remove [find name="${n}"]`, 'Remove script');
  res.json({ success: true, message: `Script "${n}" removed` });
}));

// ========== USERS — /user management (RouterOS top-level, NOT /ip user) ==========

// The routes are added further down, when everything they need exists: lib/users.js, lib/logins.js.

// ========== FIREWALL — SERVICE BLOCK/UNBLOCK ==========

// RouterOS sends errors as stdout text (conn.execute always resolves).
// This detects RouterOS application errors in command output.
function rosError(output) {
  return /^\s*(failure|bad (?:command|parameter|argument)|no such item|syntax error|input does not match|invalid value|expected |ambiguous value|not enough permissions|value of .* out of range|missing value|unknown parameter|already have|couldn't|could not|cannot )/im.test(String(output || ''));
}

// A RouterOS command that the router refused. The message is the router's own first error
// line, never the command (which can contain passwords or secrets).
class RouterError extends Error {
  constructor(message, step) { super(message); this.name = 'RouterError'; this.step = step; }
}
function rosErrorLine(output) {
  const line = String(output || '').split('\n').map(l => l.trim()).find(l => rosError(l));
  // The API adds a second "failure:", RouterOS 7.2x adds "(/ip/address/add; line 1)".
  return (line || 'the router refused the command').replace(/^(failure:\s*)+/i, '').replace(/\s*\((?:\/[^()]*;\s*)?line \d+[^()]*\)$/, '').slice(0, 200);
}
// Run a command; throw RouterError if RouterOS reports an error. `step` is a human label.
async function rosRun(conn, cmd, step) {
  const out = await conn.execute(cmd);
  if (rosError(out)) {
    const line = rosErrorLine(out);
    const e = new RouterError(`${step ? step + ': ' : ''}${line}`, step);
    if (/already (exists|have)|such name exists/i.test(line)) e.status = 409; // duplicate: user's request, not a router fault
    throw e;
  }
  return out;
}
// Honest error response for handlers: 401 for a dead session, 400 for bad input,
// 500 for router failures. Never echoes the command.
function sendError(res, err) {
  const msg = String(err && err.message || err);
  if (/Invalid or expired session/.test(msg)) return res.status(401).json({ error: msg });
  const id = res.req && res.req.headers['x-session-id']; // logged out while this request was still running
  if (id && !sessions.has(id) && !(err && err.status)) return res.status(401).json({ error: 'Invalid or expired session' });
  if (err && Number.isInteger(err.status) && ((err.status >= 400 && err.status < 500) || err.status === 502)) return res.status(err.status).json({ error: msg });
  if (lifecycle.isBug(err)) { lifecycle.logError('request', err); return res.status(500).json({ error: `Something went wrong inside XploBox (${msg}). Look at the router before you try again.` }); }
  return res.status(500).json({ error: msg });
}
function badInput(message) { const e = new Error(message); e.status = 400; return e; }
function conflict(message) { const e = new Error(message); e.status = 409; return e; }

// " place-before=<id of the first item>" (or of item `index`), or '' for an empty list.
// Uses internal ids, never console item numbers (those only exist after a print in the
// same console session, and the API has none).
async function placeBefore(conn, menu, index = 0) {
  // With FastTrack on, RouterOS shows its own counter rule at the top of filter and mangle;
  // nothing can be placed before that one.
  const rows = await rosPrintWithIds(conn, menu, index ? {} : { staticOnly: true });
  const row = rows[index];
  return row && row.id ? ` place-before=${row.id}` : (row ? ` place-before=${index}` : '');
}

// ---------- Input validation, one function per field class (item 12) ----------
// Every value from a request that reaches a RouterOS command goes through one of these.
// Each returns a string that is safe to paste into a command (validated token, or a
// quoted+escaped string) or throws a 400 with a message for the user.
const V = {
  // RouterOS internal id (*1A). SSH: from `:put [find]`; API: .id
  id(v) { const s = String(v ?? ''); if (!/^\*[0-9A-Fa-f]{1,8}$/.test(s)) throw badInput('Invalid item id. Reload the list and try again.'); return s; },
  // Names of interfaces, users, profiles, lists, scripts, queues
  name(v, label = 'Name') { const s = rosToken(String(v ?? '').trim()); if (!s) throw badInput(`${label}: use letters, digits and . _ @ - (1–64 characters)`); return s; },
  // Free text (comments, descriptions): always quoted and escaped
  text(v, label = 'Text', max = 255) {
    const s = String(v ?? '');
    if (s.length > max) throw badInput(`${label} is too long (max ${max} characters)`);
    return `"${rosEscape(s)}"`;
  },
  // Secret (passwords, keys): quoted and escaped; never echoed in errors
  secret(v, label = 'Password', { min = 0, max = 128 } = {}) {
    const s = String(v ?? '');
    if (s.length < min || s.length > max) throw badInput(`${label} must be ${min}–${max} characters`);
    if (/[\x00-\x1f\x7f]/.test(s)) throw badInput(`${label} contains control characters`);
    return `"${rosEscape(s)}"`;
  },
  ipv4(v, label = 'IP address') { const s = String(v ?? '').trim(); if (!ipv4Re.test(s)) throw badInput(`${label} must be an IPv4 address like 192.168.88.10`); return s; },
  cidr(v, label = 'Network', { requirePrefix = false } = {}) {
    const s = String(v ?? '').trim();
    const m = /^([^/]+)(?:\/(\d{1,2}))?$/.exec(s);
    if (!m || !ipv4Re.test(m[1]) || (m[2] !== undefined && +m[2] > 32) || (requirePrefix && m[2] === undefined)) throw badInput(`${label} must look like 192.168.88.0/24`);
    return s;
  },
  // Address or range "10.0.0.1-10.0.0.9" or CIDR
  addrOrRange(v, label = 'Address') {
    const s = String(v ?? '').trim();
    const r = /^(.+)-(.+)$/.exec(s);
    if (r && ipv4Re.test(r[1]) && ipv4Re.test(r[2])) return s;
    return V.cidr(s, label);
  },
  int(v, label, min, max) { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw badInput(`${label} must be a whole number from ${min} to ${max}`); return String(n); },
  port(v, label = 'Port') { return V.int(v, label, 1, 65535); },
  // "80", "80,443", "8000-8100"
  portList(v, label = 'Ports') {
    const s = String(v ?? '').replace(/\s+/g, '');
    const ok = s && s.length <= 100 && s.split(',').every(p => { const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(p); return m && +m[1] >= 1 && +m[1] <= 65535 && (!m[2] || (+m[2] >= +m[1] && +m[2] <= 65535)); });
    if (!ok) throw badInput(`${label} must be ports like 80,443 or 8000-8100`);
    return s;
  },
  mac(v, label = 'MAC address') { const m = normMac(v); if (!m) throw badInput(`${label} must look like AA:BB:CC:DD:EE:FF`); return m; },
  hostname(v, label = 'Domain') {
    const s = String(v ?? '').trim().toLowerCase().replace(/\.$/, '');
    if (s.length > 253 || !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) throw badInput(`${label} must be a domain like example.com`);
    return s;
  },
  oneOf(v, list, label) { const s = String(v ?? ''); if (!list.includes(s)) throw badInput(`${label} must be one of: ${list.join(', ')}`); return s; },
  // RouterOS time like 1d, 30m, 1h30m, 00:05:00, 1w
  duration(v, label = 'Time') { const s = String(v ?? '').trim(); if (!/^(\d{1,5}[wdhms])+$|^\d{1,2}:\d{2}:\d{2}$|^\d{1,6}$/.test(s)) throw badInput(`${label} must look like 30m, 1h, 1d or 00:05:00`); return s; },
  // Rate like 10M, 512k, 1G, or 10M/5M for queues
  rate(v, label = 'Speed') { const s = String(v ?? '').trim(); if (!/^\d{1,6}[kKMG]?(\/\d{1,6}[kKMG]?)?$/.test(s)) throw badInput(`${label} must look like 10M or 10M/5M`); return s; },
  bool(v) { return v === true || v === 'true' || v === 'yes' || v === 1; },
};

// SSH has no ".id" column in print output, so ids are read with `:put [<menu> find]`
// (works on RouterOS 6 and 7) and paired with `print terse` rows. If the counts differ
// (list changed between the two commands) rows come back without ids rather than wrong ones.
async function rosPrintWithIds(conn, menu, opts = {}) {
  const rows = await rosPrint(conn, menu, opts);
  if (conn instanceof RouterAPIConnection) return rows;
  const pathStr = menu.trim().replace(/\s+/g, ' ');
  const out = await conn.execute(`:put [${pathStr} find${rosWhere(opts, ' where ')}]`);
  if (rosError(out)) return rows;
  const ids = String(out).trim().split(/[;,\s]+/).filter(x => /^\*[0-9A-Fa-f]+$/.test(x));
  if (ids.length === rows.length) rows.forEach((r, i) => { r.id = ids[i]; });
  return rows;
}

// Counters of every item: Map(id → { bytes, packets, … }). RouterOS breaks `print stats terse` into several lines or
// makes a table of it, so each item is asked by itself, in one command. Empty when the menu is not there.
async function rosCounters(conn, menu, props) {
  const pathStr = menu.trim().replace(/\s+/g, ' ');
  if (conn instanceof RouterAPIConnection) return new Map((await rosPrintSafe(conn, menu, { stats: true })).map(r => [r.id, Object.fromEntries(props.map(p => [p, r[_normKey(p)]]))]));
  const out = await conn.execute(`:put [${pathStr} find]; :foreach i in=[${pathStr} find] do={${props.map(p => `:put [${pathStr} get $i ${p}]`).join('; ')}}`).catch(() => '');
  // First the ids, then one line for each value. An item that went away meanwhile: no numbers this time.
  const lines = String(out).replace(/\r/g, '').replace(/\n$/, '').split('\n'), ids = lines.filter(l => l.includes('*')).join(';').split(/[;,\s]+/).filter(x => /^\*[0-9A-Fa-f]+$/.test(x)), values = lines.filter(l => l.trim() && !l.includes('*')).map(l => l.trim());
  return new Map(values.length === ids.length * props.length ? ids.map((id, i) => [id, Object.fromEntries(props.map((p, k) => [p, values[i * props.length + k]]))]) : []);
}

// Remove (or set/enable/disable) one item by internal id, after checking it is still the
// item the user saw: `check` = { prop, value } compares a property first (409 if not).
async function rosById(conn, menu, action, id, { check = null, params = '', step = 'Change' } = {}) {
  const pathStr = menu.trim().replace(/\s+/g, ' ');
  const safeId = V.id(id);
  if (check) {
    let current;
    if (conn instanceof RouterAPIConnection) {
      if (!conn.isConnected) await conn.connect();
      const apiPath = '/' + pathStr.replace(/^\/+/, '').split(/[\/ ]+/).join('/') + '/print';
      const rows = await conn.send([apiPath, `?.id=${safeId}`, `=.proplist=${check.prop}`]).catch(() => []);
      const w = rows[0] && rows[0].find(x => x.startsWith(`=${check.prop}=`));
      current = rows.length ? (w ? w.slice(check.prop.length + 2) : '') : null;
    } else {
      const out = await conn.execute(`:put [${pathStr} get ${safeId} ${check.prop}]`);
      current = rosError(out) ? null : String(out).replace(/\r/g, '').replace(/\n$/, '');
    }
    if (current === null) throw conflict('That item no longer exists on the router. Reload the list.');
    if (String(current) !== String(check.value)) throw conflict('That item changed on the router since the list was loaded. Reload the list and try again.');
  }
  return rosRun(conn, `${pathStr} ${action} ${safeId}${params ? ' ' + params : ''}`, step);
}

// The newest RouterOS 7 lists open connections in /ip service too, under the same name, and refuses to change
// those. So the service itself is changed, by its internal id.
async function serviceAt(conn, name) {
  for (let i = 0; i < 3; i++) { // no ids when a connection came or went between the two questions
    const row = (await rosPrintWithIds(conn, '/ip service')).find(s => s.name === name && !truthy(s.dynamic));
    if (!row || row.id) return row ? row.id : `[find name="${rosEscape(name)}"]`;
  }
  throw new Error('The list of services changes all the time. Try again.');
}

// Wraps a handler that needs a logged-in router: (req, res, conn, session, sessionId).
// Errors become honest status codes via sendError (401 / 400 / 500).
function setupGuard(handler) {
  return async (req, res) => {
    try {
      const sessionId = req.headers['x-session-id'];
      if (!sessionId) return res.status(401).json({ error: 'No session' });
      const conn = getConnection(sessionId);
      await handler(req, res, conn, sessions.get(sessionId), sessionId);
    } catch (err) { sendError(res, err); }
  };
}

// Server-authoritative domain lists — never trust client-sent domains.
// match-subdomain=yes (RouterOS 7.6+) covers all subdomains per entry.
const BLOCK_SERVICE_DOMAINS = {
  youtube:   ['youtube.com', 'youtu.be', 'googlevideo.com', 'ytimg.com', 'ggpht.com', 'youtube-nocookie.com'],
  facebook:  ['facebook.com', 'fbcdn.net', 'fb.com'],
  instagram: ['instagram.com', 'cdninstagram.com', 'i.instagram.com'],
  whatsapp:  ['whatsapp.com', 'whatsapp.net', 'wa.me'],
  messenger: ['messenger.com', 'fbmessenger.com', 'm.me'],
  discord:   ['discord.com', 'discord.gg', 'discordapp.com', 'discordapp.net', 'discord.media'],
  twitter:   ['twitter.com', 'x.com', 't.co', 'twimg.com'],
  reddit:    ['reddit.com', 'redd.it', 'redditmedia.com', 'reddituploads.com', 'redditstatic.com'],
  twitch:    ['twitch.tv', 'twitchapps.com', 'jtvnw.net', 'twitchstatic.com'],
  tiktok:    ['tiktok.com', 'tiktokcdn.com', 'tiktokv.com', 'musical.ly', 'bytedance.com'],
  netflix:   ['netflix.com', 'nflxvideo.net', 'nflximg.net', 'nflxext.com', 'nflxso.net'],
  adult:     ['pornhub.com', 'xvideos.com', 'xnxx.com', 'xhamster.com', 'redtube.com', 'youporn.com'],
  torrents:  ['thepiratebay.org', '1337x.to', 'rarbg.to', 'nyaa.si', 'kickasstorrents.to', 'torrentgalaxy.to'],
  gambling:  ['bet365.com', 'pokerstars.com', '888casino.com', 'draftkings.com', 'fanduel.com', 'betway.com'],
  crypto:    ['coinhive.com', 'cryptoloot.pro', 'minero.cc', 'jsecoin.com'],
  snapchat:  ['snapchat.com', 'sc-static.net', 'snap.com', 'snapads.com'],
};

// Known stable IP CIDR ranges for mangle/IP blocking method.
// These supplement DNS blocking for clients that bypass DNS (hardcoded IPs, DoH, etc.)
const BLOCK_SERVICE_IPS = {
  youtube:   ['172.217.0.0/16', '142.250.0.0/15', '74.125.0.0/16', '64.233.160.0/19', '216.58.192.0/19'],
  facebook:  ['157.240.0.0/16', '179.60.192.0/22', '31.13.24.0/21', '129.134.0.0/17', '185.89.216.0/22'],
  instagram: ['157.240.0.0/16', '129.134.0.0/17'],
  whatsapp:  ['157.240.0.0/16', '179.60.192.0/22', '31.13.66.0/24'],
  messenger: ['157.240.0.0/16', '129.134.0.0/17'],
  discord:   ['162.159.128.0/17', '162.158.0.0/15', '104.16.0.0/13'],
  twitter:   ['104.244.42.0/23', '192.133.76.0/22', '199.16.156.0/22'],
  reddit:    ['151.101.0.0/16', '146.75.0.0/16'],
  twitch:    ['192.16.64.0/20', '192.16.80.0/21'],
  tiktok:    ['161.117.0.0/16', '43.152.0.0/14', '23.106.56.0/21'],
  netflix:   ['198.38.96.0/19', '198.45.48.0/20', '23.246.0.0/18', '37.77.184.0/21'],
  adult:     [],
  torrents:  [],
  gambling:  [],
  crypto:    [],
  snapchat:  ['52.22.0.0/16', '54.88.0.0/16', '35.168.0.0/13', '34.192.0.0/12'],
};

// Major CIDR aggregates per country for geo-blocking
const GEO_BLOCKS = {
  CN: { label: 'China',       ranges: ['1.0.1.0/24','1.0.2.0/23','1.0.8.0/21','1.0.32.0/19','36.0.0.0/11','39.0.0.0/9','42.0.0.0/9','49.0.0.0/10','58.0.0.0/11','101.0.0.0/9','106.0.0.0/8','110.0.0.0/9','112.0.0.0/10','114.0.0.0/10','116.0.0.0/10','117.128.0.0/10','118.0.0.0/10','119.0.0.0/9','120.0.0.0/9','121.0.0.0/10'] },
  RU: { label: 'Russia',      ranges: ['2.56.168.0/22','5.8.0.0/14','45.84.0.0/14','46.160.0.0/13','77.72.0.0/13','80.240.0.0/13','91.108.0.0/14','95.56.0.0/14','176.56.0.0/13','185.0.0.0/11','194.0.0.0/12','195.0.0.0/10','212.0.0.0/9','217.0.0.0/10'] },
  KP: { label: 'North Korea', ranges: ['175.45.176.0/22','210.52.109.0/24','77.94.35.0/24'] },
  IR: { label: 'Iran',        ranges: ['2.144.0.0/13','5.22.0.0/15','31.2.0.0/15','46.100.0.0/14','46.209.0.0/16','78.39.0.0/16','79.127.0.0/16','80.191.0.0/16','82.99.0.0/16','85.15.0.0/16','91.92.0.0/14','94.182.0.0/16','178.131.0.0/16','185.55.224.0/22'] },
  BY: { label: 'Belarus',     ranges: ['37.17.0.0/16','46.56.0.0/13','62.118.0.0/16','84.47.0.0/16','85.90.0.0/16','91.148.0.0/14','178.124.0.0/14','185.16.0.0/14','213.184.0.0/13'] },
  SY: { label: 'Syria',       ranges: ['31.9.0.0/17','46.53.0.0/17','78.111.0.0/16','84.11.0.0/16','109.224.0.0/12','176.65.0.0/16'] },
  MM: { label: 'Myanmar',     ranges: ['103.0.0.0/14','116.206.0.0/15','124.0.0.0/14','175.0.0.0/14','180.148.0.0/14'] },
  CU: { label: 'Cuba',        ranges: ['152.206.0.0/16','169.158.0.0/16','200.0.0.0/11'] },
};



// Standard RouterOS community Layer-7 bittorrent regexp
// Escaping note: each \\ in this JS string becomes \ in the sent SSH command,
// which RouterOS then interprets in its regexp engine.
const L7_TORRENT_REGEXP = `^(\\\\x13bittorrent protocol|azver\\\\x01\\$|get /scrape\\\\\\?info_hash=get /announce\\\\\\?info_hash=|get /client/bitcomet/|GET /data\\\\\\?fid=)|d1:ad2:id20:|\\\\x08'7P\\\\)[RP]`;


async function blockTorrentsL7(conn) {
  // The caller removed every rule with this comment first, so each "add" below is new and any
  // router error is real (reported, not skipped).
  const comment = 'xplobox-svc-torrents';
  const l7AddOut = await conn.execute(`/ip firewall layer7-protocol add name="xplobox-layer7-torrent" comment="${comment}" regexp="${L7_TORRENT_REGEXP}"`);
  if (rosError(l7AddOut)) {
    await rosRun(conn, `/ip firewall layer7-protocol set [find name="xplobox-layer7-torrent"] regexp="${L7_TORRENT_REGEXP}" comment="${comment}"`, 'Torrent Layer-7 pattern');
  }
  await rosRun(conn, `/ip firewall filter add action=add-src-to-address-list address-list=xplobox-torrent-conn address-list-timeout=2m chain=forward layer7-protocol=xplobox-layer7-torrent comment="${comment}"`, 'Torrent L7 marking rule');
  await rosRun(conn, `/ip firewall filter add action=add-src-to-address-list address-list=xplobox-torrent-conn address-list-timeout=2m chain=forward p2p=all-p2p comment="${comment}"`, 'Torrent P2P marking rule');
  await rosRun(conn, `/ip firewall filter add action=drop chain=forward dst-port=!0-1024,8291,5900,5800,3389 protocol=tcp src-address-list=xplobox-torrent-conn comment="${comment}"`, 'Torrent TCP drop rule');
  await rosRun(conn, `/ip firewall filter add action=drop chain=forward dst-port=!0-1024,8291,5900,5800,3389 protocol=udp src-address-list=xplobox-torrent-conn comment="${comment}"`, 'Torrent UDP drop rule');
  const have = new Set((await rosPrintSafe(conn, '/ip dns static', { where: { comment } })).map(e => e.name));
  for (const domain of (BLOCK_SERVICE_DOMAINS.torrents || [])) {
    if (!have.has(domain)) await blockDnsName(conn, domain, comment);
  }
}

async function unblockTorrentsL7(conn) {
  try { await conn.execute('/ip firewall filter remove [find comment="xplobox-svc-torrents"]'); } catch {}
  try { await conn.execute('/ip firewall layer7-protocol remove [find comment="xplobox-svc-torrents"]'); } catch {}
  try { await conn.execute('/ip firewall address-list remove [find list="xplobox-torrent-conn"]'); } catch {}
  try { await conn.execute('/ip dns static remove [find comment="xplobox-svc-torrents"]'); } catch {}
}

// ---------- Layer-7 patterns ----------
// L7 sees the first bytes of a connection: the HTTP Host header or the TLS SNI (plain bytes,
// e.g. "www.youtube.com"). Patterns match a FULL domain or one of its subdomains, bounded on
// both sides by a character that cannot be part of a host name. Never bare labels: the old
// pattern turned "t.co" into "t", which matched almost everything.
// Limits (shown in the UI): QUIC/HTTP3 and Encrypted Client Hello are not visible to L7.
function buildL7Regexp(domains) {
  const alts = [...new Set((domains || []).map(d => String(d).toLowerCase().trim()))]
    .filter(d => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))
    .map(d => d.replace(/\./g, '\\.'));
  if (!alts.length) return null;
  return `(^|[^a-zA-Z0-9.-])([a-zA-Z0-9-]+\\.)*(${alts.join('|')})([^a-zA-Z0-9.-]|$)`;
}

// ---------- Making a name unreachable by DNS ----------
// RouterOS (6.49 to 7.25, checked) refuses 0.0.0.0 as an answer ("bad A data"), so a blocked name
// answers "does not exist" (NXDOMAIN). Entries with 0.0.0.0 from older versions still count.
const isDnsBlock = (e) => String(e.type || '').toUpperCase() === 'NXDOMAIN' || ['0.0.0.0', '::'].includes(String(e.address || '').trim());
async function blockDnsName(conn, domain, comment) {
  const c = comment ? ` comment="${rosEscape(comment)}"` : '', name = `name="${rosEscape(domain)}"`;
  const run = (cmd) => conn.execute(cmd);
  let out = await run(`/ip dns static add ${name} match-subdomain=yes type=NXDOMAIN${c}`);
  if (!rosError(out)) return;
  if (/already/i.test(out)) {
    await rosRun(conn, `/ip dns static set [find ${name}] type=NXDOMAIN${c}`, `Block ${domain}`);
    return;
  }
  // Older RouterOS can't match subdomains by name: a second entry with a pattern does that.
  out = await run(`/ip dns static add ${name} type=NXDOMAIN${c}`);
  if (rosError(out) && !/already/i.test(out)) throw new RouterError(`Block ${domain}: ${rosErrorLine(out)}`, 'DNS block');
  const pattern = `\\.${domain.replace(/\./g, '\\.')}$`;
  await rosRun(conn, `/ip dns static add regexp="${rosEscape(pattern)}" type=NXDOMAIN${c}`, `Block subdomains of ${domain}`);
}

// The router's own answer for a name, or null.
async function resolveName(conn, name) {
  if (conn instanceof RouterAPIConnection) return resolveOverApi(conn, name);
  const line = String(await conn.execute(`:put [:resolve "${rosEscape(name)}"]`)).trim().split('\n')[0].trim();
  return /^\d+(\.\d+){3}$/.test(line) ? line : null;
}
// The API has no :resolve. A ping by name makes the router look it up: the reply rows show the address.
async function resolveOverApi(conn, name) {
  const out = await conn.execute(pingCmd(name, 1));
  const m = /(?:^|\s)(\d+(?:\.\d+){3})(?=\s)/m.exec(String(out));
  return m && !rosError(out) ? m[1] : null;
}

// ---------- DNS foundation for blocking (item 7) ----------
// Blocking by DNS needs the router to answer DNS for the LAN. That must never turn it into an
// open resolver on the internet, and the port-53 redirect must only catch LAN clients.
// Requires the standard WAN and LAN interface lists; otherwise fails with instructions.
const DNS_WAN_DROP = 'xplobox-dns-wan-drop';
async function ensureDnsFoundation(conn, steps) {
  const lists = (await rosPrintSafe(conn, '/interface list')).map(l => l.name);
  const missing = ['WAN', 'LAN'].filter(n => !lists.includes(n));
  if (missing.length) {
    const e = badInput(`This router has no "${missing.join('" or "')}" interface list. Blocking needs both so the router's DNS is not opened to the internet. Fix: run Quick Setup, or in WinBox go to Interfaces → Interface List and add your internet port to "WAN" and your bridge to "LAN".`);
    e.status = 400; throw e;
  }
  const filters = await rosPrintSafe(conn, '/ip firewall filter');
  const haveDrop = (proto) => filters.some(f => f.comment === DNS_WAN_DROP && f.protocol === proto);
  for (const proto of ['udp', 'tcp']) {
    if (haveDrop(proto)) continue;
    // First in the input chain: drops DNS from the internet before any accept rule.
    const place = await placeBefore(conn, '/ip firewall filter');
    await rosRun(conn, `/ip firewall filter add chain=input in-interface-list=WAN protocol=${proto} dst-port=53 action=drop comment="${DNS_WAN_DROP}"${place}`, `Block DNS (${proto}) from the internet`);
  }
  steps.push({ ok: true, name: 'DNS from the internet is dropped (no open resolver)' });
  await rosRun(conn, '/ip dns set allow-remote-requests=yes', 'Let LAN devices use the router for DNS');
  steps.push({ ok: true, name: 'Router answers DNS for LAN devices' });
  const nat = await rosPrintSafe(conn, '/ip firewall nat');
  for (const proto of ['udp', 'tcp']) {
    const have = nat.some(r => r.comment === 'xplobox-dns-redirect' && r.protocol === proto);
    if (have) continue;
    // LAN only — never retried without in-interface-list=LAN.
    await rosRun(conn, `/ip firewall nat add chain=dstnat in-interface-list=LAN protocol=${proto} dst-port=53 action=redirect to-ports=53 comment="xplobox-dns-redirect"`, `Send LAN DNS (${proto}) to the router`);
  }
  steps.push({ ok: true, name: 'LAN devices that use other DNS servers are redirected to the router' });
}

// Which services are blocked now, and how
async function blockedServices(conn) {
  const methods = {}; // svcId → 'dns'|'mangle'|'layer7'

  const byTag = { match: { comment: `^${ROS_TAG}svc-` } };
  const [dnsEntries, listed, layer7] = await Promise.all([
    printRows(conn, '/ip dns static'), rosPrintSafe(conn, '/ip firewall address-list', byTag), rosPrintSafe(conn, '/ip firewall layer7-protocol', byTag),
  ]);
  const blockedDomains = new Set(dnsEntries.filter(e => isDnsBlock(e) && !truthy(e.disabled)).map(e => (e.name || '').toLowerCase()));

  const blocked = [];
  for (const [svcId, domains] of Object.entries(BLOCK_SERVICE_DOMAINS)) {
    const comment = `xplobox-svc-${svcId}`;

    // Check DNS
    if (domains.some(d => blockedDomains.has(d.toLowerCase()))) {
      blocked.push(svcId); methods[svcId] = 'dns'; continue;
    }
    // Check address-list (mangle method)
    if (listed.some(x => x.comment === comment)) {
      blocked.push(svcId); methods[svcId] = 'mangle'; continue;
    }
    // Check Layer-7
    if (layer7.some(x => x.comment === comment)) {
      blocked.push(svcId); methods[svcId] = 'layer7'; continue;
    }
  }

  return { blocked, methods };
}
app.get('/api/firewall/service-status', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await blockedServices(getConnection(sessionId)));
  } catch (err) { sendError(res, err); }
});

async function removeServiceBlock(conn, serviceId) {
  const comment = `xplobox-svc-${serviceId}`;
  for (const cmd of [
    `/ip dns static remove [find comment="${comment}"]`,
    `/ip firewall filter remove [find comment="${comment}"]`,
    `/ip firewall raw remove [find comment="${comment}"]`,
    `/ip firewall mangle remove [find comment="${comment}"]`,
    `/ip firewall layer7-protocol remove [find name="${comment}"]`,
    `/ip firewall address-list remove [find comment="${comment}"]`,
    `/ip firewall address-list remove [find list="${comment}-src"]`,
  ]) await rosRun(conn, cmd, 'Remove block');
  if (serviceId === 'torrents') await unblockTorrentsL7(conn);
}

// Block or unblock a service
app.post('/api/firewall/service/toggle', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { serviceId, block, blockMethod = 'dns', applyTo = 'all' } = req.body;
    if (!serviceId) return res.status(400).json({ error: 'serviceId required' });
    if (!['dns', 'mangle', 'layer7', 'comprehensive'].includes(blockMethod)) return res.status(400).json({ error: 'Unknown block method' });
    // Blocks are router-wide (DNS can't be scoped per device or per hour). Never silently
    // apply a "group" or "schedule" request to everyone.
    if (applyTo !== 'all') return res.status(400).json({ error: 'Blocks apply to every device. For one device, use Devices: Pause internet or Bedtime.' });

    const domains = BLOCK_SERVICE_DOMAINS[serviceId];
    if (!domains || domains.length === 0) {
      return res.status(400).json({ error: `Unknown service: ${serviceId}` });
    }

    const conn = getConnection(sessionId);
    const comment = `xplobox-svc-${serviceId}`;

    // Always remove existing entries for this service first so toggling between
    // methods or re-applying never silently fails on duplicates. The raw chain
    // is also cleaned here because that's where our drop rules now live.
    if (block) {
      try { await conn.execute(`/ip dns static remove [find comment="${comment}"]`); } catch {}
      try { await conn.execute(`/ip firewall filter remove [find comment="${comment}"]`); } catch {}
      try { await conn.execute(`/ip firewall raw remove [find comment="${comment}"]`); } catch {}
      try { await conn.execute(`/ip firewall mangle remove [find comment="${comment}"]`); } catch {}
      try { await conn.execute(`/ip firewall layer7-protocol remove [find name="${comment}"]`); } catch {}
      try { await conn.execute(`/ip firewall address-list remove [find comment="${comment}"]`); } catch {}
      try { await conn.execute(`/ip firewall address-list remove [find list="${comment}"]`); } catch {}
    }

    const report = { method: blockMethod, steps: [] };

    if (block) {
      // 1. DNS foundation (all methods): LAN-only redirect, no open resolver.
      await ensureDnsFoundation(conn, report.steps);

      // 2. The names (and everything below them) don't exist any more for devices that ask the router.
      const dnsErrors = [];
      for (const domain of domains) { try { await blockDnsName(conn, domain, comment); } catch (e) { if (!e.fromRouter && !(e instanceof RouterError)) throw e; dnsErrors.push(e.message); } }
      if (dnsErrors.length) throw new RouterError(`DNS block entries failed — ${dnsErrors.slice(0, 3).join('; ')}`);
      report.steps.push({ ok: true, name: `DNS: ${domains.length} domains and their subdomains no longer answer` });

      if (blockMethod === 'layer7' || blockMethod === 'comprehensive') {
        if (serviceId === 'torrents') {
          await blockTorrentsL7(conn);
          report.steps.push({ ok: true, name: 'Torrent L7 + P2P rules installed' });
        } else {
          const regexp = buildL7Regexp(domains);
          if (!regexp) throw new RouterError('No usable domains for a Layer-7 pattern');
          const l7Out = await conn.execute(`/ip firewall layer7-protocol add name="${comment}" regexp="${rosEscape(regexp)}" comment="${comment}"`);
          if (rosError(l7Out)) await rosRun(conn, `/ip firewall layer7-protocol set [find name="${comment}"] regexp="${rosEscape(regexp)}"`, 'Layer-7 pattern');
          await rosRun(conn, `/ip firewall filter add chain=forward layer7-protocol="${comment}" action=drop comment="${comment}"`, 'Layer-7 drop rule');
          report.steps.push({ ok: true, name: `Layer-7 pattern for ${domains.length} full domains (HTTP Host / TLS SNI only)` });
        }
      }

      if (blockMethod === 'mangle' || blockMethod === 'comprehensive') {
        // Known IP ranges in an address list + forward drop.
        const ipRanges = BLOCK_SERVICE_IPS[serviceId] || [];
        if (ipRanges.length) {
          for (const cidr of ipRanges) await rosRun(conn, `/ip firewall address-list add list="${comment}" address="${cidr}" comment="${comment}"`, `IP range ${cidr}`);
          await rosRun(conn, `/ip firewall filter add chain=forward dst-address-list="${comment}" action=drop comment="${comment}"`, 'IP-range drop rule');
          report.steps.push({ ok: true, name: `IP ranges: ${ipRanges.length} CIDRs + drop rule` });
        } else {
          report.steps.push({ ok: true, name: 'No known IP ranges for this service — DNS (and Layer-7) blocking only' });
        }
      }
      // 'dns' method: only the steps above.

    } else {
      // UNBLOCK — remove all xplobox rules for this service
      await removeServiceBlock(conn, serviceId);
      report.steps.push({ ok: true, name: 'All rules removed' });
    }

    // Always flush DNS cache so changes take effect immediately
    try { await conn.execute('/ip dns cache flush'); } catch {}

    res.json({
      success: true,
      message: `${serviceId} ${block ? `blocked via ${blockMethod}` : 'unblocked'}`,
      report,
    });
  } catch (err) {
    // A partly applied block is removed again so the router isn't left half-configured.
    if (req.body && req.body.block && req.body.serviceId && BLOCK_SERVICE_DOMAINS[req.body.serviceId] && !/Invalid or expired session/.test(err.message)) {
      try { await removeServiceBlock(getConnection(req.headers['x-session-id']), req.body.serviceId); err.message += ' (partial changes were removed)'; } catch {}
    }
    sendError(res, err);
  }
});

// ========== FIREWALL — BLOCK DOMAIN ==========

app.post('/api/firewall/block-domain', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { domain, method } = req.body;
    if (!domain || typeof domain !== 'string') return res.status(400).json({ error: 'Domain required' });
    // Basic domain/IP validation
    if (!/^[a-zA-Z0-9._-]{1,253}$/.test(domain)) return res.status(400).json({ error: 'Invalid domain format' });

    const conn = getConnection(sessionId);
    const d = domain.toLowerCase().trim();

    const check = (out) => { if (rosError(out)) throw new RouterError(`Router refused: ${rosErrorLine(out)}`); };
    if (method === 'L7') {
      const re = buildL7Regexp([d]);
      if (!re) return res.status(400).json({ error: 'Layer-7 blocking needs a full domain like example.com' });
      check(await conn.execute(`/ip firewall layer7-protocol add name="block-${d}" regexp="${rosEscape(re)}"`));
      check(await conn.execute(`/ip firewall filter add chain=forward layer7-protocol="block-${d}" action=drop comment="xplobox-block-${d}"`));
    } else if (method === 'IP-list') {
      check(await conn.execute(`/ip firewall address-list add list="blocklist" address="${d}" comment="xplobox-block"`));
      const filters = await rosPrintSafe(conn, '/ip firewall filter');
      if (!filters.some(f => f.comment === 'xplobox-blocklist')) {
        check(await conn.execute(`/ip firewall filter add chain=forward dst-address-list="blocklist" action=drop comment="xplobox-blocklist"`));
      }
    } else {
      // Default: DNS-based block (also catches subdomains on RouterOS 7.6+)
      await blockDnsName(conn, d, `xplobox-block-${d}`);
      try { await conn.execute('/ip dns cache flush'); } catch {}
    }

    res.json({ success: true, message: `Domain "${d}" blocked via ${method || 'DNS'}` });
  } catch (err) { sendError(res, err); }
});

// Check whether a domain is actually blocked on the router, and how.
app.get('/api/firewall/test-domain', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const d = String(req.query.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!/^[a-z0-9._-]{1,253}$/.test(d)) return res.status(400).json({ error: 'Enter a domain like example.com' });

    const conn = getConnection(sessionId);
    const methods = [];
    const details = [];

    const statics = await rosPrintSafe(conn, '/ip dns static');
    for (const e of statics) {
      if (e.disabled) continue;
      const name = (e.name || '').toLowerCase();
      let hit = name === d;
      if (!hit && name && (e.match_subdomain === 'yes' || e.match_subdomain === 'true') && d.endsWith('.' + name)) hit = true;
      if (!hit && e.regexp) { try { hit = new RegExp(e.regexp, 'i').test(d); } catch {} }
      if (hit && isDnsBlock(e)) { methods.push('dns'); details.push(`DNS entry "${e.name || e.regexp}" → ${e.type || e.address}`); break; }
    }

    const lists = await rosPrintSafe(conn, '/ip firewall address-list');
    const listHit = lists.find(e => !e.disabled && (e.address || '').toLowerCase() === d);
    if (listHit) { methods.push('address-list'); details.push(`In address list "${listHit.list}"`); }

    const l7 = await rosPrintSafe(conn, '/ip firewall layer7-protocol');
    const l7Hit = l7.find(e => {
      if (e.disabled || !e.regexp) return false;
      try { return new RegExp(e.regexp, 'i').test(d); } catch { return false; }
    });
    if (l7Hit) {
      const filters = await rosPrintSafe(conn, '/ip firewall filter');
      if (filters.some(f => !f.disabled && f.layer7_protocol === l7Hit.name && f.action === 'drop')) {
        methods.push('layer7'); details.push(`Layer-7 pattern "${l7Hit.name}" with a drop rule`);
      }
    }

    // Ask the router's own DNS what it answers (SSH only; the API has no :resolve).
    let resolvedTo = null;
    if (!(conn instanceof RouterAPIConnection)) {
      const out = (await conn.execute(`:put [:resolve "${rosEscape(d)}"]`)).trim();
      if (out && !rosError(out) && /^[0-9a-f:.]+$/i.test(out.split('\n')[0])) resolvedTo = out.split('\n')[0];
      else if (/failure|could not|timeout/i.test(out)) resolvedTo = 'no answer';
    }
    if (resolvedTo === '0.0.0.0' && !methods.includes('dns')) { methods.push('dns'); details.push('Router DNS answers 0.0.0.0'); }

    res.json({ domain: d, blocked: methods.length > 0, methods, details, resolvedTo });
  } catch (err) { sendError(res, err); }
});

// ========== BANDWIDTH — QUEUE MANAGEMENT ==========

// Speed limits, and what keeps them out of FastTrack: lib/queues.js.
app.get('/api/bandwidth/limits', setupGuard(async (req, res, conn) => { res.json(await queues.view(conn)); }));
app.post('/api/bandwidth/queue/add', setupGuard(async (req, res, conn) => {
  const { name, target, down, up, priority, burst, pcq } = req.body;
  res.json(await queues.add(conn, { name, target, down: down ?? '10M', up: up ?? '10M', priority, burst, pcq }));
}));
app.post('/api/bandwidth/queue/set', setupGuard(async (req, res, conn) => {
  const { id, name, target, down, up, priority, burst, pcq } = req.body;
  res.json(await queues.change(conn, { id: V.id(id), name: String(name ?? ''), target, down, up, priority, burst, pcq }));
}));
app.post('/api/bandwidth/queue/toggle', setupGuard(async (req, res, conn) => {
  const { id, name, disabled } = req.body;
  res.json(await queues.toggle(conn, { id: V.id(id), name: String(name ?? ''), disabled }));
}));
app.post('/api/bandwidth/queue/remove', setupGuard(async (req, res, conn) => {
  const { id, name } = req.body; if (typeof name !== 'string' || !name || name.length > 128) throw badInput('Queue name required');
  res.json(await queues.remove(conn, { id: id === undefined ? undefined : V.id(id), name }));
}));
// For limits made in WinBox, or before FastTrack was switched on.
app.post('/api/bandwidth/repair', setupGuard(async (req, res, conn) => { await queues.order(conn); await queues.sync(conn); res.json({ success: true, message: 'All limits hold now' }); }));
app.post('/api/bandwidth/fair', setupGuard(async (req, res, conn) => { res.json(await queues.fair(conn, { down: req.body.down, up: req.body.up, ...await homeNets(conn) })); }));

// The networks at home, and the internet line when there is exactly one.
async function homeNets(conn) {
  const [wan, addrs] = await Promise.all([fetchWanStatus(conn), printRows(conn, '/ip address')]), lines = new Set(wan.map(w => w.interface || w.name));
  const nets = addrs.filter(a => !truthy(a.disabled) && !truthy(a.dynamic) && !lines.has(a.interface)).map(a => parseCidr(a.address)).filter(c => c && c.prefix < 31).map(c => `${intToIp(c.net)}/${c.prefix}`);
  return { nets: [...new Set(nets)], line: lines.size === 1 ? [...lines][0] : '' };
}

// ========== VPN — WIREGUARD ==========

// A WireGuard key is 32 bytes base64: 43 characters + "=", last character limited by padding.
const WG_KEY_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

// What a working WireGuard road-warrior setup needs on the router besides the peer itself.
// Returns [{ id, ok, label, fix? }]; `fix` is the command that would add the missing piece.
async function wireguardNetworkCheck(conn, iface, peerCidr) {
  const [addrs, filters, members, nat] = await Promise.all([
    rosPrintSafe(conn, '/ip address'), rosPrintSafe(conn, '/ip firewall filter'),
    rosPrintSafe(conn, '/interface list member'), rosPrintSafe(conn, '/ip firewall nat'),
  ]);
  const checks = [];
  const ifAddr = addrs.find(a => a.interface === iface.name && !a.disabled);
  const peer = parseCidr(peerCidr);
  let routerAddr = null;
  if (!ifAddr && peer) routerAddr = `${intToIp(((peer.ip & 0xFFFFFF00) >>> 0) + 1)}/24`;
  checks.push({ id: 'address', ok: !!ifAddr, label: ifAddr ? `Tunnel address ${ifAddr.address} on ${iface.name}` : `No IP address on ${iface.name}`,
    fix: routerAddr && peer && routerAddr.split('/')[0] !== peer.ipStr ? `/ip address add address=${routerAddr} interface="${rosEscape(iface.name)}" comment="xplobox-wg"` : null });
  const port = String(iface.listenPort);
  const open = filters.some(f => f.chain === 'input' && f.action === 'accept' && !f.disabled && f.protocol === 'udp' && String(f.dst_port || '').split(',').includes(port));
  checks.push({ id: 'firewall', ok: open, label: open ? `UDP ${port} is open on the router` : `UDP ${port} is not open: phones can't reach WireGuard from the internet`,
    fix: `/ip firewall filter add chain=input protocol=udp dst-port=${port} action=accept comment="xplobox-wg-${rosEscape(iface.name)}"` });
  const inLan = members.some(m => m.list === 'LAN' && m.interface === iface.name);
  checks.push({ id: 'lan', ok: inLan, label: inLan ? `${iface.name} is in the LAN list (can use the router and the internet)` : `${iface.name} is not in the LAN list: the default firewall drops tunnel traffic`,
    fix: `/interface list member add list=LAN interface="${rosEscape(iface.name)}" comment="xplobox-wg"` });
  const masq = nat.some(r => r.chain === 'srcnat' && r.action === 'masquerade' && !r.disabled);
  checks.push({ id: 'nat', ok: masq, label: masq ? 'Internet sharing (masquerade) is on' : 'No masquerade rule: tunnel clients get no internet', fix: null });
  return checks;
}

// The tunnel for phones and laptops. Never one that leads somewhere else: to a VPN provider, another office or MikroTik's "Back To Home".
async function tunnelForDevices(conn, ifaces) {
  const [peers, addrs] = await Promise.all([rosPrintSafe(conn, '/interface wireguard peers'), rosPrintSafe(conn, '/ip address')]);
  const leads = (p) => !/^(none|0\.0\.0\.0|::|)$/.test(p.endpoint_address || '') || String(p.allowed_address || '').split(',').some(a => a && !/\/(32|128)$/.test(a.trim()));
  return ifaces.find(i => {
    const own = addrs.find(a => a.interface === i.name && !truthy(a.disabled)), c = own && parseCidr(own.address);
    return !truthy(i.disabled) && !/^back-to-home/.test(i.name || '') && (!c || c.prefix <= 30) && !peers.some(p => p.interface === i.name && leads(p));
  });
}

// A free address for the next device: in the network the tunnel has already, else in a private one this router does not use.
async function nextPeerAddress(conn, iface) {
  const [addrs, peers] = await Promise.all([rosPrintSafe(conn, '/ip address'), rosPrintSafe(conn, '/interface wireguard peers')]);
  const used = peers.flatMap(p => String(p.allowed_address || '').split(',')).map(a => a.trim()).filter(Boolean), own = iface && addrs.find(a => a.interface === iface && !truthy(a.disabled));
  const first = peers.filter(p => !iface || p.interface === iface).flatMap(p => String(p.allowed_address || '').split(',')).map(parseCidr).find(c => c && c.prefix === 32);
  const inUse = (net) => addrs.some(a => overlaps(a.address, net)) || used.some(a => overlaps(a, net));
  const net = own ? own.address : first ? `${first.ipStr}/24` : ['10.0.0.0/24', '10.77.0.0/24', '10.99.0.0/24', '172.27.77.0/24', '192.168.177.0/24'].find(n => !inUse(n));
  const c = parseCidr(net); if (!c || c.prefix > 30) return '';
  const router = own ? c.ip : c.net + 1;
  for (let n = c.net + 1, i = 0; n < c.bcast && i < 2000; n++, i++) { const a = `${intToIp(n)}/32`; if (n !== router && !used.some(u => overlaps(u, a) && u !== '0.0.0.0/0')) return a; }
  return '';
}

// Public address to put in the client's Endpoint line (first WAN with an address). MikroTik's own name for the router keeps working when the address changes.
// MikroTik's free name for this router. It follows the address when the provider changes it.
async function cloudName(conn) {
  const c = parseRouterOSKeyValue(await conn.execute('/ip cloud print'))[0] || {};
  return { on: truthy(c.ddns_enabled), name: truthy(c.ddns_enabled) && /^[a-z0-9.-]+\.sn\.mynetname\.net$/i.test(c.dns_name || '') ? c.dns_name : undefined };
}
async function wireguardEndpointHint(conn) {
  try {
    const [wans, { name }] = await Promise.all([fetchWanStatus(conn), cloudName(conn).catch(() => ({}))]);
    const w = wans.find(x => x.ip && x.ip !== '—');
    if (!w) return null;
    const ip = w.ip.split('/')[0];
    if (!ipv4Re.test(ip)) return null;
    // Private or carrier-grade NAT (100.64/10): the router isn't reachable from the internet directly.
    const n = ipToInt(ip);
    return { ip, name, private: isPrivateIp(n) || (n >>> 22) === ((100 << 2) | 1) };
  } catch { return null; }
}

app.post('/api/vpn/peer/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, interfaceName, publicKey, setupNetwork = false, createInterface = false } = req.body; let { allowedIps } = req.body;

    if (typeof name !== 'string' || !name.trim() || name.length > 64) return res.status(400).json({ error: 'Peer name required (up to 64 characters)' });
    if (typeof publicKey !== 'string' || !WG_KEY_RE.test(publicKey)) return res.status(400).json({ error: "The peer's public key is required. Press Generate keys, or paste the public key from the WireGuard app." });
    const readPeer = () => { const c = parseCidr(allowedIps); if (!c) throw badInput('Tunnel address must look like 10.0.0.2/32'); if (c.prefix !== 32) throw badInput('A phone/laptop peer needs a single address: use /32 (e.g. 10.0.0.2/32)'); return c; };
    let peer = allowedIps ? readPeer() : null;

    const conn = getConnection(sessionId);
    let ifaces = await rosPrint(conn, '/interface wireguard');
    let ifRow = interfaceName ? ifaces.find(i => i.name === interfaceName) : await tunnelForDevices(conn, ifaces);
    if (!ifRow && !interfaceName && createInterface === true) {
      let n = 1, port = 51820; while (ifaces.some(i => i.name === `wireguard${n}`)) n++; while (ifaces.some(i => parseInt(i.listen_port, 10) === port)) port++;
      await addWireguard(conn, `wireguard${n}`, port, 1420); ifaces = await rosPrint(conn, '/interface wireguard'); ifRow = ifaces.find(i => i.name === `wireguard${n}`);
    }
    if (!ifaces.length) return res.status(404).json({ error: 'No WireGuard interface yet. Create one first.' });
    if (!ifRow && !interfaceName) ifRow = ifaces[0];
    if (!ifRow) return res.status(400).json({ error: `No WireGuard interface named "${interfaceName}"` });
    if (!rosToken(ifRow.name)) return res.status(400).json({ error: 'Unsupported interface name' });
    const iface = { name: ifRow.name, listenPort: parseInt(ifRow.listen_port, 10) || 51820, publicKey: ifRow.public_key || '' };
    if (publicKey === iface.publicKey) return res.status(400).json({ error: "That is the router's own key, not the peer's" });
    if (!peer) { allowedIps = await nextPeerAddress(conn, iface.name); if (!allowedIps) throw conflict('No free address for this device. Type one yourself.'); peer = readPeer(); }

    const existing = await rosPrintSafe(conn, '/interface wireguard peers');
    if (existing.some(p => p.public_key === publicKey)) return res.status(409).json({ error: 'A peer with this public key already exists' });
    if (existing.some(p => p.interface === iface.name && String(p.allowed_address || '').split(',').includes(peer.netCidr))) {
      return res.status(409).json({ error: `${peer.netCidr} is already used by another peer` });
    }

    await rosRun(conn, `/interface wireguard peers add interface="${rosEscape(iface.name)}" public-key="${publicKey}" allowed-address=${peer.netCidr} comment="${rosEscape(name.trim())}"`, 'Add peer');

    // Network pieces: add what's missing only when asked; otherwise report it.
    let network = await wireguardNetworkCheck(conn, iface, peer.netCidr);
    const added = [];
    if (setupNetwork === true) {
      for (const c of network) {
        if (c.ok || !c.fix) continue;
        let cmd = c.fix;
        if (c.id === 'firewall') {
          // Before the default "drop all not coming from LAN" input rule.
          const filters = await rosPrintSafe(conn, '/ip firewall filter');
          const dropIdx = filters.findIndex(f => f.chain === 'input' && f.action === 'drop' && !f.disabled && !f.connection_state);
          if (dropIdx >= 0) cmd += await placeBefore(conn, '/ip firewall filter', dropIdx);
        }
        await rosRun(conn, cmd, c.label);
        added.push(c.id);
      }
      network = await wireguardNetworkCheck(conn, iface, peer.netCidr);
    }

    res.json({
      success: true,
      message: `WireGuard peer "${name.trim()}" added to ${iface.name}`,
      peer: { publicKey, allowedAddress: peer.netCidr },
      router: { publicKey: iface.publicKey, listenPort: iface.listenPort, interface: iface.name },
      endpointHint: await wireguardEndpointHint(conn),
      network: network.map(({ id, ok, label }) => ({ id, ok, label })),
      added,
    });
  } catch (err) { sendError(res, err); }
});

app.post('/api/vpn/cloud-name', setupGuard(async (req, res, conn) => {
  await rosRun(conn, '/ip cloud set ddns-enabled=yes', 'Switch on the name');
  // The router asks MikroTik for its name. That takes a few seconds.
  for (let left = 12; ; left--) {
    const { name } = await cloudName(conn);
    if (name || !left) return res.json({ success: true, name: name || null, message: name ? 'This name stays the same when your address changes' : 'The router has no name from MikroTik yet. Try again in a minute.' });
    await new Promise(done => setTimeout(done, 1000));
  }
}));

app.get('/api/vpn/peer/next', async (req, res) => {
  try {
    const conn = getConnection(req.headers['x-session-id']), ifaces = await rosPrintSafe(conn, '/interface wireguard'), first = (await tunnelForDevices(conn, ifaces)) || ifaces[0];
    res.json({ address: await nextPeerAddress(conn, first && first.name) });
  } catch (err) { sendError(res, err); }
});

// One WireGuard device, found by its public key: switched off for a while, or removed for good
// (a lost phone). It must still be the device the user saw.
const wireguardPeer = async (conn, publicKey) => {
  if (typeof publicKey !== 'string' || !WG_KEY_RE.test(publicKey)) throw badInput('The device was not recognised. Reload the list.');
  const p = (await rosPrint(conn, '/interface wireguard peers')).find(x => x.public_key === publicKey);
  if (!p) throw conflict('This device is no longer on the router. Reload the list.');
  return { name: p.comment || p.name || 'The device', find: `[find public-key="${publicKey}"]` };
};
app.post('/api/vpn/peer/toggle', setupGuard(async (req, res, conn) => {
  const { publicKey, enabled } = req.body;
  if (typeof enabled !== 'boolean') throw badInput('enabled must be true or false');
  const p = await wireguardPeer(conn, publicKey);
  await rosRun(conn, `/interface wireguard peers set ${p.find} disabled=${enabled ? 'no' : 'yes'}`, 'Switch the device');
  res.json({ success: true, message: `${p.name} ${enabled ? 'can connect again' : 'can no longer connect'}` });
}));
app.post('/api/vpn/peer/remove', setupGuard(async (req, res, conn) => {
  const { publicKey } = req.body, p = await wireguardPeer(conn, publicKey);
  await rosRun(conn, `/interface wireguard peers remove ${p.find}`, 'Remove the device');
  res.json({ success: true, message: `${p.name} was removed` });
}));

async function addWireguard(conn, name, port, mtu) {
  try { await rosRun(conn, `/interface wireguard add name="${name}" listen-port=${port} mtu=${mtu}`, 'Create interface'); }
  catch (e) { if (/bad command name|no such command/i.test(e.message)) throw conflict('WireGuard needs RouterOS 7. This router has an older version.'); throw e; }
}
app.post('/api/vpn/wireguard/create', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name = 'wireguard1', listenPort = 51820, mtu = 1420 } = req.body;
    const safeName = rosToken(name, 32);
    const port = parseInt(listenPort, 10), m = parseInt(mtu, 10);
    if (!safeName) return res.status(400).json({ error: 'Interface name: letters, digits, . _ - only' });
    if (!(port >= 1 && port <= 65535)) return res.status(400).json({ error: 'Listen port must be 1–65535' });
    if (!(m >= 1280 && m <= 1500)) return res.status(400).json({ error: 'MTU must be 1280–1500' });
    const conn = getConnection(sessionId);
    await addWireguard(conn, safeName, port, m);
    const iface = (await rosPrintSafe(conn, '/interface wireguard')).find(i => i.name === safeName);
    res.json({ success: true, message: `WireGuard interface "${safeName}" created`, publicKey: iface?.public_key || '' });
  } catch (err) { sendError(res, err); }
});

// ========== VPN — PPTP / L2TP SERVERS ==========

// Validated pool settings shared by PPTP and L2TP.
function pppPoolArgs(body, defaults) {
  const localAddress = body.localAddress || defaults.localAddress;
  const remoteStart = body.remoteStart || defaults.remoteStart;
  const remoteEnd = body.remoteEnd || defaults.remoteEnd;
  for (const [k, v] of Object.entries({ localAddress, remoteStart, remoteEnd })) {
    if (typeof v !== 'string' || !ipv4Re.test(v)) throw badInput(`${k} must be an IPv4 address`);
  }
  if (ipToInt(remoteStart) > ipToInt(remoteEnd)) throw badInput('Pool start must be before pool end');
  return { localAddress, remoteStart, remoteEnd };
}

async function setupPppServer(conn, kind, { localAddress, remoteStart, remoteEnd }) {
  const pool = `${kind}-pool`, prof = `${kind}-profile`;
  const poolOut = await conn.execute(`/ip pool add name="${pool}" ranges=${remoteStart}-${remoteEnd}`);
  if (rosError(poolOut)) await rosRun(conn, `/ip pool set [find name="${pool}"] ranges=${remoteStart}-${remoteEnd}`, 'IP pool');
  const profOut = await conn.execute(`/ppp profile add name="${prof}" local-address=${localAddress} remote-address=${pool} use-encryption=yes`);
  if (rosError(profOut)) await rosRun(conn, `/ppp profile set [find name="${prof}"] local-address=${localAddress} remote-address=${pool} use-encryption=yes`, 'PPP profile');
}

const PPTP_WARNING = 'PPTP is broken encryption (MS-CHAPv2): anyone who captures the traffic can recover the password and read the VPN. Use WireGuard or L2TP/IPsec instead.';

app.post('/api/vpn/pptp/toggle', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    if (req.body.enabled) {
      if (req.body.acknowledgeInsecure !== true) {
        return res.status(400).json({ error: PPTP_WARNING, needsAcknowledge: true });
      }
      await setupPppServer(conn, 'pptp', pppPoolArgs(req.body, { localAddress: '10.0.0.1', remoteStart: '10.0.0.10', remoteEnd: '10.0.0.20' }));
      await rosRun(conn, '/interface pptp-server server set enabled=yes default-profile=pptp-profile', 'Enable PPTP');
      res.json({ success: true, message: 'PPTP server enabled', warning: PPTP_WARNING });
    } else {
      await rosRun(conn, '/interface pptp-server server set enabled=no', 'Disable PPTP');
      res.json({ success: true, message: 'PPTP server disabled' });
    }
  } catch (err) { sendError(res, err); }
});

app.post('/api/vpn/pptp/user/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, password, profile = 'pptp-profile' } = req.body;
    if (!name || !password) return res.status(400).json({ error: 'name and password required' });
    if (typeof name !== 'string' || typeof password !== 'string' || name.length > 64 || password.length > 128) return res.status(400).json({ error: 'Invalid name or password' });
    const conn = getConnection(sessionId);
    await rosRun(conn, `/ppp secret add name=${V.text(name, 'Name', 64)} password=${V.secret(password, 'Password', { min: 8, max: 128 })} service=pptp profile=${V.name(profile, 'Profile')}`, 'Add user');
    res.json({ success: true, message: `PPTP user "${name}" added` });
  } catch (err) { sendError(res, err); }
});

// L2TP/IPsec pre-shared key: never a built-in default. The user types one (12+ characters)
// or XploBox generates one and shows it once.
function newIpsecSecret() { return crypto.randomBytes(18).toString('base64url'); } // 24 chars
function checkIpsecSecret(v) {
  if (typeof v !== 'string' || v.length < 12 || v.length > 128) return 'The IPsec secret must be 12–128 characters.';
  if (/[\x00-\x1f\x7f]/.test(v)) return 'The IPsec secret cannot contain control characters.';
  return null;
}

app.post('/api/vpn/l2tp/toggle', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    if (req.body.enabled) {
      let { ipsecSecret } = req.body;
      let generated = null;
      if (ipsecSecret === undefined || ipsecSecret === null || ipsecSecret === '') { ipsecSecret = generated = newIpsecSecret(); }
      const bad = checkIpsecSecret(ipsecSecret);
      if (bad) return res.status(400).json({ error: bad });
      await setupPppServer(conn, 'l2tp', pppPoolArgs(req.body, { localAddress: '10.1.0.1', remoteStart: '10.1.0.10', remoteEnd: '10.1.0.20' }));
      await rosRun(conn, `/interface l2tp-server server set enabled=yes default-profile=l2tp-profile use-ipsec=yes ipsec-secret="${rosEscape(ipsecSecret)}"`, 'Enable L2TP/IPsec');
      res.json({ success: true, message: 'L2TP/IPsec server enabled', ...(generated ? { generatedSecret: generated } : {}) });
    } else {
      await rosRun(conn, '/interface l2tp-server server set enabled=no', 'Disable L2TP');
      res.json({ success: true, message: 'L2TP/IPsec server disabled' });
    }
  } catch (err) { sendError(res, err); }
});

app.post('/api/vpn/l2tp/user/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, password, profile = 'l2tp-profile' } = req.body;
    if (!name || !password) return res.status(400).json({ error: 'name and password required' });
    if (typeof name !== 'string' || typeof password !== 'string' || name.length > 64 || password.length > 128) return res.status(400).json({ error: 'Invalid name or password' });
    const conn = getConnection(sessionId);
    await rosRun(conn, `/ppp secret add name=${V.text(name, 'Name', 64)} password=${V.secret(password, 'Password', { min: 8, max: 128 })} service=l2tp profile=${V.name(profile, 'Profile')}`, 'Add user');
    res.json({ success: true, message: `L2TP user "${name}" added` });
  } catch (err) { sendError(res, err); }
});

app.get('/api/vpn/ppp-secrets', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const rows = await printRows(conn, '/ppp secret');
    res.json(rows.map(r => ({ name: r.name, service: r.service, profile: r.profile, comment: r.comment })));
  } catch (err) { sendError(res, err); }
});

app.post('/api/vpn/ppp-secret/remove', setupGuard(async (req, res, conn) => {
  const n = String(req.body.name ?? '');
  if (!n || n.length > 64) throw badInput('Name required');
  const count = await conn.execute(`:put [:len [/ppp secret find name="${rosEscape(n)}"]]`);
  if (!(parseInt(count, 10) > 0)) throw conflict(`"${n}" no longer exists. Reload the list.`);
  await rosRun(conn, `/ppp secret remove [find name="${rosEscape(n)}"]`, 'Remove VPN user');
  // Without this somebody who is connected now stays connected until they hang up themselves.
  await conn.execute(`/ppp active remove [find name="${rosEscape(n)}"]`);
  res.json({ success: true });
}));

// ========== BACKUPS (item 16) ==========
// Backups you make yourself need a password (RouterOS encrypts with it) unless you
// explicitly choose an unencrypted one. Automatic safety backups (before setup, guest
// network, RouterOS update, health fix) use the router password of the session that made
// them — no prompt, still encrypted. With an empty router password they are unencrypted
// and say so. `dont-encrypt=yes` is never used.
const BACKUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// YYYYMMDD-HHMMSS, with -2, -3… when several backups are made in the same second.
let lastBackupStamp = { stamp: '', n: 1 };
function backupStamp() {
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
  lastBackupStamp = { stamp, n: lastBackupStamp.stamp === stamp ? lastBackupStamp.n + 1 : 1 };
  return lastBackupStamp.n > 1 ? `${stamp}-${lastBackupStamp.n}` : stamp;
}

function backupSaveCmd(name, password) {
  if (!BACKUP_NAME_RE.test(name)) throw badInput('Backup name: letters, digits, dot, dash, underscore (up to 64)');
  return password
    ? `/system backup save name="${name}" password=${V.secret(password, 'Backup password', { min: 1, max: 128 })}`
    : `/system backup save name="${name}"`;
}

// A plan item for runSetupCmd: the real command (with the password) is built only when it runs.
// Without the password over a MAC connection, see runSafetyBackup.
function safetyBackupItem(base, byMac = false) {
  return { safetyBackup: base, show: `/system backup save name=${base}${byMac ? '' : ' password=<your router password>'}`, optional: true };
}
async function runSafetyBackup(conn, base) {
  // A MAC connection is not encrypted, so the router password must not travel over it.
  const pw = !isMac(conn) && conn.config && conn.config.password;
  let out;
  try { out = await conn.execute(backupSaveCmd(base, pw)); } catch (e) { out = `failure: ${e.message}`; }
  return { ok: !rosError(out), encrypted: !!pw, name: `${base}.backup`, out: rosError(out) ? rosErrorLine(out) : '' };
}

async function listBackupFiles(conn) {
  const rows = await rosPrintWithIds(conn, '/file');
  return rows.filter(f => /\.(backup|rsc)$/i.test(f.name || '')).map(f => ({
    id: f.id || '',
    filename: f.name,
    kind: /\.backup$/i.test(f.name) ? 'binary' : 'export',
    bytes: parseSize(f.size),
    size: f.size || '',
    created: f.creation_time || f.last_modified || '',
    automatic: /^(flash\/)?xplobox-(before-|daily-)/.test(f.name),
  }));
}

app.get('/api/backups', setupGuard(async (req, res, conn) => {
  res.json(await listBackupFiles(conn));
}));

app.post('/api/backup/create', setupGuard(async (req, res, conn) => {
  const name = req.body.name ? String(req.body.name).trim() : `xplobox-${backupStamp()}`;
  const password = req.body.password ? String(req.body.password) : '';
  if (!password && req.body.unencrypted !== true) throw badInput('Enter a password for the backup, or choose an unencrypted backup');
  if (password && password.length < 8) throw badInput('Backup password: at least 8 characters');
  const cmd = backupSaveCmd(name, password);
  const files = await listBackupFiles(conn);
  if (files.some(f => f.filename.replace(/^flash\//, '') === `${name}.backup`) && req.body.overwrite !== true) {
    throw conflict(`A backup called ${name}.backup already exists`);
  }
  await rosRun(conn, cmd, 'Save backup');
  // The router answers before the file shows up on some models: look for it briefly.
  let found = false;
  for (let i = 0; i < 5 && !found; i++) {
    found = (await listBackupFiles(conn)).some(f => f.filename.replace(/^flash\//, '') === `${name}.backup`);
    if (!found) await new Promise(r => setTimeout(r, 400));
  }
  if (!found) throw new RouterError(`The router said it saved ${name}.backup, but the file isn't listed`);
  res.json({ success: true, filename: `${name}.backup`, encrypted: !!password,
    message: `Backup saved as ${name}.backup${password ? ' (encrypted)' : ' (NOT encrypted)'}` });
}));

async function findBackupFile(conn, filename) {
  const f = String(filename || '');
  if (!/^(flash\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(backup|rsc)$/.test(f)) throw badInput('Unknown backup file');
  const file = (await listBackupFiles(conn)).find(x => x.filename === f);
  if (!file) { const e = new Error('That backup is no longer on the router. Reload the list.'); e.status = 404; throw e; }
  return file;
}

// Download a backup through XploBox (SFTP over the SSH session).
app.get('/api/backup/download', setupGuard(async (req, res, conn) => {
  const file = await findBackupFile(conn, req.query.file);
  if (typeof conn.readFile !== 'function') throw badInput('Downloading needs an SSH connection');
  const buf = await conn.readFile(file.filename);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/^flash\//, '')}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.end(buf);
}));

const RESTORE_CONFIRM_WORD = 'RESTORE';
app.post('/api/backup/restore', setupGuard(async (req, res, conn, session, sessionId) => {
  if (req.body.confirm !== RESTORE_CONFIRM_WORD) throw badInput(`Type ${RESTORE_CONFIRM_WORD} to confirm. The router's settings are replaced and it restarts.`);
  const file = await findBackupFile(conn, req.body.filename);
  if (file.kind !== 'binary') throw badInput('Only .backup files can be restored here (.rsc exports are imported, not restored)');
  const pw = req.body.password ? ` password=${V.secret(req.body.password, 'Backup password', { min: 1, max: 128 })}` : '';
  // Safety net: a text export of the current settings, kept in XploBox.
  try { await takeConfigSnapshot(conn, sessionId, `before restoring ${file.filename}`); } catch {}
  let out = '';
  try { out = await conn.executeConfirmed(`/system backup load name="${file.filename}"${pw}`); }
  catch (e) { if (!/did not answer|closed|ECONNRESET/i.test(e.message)) throw e; } // the router reboots
  if (rosError(out)) throw new RouterError(`The router refused the restore: ${rosErrorLine(out)}`);
  res.json({ success: true, message: `Restoring ${file.filename}. The router restarts; log in again in about 2 minutes.` });
}));

// ========== DHCP — MAKE LEASE STATIC (RESERVE IP) ==========

app.post('/api/dhcp/reserve', setupGuard(async (req, res, conn) => {
  const mac = V.mac(req.body.mac);
  const ip = req.body.ip ? V.ipv4(req.body.ip, 'IP address') : '';
  const leases = await printRows(conn, '/ip dhcp-server lease');
  const lease = leases.find(l => normMac(l.mac_address) === mac);
  if (!lease) return res.status(404).json({ error: 'No DHCP lease for this MAC address. The device must be connected first.' });
  if (lease.dynamic || /D/.test(lease._flags || '')) {
    await rosRun(conn, `/ip dhcp-server lease make-static [find mac-address="${mac}" dynamic=yes]`, 'Reserve address');
  }
  if (ip) {
    await rosRun(conn, `/ip dhcp-server lease set [find mac-address="${mac}"] address=${ip}`, 'Set reserved address');
    await internetLines.deviceMoved(conn, mac, ip);
  }
  res.json({ success: true, message: `IP reservation created for ${mac}` });
}));

// ========== WAN — MULTI-WAN (load balance / failover) ==========
//
// Everything XploBox adds is tagged "xplobox-lb" (per-WAN items "xplobox-lb-<wan>-…") so it
// can be removed again. Tested on MikroTik's virtual router with two lines (test/chr/),
// and with the mock router: input validation, and rollback when any command fails.

const LB_TAG = 'xplobox-lb';
const LB_PROBE_HOSTS = ['1.1.1.1', '9.9.9.9', '8.8.4.4', '208.67.222.222', '1.0.0.1', '149.112.112.112', '8.8.8.8', '208.67.220.220'];
const LB_GATEWAY_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}|[a-zA-Z0-9._@-]{1,64})$/;

async function detectMultiWan(conn) {
  const [wans, res, addrs, nat, dhcp, pppoe, routes, filter, policies] = await Promise.all([
    fetchWanStatus(conn),
    conn.execute('/system resource print'),
    rosPrintSafe(conn, '/ip address'),
    rosPrintSafe(conn, '/ip firewall nat'),
    rosPrintSafe(conn, '/ip dhcp-client'),
    rosPrintSafe(conn, '/interface pppoe-client'),
    rosPrintSafe(conn, '/ip route', { where: { 'dst-address': '0.0.0.0/0' } }),
    rosPrintWithIds(conn, '/ip firewall filter', { staticOnly: true }).catch(() => []),
    rosPrintSafe(conn, '/ip ipsec policy'),
  ]);
  const fasttrack = filter.find(f => f.chain === 'forward' && f.action === 'fasttrack-connection');
  const version = parseVersion((String(res).match(/version:\s*(\S+)/) || [])[1]);
  const members = await rosPrintSafe(conn, '/interface list member');
  const wanList = new Set(members.filter(m => (m.list || '').toUpperCase() === 'WAN' && !m.disabled).map(m => m.interface));
  const connected = [...new Set(addrs.filter(a => !a.disabled).map(a => parseCidr(a.address)?.netCidr).filter(Boolean))];
  return {
    rosMajor: version ? version[0] : 7,
    version: version ? version.join('.') : 'unknown',
    wans: wans.map(w => ({ name: w.name, gateway: w.gateway, kind: w.kind, status: w.status, detail: w.detail, ip: w.ip, comment: w.comment, routeActive: w.routeActive })),
    fasttrackId: fasttrack ? fasttrack.id || fasttrack.numbers : null,
    dhcpClients: dhcp,
    addresses: addrs.filter(a => !a.disabled).map(a => ({ interface: a.interface, net: parseCidr(a.address)?.netCidr })).filter(a => a.net),
    connected,
    officeNets: officeNets(policies),
    wanList,
    masqLists: new Set(nat.filter(r => r.chain === 'srcnat' && r.action === 'masquerade' && !r.disabled).map(r => r.out_interface_list).filter(Boolean)),
    masqIfaces: new Set(nat.filter(r => r.chain === 'srcnat' && r.action === 'masquerade' && !r.disabled && !/^xplobox-(lb|line)/.test(r.comment || '')).map(r => r.out_interface).filter(Boolean)),
    dhcpDistance: Object.fromEntries(dhcp.filter(d => !d.disabled).map(d => [d.interface, d.default_route_distance || '1'])),
    pppoeDistance: Object.fromEntries(pppoe.filter(p => !p.disabled).map(p => [p.name, p.default_route_distance || '1'])),
    userDefaults: routes.filter(r => !r.dynamic && !/^xplobox-(lb|line)/.test(r.comment || '') && !r.disabled && !r.routing_mark && (!r.routing_table || r.routing_table === 'main')).map(r => r.gateway),
  };
}

// Commands that remove everything multi-WAN added. RouterOS 6 has no /routing table.
function buildMultiWanRemoval(det, { restoreDistances = null, distances = true } = {}) {
  const t = `comment~"^${LB_TAG}"`;
  const cmds = [
    { cmd: `/tool netwatch remove [find ${t}]`, label: 'Remove health checks' },
    { cmd: `/ip firewall mangle remove [find ${t}]`, label: 'Remove traffic marking' },
    { cmd: `/ip firewall filter remove [find ${t}]`, label: 'Remove FastTrack exceptions' },
    { cmd: `/ip firewall nat remove [find ${t}]`, label: 'Remove per-WAN masquerade' },
    { cmd: `/ip firewall address-list remove [find list="${LB_TAG}-local"]`, label: 'Remove local-address list' },
    { cmd: `/ip route remove [find ${t}]`, label: 'Remove load-balancing routes' },
  ];
  if (det.rosMajor >= 7) cmds.push({ cmd: `/routing table remove [find ${t}]`, label: 'Remove routing tables' });
  if (!distances) return cmds;
  // Put DHCP / PPPoE default-route distances back: to what they were before, or the RouterOS default 1.
  for (const iface of Object.keys(det.dhcpDistance || {})) {
    const to = restoreDistances ? restoreDistances.dhcp[iface] : '1';
    if (rosToken(iface)) cmds.push({ cmd: `/ip dhcp-client set [find interface="${iface}"] default-route-distance=${parseInt(to, 10) || 1}`, label: `Restore ${iface} DHCP route priority` });
  }
  for (const iface of Object.keys(det.pppoeDistance || {})) {
    const to = restoreDistances ? restoreDistances.pppoe[iface] : '1';
    if (rosToken(iface)) cmds.push({ cmd: `/interface pppoe-client set [find name="${iface}"] default-route-distance=${parseInt(to, 10) || 1}`, label: `Restore ${iface} PPPoE route priority` });
  }
  return cmds;
}

// Pure: validated request + detected router state → ordered command list. Throws badInput.
function buildMultiWanPlan(input, det) {
  const method = input && input.method;
  if (!['pcc', 'nth', 'failover'].includes(method)) throw badInput('Method must be pcc, nth or failover');
  const list = Array.isArray(input.wans) ? input.wans : [];
  if (list.length < 2) throw badInput('Pick at least 2 internet connections');
  if (list.length > LB_PROBE_HOSTS.length) throw badInput(`At most ${LB_PROBE_HOSTS.length} connections`);
  const seen = new Set();
  const wans = list.map((w, i) => {
    const name = rosToken(w && w.name, 32);
    if (!name) throw badInput(`Connection ${i + 1}: invalid name`);
    if (seen.has(name)) throw badInput(`${name} is listed twice`);
    seen.add(name);
    const d = det.wans.find(x => x.name === name);
    if (!d) throw badInput(`${name} is not an internet connection on this router`);
    // Gateway always comes from the router, never from the browser.
    const gateway = String(d.gateway || '');
    if (!gateway || !LB_GATEWAY_RE.test(gateway)) throw badInput(`No gateway detected for ${name}. It needs a DHCP lease, a PPPoE connection or a default route.`);
    const weight = w.weight === undefined ? 1 : Number(w.weight);
    if (!Number.isInteger(weight) || weight < 1 || weight > 10) throw badInput(`${name}: weight must be 1–10`);
    return { name, gateway, weight, kind: d.kind, idx: i };
  });

  const v7 = det.rosMajor >= 7;
  const tableArg = (t) => v7 ? `routing-table=${t}` : `routing-mark=${t}`;
  const plan = [];
  const add = (cmd, label) => plan.push({ cmd, label });
  const notes = [];
  if (wans.some(w => w.kind === 'dhcp') && (method !== 'failover' || input.healthCheck)) notes.push('If a DHCP provider changes its gateway address, apply multi-WAN again.');
  if (!v7) notes.push('RouterOS 6 detected: routes use routing-mark= instead of routing tables.');
  if (det.userDefaults && det.userDefaults.length) notes.push(`Your own default route(s) via ${det.userDefaults.join(', ')} are left as they are; they may take priority over XploBox's routes.`);

  // 0. Start clean (apply is repeatable).
  for (const c of buildMultiWanRemoval(det, { distances: false })) plan.push(c);

  // 1. Main table: ordered default routes for anything not load-balanced (and for failover).
  //    DHCP/PPPoE connections add their own default route; set its distance instead of
  //    adding a duplicate.
  wans.forEach((w, i) => {
    const dist = i + 1;
    if (w.kind === 'dhcp') add(`/ip dhcp-client set [find interface="${w.name}"] default-route-distance=${dist}`, `${w.name}: priority ${dist} (DHCP route)`);
    else if (w.kind === 'pppoe') add(`/interface pppoe-client set [find name="${w.name}"] default-route-distance=${dist}`, `${w.name}: priority ${dist} (PPPoE route)`);
    else add(`/ip route add dst-address=0.0.0.0/0 gateway=${w.gateway} distance=${dist} check-gateway=ping comment="${LB_TAG}-${w.name}-default"`, `${w.name}: default route, priority ${dist}`);
  });

  // 2. Per-WAN masquerade where the existing NAT doesn't already cover the interface.
  for (const w of wans) {
    const covered = det.masqIfaces.has(w.name) || (det.wanList.has(w.name) && det.masqLists.has('WAN'));
    if (!covered) add(`/ip firewall nat add chain=srcnat out-interface=${w.name} action=masquerade ipsec-policy=out,none comment="${LB_TAG}-${w.name}-nat"`, `${w.name}: share the connection (masquerade)`);
  }

  if (method !== 'failover') {
    // 3. Routing tables (RouterOS 7 only) and per-WAN routes with fallback to the others.
    for (const w of wans) if (v7) add(`/routing table add name=${LB_TAG}-${w.name} fib comment="${LB_TAG}"`, `Routing table for ${w.name}`);
    for (const w of wans) {
      add(`/ip route add dst-address=0.0.0.0/0 gateway=${w.gateway} ${tableArg(`${LB_TAG}-${w.name}`)} distance=1 check-gateway=ping comment="${LB_TAG}-${w.name}-default"`, `${w.name}: route for its share of traffic`);
      // Tagged by the line it uses, so the health check of a dead line switches these off as well.
      let d = 2;
      for (const o of wans) {
        if (o.name === w.name) continue;
        add(`/ip route add dst-address=0.0.0.0/0 gateway=${o.gateway} ${tableArg(`${LB_TAG}-${w.name}`)} distance=${d++} check-gateway=ping comment="${LB_TAG}-${o.name}-default"`, `${w.name}'s share falls back to ${o.name} if it is down`);
      }
    }
    // 4. Local / LAN destinations are never load-balanced.
    for (const net of [...new Set([...det.connected, ...(det.officeNets || [])])]) add(`/ip firewall address-list add list=${LB_TAG}-local address=${net} comment="${LB_TAG}"`, det.connected.includes(net) ? `Keep ${net} local` : `${net} is reached through your office VPN`);
    add(`/ip firewall mangle add chain=prerouting dst-address-list=${LB_TAG}-local action=accept comment="${LB_TAG}"`, 'Local traffic is not load-balanced');
    // 5. Connections arriving on a WAN leave through the same WAN.
    for (const w of wans) add(`/ip firewall mangle add chain=prerouting in-interface=${w.name} connection-mark=no-mark action=mark-connection new-connection-mark=${LB_TAG}-${w.name} passthrough=yes comment="${LB_TAG}"`, `Replies to ${w.name} go back out ${w.name}`);
    // 6. Split new LAN connections.
    const S = wans.reduce((s, w) => s + w.weight, 0);
    let bucket = 0;
    for (const w of wans) {
      for (let k = 0; k < w.weight; k++) {
        const match = method === 'pcc'
          ? `per-connection-classifier=both-addresses:${S}/${bucket}`
          // NTH with one counter per rule and passthrough=no: rule b takes 1/(S-b) of what
          // reaches it, which gives every bucket an equal share.
          : `nth=${S - bucket},1`;
        add(`/ip firewall mangle add chain=prerouting in-interface-list=LAN connection-mark=no-mark dst-address-type=!local ${match} action=mark-connection new-connection-mark=${LB_TAG}-${w.name} passthrough=${method === 'nth' ? 'no' : 'yes'} comment="${LB_TAG}"`, `${method.toUpperCase()} share ${bucket + 1}/${S} → ${w.name}`);
        bucket++;
      }
    }
    // FastTrack (on in MikroTik's default firewall) ignores route marks: balanced connections
    // would jump back to the main line after their first packets. Keep them out of it.
    if (det.fasttrackId) for (const w of wans) add(`/ip firewall filter add chain=forward action=accept connection-state=established,related connection-mark=${LB_TAG}-${w.name} comment="${LB_TAG}" place-before=${det.fasttrackId}`, `${w.name}'s connections stay out of FastTrack`);
    // 7. Route marked connections (LAN traffic and the router's own replies).
    for (const w of wans) {
      add(`/ip firewall mangle add chain=prerouting in-interface-list=LAN connection-mark=${LB_TAG}-${w.name} action=mark-routing new-routing-mark=${LB_TAG}-${w.name} passthrough=no comment="${LB_TAG}"`, `${w.name}'s connections use its route`);
      add(`/ip firewall mangle add chain=output connection-mark=${LB_TAG}-${w.name} action=mark-routing new-routing-mark=${LB_TAG}-${w.name} passthrough=no comment="${LB_TAG}"`, `Router's own replies on ${w.name} use its route`);
    }
  }

  // 8. Health checks: ping a public host through each WAN; when it stops answering, turn that
  //    WAN's default routes off (and back on when it answers again). check-gateway=ping only
  //    notices a dead gateway, not a dead ISP behind it.
  if (input.healthCheck) {
    wans.forEach((w, i) => {
      const host = LB_PROBE_HOSTS[i];
      add(`/ip route add dst-address=${host}/32 gateway=${w.gateway} scope=10 comment="${LB_TAG}-${w.name}-probe"`, `${host} is always checked through ${w.name}`);
      const sel = `[find comment="${LB_TAG}-${w.name}-default"]`;
      // The DHCP/PPPoE route can't be disabled, so its priority is dropped to last instead.
      const client = w.kind === 'dhcp' ? `/ip dhcp-client set [find interface="${w.name}"]` : w.kind === 'pppoe' ? `/interface pppoe-client set [find name="${w.name}"]` : null;
      const watch = `${LB_TAG}-${w.name}-watch`;
      const down = ifStillDown(watch, `/ip route disable ${sel}${client ? `; ${client} default-route-distance=250` : ''}`);
      const up = `/ip route enable ${sel}${client ? `; ${client} default-route-distance=${i + 1}` : ''}`;
      add(`/tool netwatch add host=${host} interval=10s timeout=2s down-script="${rosEscape(down)}" up-script="${rosEscape(up)}" comment="${watch}"`, `${w.name}: switch off when ${host} does not answer twice in a row`);
      // RouterOS 7 starts such checks 5 minutes after the router was switched on: after a power cut
      // nobody would notice a dead line until then. Older 7.x has no such setting, and no such wait.
      if (v7) plan.push({ cmd: `/tool netwatch set [find comment="${watch}"] startup-delay=30s`, label: `${w.name}: check it soon after the router restarts`, optional: true });
    });
  }
  return { method, wans: wans.map(({ name, gateway, weight }) => ({ name, gateway, weight })), routerOs: det.version, notes, commands: plan };
}

// Netwatch reports "down" after one lost ping, which happens on every busy line. Wait for the next
// ping (10 s later) and act only when that one is lost as well.
function ifStillDown(comment, action) { return `:delay 13s; :if ([/tool netwatch get [find comment="${comment}"] status] = "down") do={ ${action} }`; }

async function runMultiWanCommands(conn, cmds) {
  const done = [];
  for (const c of cmds) {
    let out = await conn.execute(c.cmd);
    // "no such item" for what the router itself just found: it went away in between, so look again. Seen on
    // RouterOS 7.16.2: after a hang the router lists a route that it can't remove. Only a restart helps then.
    const gone = () => / remove \[find /.test(c.cmd) && /no such item/.test(out);
    for (let i = 0; i < 2 && gone(); i++) { await new Promise(r => setTimeout(r, 1000)); out = await conn.execute(c.cmd); }
    if (rosError(out)) { if (c.optional) continue; return { done, failed: { label: c.label, error: gone() ? 'the router lists something that it can not remove. Restart the router, then try again' : rosErrorLine(out) } }; }
    done.push(c.label);
  }
  return { done, failed: null };
}

app.post('/api/wan/preview-lb', setupGuard(async (req, res, conn) => {
  const det = await detectMultiWan(conn);
  res.json(buildMultiWanPlan(req.body, det));
}));

app.post('/api/wan/apply-lb', setupGuard(async (req, res, conn, session, sessionId) => {
  const det = await detectMultiWan(conn);
  const plan = buildMultiWanPlan(req.body, det);
  if (conn instanceof RouterAPIConnection || isMac(conn)) plan.notes.push('No copy of the settings was saved first: that needs an SSH login.');
  else await takeConfigSnapshot(conn, sessionId, 'Before multi-WAN');
  const { done, failed } = await runMultiWanCommands(conn, plan.commands);
  if (!failed) {
    return res.json({ success: true, message: `${plan.method.toUpperCase()} on ${plan.wans.map(w => w.name).join(' + ')}: ${done.length} changes applied`, applied: done.length, notes: plan.notes });
  }
  // Roll back: remove everything tagged and restore the route distances as they were.
  const rb = await runMultiWanCommands(conn, buildMultiWanRemoval(det, { restoreDistances: { dhcp: det.dhcpDistance, pppoe: det.pppoeDistance } }));
  res.status(500).json({
    error: `Multi-WAN was not applied: "${failed.label}" failed (${failed.error}).`,
    failed: [failed],
    appliedBeforeFailure: done.length,
    rolledBack: !rb.failed,
    rollbackError: rb.failed ? `${rb.failed.label}: ${rb.failed.error}` : undefined,
  });
}));

app.post('/api/wan/remove-lb', setupGuard(async (req, res, conn) => {
  const det = await detectMultiWan(conn);
  const { done, failed } = await runMultiWanCommands(conn, buildMultiWanRemoval(det));
  if (failed) return res.status(500).json({ error: `Could not finish removing multi-WAN: "${failed.label}" failed (${failed.error})`, removed: done.length });
  res.json({ success: true, message: 'Multi-WAN removed; DHCP/PPPoE route priorities set back to 1' });
}));

// ========== INTERNET LINE PER DEVICE AND VPN ==========
// Which line (WAN) a PC or VPN uses and which one backs it up: lib/internet-lines.js.

const internetLines = createInternetLines({
  rosPrint, rosGet, rosPrintSafe, rosPrintWithIds, rosRun, rosError, rosEscape, rosToken, normMac, isIPv4: (s) => ipv4Re.test(String(s || '')),
  isPrivateIp, ipToInt, intToIp, detectMultiWan, fetchDhcpClients, takeConfigSnapshot, badInput, conflict,
});

// The VPN to another office with a backup tunnel per internet line: lib/vpn-backup.js.
const vpnBackup = createVpnBackup({
  rosPrint, rosGet, rosPrintSafe, rosPrintWithIds, rosRun, rosError, rosEscape, isIPv4: (s) => ipv4Re.test(String(s || '')), isPrivateIp: (ip) => isPrivateIp(ipToInt(ip)),
  fetchWanStatus, placeBefore, readLog, takeConfigSnapshot, badInput, conflict, isMac, ...vpnTiming(),
});
// The mock router needs no minute per tunnel.
function vpnTiming() { const t = parseFloat(process.env.XPLOBOX_VPN_TEST_S); return t > 0 ? { testSeconds: t, switchSeconds: t, pollMs: 40 } : {}; }

const dnsSettings = async (conn) => {
  const kv = parseRouterOSKeyValue(await conn.execute('/ip dns print'))[0];
  return kv ? { servers: (kv.servers || '').replace(/\s+/g, ''), allowRemote: truthy(kv.allow_remote_requests), inUse: [kv.servers, kv.dynamic_servers].join(',').split(/[\s,]+/).filter(Boolean), doh: kv.use_doh_server || '' } : null;
};
// Can XploBox open a new connection to this router? Without logging in.
async function canConnect(conn) {
  if (conn instanceof RouterMacConnection) return true; // works without addresses and firewall
  const { host, port, apiPort } = conn.config;
  return new Promise((resolve) => {
    const s = net.connect({ host, port: conn instanceof RouterAPIConnection ? apiPort || port : port || 22 }), done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(4000, () => done(false)); s.on('error', () => done(false));
    s.on(conn instanceof RouterConnection ? 'data' : 'connect', () => done(true)); // SSH greets first
  });
}
// One quick ping to two well-known addresses.
async function internetWorks(conn) {
  for (const host of ['1.1.1.1', '8.8.8.8']) {
    const out = await conn.execute(pingCmd(host, 2, ' interval=200ms')), r = rosError(out) ? null : pingTotals(out);
    if (r && r.received > 0) return true;
  }
  return false;
}
// Does this DNS server answer the router?
async function answersNames(conn, server) {
  if (conn instanceof RouterAPIConnection) return null; // the API can't ask
  const out = String(await conn.execute(`:put [:resolve "example.com" server=${server}]`));
  return !/timeout|timed out|unreachable|no route|refused/i.test(out);
}
// Asks this server itself. Without a server the router may answer from its memory, for hours after the line went dead.
async function serverFinds(conn, server) {
  if (conn instanceof RouterAPIConnection) return null; // the API can't ask
  return /^\s*\d+(\.\d+){3}\s*$/.test(String(await conn.execute(`:put [:resolve "example.com" server=${V.ipv4(server, 'DNS server')}]`)));
}
// Before "Set everything to automatic": how to put every choice back.
async function linesBack(conn) {
  const o = await internetLines.overview(conn);
  const had = [...o.devices, ...o.vpn].map(x => ({ target: { type: x.type, id: x.id }, choice: x.choice })).concat(o.tunnels.map(x => ({ target: { type: 'tunnel', id: x.remote }, choice: x.choice }))).filter(x => x.choice);
  return had.length ? async (c, sessionId) => {
    const failed = [];
    for (const h of had) { try { await internetLines.assign(c, sessionId, { target: h.target, primary: h.choice.primary, backup: h.choice.backup }); } catch (e) { failed.push(e); } }
    if (failed.length) { failed[0].message = `${failed.length} of ${had.length} choices could not be put back: ${failed[0].message}`; throw failed[0]; }
  } : null;
}
// The exact opposite of a change (lib/opposites.js), used by the way back for risky changes and the Undo button.
const wifi = createWifi({ rosPrint, rosPrintSafe, rosRun, rosGet, rosEscape, rosError, badInput, conflict,
  apiRun: (conn, cmd, words) => (conn instanceof RouterAPIConnection ? changeLog.watch(cmd, async () => { await conn.send(words); return ''; }) : conn.execute(cmd)) });
const queues = createQueues({ rosPrint, rosPrintSafe, rosPrintWithIds, rosCounters, rosRun, rosById, rosEscape, V, badInput, conflict, toCount, hotspotNets: (conn) => hotspot.nets(conn) });
const pppoe = createPppoe({ rosPrint, rosPrintSafe, rosPrintWithIds, rosRun, rosGet, rosEscape, placeBefore, parseCidr, intToIp, V, badInput, conflict, queues, lineNames: async (conn) => [...(await fetchWanStatus(conn)).flatMap(w => [w.name, w.interface]), ...(await rosPrintSafe(conn, '/interface pppoe-client')).map(c => c.interface)].filter(Boolean) });
const hotspot = createHotspot({ rosPrint, rosPrintSafe, rosPrintWithIds, rosRun, rosGet, rosEscape, parseCidr, V, badInput, conflict, toCount, queues });
const opposites = createOpposites({ queueUndo: queues.undo, pppoeUndo: pppoe.undo, hotspotUndo: hotspot.undo, rosPrint, rosPrintWithIds, rosRun, rosGet, rosEscape, conflict, dnsSettings, linesBack, wifiBack: wifi.back });
safeUndo = createSafeUndo({
  rosPrint, rosPrintSafe, rosRun, rosEscape, conflict, badInput, opposites, canConnect, internetWorks, cutsOff, stopsInternet,
  vpnWayBack: (conn, body) => vpnBackup.wayBack(conn, body), timing: undoTiming(),
});
// The tests can't wait minutes.
function undoTiming() { const f = parseFloat(process.env.XPLOBOX_UNDO_TEST_S); return f > 0 ? { everyMs: f * 250, bigEveryMs: f * 250, keepAfterMs: f * 1000, bigKeepBeforeEndMs: 300000 - f * 1000, probeGapMs: f * 1000 } : {}; }
lifecycle.atStop(() => safeUndo.leaveAll());

// The check before a change: lib/impact.js.
let assistant = null; // registered further down
const checker = createImpact({
  rows: async (conn, menu, { ids = false } = {}) => { try { return await (ids ? rosPrintWithIds : rosPrint)(conn, menu); } catch (e) { if (e.fromRouter) return []; throw e; } },
  lines: fetchWanStatus, dnsSettings, answersNames, onWifi: wifi.uses,
  localMac: (ip) => { for (const list of Object.values(os.networkInterfaces())) for (const n of list || []) if (n.address === ip && !/^(00:){5}00$/.test(n.mac)) return n.mac; return ''; },
  readScript: (conn, name) => (typeof name === 'string' && /^[\w.-]{1,64}$/.test(name) ? rosGet(conn, '/system script', { name }, 'source') : ''),
  usedThisMonth: (sessionId, mac) => { const w = monitor && monitor.of(sessionId), d = w && monitor.usageOf(w, '').devices.find(x => x.mac === normMac(mac)); return d && d.limit ? d.limit.used : d ? d.up + d.down : 0; },
  lineOk: async (conn, sessionId, name) => {
    const l = (await fetchWanStatus(conn)).find(x => x.name === name), w = monitor && monitor.of(sessionId), m = w && monitor.view(w).lines.find(x => x.name === name);
    return !l ? null : l.status === 'up' && !(m && m.ok === false);
  },
  hasOpposite: async (conn, path, body) => !!(await opposites[path].back(conn, body)),
  aiReady: () => !!assistant && assistant.ready(),
});
impact = checker.middleware({
  loginOf: (req) => { const id = req.headers['x-session-id'], session = sessions.get(id); return session && !sessionExpired(session) ? { conn: getConnection(id), session, sessionId: id, browser: normalizeIp(req.socket.remoteAddress) } : null; },
  wayBack: (req, risks) => safeUndo.wayBack(req.path, req.body, { safe: !!minutesWanted(req), cuts: cutsOff(risks) }),
});
app.get('/api/undo', setupGuard(async (req, res, conn) => { res.json(await safeUndo.status(conn)); }));
app.post('/api/undo/start', setupGuard(async (req, res, conn) => { res.json(await safeUndo.start(conn, req.body.minutes)); }));
app.post('/api/undo/keep', setupGuard(async (req, res, conn) => { res.json(await safeUndo.keep(conn)); }));
app.post('/api/undo/now', setupGuard(async (req, res, conn) => { res.json(await safeUndo.undoNow(conn)); }));
// Puts one small change back. That is a change too, so it is looked at first.
app.post('/api/undo/last', setupGuard(async (req, res, conn, session, sessionId) => {
  const id = String(req.body.id ?? ''), step = safeUndo.findRecent(conn, id);
  if (Array.isArray(step.back) && req.headers['x-check'] === '1') {
    const risks = await checker.ofCommands(step.back, { conn, session, sessionId, browser: normalizeIp(req.socket.remoteAddress) });
    if (checker.refuse(req, res, risks, 'none')) return;
  }
  res.json(await safeUndo.undoRecent(conn, id, sessionId));
}));

// ========== WATCHING: INTERNET LINES, NEW DEVICES, DATA USE ==========
// lib/monitor.js reads in the background; these routes show what it saw.

// The router's clock, and whether it is right enough for rules with a time.
async function routerClock(conn) {
  const kv = parseRouterOSKeyValue(await conn.execute('/system clock print'))[0] || {};
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const old = /^(\w{3})\/(\d\d)\/(\d{4})$/.exec(kv.date || '');
  const date = old ? `${old[3]}-${String(months.indexOf(old[1].toLowerCase()) + 1).padStart(2, '0')}-${old[2]}` : kv.date || '';
  const off = /^([+-])(\d\d):(\d\d)$/.exec(kv.gmt_offset || '');
  const at = Date.parse(`${date}T${kv.time || ''}${off ? off[0] : 'Z'}`);
  const utcWrong = Number.isFinite(at) && Math.abs(at - Date.now()) > 5 * 60000;
  const here = -new Date().getTimezoneOffset(), there = off ? (off[1] === '-' ? -1 : 1) * (Number(off[2]) * 60 + Number(off[3])) : 0;
  return { date, time: kv.time || '', zone: kv.time_zone_name || '', known: Number.isFinite(at), wrong: utcWrong, otherZone: !utcWrong && there !== here };
}

// Something that stays the same when the router's address changes.
async function routerSerial(conn) {
  const read = async (menu, ...keys) => { const out = await conn.execute(`${menu} print`); const kv = rosError(out) ? {} : parseRouterOSKeyValue(out)[0] || {}; return keys.map(k => kv[k]).find(Boolean); };
  return (await read('/system routerboard', 'serial_number')) || (await read('/system license', 'software_id', 'system_id')) || `${conn.config.host}:${conn.config.port || conn.config.apiPort || ''}`;
}

// The name of this router's files in the data folder.
const routerIds = new WeakMap();
function routerIdOf(conn) {
  if (!routerIds.has(conn)) { const p = routerSerial(conn).then(routerStore.idFor); routerIds.set(conn, p); p.catch(() => routerIds.delete(conn)); }
  return routerIds.get(conn);
}

// Every device on the home side: address, MAC address, name. `wan` = names of the internet lines.
async function fetchLanDevices(conn, wan) {
  const [leases, arp, members] = await Promise.all([rosPrintSafe(conn, '/ip dhcp-server lease'), rosPrint(conn, '/ip arp'), rosPrintSafe(conn, '/interface list member')]);
  const outside = new Set([...wan, ...members.filter(m => m.list === 'WAN' && !m.disabled).map(m => m.interface)]), out = new Map();
  for (const a of arp) if (a.mac_address && ipv4Re.test(a.address || '') && !outside.has(a.interface) && !a.invalid && a.status !== 'failed') out.set(a.address, { ip: a.address, mac: a.mac_address, name: a.comment || '' });
  for (const l of leases) {
    const ip = l.active_address || l.address, mac = l.active_mac_address || l.mac_address;
    if (l.status === 'bound' && mac && ipv4Re.test(ip || '')) out.set(ip, { ip, mac, name: l.comment || l.host_name || '' });
  }
  return [...out.values()];
}
const isLocalIp = (ip) => {
  if (!ipv4Re.test(ip || '')) return true; // IPv6 rows are not in this table; anything odd is not counted
  const n = ipToInt(ip), a = n >>> 24;
  return isPrivateIp(n) || a === 127 || a === 0 || a >= 224 || (n >>> 16) === ((169 << 8) | 254);
};

const routerStore = createRouterStore(DATA_DIR);
monitor = process.env.XPLOBOX_MONITOR_MS === 'off' ? null : createMonitor({
  store: routerStore, rosPrint, rosPrintSafe, fetchWanStatus, fetchLanDevices, isLocalIp, routerSerial, normMac,
  isOpen: (id) => sessions.has(id),
  identity: async (conn) => (parseRouterOSKeyValue(await conn.execute('/system identity print'))[0] || {}).name || '',
  choicesInUse: (conn) => internetLines.inUse(conn), officeVpns: (conn) => vpnBackup.state(conn),
  limitDevice: (conn, mac, ip, off) => changeLog.run({ router: conn.config.host, user: '', path: '', screen: 'Usage', text: `Data limit: internet of ${mac} ${off ? 'paused' : 'allowed again'}` }, () => setDeviceInternet(conn, LIMIT_TAG, mac, ip, off)),
  // A connection of its own, with the same login, after the session has ended ("Keep watching").
  reopen: (conn) => new conn.constructor({ ...conn.config, acceptFingerprint: undefined, replacePin: false }),
  notify: sendNotification, notifySettings: loadNotifConfig,
  systemStats: async (conn) => { const s = await fetchSystemStats(conn); return { cpu: s.cpu, memory: s.memory, uptimeSec: uptimeSeconds(s.uptime) }; },
  canCopySettings: (conn) => conn instanceof RouterConnection,
  copySettings: async (conn, id) => settingsHistory.save(id, await exportConfig(conn), 'Daily copy', { unlessSame: true }),
});
process.once('exit', () => { if (monitor) monitor.stopAll(); });
lifecycle.atStop(() => { if (monitor) monitor.stopAll(); for (const id of [...sessions.keys()]) endSession(id, 'XploBox was stopped'); });

const speedTest = createSpeedTest({ rosRun, rosError, rosErrorLine, rosToken, resolveName, fetchWanStatus, badInput, conflict });
const bedtime = createBedtime({ rosPrint, rosPrintSafe, rosRun, rosEscape, normMac, placeBefore, hasIpv6, routerClock, badInput, endConnections });

// Runs a handler with this session's watcher.
const watched = (handler) => setupGuard(async (req, res, conn, session, sessionId) => {
  const w = monitor && monitor.of(sessionId);
  if (!w) throw conflict(isMac(conn) ? 'This needs a normal login (SSH or API). You are connected by MAC address.' : 'XploBox has just started watching this router. Try again in a few seconds.');
  await handler(req, res, conn, w, session);
});

app.get('/api/monitor', watched(async (req, res, conn, w) => { res.json(monitor.view(w)); }));

// "Keep watching" keeps this login in memory after you log out; "usage" counts data per device.
app.post('/api/monitor/settings', watched(async (req, res, conn, w, session) => {
  const { usage, keepWatching, history } = req.body, next = {};
  for (const [k, v] of Object.entries({ usage, keepWatching, history })) if (v !== undefined) { if (typeof v !== 'boolean') throw badInput(`${k} must be true or false`); next[k] = v; }
  if (!Object.keys(next).length) throw badInput('Nothing to change');
  monitor.setSettings(w, next, session.username);
  res.json({ success: true, ...monitor.view(w) });
}));

app.get('/api/monitor/quality', watched(async (req, res, conn, w) => {
  const hours = Math.min(31 * 24, Math.max(1, parseInt(req.query.hours, 10) || 24));
  res.json(monitor.qualityOf(w, hours));
}));

app.post('/api/monitor/enable-checks', watched(async (req, res, conn) => { res.json(await internetLines.enableChecks(conn)); }));

app.post('/api/monitor/speed-test', watched(async (req, res, conn, w) => {
  const r = await speedTest.run(conn, String(req.body.line || ''));
  const d = monitor.data(w);
  d.speeds.push({ at: Date.now(), line: r.line, mbps: r.mbps });
  monitor.save(w);
  res.json({ success: true, ...r });
}));

app.get('/api/usage', watched(async (req, res, conn, w) => {
  const period = String(req.query.period || '');
  if (period && !/^\d{4}-\d\d(-\d\d)?$/.test(period)) throw badInput('period must look like 2026-12 or 2026-12-31');
  res.json(monitor.usageOf(w, period));
}));

app.post('/api/usage/limit', watched(async (req, res, conn, w, session) => {
  await requireRouterAdmin(conn, session, 'set data limits');
  const mac = normMac(req.body.mac);
  if (!mac) throw badInput('A valid MAC address is required');
  const d = monitor.data(w), old = Object.hasOwn(d.limits, mac) ? d.limits[mac] : null;
  if (req.body.remove === true) {
    delete d.limits[mac];
    await monitor.idle(w);
    if ((await pausedMacs(conn, LIMIT_TAG)).has(mac)) await setDeviceInternet(conn, LIMIT_TAG, mac, '', false);
  } else {
    const gb = Number(req.body.gb);
    if (!(gb >= 0.1 && gb <= 100000)) throw badInput('The limit must be between 0.1 and 100000 GB');
    const action = V.oneOf(req.body.action, ['alert', 'pause'], 'Action');
    // A changed limit starts fresh: it can tell again, and pause again.
    d.limits[mac] = { gb: Math.round(gb * 10) / 10, action, paused: !!(old && old.paused), month: old ? old.month : undefined };
    if (!d.settings.usage) monitor.setSettings(w, { usage: true });
  }
  monitor.save(w);
  res.json({ success: true, message: req.body.remove === true ? 'Limit removed' : 'Limit saved' });
}));

app.get('/api/devices/schedules', setupGuard(async (req, res, conn) => { res.json(await bedtime.list(conn)); }));
app.post('/api/devices/schedule', setupGuard(async (req, res, conn) => {
  const { mac, from, to, days, remove } = req.body;
  res.json(await bedtime.set(conn, { mac, from, to, days, remove }));
}));

// One small answer per router, for the overview of all routers.
app.get('/api/summary', setupGuard(async (req, res, conn, session, sessionId) => {
  const [stats, lines, ident, devices, hasWifi] = await Promise.all([
    fetchSystemStats(conn), fetchWanStatus(conn), conn.execute('/system identity print'), rosPrintSafe(conn, '/ip dhcp-server lease', { where: { status: 'bound' } }),
    session.hasWifi ?? wifi.has(conn).catch(() => undefined), // does not change while somebody is logged in
  ]);
  session.hasWifi = hasWifi;
  const w = monitor && monitor.of(sessionId), seen = w ? monitor.view(w) : null;
  res.json({
    name: (parseRouterOSKeyValue(ident)[0] || {}).name || 'MikroTik', host: session.host,
    model: stats.model, version: stats.version, uptime: stats.uptime, cpu: stats.cpu, memory: stats.memory, devices: devices.length, wifi: !!hasWifi,
    lines: lines.map(l => { const m = seen && seen.lines.find(x => x.name === l.name); return { name: l.name, label: l.comment || l.name, up: l.status === 'up' && !(m && m.ok === false), isDefault: !!l.routeActive }; }),
  });
}));

const accessRepair = createAccessRepair({ serviceAt, rosPrint, rosPrintSafe, rosRun, rosEscape, placeBefore, ipToInt, intToIp, parseCidr, isPrivateIp, addressListCovers, V, badInput, conflict, localLinks });
app.get('/api/access-repair', setupGuard(async (req, res, conn) => { res.json(await accessRepair.status(conn)); }));
app.post('/api/access-repair/preview', setupGuard(async (req, res, conn) => {
  const { addAddress, address, interface: iface, ssh, allow } = req.body;
  res.json(await accessRepair.preview(conn, { addAddress, address, interface: iface, ssh, allow }));
}));
app.post('/api/access-repair/apply', setupGuard(async (req, res, conn) => {
  const { addAddress, address, interface: iface, ssh, allow } = req.body;
  res.json({ success: true, ...await accessRepair.apply(conn, { addAddress, address, interface: iface, ssh, allow }) });
}));
app.post('/api/access-repair/remove-rule', setupGuard(async (req, res, conn) => { await accessRepair.removeRule(conn); res.json({ success: true }); }));

app.get('/api/internet-lines', setupGuard(async (req, res, conn) => {
  res.json(await internetLines.overview(conn));
}));

// { target: { type: device | vpn-user | vpn-pool | wg-peer | tunnel, id }, primary: line or null, backup: line or null }
app.post('/api/internet-lines/assign', setupGuard(async (req, res, conn, session, sessionId) => {
  res.json(await internetLines.assign(conn, sessionId, { target: req.body.target, primary: req.body.primary, backup: req.body.backup }));
}));

app.post('/api/internet-lines/remove-all', setupGuard(async (req, res, conn) => {
  res.json(await internetLines.removeAll(conn));
}));

// A name for a line ("Fiber", "4G"): the interface comment, so WinBox shows it too.
app.post('/api/internet-lines/label', setupGuard(async (req, res, conn) => {
  const name = V.name(req.body.name, 'Line');
  if (!(await rosPrint(conn, '/interface', { where: { name } })).length) throw badInput(`No interface named "${name}"`);
  await rosRun(conn, `/interface set [find name="${name}"] comment=${V.text(String(req.body.label ?? '').trim(), 'Name', 40)}`, 'Name the line');
  res.json({ success: true });
}));

// ---------- Office VPN with automatic backup ----------
app.get('/api/vpn-backup', setupGuard(async (req, res, conn, session, sessionId) => {
  const w = monitor && monitor.of(sessionId);
  res.json(await vpnBackup.overview(conn, { tests: w ? monitor.data(w).vpn : {} }));
}));
const forgetVpnTest = (sessionId, id) => { const w = monitor && monitor.of(sessionId); if (!w || !monitor.data(w).vpn[id]) return; delete monitor.data(w).vpn[id]; try { monitor.save(w); } catch { /* shown on the page as a save problem */ } };
// { tunnels: [{ peer, line }], checks: ['192.0.2.1'], name, every, fails, back: '03:00' or '', allowIn, auto }
app.post('/api/vpn-backup/preview', setupGuard(async (req, res, conn) => { res.json(await vpnBackup.preview(conn, req.body)); }));
app.post('/api/vpn-backup/apply', setupGuard(async (req, res, conn, session, sessionId) => { const r = await vpnBackup.apply(conn, sessionId, req.body); forgetVpnTest(sessionId, r.id); res.json(r); }));
app.post('/api/vpn-backup/switch', setupGuard(async (req, res, conn) => { res.json(await vpnBackup.switchTo(conn, req.body)); }));
app.post('/api/vpn-backup/auto', setupGuard(async (req, res, conn) => { res.json(await vpnBackup.setAuto(conn, req.body)); }));
app.post('/api/vpn-backup/settings', setupGuard(async (req, res, conn) => { res.json(await vpnBackup.saveSettings(conn, req.body)); }));
app.post('/api/vpn-backup/remove', setupGuard(async (req, res, conn, session, sessionId) => { const r = await vpnBackup.remove(conn, req.body); forgetVpnTest(sessionId, req.body.id); res.json(r); }));
app.post('/api/vpn-backup/add-tunnel', setupGuard(async (req, res, conn) => { res.json(await vpnBackup.addTunnel(conn, req.body)); }));
app.post('/api/vpn-backup/test', setupGuard(async (req, res, conn, session, sessionId) => {
  const w = monitor && monitor.of(sessionId);
  // The result is kept, so the page can still say later which tunnels were seen working.
  res.json(await vpnBackup.startTest(conn, req.body, (id, result) => { if (w) { monitor.data(w).vpn[id] = result; try { monitor.save(w); } catch { /* shown on the page as a save problem */ } } }));
}));

// ========== SCHEDULER / AUTOMATION ==========

app.get('/api/scheduler', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const entries = await printRows(conn, '/system scheduler');
    res.json(entries.map(e => ({
      id: e.numbers || '',
      name: e.name || '',
      startDate: e.start_date || '',
      startTime: e.start_time || '',
      interval: e.interval || '00:00:00',
      onEvent: e.on_event || '',
      policy: e.policy || '',
      runCount: parseInt(e.run_count) || 0,
      disabled: truthy(e.disabled),
      comment: e.comment || '',
      nextRun: e.next_run || '',
    })));
  } catch (err) { sendError(res, err); }
});

app.post('/api/scheduler/add', setupGuard(async (req, res, conn) => {
  const { name, onEvent, startTime = '00:00:00', interval = '1d', comment, disabled = false } = req.body;
  const n = V.name(name, 'Task name');
  if (typeof onEvent !== 'string' || !onEvent.trim() || onEvent.length > 4000) throw badInput('What to run (on-event): 1 to 4000 characters');
  const st = String(startTime).trim();
  if (!/^(startup|\d{2}:\d{2}:\d{2})$/.test(st)) throw badInput('Start time must be HH:MM:SS or "startup"');
  let cmd = `/system scheduler add name="${n}" on-event="${rosEscape(onEvent)}" start-time=${st} interval=${V.duration(interval, 'Interval')} policy=read,write,policy,test`;
  if (comment) cmd += ` comment=${V.text(comment, 'Comment')}`;
  if (V.bool(disabled)) cmd += ' disabled=yes';
  await rosRun(conn, cmd, 'Add scheduled task');
  res.json({ success: true, message: `Scheduler task "${n}" created` });
}));

async function schedulerExists(conn, n) {
  return parseInt(await conn.execute(`:put [:len [/system scheduler find name="${n}"]]`), 10) > 0;
}
app.post('/api/scheduler/remove', setupGuard(async (req, res, conn) => {
  const n = V.name(req.body.name, 'Task name');
  if (!(await schedulerExists(conn, n))) throw conflict(`Task "${n}" no longer exists. Reload the list.`);
  await rosRun(conn, `/system scheduler remove [find name="${n}"]`, 'Remove scheduled task');
  res.json({ success: true, message: `Scheduler task "${n}" removed` });
}));

app.post('/api/scheduler/toggle', setupGuard(async (req, res, conn) => {
  const n = V.name(req.body.name, 'Task name');
  const off = V.bool(req.body.disabled);
  if (!(await schedulerExists(conn, n))) throw conflict(`Task "${n}" no longer exists. Reload the list.`);
  await rosRun(conn, `/system scheduler set [find name="${n}"] disabled=${off ? 'yes' : 'no'}`, 'Change scheduled task');
  res.json({ success: true, message: `Task "${n}" ${off ? 'disabled' : 'enabled'}` });
}));

// ---------- Automation recipes ----------
// Each recipe is data: scripts, scheduled tasks and optionally a netwatch entry or
// firewall rules, all named/commented "xplobox-…". Deploy removes an older copy (and the
// pre-rename "nf-…" copy) first, adds everything with error checks, and removes what it
// added if any step fails. Script sources are stored literally (rosEscape escapes " and $).
// RouterOS 6 and 7 accept all recipes (test/chr/); what they do at their moment is not tested there.
const RECIPE_POLICY = 'read,write,policy,test';
async function routerMajor(conn) {
  const v = parseVersion((String(await conn.execute('/system resource print')).match(/version:\s*(\S+)/) || [])[1]);
  return v ? v[0] : 7;
}
async function buildRecipe(conn, recipeId) {
  switch (recipeId) {
    case 'daily-backup': {
      // A daily configuration export WITHOUT secrets (no passwords or keys in the file),
      // so it is safe to leave unencrypted on the router. A full encrypted backup needs a
      // password, which would then have to be stored in a router script: we don't do that.
      const major = await routerMajor(conn);
      const src = major >= 7 ? '/export file=xplobox-daily-export' : '/export hide-sensitive file=xplobox-daily-export';
      return {
        scripts: [{ name: 'xplobox-daily-backup', source: src }],
        schedulers: [{ name: 'xplobox-daily-backup', onEvent: 'xplobox-daily-backup', startTime: '02:00:00', interval: '1d', comment: 'XploBox: daily configuration export (no secrets)' }],
        legacy: ['nf-daily-backup'],
        steps: ['Script xplobox-daily-backup: exports the configuration without passwords or keys', 'Runs daily at 02:00 and keeps the latest copy as xplobox-daily-export.rsc'],
      };
    }
    case 'wan-health-check': {
      const members = await rosPrintSafe(conn, '/interface list member');
      const ifaces = await printRows(conn, '/interface');
      const wanNames = members.filter(m => (m.list || '').toUpperCase() === 'WAN' && !m.disabled).map(m => m.interface);
      const wan = ifaces.find(i => wanNames.includes(i.name) && /pppoe-out|lte/.test(i.type || '')) || ifaces.find(i => wanNames.includes(i.name));
      const wanName = wan ? rosToken(wan.name) : null;
      const down = wanName
        ? `/interface disable [find name="${wanName}"]\n:delay 2s\n/interface enable [find name="${wanName}"]\n/log warning "XploBox: internet check failed, restarted ${wanName}"`
        : '/log warning "XploBox: internet check failed (no WAN interface to restart)"';
      return {
        scripts: [{ name: 'xplobox-wan-down', source: down }],
        netwatch: { host: '1.1.1.1', interval: '10s', comment: 'xplobox-wan-health', up: '/log info "XploBox: internet is back"', down: ifStillDown('xplobox-wan-health', '/system script run xplobox-wan-down') },
        legacy: ['nf-wan-down'],
        steps: ['Netwatch: pings 1.1.1.1 every 10s', wanName ? `When two pings in a row fail: restarts ${wanName}` : 'When two pings in a row fail: writes a warning to the log (no WAN interface found to restart)'],
      };
    }
    case 'log-rotation':
      return {
        scripts: [{ name: 'xplobox-log-rotation', source: '/system logging action set [find name=memory] memory-lines=300\n/log info "XploBox: log size check"' }],
        schedulers: [{ name: 'xplobox-log-rotation', onEvent: 'xplobox-log-rotation', startTime: '03:00:00', interval: '7d', comment: 'XploBox: weekly log size check' }],
        legacy: ['nf-log-rotation'],
        steps: ['Keeps the in-memory log at 300 lines', 'Checked weekly at 03:00'],
      };
    case 'block-office-hours': {
      // RouterOS's scheduler has no weekday setting, so this uses the firewall's own
      // time matcher (router clock): Mon–Fri 09:00–17:00, LAN devices, full-domain L7 match.
      const domains = [...BLOCK_SERVICE_DOMAINS.youtube, ...BLOCK_SERVICE_DOMAINS.facebook, ...(BLOCK_SERVICE_DOMAINS.tiktok || [])];
      const re = buildL7Regexp(domains);
      return {
        l7: { name: 'xplobox-office-block', regexp: re },
        filters: [
          { params: 'chain=forward action=drop layer7-protocol=xplobox-office-block in-interface-list=LAN time=9h-17h,mon,tue,wed,thu,fri', comment: 'xplobox-office-block' },
        ],
        legacy: ['nf-office-block', 'nf-office-unblock', 'nf-block-weekday', 'nf-unblock-weekday'],
        steps: [`Blocks ${domains.length} YouTube/Facebook/TikTok domains for LAN devices`, 'Active Mon–Fri 09:00–17:00 (router clock: check System → Clock)'],
      };
    }
    case 'interface-watchdog': {
      // Only the ports of the internet lines. A PC that is switched off or an empty port is
      // "not running" as well, and restarting those every minute helps nobody.
      const [lines, clients, ifaces] = await Promise.all([fetchWanStatus(conn), rosPrintSafe(conn, '/interface pppoe-client'), printRows(conn, '/interface')]);
      const under = (n) => (clients.find(c => c.name === n) || {}).interface || n;
      const ports = [...new Set(lines.map(l => under(l.name)))].filter(n => rosToken(n) && ifaces.some(i => i.name === n && /^(ether|sfp|qsfp|combo)/.test(i.type || i.name)));
      if (!ports.length) throw badInput('No internet line on a cable or fibre port was found. Set up your internet connection first.');
      return {
        scripts: [{ name: 'xplobox-iface-watchdog', source: `:foreach n in={${ports.map(n => `"${n}"`).join(';')}} do={\n  :local i [/interface find name=$n disabled=no]\n  :if ([:len $i] > 0) do={\n    :if ([/interface get $i running] = false) do={\n      /interface disable $i\n      :delay 3s\n      /interface enable $i\n      /log warning ("XploBox: restarted port " . $n)\n    }\n  }\n}` }],
        schedulers: [{ name: 'xplobox-iface-watchdog', onEvent: 'xplobox-iface-watchdog', startTime: 'startup', interval: '5m', comment: 'XploBox: internet port watchdog' }],
        legacy: ['nf-iface-watchdog'],
        steps: [`Checks the port${ports.length > 1 ? 's' : ''} of your internet: ${ports.join(', ')}, every 5 minutes`, 'Restarts a port that has no link'],
      };
    }
    case 'bandwidth-alert':
      return {
        scripts: [{ name: 'xplobox-resource-alert', policy: 'read,write,test', source: ':local cpu [/system resource get cpu-load]\n:local free [/system resource get free-memory]\n:local total [/system resource get total-memory]\n:local used (100 - (($free * 100) / $total))\n:if ($cpu > 85) do={ /log warning ("XploBox CPU alert: " . $cpu . "%") }\n:if ($used > 90) do={ /log warning ("XploBox memory alert: " . $used . "%") }' }],
        schedulers: [{ name: 'xplobox-resource-alert', onEvent: 'xplobox-resource-alert', startTime: 'startup', interval: '5m', comment: 'XploBox: resource alert' }],
        legacy: ['nf-resource-alert'],
        steps: ['Checks CPU and memory every 5 minutes', 'Logs a warning when CPU > 85% or memory > 90%'],
      };
    default: return null;
  }
}
const RECIPE_IDS = ['daily-backup', 'wan-health-check', 'log-rotation', 'block-office-hours', 'interface-watchdog', 'bandwidth-alert'];

// Remove everything a recipe owns (current and legacy names). Returns failures.
async function removeRecipeItems(conn, r) {
  const names = [...(r.scripts || []).map(x => x.name), ...(r.schedulers || []).map(x => x.name), ...(r.legacy || [])];
  const cmds = [];
  for (const n of new Set(names)) {
    cmds.push(`/system scheduler remove [find name="${n}"]`, `/system script remove [find name="${n}"]`);
  }
  if (r.netwatch) cmds.push(`/tool netwatch remove [find comment="${r.netwatch.comment}"]`);
  for (const f of r.filters || []) cmds.push(`/ip firewall filter remove [find comment="${f.comment}"]`);
  if (r.l7) cmds.push(`/ip firewall layer7-protocol remove [find name="${r.l7.name}"]`);
  if ((r.legacy || []).includes('nf-office-block')) cmds.push('/ip dns static remove [find comment="nf-office-block"]');
  const failed = [];
  for (const c of cmds) { const out = await conn.execute(c); if (rosError(out)) failed.push(rosErrorLine(out)); }
  return failed;
}

// What marks a recipe as present on the router (current names), and the names an older
// version used (`nf-*`). A legacy-only recipe shows as "old version": removing it removes
// both; deploying it again replaces the old items with xplobox-* ones.
const RECIPE_MARKERS = {
  'daily-backup':       { scheduler: 'xplobox-daily-backup', legacy: ['nf-daily-backup'] },
  'wan-health-check':   { netwatch: 'xplobox-wan-health', legacy: ['nf-wan-down'] },
  'log-rotation':       { scheduler: 'xplobox-log-rotation', legacy: ['nf-log-rotation'] },
  'block-office-hours': { filter: 'xplobox-office-block', legacy: ['nf-block-weekday', 'nf-unblock-weekday', 'nf-office-block', 'nf-office-unblock'] },
  'interface-watchdog': { scheduler: 'xplobox-iface-watchdog', legacy: ['nf-iface-watchdog'] },
  'bandwidth-alert':    { scheduler: 'xplobox-resource-alert', legacy: ['nf-resource-alert'] },
};

app.get('/api/automation/recipes', setupGuard(async (req, res, conn) => {
  const [sched, scripts, netwatch, filters] = await Promise.all([
    rosPrintSafe(conn, '/system scheduler'), rosPrintSafe(conn, '/system script'),
    rosPrintSafe(conn, '/tool netwatch'), rosPrintSafe(conn, '/ip firewall filter'),
  ]);
  const names = new Set([...sched, ...scripts].map(x => x.name));
  res.json(RECIPE_IDS.map(id => {
    const m = RECIPE_MARKERS[id];
    const deployed = (m.scheduler && sched.some(x => x.name === m.scheduler))
      || (m.netwatch && netwatch.some(x => x.comment === m.netwatch))
      || (m.filter && filters.some(x => x.comment === m.filter)) || false;
    const legacy = m.legacy.some(n => names.has(n));
    return { id, deployed: !!deployed, legacy };
  }));
}));

app.post('/api/automation/deploy-recipe', setupGuard(async (req, res, conn) => {
  const recipeId = V.oneOf(req.body.recipeId, RECIPE_IDS, 'Recipe');
  const r = await buildRecipe(conn, recipeId);
  if (r.filters) {
    const lists = await rosPrintSafe(conn, '/interface list');
    if (!lists.some(l => l.name === 'LAN')) throw badInput('This recipe needs the interface list "LAN" (Quick Setup creates it).');
  }
  await removeRecipeItems(conn, r);
  try {
    for (const sc of r.scripts || []) await rosRun(conn, `/system script add name="${sc.name}" policy=${sc.policy || RECIPE_POLICY} source="${rosEscape(sc.source)}"`, `Script ${sc.name}`);
    for (const sh of r.schedulers || []) await rosRun(conn, `/system scheduler add name="${sh.name}" on-event="${sh.onEvent}" start-time=${sh.startTime} interval=${sh.interval} policy=${RECIPE_POLICY} comment="${rosEscape(sh.comment)}"`, `Schedule ${sh.name}`);
    if (r.netwatch) { const n = r.netwatch; await rosRun(conn, `/tool netwatch add host=${n.host} interval=${n.interval} up-script="${rosEscape(n.up)}" down-script="${rosEscape(n.down)}" comment="${n.comment}"`, 'Netwatch'); }
    if (r.l7) await rosRun(conn, `/ip firewall layer7-protocol add name="${r.l7.name}" regexp="${rosEscape(r.l7.regexp)}"`, 'Layer-7 pattern');
    for (const f of r.filters || []) await rosRun(conn, `/ip firewall filter add ${f.params} comment="${f.comment}"${await placeBefore(conn, '/ip firewall filter')}`, 'Firewall rule');
  } catch (err) {
    const left = await removeRecipeItems(conn, r);
    err.message += left.length ? ` (cleanup also failed: ${left[0]})` : ' (partial changes were removed)';
    throw err;
  }
  res.json({ success: true, steps: r.steps, message: `Recipe "${recipeId}" deployed (${r.steps.length} steps)` });
}));

app.post('/api/automation/remove-recipe', setupGuard(async (req, res, conn) => {
  const recipeId = V.oneOf(req.body.recipeId, RECIPE_IDS, 'Recipe');
  const failed = await removeRecipeItems(conn, await buildRecipe(conn, recipeId));
  if (failed.length) return res.status(500).json({ error: `Some parts could not be removed: ${failed[0]}` });
  res.json({ success: true, message: `Recipe "${recipeId}" removed` });
}));

// ========== NETWORK HEALTH & DIAGNOSTICS ==========

// In-memory ping history per session (max 60 samples per target)
const pingHistory = new Map();

app.post('/api/network/ping', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { host = '1.1.1.1', count = 5, size = 56 } = req.body;
    const h = String(host).trim();
    if (!(ipv4Re.test(h) || net.isIPv6(h))) return res.status(400).json({ error: 'Ping target must be an IP address (RouterOS ping does not resolve names)' });
    const n = V.int(count, 'Count', 1, 10); const sz = V.int(size, 'Packet size', 28, 1500);
    const conn = getConnection(sessionId);
    const out = await conn.execute(pingCmd(h, n, ` size=${sz}`));
    if (rosError(out)) return res.status(500).json({ error: rosErrorLine(out) });
    const stats = pingTotals(out) || {};
    stats.host = h;
    stats.raw = out.trim().split('\n').slice(-5).join('\n');

    // Store in history
    if (!pingHistory.has(sessionId)) pingHistory.set(sessionId, new Map());
    const sh = pingHistory.get(sessionId);
    if (!sh.has(h)) sh.set(h, []);
    const hist = sh.get(h);
    hist.push({ ts: Date.now(), avg: stats.avg || 0, loss: stats.loss || 0 });
    if (hist.length > 60) hist.shift();
    if (sh.size > 20) sh.delete(sh.keys().next().value);

    res.json({ ...stats, history: hist });
  } catch (err) { sendError(res, err); }
});

app.post('/api/network/traceroute', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const host = String(req.body.host ?? '').trim();
    if (!(ipv4Re.test(host) || net.isIPv6(host))) return res.status(400).json({ error: 'Traceroute target must be an IP address' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/tool traceroute address=${host} max-hops=20 count=1`);
    if (rosError(out)) return res.status(500).json({ error: rosErrorLine(out) });
    const hops = [];
    for (const line of out.split('\n')) {
      // " 1  10.0.0.1  0%  1  0.4ms  0.4 …" — the table is printed again on every refresh: keep the last.
      const m = line.match(/^\s*(\d+)\s+(\d+\.\d+\.\d+\.\d+|[0-9a-f:]*:[0-9a-f:]*)\s+(?:.*?\s)?([\d.]+)ms/i);
      if (!m) continue;
      const hop = { hop: parseInt(m[1], 10), address: m[2], rtt: parseFloat(m[3]) }, at = hops.findIndex(h => h.hop === hop.hop);
      if (at >= 0) hops[at] = hop; else hops.push(hop);
    }
    res.json({ host, hops, raw: out.trim() });
  } catch (err) { sendError(res, err); }
});

app.get('/api/netwatch', setupGuard(async (req, res, conn) => {
  const rows = await rosPrintWithIds(conn, '/tool netwatch');
  res.json(rows.map(r => ({
    id: r.id || '', host: r.host || '', interval: r.interval || '10s', status: r.status || 'unknown',
    sinceTime: r.since || '', disabled: !!r.disabled, comment: r.comment || '',
    upScript: r.up_script || '', downScript: r.down_script || '',
  })));
}));

app.post('/api/netwatch/add', setupGuard(async (req, res, conn) => {
  const { host, interval = '10s', upScript = '', downScript = '', comment = '' } = req.body;
  const h = V.ipv4(host, 'Host');
  let cmd = `/tool netwatch add host=${h} interval=${V.duration(interval, 'Interval')}`;
  for (const [k, v] of [['up-script', upScript], ['down-script', downScript]]) {
    if (!v) continue;
    if (typeof v !== 'string' || v.length > 4000) throw badInput(`${k}: up to 4000 characters`);
    cmd += ` ${k}="${rosEscape(v)}"`;
  }
  if (comment) cmd += ` comment=${V.text(comment, 'Comment')}`;
  await rosRun(conn, cmd, 'Add netwatch');
  res.json({ success: true, message: `Netwatch added for ${h}` });
}));

// Body: { id, host } — checked before removing.
app.post('/api/netwatch/remove', setupGuard(async (req, res, conn) => {
  const { id, host } = req.body;
  await rosById(conn, '/tool netwatch', 'remove', id, { check: { prop: 'host', value: V.ipv4(host, 'Host') }, step: 'Remove netwatch' });
  res.json({ success: true });
}));

// ========== PORT FORWARD WIZARD ==========

app.post('/api/nat/port-forward', setupGuard(async (req, res, conn) => {
  const { externalPort, internalIp, internalPort, protocol = 'tcp', comment = '', wanInterface = '' } = req.body;
  const ext = V.port(externalPort, 'External port');
  const int = V.port(internalPort || externalPort, 'Internal port');
  const ip = V.ipv4(internalIp, 'Device address');
  const proto = V.oneOf(protocol, ['tcp', 'udp', 'tcp+udp'], 'Protocol');
  if (String(comment).length > 100) throw badInput('Comment: up to 100 characters');
  const label = rosEscape(comment || `port-forward-${ext}`);
  // Without an in-interface the rule also catches LAN traffic to that port on any address.
  const rule = (p) => `chain=dstnat protocol=${p} dst-port=${ext} action=dst-nat to-addresses=${ip} to-ports=${int} comment="xplobox-${label}"`;
  let from = '';
  if (wanInterface) from = ` in-interface=${V.name(wanInterface, 'WAN interface')}`;
  else {
    const lists = await rosPrintSafe(conn, '/interface list');
    if (lists.some(l => l.name === 'WAN')) from = ' in-interface-list=WAN';
  }
  const added = [];
  for (const p of proto.split('+')) {
    try { await rosRun(conn, `/ip firewall nat add ${rule(p)}${from}`, 'Add port forward'); added.push(p); }
    catch (e) { // all or nothing
      for (const a of added) await conn.execute(`/ip firewall nat remove [find ${rule(a)}]`).catch(() => {});
      throw e;
    }
  }
  res.json({ success: true, message: `Port forward ${ext}→${ip}:${int} (${proto}) created` });
}));

// ========== ACCESS CONTROL — RESTRICT ROUTER ACCESS ==========

// Ports the router exposes — used to build allow/drop rules on chain=input
const ACCESS_PORTS = [
  { port: 8291, name: 'Winbox',  proto: 'tcp' },
  { port: 22,   name: 'SSH',     proto: 'tcp' },
  { port: 80,   name: 'HTTP',    proto: 'tcp' },
  { port: 443,  name: 'HTTPS',   proto: 'tcp' },
  { port: 8728, name: 'API',     proto: 'tcp' },
  { port: 8729, name: 'API-SSL', proto: 'tcp' },
];

// Item 14. Rules XploBox adds here are tagged "xplobox-access-*" (allow/drop) and
// "xplobox-brute-*" (repeated-attempt blocking). Legacy NetForge/older XploBox tags
// (mangle "login_attempts" counting) are removed by the same patterns.
const ACCESS_RULE_RE = '^(xplobox|netforge)-(access|brute)';
const ACCESS_CONFIRM_WORD = 'RESTRICT';
const ACCESS_UNDO_SCHEDULER = 'xplobox-access-undo';
// Ports where one new connection is one login attempt. Web (80/443) is left out:
// a browser opens many connections per page and would be blocked.
const BRUTE_PORTS = new Set([22, 8291, 8728, 8729]);
const BLOCK_LISTS = ['xplobox-blocked', 'xplobox-stage1', 'xplobox-stage2', 'blocked_ips', 'login_attempts'];

async function cleanAccessRules(conn) {
  await rosRun(conn, `/ip firewall filter remove [find comment~"${ACCESS_RULE_RE}"]`, 'Remove access rules');
  await rosRun(conn, `/ip firewall mangle remove [find comment~"${ACCESS_RULE_RE}"]`, 'Remove old counting rules');
}

function normalizeIp(a) {
  const s = String(a || '');
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  return m ? m[1] : (ipv4Re.test(s) ? s : null);
}

// Does an address-list entry (IP, CIDR or range) include this IPv4 address?
function addressListCovers(entry, ip) {
  if (!ip || !entry) return false;
  const e = String(entry).trim(); const n = ipToInt(ip);
  const range = /^(\d+\.\d+\.\d+\.\d+)-(\d+\.\d+\.\d+\.\d+)$/.exec(e);
  if (range) return n >= ipToInt(range[1]) && n <= ipToInt(range[2]);
  const m = /^(\d+\.\d+\.\d+\.\d+)(?:\/(\d{1,2}))?$/.exec(e);
  if (!m) return false;
  const bits = m[2] === undefined ? 32 : +m[2];
  const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
  return ((n & mask) >>> 0) === ((ipToInt(m[1]) & mask) >>> 0);
}

async function accessState(conn) {
  const lists = await rosPrintWithIds(conn, '/ip firewall address-list');
  const filters = await rosPrintSafe(conn, '/ip firewall filter');
  const allowed = lists.filter(r => r.list === 'allowed_ips');
  const tagged = (re) => filters.filter(f => re.test(f.comment || ''));
  return {
    lists, allowed,
    active: tagged(/^(xplobox|netforge)-access/).length > 0,
    bruteForceActive: tagged(/^(xplobox|netforge)-brute/).length > 0,
  };
}

function ownAddressOrThrow(conn) {
  const own = conn.localAddress;
  if (!own) throw conflict('XploBox could not tell which address the router sees it on, so it cannot check that you will keep access. Nothing was changed.');
  return own;
}

app.get('/api/access/status', setupGuard(async (req, res, conn) => {
  const st = await accessState(conn);
  const own = conn.localAddress || null;
  const enabled = st.allowed.filter(r => !truthy(r.disabled));
  res.json({
    allowedIps: st.allowed.map(r => ({ id: r.id, address: r.address || '', comment: r.comment || '', disabled: truthy(r.disabled), ownAddress: !!own && addressListCovers(r.address, own) })),
    blockedIps: st.lists.filter(r => BLOCK_LISTS.includes(r.list)).map(r => ({ id: r.id, address: r.address || '', list: r.list, comment: r.comment || '', timeout: r.timeout || '' })),
    active: st.active,
    bruteForceActive: st.bruteForceActive,
    ownAddress: own,
    ownAddressAllowed: !!own && enabled.some(r => addressListCovers(r.address, own)),
    confirmWord: ACCESS_CONFIRM_WORD,
    brutePorts: [...BRUTE_PORTS],
  });
}));

app.post('/api/access/allowed-ip/add', setupGuard(async (req, res, conn) => {
  const address = V.addrOrRange(req.body.address, 'Address');
  const comment = req.body.comment ? ` comment=${V.text(req.body.comment, 'Label', 60)}` : '';
  const st = await accessState(conn);
  if (st.allowed.some(r => r.address === address)) throw conflict(`${address} is already in the allowed list`);
  await rosRun(conn, `/ip firewall address-list add list=allowed_ips address=${address}${comment}`, 'Add allowed address');
  res.json({ success: true, message: `${address} added to the allowed list` });
}));

app.post('/api/access/allowed-ip/remove', setupGuard(async (req, res, conn) => {
  const id = V.id(req.body.id);
  const address = V.addrOrRange(req.body.address, 'Address');
  const st = await accessState(conn);
  if (st.active) {
    const rest = st.allowed.filter(r => r.id !== id && !truthy(r.disabled));
    if (rest.length === 0) throw conflict('This is the last allowed address while access control is on — removing it would lock everyone out. Turn access control off first.');
    const own = conn.localAddress;
    if (own && addressListCovers(address, own) && !rest.some(r => addressListCovers(r.address, own))) {
      throw conflict(`${address} is how XploBox reaches the router (${own}). Removing it while access control is on would cut this session off. Add another entry that covers ${own} first, or turn access control off.`);
    }
  }
  await rosById(conn, '/ip firewall address-list', 'remove', id, { check: { prop: 'address', value: address }, step: 'Remove allowed address' });
  res.json({ success: true });
}));

app.post('/api/access/apply', setupGuard(async (req, res, conn) => {
  if (req.body.confirm !== ACCESS_CONFIRM_WORD) throw badInput(`Type ${ACCESS_CONFIRM_WORD} to confirm. Addresses that are not on the allowed list will no longer reach the selected ports.`);
  const want = Array.isArray(req.body.ports) ? req.body.ports.map(Number) : [];
  const selected = ACCESS_PORTS.filter(p => want.includes(p.port));
  if (!selected.length) throw badInput('Pick at least one port to restrict');
  const bruteForce = req.body.bruteForce === true;

  const own = ownAddressOrThrow(conn);
  const st = await accessState(conn);
  const enabled = st.allowed.filter(r => !truthy(r.disabled));
  if (!enabled.length) throw conflict('Add at least one allowed address first — with an empty list everyone is locked out.');
  if (!enabled.some(r => addressListCovers(r.address, own))) {
    throw conflict(`The router sees XploBox as ${own}, which is not on the allowed list. Add ${own} (or its subnet) first, or this session will be cut off.`);
  }

  // Dead-man switch: if XploBox loses the router after applying, the router removes the
  // rules by itself after 3 minutes. Cancelled below once the session is confirmed alive.
  const undo = `/ip firewall filter remove [find comment~\\"${ACCESS_RULE_RE}\\"]; /system scheduler remove [find name=\\"${ACCESS_UNDO_SCHEDULER}\\"]`;
  await rosRun(conn, `/system scheduler remove [find name="${ACCESS_UNDO_SCHEDULER}"]`, 'Clear old undo timer');
  await rosRun(conn, `/system scheduler add name=${ACCESS_UNDO_SCHEDULER} interval=3m on-event="${undo}" comment="XploBox: removes access rules unless the change is confirmed"`, 'Undo timer');

  const report = [];
  try {
    await cleanAccessRules(conn);
    // Rules go in front of every existing rule: an earlier "accept" would make them useless.
    const anchor = await placeBefore(conn, '/ip firewall filter', 0);
    const add = (rule, step) => rosRun(conn, `/ip firewall filter add ${rule}${anchor}`, step);

    for (const { port, name, proto } of selected) {
      await add(`chain=input protocol=${proto} dst-port=${port} src-address-list=allowed_ips action=accept comment="xplobox-access-allow-${name}"`, `Allow ${name}`);
      await add(`chain=input protocol=${proto} dst-port=${port} action=drop comment="xplobox-access-drop-${name}"`, `Restrict ${name}`);
      report.push({ port, name, restricted: true });
    }
    // Repeated-attempt blocking only matters on ports that are NOT restricted (on restricted
    // ports everyone else is already dropped). A firewall counts new connections, not failed
    // logins: 3 new connections within a minute put the address on a 1-day block list.
    const open = ACCESS_PORTS.filter(p => BRUTE_PORTS.has(p.port) && !want.includes(p.port));
    let bruteNote = 'off';
    if (bruteForce && open.length) {
      for (const { port, name, proto } of open) {
        // One src-address-list per rule: only stage 1 excludes allowed addresses, so an
        // allowed address never enters stage 1 and so never reaches stage 2 or the block list.
        const m = `chain=input protocol=${proto} dst-port=${port}`;
        await add(`${m} src-address-list=xplobox-blocked action=drop comment="xplobox-brute-drop-${name}"`, `Block-list drop ${name}`);
        await add(`${m} connection-state=new src-address-list=xplobox-stage2 action=add-src-to-address-list address-list=xplobox-blocked address-list-timeout=1d comment="xplobox-brute-block-${name}"`, `Attempt 3 ${name}`);
        await add(`${m} connection-state=new src-address-list=xplobox-stage1 action=add-src-to-address-list address-list=xplobox-stage2 address-list-timeout=1m comment="xplobox-brute-stage2-${name}"`, `Attempt 2 ${name}`);
        await add(`${m} connection-state=new src-address-list=!allowed_ips action=add-src-to-address-list address-list=xplobox-stage1 address-list-timeout=1m comment="xplobox-brute-stage1-${name}"`, `Attempt 1 ${name}`);
      }
      bruteNote = `on for ${open.map(p => p.name).join(', ')}`;
    } else if (bruteForce) {
      bruteNote = 'not needed: every login port is restricted to the allowed list';
    }
    report.push({ repeatedAttemptBlocking: bruteNote });
  } catch (err) {
    try { await cleanAccessRules(conn); err.message += ' (partial changes were removed)'; } catch {}
    try { await conn.execute(`/system scheduler remove [find name="${ACCESS_UNDO_SCHEDULER}"]`); } catch {}
    throw err;
  }

  // Still connected? Then cancel the undo timer.
  let alive = false;
  try { alive = /xplobox-alive/.test(await conn.execute(':put "xplobox-alive"')); } catch {}
  if (!alive) {
    return res.status(502).json({ error: `XploBox lost contact with the router after applying. The router removes these rules by itself within 3 minutes; reconnect after that.`, report });
  }
  await rosRun(conn, `/system scheduler remove [find name="${ACCESS_UNDO_SCHEDULER}"]`, 'Cancel undo timer');
  res.json({ success: true, message: `Access restricted on ${selected.length} port(s)`, report });
}));

app.post('/api/access/remove', setupGuard(async (req, res, conn) => {
  await cleanAccessRules(conn);
  res.json({ success: true, message: 'Access control rules removed' });
}));

app.post('/api/access/unblock-ip', setupGuard(async (req, res, conn) => {
  const id = V.id(req.body.id);
  const address = V.addrOrRange(req.body.address, 'Address');
  await rosById(conn, '/ip firewall address-list', 'remove', id, { check: { prop: 'address', value: address }, step: 'Unblock address' });
  res.json({ success: true, message: `${address} unblocked` });
}));

// ========== TERMINAL (item 22) ==========
// One path for every command, over HTTP or the WebSocket:
//   classify → read-only mode → confirmation → audit log → run.
// Read-only mode is per session and on after every login. It is XploBox's own check, not
// RouterOS Safe Mode (which needs an interactive console).

const TERMINAL_LIMITS = {
  streamMs: Math.max(10, parseInt(process.env.XPLOBOX_TERMINAL_MAX_S, 10) || 300) * 1000, // ping, torch, log follow…
  commandMs: 120 * 1000,
  httpMs: 25 * 1000,
  maxBytes: 2 * 1024 * 1024,
  confirmMs: 2 * 60 * 1000,
};

function terminalState(session) {
  if (!session.terminal) session.terminal = { readOnly: true, confirm: null, running: null, names: null };
  return session.terminal;
}
function auditBase(session, command, risk) {
  return { source: 'terminal', router: session.host, user: session.username, command, risk };
}

// The RouterOS API runs one plain command at a time; say so instead of showing wrong output.
function apiModeProblem(command, c) {
  if (c.stream || /\bexport\b/i.test(command)) return 'This command needs an SSH connection. You are connected through the RouterOS API.';
  if (/[;\n{}$]|^\s*:|\bwhere\b/i.test(command) || /\[(?!\s*find\b)/i.test(command)) return 'Scripts, filters (where) and several commands at once need an SSH connection. You are connected through the RouterOS API.';
  return null;
}

// Decide whether `command` may run now. Returns { ok: classification, risks } or { refuse: {status, …} }.
async function checkTerminalCommand(session, conn, command, token, browser) {
  if (typeof command !== 'string' || !command.trim()) return { refuse: { status: 400, error: 'Type a command first.' } };
  const state = terminalState(session);
  const c = rosSafety.classify(command);
  if (c.error) return { refuse: { status: 400, error: c.error } };
  if (c.interactive) return { refuse: { status: 400, error: c.interactive } };
  if (conn instanceof RouterAPIConnection) {
    const problem = apiModeProblem(command, c);
    if (problem) return { refuse: { status: 400, error: problem } };
  }
  if (state.readOnly && c.risk !== 'read') {
    auditLog.note({ ...auditBase(session, command, c.risk), result: 'blocked', detail: 'read-only mode' });
    return { refuse: { status: 403, readOnly: true, risk: c.risk, effects: c.effects, error: `Read-only mode is on, and this command ${c.risk === 'dangerous' ? 'is dangerous' : 'changes (or may change) the configuration'}. Nothing was sent. Turn read-only mode off to run it.` } };
  }
  const busy = { refuse: { status: 409, busy: true, error: 'Another command is still running. Stop it first.' } };
  if (state.running) return busy;
  const pending = state.confirm;
  state.confirm = null; // one use
  const agreed = !!token && !!pending && pending.token === token && pending.command === command && Date.now() <= pending.expires;
  // What a changing command would do to the network (lib/impact.js).
  const risks = agreed ? pending.risks : c.risk === 'read' ? [] : await checker.ofCommands([command], { conn, session, browser });
  if (state.running) return busy;
  if (!agreed && (c.lines.length > 1 || c.risk === 'dangerous' || risks.length)) {
    state.confirm = { token: newSecureId(), command, risks, expires: Date.now() + TERMINAL_LIMITS.confirmMs };
    return { refuse: { status: 409, needsConfirm: true, confirmToken: state.confirm.token, risk: c.risk, effects: c.effects, lines: c.lines, risks, wayBack: cutsOff(risks) ? 'router' : 'none', ...(risks.length && assistant && assistant.ready() ? { ai: true } : {}), error: 'Confirm this command first.' } };
  }
  return { ok: c, risks };
}

/*
 * Run a checked command. Returns { stop(reason), done }; `done` resolves to
 * { reason: 'done'|'stopped'|'timeout'|'output-limit'|'failed', output, error }.
 */
function runTerminalCommand(session, conn, command, c, { onData = () => {}, timeoutMs }) {
  const state = terminalState(session);
  const auditId = auditLog.start(auditBase(session, command, c.risk)); // throws: nothing runs unlogged
  const began = Date.now();
  let output = '', bytes = 0, reason = null, handle = null, finished = false, timer, settle;
  const done = new Promise(r => { settle = r; });
  const run = {
    done,
    stop(why = 'stopped') {
      if (finished || reason) return;
      reason = why;
      if (handle) handle.stop();
      // A router that doesn't close the channel must not keep the terminal busy.
      setTimeout(() => finish(), 3000).unref();
    },
  };
  function finish(failure) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    state.running = null;
    const first = output.split('\n').map(l => l.trim()).find(Boolean) || '';
    const error = failure || (c.risk === 'read' ? (rosError(first) ? rosErrorLine(first) : null) : (rosError(output) ? rosErrorLine(output) : null));
    const result = reason || (error ? 'failed' : 'done');
    auditLog.end(auditId, { result, ...(error ? { detail: error } : {}), ms: Date.now() - began });
    settle({ reason: result, output, error });
  }
  const receive = (text) => {
    if (finished || reason || !text) return;
    bytes += Buffer.byteLength(text);
    if (output.length < TERMINAL_LIMITS.maxBytes) output += text;
    onData(text);
    if (bytes > TERMINAL_LIMITS.maxBytes) run.stop('output-limit');
  };
  state.running = run;
  timer = setTimeout(() => run.stop('timeout'), timeoutMs);
  timer.unref();
  (async () => {
    try {
      if (conn.startStream) {
        const h = await conn.startStream(command, { answer: c.asksYes ? 'y\n' : undefined, onData: receive, onClose: () => finish() });
        handle = h;
        if (reason) h.stop(); // stopped while the router was still accepting it
      } else {
        receive(await conn._executeRaw(command));
        finish();
      }
    } catch (e) { finish(e.message); }
  })();
  return run;
}

app.get('/api/terminal/info', setupGuard(async (req, res, conn, session) => {
  const [ident, resource] = await Promise.all([conn._executeRaw('/system identity print'), conn._executeRaw('/system resource print')]);
  const version = parseVersion((String(resource).match(/version:\s*(\S+)/) || [])[1]);
  session.rosMajor = version ? version[0] : null;
  res.json({
    identity: ((String(ident).match(/name:\s*(.+)/) || [])[1] || 'MikroTik').trim(), username: session.username,
    version: version ? version.join('.') : null, readOnly: terminalState(session).readOnly, live: !!conn.startStream,
    maxSeconds: TERMINAL_LIMITS.streamMs / 1000, treeVersion: rosCommands.TREE_VERSION,
    guide: rosCommands.GUIDE.map(g => ({ ...g, risk: rosSafety.classify(g.example).risk })),
  });
}));

app.post('/api/terminal/mode', setupGuard(async (req, res, conn, session) => {
  if (typeof req.body.readOnly !== 'boolean') throw badInput('readOnly must be true or false');
  const state = terminalState(session);
  state.readOnly = req.body.readOnly;
  state.confirm = null;
  auditLog.note({ source: 'terminal', router: session.host, user: session.username, command: `(read-only mode ${state.readOnly ? 'on' : 'off'})`, risk: 'read', result: 'done' });
  res.json({ readOnly: state.readOnly });
}));

// Completion reads names from the router (interfaces, lists) and never runs the user's text.
app.post('/api/terminal/complete', setupGuard(async (req, res, conn, session) => {
  const input = req.body.input;
  if (typeof input !== 'string' || input.length > rosSafety.MAX_LENGTH) throw badInput('input must be text');
  const rosMajor = session.rosMajor || 7;
  let r = rosCommands.complete(input, { rosMajor });
  if (r.needs) {
    const state = terminalState(session);
    if (!state.names || Date.now() - state.names.at > 30000) {
      const uniq = (rows, k) => [...new Set(rows.map(x => x[k]).filter(Boolean))].sort();
      const [ifs, al, il] = await Promise.all([rosPrintSafe(conn, '/interface'), rosPrintSafe(conn, '/ip firewall address-list'), rosPrintSafe(conn, '/interface list')]);
      state.names = { at: Date.now(), live: { interfaces: uniq(ifs, 'name'), addressLists: uniq(al, 'list'), interfaceLists: uniq(il, 'name') } };
    }
    r = rosCommands.complete(input, { rosMajor, live: state.names.live });
  }
  res.json({ from: r.from, context: r.context, items: r.items.slice(0, 60) });
}));

// A typed command that can cut you off gets the router's own way back too.
async function terminalWayBack(conn, risks, page, minutes) {
  if (!cutsOff(risks)) return null;
  try { return await safeUndo.protect(conn, 'Typed command', { risks, page, minutes }); }
  catch (e) { throw conflict(`Nothing was sent, because safe undo could not be prepared: ${e.message}. You can switch safe undo off in Settings → General.`); }
}

app.post('/api/terminal/exec', setupGuard(async (req, res, conn, session) => {
  const { command, confirm } = req.body;
  const check = await checkTerminalCommand(session, conn, command, confirm, normalizeIp(req.socket.remoteAddress));
  const secret = rosSafety.redact(String(command)) !== String(command); // the browser must not store it
  if (check.refuse) { const { status, ...body } = check.refuse; return res.status(status).json({ ...body, secret }); }
  const guard = minutesWanted(req) ? await terminalWayBack(conn, check.risks, pageOf(req), minutesWanted(req)) : null;
  const run = runTerminalCommand(session, conn, command, check.ok, { timeoutMs: TERMINAL_LIMITS.httpMs });
  const r = await run.done; if (guard) guard.changed();
  if (r.reason === 'failed') return res.status(422).json({ error: r.error, output: r.output, reason: r.reason });
  if (r.reason === 'timeout' && check.ok.risk !== 'read') return res.status(504).json({ error: 'The router did not finish in time. The command may still have taken effect: check before you repeat it.', output: r.output, reason: r.reason });
  res.json({ output: r.output, reason: r.reason, secret });
}));

// What was run on this router through the terminal and the AI assistant.
app.get('/api/audit', setupGuard(async (req, res, conn, session) => {
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
  res.json({ entries: auditLog.list({ router: session.host, limit }) });
}));

// The RouterOS commands behind the buttons, newest first.
app.get('/api/changes', setupGuard(async (req, res, conn, session) => {
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
  res.json({ entries: changeLog.list({ router: session.host, limit }) });
}));

// WebSocket side: {action:'terminal-run', id, command, confirm} and {action:'terminal-stop', id}.
async function terminalSocketMessage(ws, sessionId, data) {
  const id = String(data.id || '').slice(0, 64);
  const send = (msg) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'terminal', data: { id, ...msg } })); };
  if (data.action === 'terminal-stop') {
    if (ws.terminalRun && ws.terminalRun.id === id) ws.terminalRun.run.stop('stopped');
    return;
  }
  try {
    const conn = getConnection(sessionId);
    const session = sessions.get(sessionId);
    session.lastActivity = Date.now();
    const no = await rights.refusal(conn, session, 'terminal', ws.xbReq); if (no) return send({ event: 'refused', status: 403, error: no.error, secret: rosSafety.redact(String(data.command)) !== String(data.command) });
    const check = await checkTerminalCommand(session, conn, data.command, data.confirm, ws.xbFrom);
    const secret = rosSafety.redact(String(data.command)) !== String(data.command); // the browser must not store it
    if (check.refuse) return send({ event: 'refused', ...check.refuse, secret });
    const timeoutMs = check.ok.stream ? TERMINAL_LIMITS.streamMs : TERMINAL_LIMITS.commandMs;
    const guard = minutesOf(data.safeUndo) ? await terminalWayBack(conn, check.risks, isLoopback(ws.xbFrom) ? '' : sessionId, minutesOf(data.safeUndo)) : null;
    const run = runTerminalCommand(session, conn, data.command, check.ok, { timeoutMs, onData: text => send({ event: 'data', text }) });
    ws.terminalRun = { id, run };
    send({ event: 'start', stream: check.ok.stream, risk: check.ok.risk, secret });
    const r = await run.done; if (guard) guard.changed();
    if (ws.terminalRun && ws.terminalRun.id === id) ws.terminalRun = null;
    send({ event: 'end', reason: r.reason, error: r.error || null, risk: check.ok.risk, seconds: timeoutMs / 1000 });
  } catch (e) { send({ event: 'end', reason: 'failed', error: e.message }); }
}

// ========== VLANs ==========

app.get('/api/vlans', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const rows = await rosPrintWithIds(conn, '/interface vlan');
    res.json(rows.map(r => ({
      id: r.id || '',
      name: r.name || '',
      vlanId: parseInt(r.vlan_id) || 0,
      interface: r.interface || '',
      running: !!r.running,
      disabled: !!r.disabled,
      comment: r.comment || '',
      mtu: r.mtu || '1500',
    })));
  } catch (err) { sendError(res, err); }
});

app.post('/api/vlans/add', setupGuard(async (req, res, conn) => {
  const { name, vlanId, interface: iface, comment = '' } = req.body;
  const n = V.name(name, 'VLAN name');
  const vid = V.int(vlanId, 'VLAN ID', 1, 4094);
  const ifc = V.name(iface, 'Interface');
  await rosRun(conn, `/interface vlan add name="${n}" vlan-id=${vid} interface="${ifc}"${comment ? ` comment=${V.text(comment, 'Comment')}` : ''}`, 'Add VLAN');
  res.json({ success: true });
}));

app.post('/api/vlans/remove', setupGuard(async (req, res, conn) => {
  const n = V.name(req.body.name, 'VLAN name');
  const count = await conn.execute(`:put [:len [/interface vlan find name="${n}"]]`);
  if (!(parseInt(count, 10) > 0)) throw conflict(`VLAN "${n}" no longer exists. Reload the list.`);
  await rosRun(conn, `/interface vlan remove [find name="${n}"]`, 'Remove VLAN');
  res.json({ success: true });
}));

// ========== FIREWALL EXTRAS ==========

const SERVICE_NAMES = { youtube: ['YouTube', 'Streaming'], facebook: ['Facebook', 'Social'], instagram: ['Instagram', 'Social'], whatsapp: ['WhatsApp', 'Messaging'], messenger: ['Messenger', 'Messaging'], discord: ['Discord', 'Chat'], twitter: ['Twitter / X', 'Social'], reddit: ['Reddit', 'Social'], twitch: ['Twitch', 'Streaming'], tiktok: ['TikTok', 'Social'], netflix: ['Netflix', 'Streaming'], adult: ['Adult Content', 'Adult'], torrents: ['Torrents', 'P2P'], gambling: ['Gambling', 'Gambling'], crypto: ['Crypto Mining', 'Mining'], snapchat: ['Snapchat', 'Social'] };
app.get('/api/firewall/services', (req, res) => {
  if (!sessions.has(req.headers['x-session-id'])) return res.status(401).json({ error: 'Invalid session' });
  res.json(Object.entries(BLOCK_SERVICE_DOMAINS).map(([id, domains]) => ({ id, label: (SERVICE_NAMES[id] || [id])[0], category: (SERVICE_NAMES[id] || [])[1] || 'Other', domainCount: domains.length })));
});

// Names on the router, for the search of the page
const finder = createFind({ rosPrintSafe, blockedServices, services: () => Object.keys(BLOCK_SERVICE_DOMAINS).map(id => ({ id, name: (SERVICE_NAMES[id] || [id])[0] })) });
app.get('/api/find', setupGuard(async (req, res, conn, session) => { res.json(await finder.names(conn, session)); }));

// RouterOS 7.25 prints the port as its own property.
const withPort = (address, port) => `${address || ''}${port && !String(address).includes(':') ? `:${port}` : ''}`;
app.get('/api/firewall/connections', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const rows = await printRows(conn, '/ip firewall connection');
    if (!rows.length) {
      const tracking = parseRouterOSKeyValue(await conn.execute('/ip firewall connection tracking print'))[0] || {};
      if (/^(no|false)$/.test(tracking.enabled || '')) return res.json({ disabled: true, rows: [] });
    }
    res.json({
      disabled: false,
      rows: rows.slice(0, 200).map(r => ({
        protocol: r.protocol || '',
        src: withPort(r.src_address, r.src_port),
        dst: withPort(r.dst_address, r.dst_port),
        state: r.tcp_state || r.connection_state || '',
        bytes: rosNumber(r.orig_bytes),
        replyBytes: rosNumber(r.repl_bytes),
      })),
    });
  } catch (err) { sendError(res, err); }
});

app.get('/api/address-lists', setupGuard(async (req, res, conn) => {
  const rows = await rosPrintWithIds(conn, '/ip firewall address-list');
  res.json(rows.map(r => ({
    id: r.id || '', list: r.list || '', address: r.address || '', comment: r.comment || '',
    disabled: !!r.disabled, dynamic: !!r.dynamic, timeout: r.timeout || '',
  })));
}));

app.post('/api/address-lists/add', setupGuard(async (req, res, conn) => {
  const { list, address, comment = '' } = req.body;
  const l = V.name(list, 'List name');
  const a = String(address ?? '').trim();
  const addr = /^[\d./-]+$/.test(a) ? V.addrOrRange(a, 'Address') : V.hostname(a, 'Address');
  await rosRun(conn, `/ip firewall address-list add list="${l}" address=${addr}${comment ? ` comment=${V.text(comment, 'Comment')}` : ''}`, 'Add to address list');
  res.json({ success: true });
}));

// Body: { id, address } — checked before removing.
app.post('/api/address-lists/remove', setupGuard(async (req, res, conn) => {
  const { id, address } = req.body;
  await rosById(conn, '/ip firewall address-list', 'remove', id, { check: { prop: 'address', value: String(address ?? '') }, step: 'Remove from address list' });
  res.json({ success: true });
}));

app.get('/api/firewall/geo-blocks', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const rows = await rosPrint(conn, '/ip firewall address-list', { match: { list: `^${ROS_TAG}geo-` } });
    const blocked = {};
    for (const cc of Object.keys(GEO_BLOCKS)) blocked[cc] = rows.some(r => r.list === `xplobox-geo-${cc}`);
    res.json({ countries: Object.entries(GEO_BLOCKS).map(([cc, info]) => ({ cc, label: info.label, cidrCount: info.ranges.length, blocked: blocked[cc] || false })) });
  } catch (err) { sendError(res, err); }
});

app.post('/api/firewall/geo-block', setupGuard(async (req, res, conn) => {
  const { country, block } = req.body;
  if (!country || !Object.prototype.hasOwnProperty.call(GEO_BLOCKS, country)) throw badInput('Unknown country code');
  const tag = `xplobox-geo-${country}`;
  const removeAll = async () => {
    const failed = [];
    for (const c of [`/ip firewall filter remove [find comment="${tag}"]`, `/ip firewall address-list remove [find comment="${tag}"]`]) {
      const out = await conn.execute(c); if (rosError(out)) failed.push(rosErrorLine(out));
    }
    return failed;
  };
  if (!V.bool(block)) {
    const failed = await removeAll();
    if (failed.length) throw new RouterError(`Unblock: ${failed[0]}`);
    return res.json({ success: true });
  }
  await removeAll(); // start clean: no duplicates on a second click
  try {
    for (const cidr of GEO_BLOCKS[country].ranges) await rosRun(conn, `/ip firewall address-list add list="${tag}" address=${V.cidr(cidr)} comment="${tag}"`, 'Address list');
    // Traffic FROM that country through the router (forward only: blocking input too
    // could lock out someone managing the router from there).
    await rosRun(conn, `/ip firewall filter add chain=forward src-address-list="${tag}" action=drop comment="${tag}"${await placeBefore(conn, '/ip firewall filter')}`, 'Drop rule');
  } catch (err) {
    const left = await removeAll();
    err.message += left.length ? ` (cleanup also failed: ${left[0]})` : ' (partial changes were removed)';
    throw err;
  }
  res.json({ success: true });
}));

// ========== WireGuard KEY GENERATION ==========

app.post('/api/vpn/wireguard/generate-keys', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    getConnection(sessionId);
    const privBytes = crypto.randomBytes(32);
    privBytes[0] &= 248;
    privBytes[31] &= 127;
    privBytes[31] |= 64;
    const privateKey = privBytes.toString('base64');
    let publicKey = '';
    try {
      const der = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), privBytes]);
      const privObj = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
      const pubObj = crypto.createPublicKey(privObj);
      const spki = pubObj.export({ type: 'spki', format: 'der' });
      publicKey = spki.slice(-32).toString('base64');
    } catch { publicKey = ''; }
    res.json({ privateKey, publicKey });
  } catch (err) { sendError(res, err); }
});

// ========== CONFIG DIFF & SNAPSHOTS ==========

app.get('/api/config/export', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    res.json({ config: await exportConfig(conn) });
  } catch (err) { sendError(res, err); }
});

// The router's settings as text. RouterOS only gives that over SSH.
async function exportConfig(conn) {
  if (conn instanceof RouterAPIConnection || isMac(conn)) throw conflict(`Exporting the settings needs an SSH login. You are ${isMac(conn) ? 'connected by MAC address, which is not encrypted' : 'logged in over the API'}.`);
  // RouterOS 7 leaves passwords and keys out by itself; RouterOS 6 only when asked.
  const out = await conn.execute(await routerMajor(conn) < 7 ? '/export hide-sensitive' : '/export');
  if (rosError(out)) throw new RouterError(rosErrorLine(out));
  return out;
}

// Copies of the settings on this computer: lib/settings-history.js. A copy before a bigger change
// is a safety net; the callers go on when it can't be made (an API login can't export).
const settingsHistory = createSettingsHistory(DATA_DIR);
async function takeConfigSnapshot(conn, sessionId, label) {
  if (conn.isStandIn) return null; // the AI assistant saves its own copy before a plan
  return settingsHistory.save(await routerIdOf(conn), await exportConfig(conn), label, { unlessSame: true });
}
const copyOf = async (conn, id) => { const text = settingsHistory.read(await routerIdOf(conn), String(id)); if (text === null) { const e = new Error('This copy was not found'); e.status = 404; throw e; } return text; };

app.post('/api/config/snapshot', setupGuard(async (req, res, conn) => {
  const label = String(req.body.label ?? '').replace(/\p{C}/gu, ' ').trim();
  const c = settingsHistory.save(await routerIdOf(conn), await exportConfig(conn), label || 'Saved by you', { unlessSame: true });
  if (c.problem) throw new Error(`The copy could not be saved in ${settingsHistory.root}: ${c.problem}`);
  const when = new Date(c.ts).getTime();
  res.json({ success: true, id: c.id, ts: c.ts, size: c.size, same: c.same, at: when, added: c.diff ? c.diff.added.length : null, removed: c.diff ? c.diff.removed.length : null,
    message: c.same ? 'Nothing changed since the last copy, so no new one was needed.' : 'The settings were saved on this computer.' });
}));

app.get('/api/config/snapshots', setupGuard(async (req, res, conn) => { res.json(settingsHistory.list(await routerIdOf(conn))); }));

app.get('/api/config/snapshot/:id', setupGuard(async (req, res, conn) => { res.json({ id: req.params.id, text: await copyOf(conn, req.params.id) }); }));

app.post('/api/config/snapshot/delete', setupGuard(async (req, res, conn) => {
  await copyOf(conn, req.body.id);
  if (!settingsHistory.remove(await routerIdOf(conn), String(req.body.id)) && settingsHistory.read(await routerIdOf(conn), String(req.body.id)) !== null) throw new Error('The copy could not be deleted');
  res.json({ success: true, message: 'The copy was deleted.' });
}));

// What changed from one copy to another, or to the settings of this moment (to=now).
app.get('/api/config/compare', setupGuard(async (req, res, conn) => {
  const from = await copyOf(conn, req.query.from), to = !req.query.to || req.query.to === 'now' ? await exportConfig(conn) : await copyOf(conn, req.query.to);
  res.json(compareSettings(from, to));
}));

// ========== NOTIFICATIONS ==========

// Notification settings are shared by everyone using this XploBox, so only a router user
// with full rights ("policy" + "write") may change them or send a test.
async function requireRouterAdmin(conn, session, what = 'change notification settings') {
  if (!(await rights.of(conn, session)).manages) { const e = new Error(`Only a router user with full rights can ${what}`); e.status = 403; throw e; }
}

const maskWebhook = (url) => { try { const u = new URL(url); return `${u.protocol}//${u.host}/…`; } catch { return ''; } };

const NOTIF_EVENTS = ['wanDown', 'vpn', 'restart', 'newDevice', 'dataLimit', 'cpuHigh', 'memHigh'];
app.get('/api/notifications/settings', setupGuard(async (req, res, conn, session) => {
  const cfg = loadNotifConfig();
  let canEdit = true;
  try { await requireRouterAdmin(conn, session); } catch { canEdit = false; }
  res.json({
    type: cfg.type,
    telegram: { token: cfg.telegram?.token ? '***' : '', chatId: cfg.telegram?.chatId || '' },
    webhook: { url: cfg.webhook?.url ? maskWebhook(cfg.webhook.url) : '' },
    thresholds: cfg.thresholds || { cpu: 90, memory: 95 },
    events: Object.fromEntries(NOTIF_EVENTS.map(k => [k, (cfg.events || {})[k] !== false])),
    canEdit,
  });
}));

app.post('/api/notifications/settings', setupGuard(async (req, res, conn, session) => {
  await requireRouterAdmin(conn, session);
  const { type, telegram, webhook, thresholds, events } = req.body;
  if (!['none', 'telegram', 'webhook'].includes(type)) throw badInput('type must be none, telegram or webhook');
  const existing = loadNotifConfig();
  const tgToken = (telegram?.token && telegram.token !== '***') ? String(telegram.token).trim() : (existing.telegram?.token || '');
  const tgChat = String(telegram?.chatId ?? '').trim();
  if (type === 'telegram') {
    if (!TELEGRAM_TOKEN_RE.test(tgToken)) throw badInput('Telegram bot token looks wrong (it is like 123456789:ABC…, from @BotFather)');
    if (!TELEGRAM_CHAT_RE.test(tgChat)) throw badInput('Telegram chat id must be a number (like 123456789 or -100…) or @channelname');
  } else if (tgChat && !TELEGRAM_CHAT_RE.test(tgChat)) throw badInput('Telegram chat id must be a number or @channelname');
  // The masked URL coming back unchanged means "keep the saved one".
  const sentUrl = String(webhook?.url ?? '').trim();
  const hookUrl = (sentUrl && existing.webhook?.url && sentUrl === maskWebhook(existing.webhook.url)) ? existing.webhook.url : validateWebhookUrl(sentUrl);
  if (type === 'webhook' && !hookUrl) throw badInput('Enter the webhook URL');
  const cpu = Number(V.int(thresholds?.cpu ?? 90, 'CPU alert threshold', 50, 100));
  const memory = Number(V.int(thresholds?.memory ?? 95, 'Memory alert threshold', 50, 100));
  try {
    saveNotifConfig({
      type,
      telegram: { token: tgToken, chatId: tgChat },
      webhook: { url: hookUrl },
      thresholds: { cpu, memory },
      events: Object.fromEntries(NOTIF_EVENTS.map(k => [k, events?.[k] === true])),
    });
  } catch (e) {
    throw new Error(`Could not save the settings file in ${DATA_DIR}: ${e.code || e.message}`);
  }
  res.json({ success: true });
}));

app.post('/api/notifications/test', setupGuard(async (req, res, conn, session) => {
  await requireRouterAdmin(conn, session);
  const cfg = loadNotifConfig();
  if (cfg.type === 'none') throw badInput('Notifications are not set up');
  try {
    await sendNotification('XploBox test notification: your alerts are working.');
  } catch (err) {
    const e = new Error(`Failed to send. ${err.message}`); e.status = 502; throw e;
  }
  res.json({ success: true });
}));

// ========== QUICK SETUP WIZARD ==========
// Plain-language first-time setup. One plan builder feeds both /preview and
// /apply, so what the user reviews is exactly what gets executed.

const SETUP_TAG = 'xplobox-setup';

const DNS_PRESETS = {
  cloudflare: { label: 'Cloudflare — fast and private',          servers: '1.1.1.1,1.0.0.1' },
  google:     { label: 'Google',                                  servers: '8.8.8.8,8.8.4.4' },
  family:     { label: 'Cloudflare Family — blocks adult sites and malware', servers: '1.1.1.3,1.0.0.3' },
  quad9:      { label: 'Quad9 — blocks malware',                  servers: '9.9.9.9,149.112.112.112' },
  isp:        { label: 'Use my internet provider\'s DNS',         servers: '' },
};

function ipToInt(ip) { return ip.split('.').reduce((a, o) => ((a << 8) + parseInt(o, 10)) >>> 0, 0); }
function intToIp(n) { return [24, 16, 8, 0].map(s => (n >>> s) & 255).join('.'); }
function parseCidr(cidr) {
  const m = /^([\d.]+)\/(\d{1,2})$/.exec(String(cidr || '').trim());
  if (!m || !ipv4Re.test(m[1])) return null;
  const prefix = parseInt(m[2], 10);
  if (prefix < 1 || prefix > 32) return null;
  const ip = ipToInt(m[1]);
  const mask = prefix === 0 ? 0 : (0xFFFFFFFF << (32 - prefix)) >>> 0;
  const net = (ip & mask) >>> 0;
  const bcast = (net | (~mask >>> 0)) >>> 0;
  return { ip, prefix, mask, net, bcast, ipStr: m[1], netCidr: `${intToIp(net)}/${prefix}` };
}
function isPrivateIp(n) {
  return (n >>> 24) === 10 || (n >>> 20) === ((172 << 4) | 1) || (n >>> 16) === ((192 << 8) | 168);
}

// Friendly port descriptions for the RB5009UG+S+IN front panel.
function describePort(name, isRB5009) {
  if (isRB5009) {
    if (name === 'ether1') return '2.5 Gigabit port — best choice for your internet line';
    if (/^ether[2-8]$/.test(name)) return 'Gigabit port';
    if (name === 'sfp-sfpplus1') return '10G fiber (SFP+) port';
  }
  if (/^sfp/.test(name)) return 'Fiber (SFP) port';
  if (/^ether/.test(name)) return 'Ethernet port';
  return '';
}

async function detectSetup(conn, session) {
  const safe = async (c) => { try { const o = await conn.execute(c); return rosError(o) ? '' : (o || ''); } catch { return ''; } };
  const [resOut, rbOut, idOut, dnsOut, ifaces, addrs, dhcpc, pppoe, bports, bridges, wg, policies, defaults] = await Promise.all([
    safe('/system resource print'), safe('/system routerboard print'), safe('/system identity print'), safe('/ip dns print'),
    printRows(conn, '/interface'), printRows(conn, '/ip address'), printRows(conn, '/ip dhcp-client'),
    printRows(conn, '/interface pppoe-client'), printRows(conn, '/interface bridge port'), printRows(conn, '/interface bridge'),
    printRows(conn, '/interface wireguard'), rosPrintSafe(conn, '/ip ipsec policy'), rosPrintSafe(conn, '/ip route', { where: { 'dst-address': '0.0.0.0/0' } }),
  ]);
  const res   = parseRouterOSKeyValue(resOut)[0] || {};
  const rb    = parseRouterOSKeyValue(rbOut)[0] || {};
  const ident = parseRouterOSKeyValue(idOut)[0] || {};
  const dns   = parseRouterOSKeyValue(dnsOut)[0] || {};

  const model = rb.model || res.board_name || '';
  const isRB5009 = /RB5009/i.test(model);
  const bridge = (bridges[0] && bridges[0].name) || 'bridge';

  const physical = ifaces.filter(i => (i.type || '') === 'ether' && i.name);
  const bridged = new Set(bports.map(p => p.interface));
  const addrOn = (name) => addrs.filter(a => a.interface === name).map(a => a.address).filter(Boolean);

  // Current internet port: PPPoE parent > DHCP client > ether1 > first port
  const pppoeRow = pppoe.find(p => p.interface);
  const dhcpRow  = dhcpc.find(d => d.interface && physical.some(p => p.name === d.interface));
  let wanIface = (pppoeRow && pppoeRow.interface) || (dhcpRow && dhcpRow.interface) || '';
  if (!wanIface) wanIface = physical.some(p => p.name === 'ether1') ? 'ether1' : (physical[0] ? physical[0].name : '');
  const wanType = pppoeRow ? 'pppoe' : (dhcpRow ? 'dhcp' : (addrOn(wanIface).length ? 'static' : 'dhcp'));

  const ports = physical.map(p => {
    const ownAddr = addrOn(p.name);
    const ownDhcp = dhcpc.some(d => d.interface === p.name);
    let role = 'lan';
    if (p.name === wanIface) role = 'wan';
    else if (!bridged.has(p.name) && (ownAddr.length || ownDhcp)) role = 'keep'; // e.g. a 2nd WAN for load balancing
    return {
      name: p.name, label: describePort(p.name, isRB5009), running: truthy(p.running),
      inBridge: bridged.has(p.name), addresses: ownAddr, suggestedRole: role,
    };
  });

  const lanAddrs = addrOn(bridge);
  const lanAddress = lanAddrs[0] || '192.168.88.1/24';
  const lc = parseCidr(lanAddress);
  const dhcpStart = lc ? intToIp(lc.net + 10) : '192.168.88.10';
  const dhcpEnd   = lc ? intToIp(lc.bcast - 1) : '192.168.88.254';

  // Is the user managing the router from inside the home network?
  const host = session.host;
  let connectedVia = isMac(conn) ? 'mac' : 'unknown';
  if (ipv4Re.test(host)) {
    const hostN = ipToInt(host);
    const onLan = addrs.some(a => {
      if (a.interface === wanIface || (pppoeRow && a.interface === pppoeRow.name)) return false;
      const c = parseCidr(a.address); return c && c.ip === hostN;
    });
    const onWan = addrs.some(a => {
      if (!(a.interface === wanIface || (pppoeRow && a.interface === pppoeRow.name))) return false;
      const c = parseCidr(a.address); return c && c.ip === hostN;
    });
    connectedVia = onLan ? 'lan' : (onWan ? 'wan' : (isPrivateIp(hostN) ? 'lan' : 'wan'));
  }

  return {
    model, isRB5009, version: res.version || '', identity: ident.name || 'MikroTik',
    ports, bridge, wan: { iface: wanIface, type: wanType },
    lan: { address: lanAddress, existing: lanAddrs, dhcpStart, dhcpEnd },
    wgPorts: wg.map(w => parseInt(w.listen_port, 10)).filter(n => n > 0 && n < 65536),
    connectedNet: conn.localAddress ? officeNets(policies).find(n => covers(n, conn.localAddress)) || null : null,
    defaultGateways: defaults.filter(r => !r.dynamic && !r.disabled && r.comment !== SETUP_TAG && // Quick Setup removes its own first
       !r.routing_mark && (!r.routing_table || r.routing_table === 'main')).map(r => r.gateway),
    dnsServers: dns.servers || '', connectedVia, sessionHost: host, username: session.username,
    dnsPresets: Object.fromEntries(Object.entries(DNS_PRESETS).map(([k, v]) => [k, v.label])),
  };
}

// Firewall rules for "recommended protection". Shared by Quick Setup and the health check "Fix" button.
function protectCmds(det) {
  const T = SETUP_TAG;
  const c = (cmd, extra = {}) => ({ cmd, show: extra.show || cmd, ...extra });
  return [
    c(`/ip firewall filter remove [find comment="${T}"]`),
    c(`/ip firewall filter add chain=input connection-state=established,related,untracked action=accept comment="${T}"`),
    c(`/ip firewall filter add chain=input connection-state=invalid action=drop comment="${T}"`),
    c(`/ip firewall filter add chain=input protocol=icmp action=accept comment="${T}"`),
    ...det.wgPorts.map(p => c(`/ip firewall filter add chain=input protocol=udp dst-port=${p} action=accept comment="${T}"`)),
    // Whoever works from the other office would otherwise lock themselves out here.
    ...(det.connectedNet ? [c(`/ip firewall filter add chain=input src-address=${det.connectedNet} ipsec-policy=in,ipsec action=accept comment="${T}"`)] : []),
    c(`/ip firewall filter add chain=input in-interface-list=WAN action=drop comment="${T}"`),
    // Same as MikroTik's own default firewall: traffic of an office VPN is not "from the internet".
    c(`/ip firewall filter add chain=forward ipsec-policy=in,ipsec action=accept comment="${T}"`),
    c(`/ip firewall filter add chain=forward ipsec-policy=out,ipsec action=accept comment="${T}"`),
    c(`/ip firewall filter add chain=forward connection-state=established,related,untracked action=accept comment="${T}"`),
    c(`/ip firewall filter add chain=forward connection-state=invalid action=drop comment="${T}"`),
    c(`/ip firewall filter add chain=forward connection-state=new connection-nat-state=!dstnat in-interface-list=WAN action=drop comment="${T}"`),
    c('/ip service disable telnet', { optional: true, service: 'telnet' }),
    c('/ip service disable ftp', { optional: true, service: 'ftp' }),
    c('/tool mac-server set allowed-interface-list=LAN', { optional: true }),
    c('/tool mac-server mac-winbox set allowed-interface-list=LAN', { optional: true }),
    c('/ip neighbor discovery-settings set discover-interface-list=LAN', { optional: true }),
  ];
}

// Returns { errors[], warnings[], steps[] }. Each step: { id, title, cmds: [{ cmd, show, okIf?, optional?, fallback? }] }
function buildSetupPlan(input, det) {
  const errors = [], warnings = [];
  const portNames = new Set(det.ports.map(p => p.name));
  const wan = input.wan || {}, lan = input.lan || {};
  const wanIface = String(wan.iface || '');
  if (!portNames.has(wanIface)) errors.push('Pick which port your internet cable is plugged into.');
  const wanType = ['dhcp', 'pppoe', 'static'].includes(wan.type) ? wan.type : null;
  if (!wanType) errors.push('Choose how you connect to the internet.');

  if (wanType === 'pppoe') {
    if (!wan.pppoeUser || String(wan.pppoeUser).length > 128) errors.push('Enter the PPPoE username from your internet provider.');
    if (!wan.pppoePass || String(wan.pppoePass).length > 128) errors.push('Enter the PPPoE password from your internet provider.');
  }
  let wanStatic = null;
  if (wanType === 'static') {
    wanStatic = parseCidr(wan.staticAddress);
    if (!wanStatic) errors.push('Internet IP address must look like 203.0.113.10/29 (your provider gives you this).');
    if (!ipv4Re.test(String(wan.staticGateway || ''))) errors.push('Gateway must be an IP address like 203.0.113.9.');
  }

  const lanPorts = Array.isArray(lan.ports) ? lan.ports.map(String) : [];
  for (const p of lanPorts) if (!portNames.has(p) || p === wanIface) errors.push(`"${p}" can't be used for the home network.`);
  if (!lanPorts.length) warnings.push('No ports are set to "Home network". Devices can only connect if they are already on the bridge.');

  const lc = parseCidr(lan.address);
  let dhcpStartN = 0, dhcpEndN = 0;
  if (!lc || lc.prefix < 16 || lc.prefix > 30) errors.push('Router address must look like 192.168.88.1/24.');
  else {
    if (lc.ip === lc.net || lc.ip === lc.bcast) errors.push('Router address can\'t be the first or last address of the network.');
    if (!isPrivateIp(lc.ip)) warnings.push('The home network address is not a private range (10.x, 172.16–31.x, 192.168.x). This can break websites that use the same addresses.');
    if (!ipv4Re.test(String(lan.dhcpStart || '')) || !ipv4Re.test(String(lan.dhcpEnd || ''))) errors.push('Device address range must be two IP addresses.');
    else {
      dhcpStartN = ipToInt(lan.dhcpStart); dhcpEndN = ipToInt(lan.dhcpEnd);
      if (dhcpStartN > dhcpEndN) errors.push('Device address range: the first address must be lower than the last.');
      if (dhcpStartN <= lc.net || dhcpEndN >= lc.bcast) errors.push(`Device address range must be inside ${lc.netCidr}.`);
      if (lc.ip >= dhcpStartN && lc.ip <= dhcpEndN) errors.push('Device address range must not include the router\'s own address.');
    }
    if (wanStatic && (lc.net & wanStatic.mask) === (wanStatic.net & lc.mask)) errors.push('Home network and internet address overlap — pick a different router address.');
  }

  const dnsKey = DNS_PRESETS[input.dns] ? input.dns : 'cloudflare';
  const identity = String(input.identity || '').trim();
  if (identity && !/^[\w .\-]{1,40}$/.test(identity)) errors.push('Router name may use letters, numbers, spaces, dots and dashes (max 40).');
  const newPassword = input.newPassword ? String(input.newPassword) : '';
  if (newPassword && newPassword.length < 8) errors.push('New password must be at least 8 characters.');
  const protect = input.protect !== false;

  if (errors.length) return { errors, warnings, steps: [] };

  const bridge = det.bridge;
  const T = SETUP_TAG;
  const EXISTS = /already|exists|in use/i;
  const c = (cmd, extra = {}) => ({ cmd, show: extra.show || cmd, ...extra });
  const steps = [];

  steps.push({ id: 'backup', title: 'Save a backup of the current settings', cmds: [
    safetyBackupItem('xplobox-before-setup', det.connectedVia === 'mac'),
  ]});

  if (identity) steps.push({ id: 'identity', title: `Name the router "${identity}"`, cmds: [
    c(`/system identity set name="${rosEscape(identity)}"`),
  ]});

  steps.push({ id: 'lists', title: 'Mark which side is internet and which is home', cmds: [
    c('/interface list add name=WAN', { okIf: EXISTS }),
    c('/interface list add name=LAN', { okIf: EXISTS }),
    c(`/interface bridge add name="${rosEscape(bridge)}" comment="${T}"`, { okIf: EXISTS }), // a blank router has none, and the list below needs it
    c(`/interface list member remove [find comment="${T}"]`),
    // pppoe-wan doesn't exist yet when the list member is added, so add it after the PPPoE step instead
    ...[wanIface].map(i => c(`/interface list member add list=WAN interface="${rosEscape(i)}" comment="${T}"`, { okIf: EXISTS })),
    c(`/interface list member add list=LAN interface="${rosEscape(bridge)}" comment="${T}"`, { okIf: EXISTS }),
  ]});

  const lanCmds = [
    c(`/interface bridge port remove [find interface="${rosEscape(wanIface)}"]`),
    ...lanPorts.map(p => c(`/interface bridge port add bridge="${rosEscape(bridge)}" interface="${rosEscape(p)}"`, { okIf: EXISTS })),
  ];
  const routerIp = intToIp(lc.ip);
  const lanAddr = `${routerIp}/${lc.prefix}`;
  const sameAddr = det.lan.existing.includes(lanAddr);
  // A port that has this address itself: move it. With the address on both, removing one makes the router lose it completely.
  const addrsOf = (p) => (det.ports.find(x => x.name === p) || {}).addresses || [];
  const holder = sameAddr ? null : lanPorts.find(p => addrsOf(p).includes(lanAddr));
  if (holder) lanCmds.push(c(`/ip address set [find address="${lanAddr}" interface="${rosEscape(holder)}"] interface="${rosEscape(bridge)}" comment="${T}-lan"`));
  else if (!sameAddr) lanCmds.push(c(`/ip address add address=${lanAddr} interface="${rosEscape(bridge)}" comment="${T}-lan"`, { okIf: EXISTS }));
  lanCmds.push(
    c(`/ip dhcp-server remove [find interface="${rosEscape(bridge)}"]`),
    c('/ip dhcp-server remove [find name="lan-dhcp"]'),
    c('/ip pool remove [find name="xplobox-lan"]'),
    c(`/ip pool add name=xplobox-lan ranges=${intToIp(dhcpStartN)}-${intToIp(dhcpEndN)}`),
    c(`/ip dhcp-server network remove [find address="${lc.netCidr}"]`),
    c(`/ip dhcp-server network add address=${lc.netCidr} gateway=${routerIp} dns-server=${routerIp} comment="${T}"`),
    c(`/ip dhcp-server add name=lan-dhcp interface="${rosEscape(bridge)}" address-pool=xplobox-lan lease-time=1d disabled=no`),
  );
  steps.push({ id: 'lan', title: `Set up the home network (${lc.netCidr}) and hand out addresses automatically`, cmds: lanCmds });

  const peerDns = dnsKey === 'isp' ? 'yes' : 'no';
  const wanCmds = [
    c(`/ip dhcp-client remove [find interface="${rosEscape(wanIface)}"]`),
    c(`/interface pppoe-client remove [find interface="${rosEscape(wanIface)}"]`),
    c('/interface pppoe-client remove [find name="pppoe-wan"]'),
    c(`/ip address remove [find comment="${T}-wan"]`),
    c(`/ip route remove [find comment="${T}"]`),
  ];
  if (wanType === 'dhcp') {
    wanCmds.push(c(`/ip dhcp-client add interface="${rosEscape(wanIface)}" add-default-route=yes use-peer-dns=${peerDns} disabled=no comment="${T}"`));
  } else if (wanType === 'pppoe') {
    const u = rosEscape(wan.pppoeUser), p = rosEscape(wan.pppoePass);
    wanCmds.push(
      c(`/interface pppoe-client add name=pppoe-wan interface="${rosEscape(wanIface)}" user="${u}" password="${p}" add-default-route=yes use-peer-dns=${peerDns} disabled=no comment="${T}"`,
        { show: `/interface pppoe-client add name=pppoe-wan interface="${wanIface}" user="${u}" password="••••••" add-default-route=yes use-peer-dns=${peerDns} disabled=no comment="${T}"` }),
      c(`/interface list member add list=WAN interface=pppoe-wan comment="${T}"`, { okIf: EXISTS }),
    );
  } else {
    // The line may have been set up by hand already: the router refuses the same address twice.
    const address = `${intToIp(wanStatic.ip)}/${wanStatic.prefix}`, has = det.ports.find(p => p.name === wanIface).addresses.includes(address);
    wanCmds.push(c(`/ip address add address=${address} interface="${rosEscape(wanIface)}" comment="${T}-wan"`, has ? { okIf: EXISTS } : {}));
    if (!(det.defaultGateways || []).includes(wan.staticGateway)) wanCmds.push(c(`/ip route add dst-address=0.0.0.0/0 gateway=${wan.staticGateway} comment="${T}"`));
  }
  const wanLabel = { dhcp: 'automatic (DHCP)', pppoe: 'username & password (PPPoE)', static: 'fixed IP' }[wanType];
  steps.push({ id: 'wan', title: `Connect to the internet on ${wanIface} — ${wanLabel}`, cmds: wanCmds });

  steps.push({ id: 'nat', title: 'Share the internet connection with all devices', cmds: [
    c(`/ip firewall nat remove [find comment="${T}"]`),
    c(`/ip firewall nat add chain=srcnat out-interface-list=WAN action=masquerade ipsec-policy=out,none comment="${T}"`), // "out,none": traffic for an office VPN keeps its address
  ]});

  const servers = DNS_PRESETS[dnsKey].servers;
  steps.push({ id: 'dns', title: `Look up websites using ${DNS_PRESETS[dnsKey].label}`, cmds: [
    c(`/ip dns set servers="${servers}" allow-remote-requests=yes`),
    // Never act as an open DNS resolver for the internet, even with protection off
    c(`/ip firewall filter remove [find comment="${T}-dns"]`),
    c(`/ip firewall filter add chain=input in-interface-list=WAN protocol=udp dst-port=53 action=drop comment="${T}-dns"`),
    c(`/ip firewall filter add chain=input in-interface-list=WAN protocol=tcp dst-port=53 action=drop comment="${T}-dns"`),
  ]});

  if (protect) {
    if (det.connectedVia === 'wan') warnings.push(`You're connected to the router from the internet (${det.sessionHost}). Protection blocks new logins from the internet: this session keeps working, but next time you'll need to be at home or use a VPN.`);
    steps.push({ id: 'protect', title: 'Turn on recommended protection (block access from the internet)', cmds: protectCmds(det) });
  }

  if (newPassword) steps.push({ id: 'password', title: `Change the password for "${det.username}"`, cmds: [
    c(`/user set [find name="${rosEscape(det.username)}"] password="${rosEscape(newPassword)}"`,
      { show: `/user set [find name="${det.username}"] password="••••••"` }),
  ]});

  // Remove the old home address last: if you're connected through it, this is where you'd lose the connection
  // Another address of the same network on a port counts too: two places with one network would share its traffic.
  let reconnectAt = null;
  const onPort = (p) => addrsOf(p).filter(a => { const x = parseCidr(a); return x && a !== lanAddr && x.net <= lc.bcast && lc.net <= x.bcast; }).map(a => [p, a]);
  const old = [...(sameAddr ? [] : det.lan.existing.map(a => [bridge, a])), ...lanPorts.flatMap(onPort)];
  if (old.length) {
    steps.push({ id: 'oldlan', title: 'Remove the old home network address', deferred: true, cmds:
      old.map(([i, a]) => c(`/ip address remove [find address="${a}" interface="${rosEscape(i)}"]`)) });
    if (routerIp !== det.sessionHost && old.some(([, a]) => a.split('/')[0] === det.sessionHost)) {
      reconnectAt = routerIp;
      warnings.push(`The router's address changes from ${det.sessionHost} to ${routerIp}. Your devices will get new addresses within a minute; then log in again using ${routerIp}.`);
    }
  }
  if (newPassword) warnings.push('After the password changes, use the new password next time you log in.');

  return { errors, warnings, steps, reconnectAt };
}

async function runSetupCmd(conn, item) {
  if (item.safetyBackup) {
    const b = await runSafetyBackup(conn, item.safetyBackup);
    return { show: item.show, ok: b.ok, optional: !!item.optional, out: b.out, backup: b };
  }
  let out = '';
  try { out = await conn.execute(item.service ? `/ip service disable ${await serviceAt(conn, item.service)}` : item.cmd); } catch (e) { out = `failure: ${e.message}`; }
  let failed = rosError(out) && !(item.okIf && item.okIf.test(out));
  if (failed && item.fallback) {
    try { out = await conn.execute(item.fallback); } catch (e) { out = `failure: ${e.message}`; }
    failed = rosError(out);
  }
  return { show: item.show, ok: !failed, optional: !!item.optional, out: failed ? out.trim().split('\n')[0].slice(0, 200) : '' };
}


app.get('/api/setup/detect', setupGuard(async (req, res, conn, session) => {
  res.json(await detectSetup(conn, session));
}));

app.post('/api/setup/preview', setupGuard(async (req, res, conn, session) => {
  const det = await detectSetup(conn, session);
  const plan = buildSetupPlan(req.body || {}, det);
  res.json({
    errors: plan.errors, warnings: plan.warnings, reconnectAt: plan.reconnectAt || null,
    steps: plan.steps.map(s => ({ id: s.id, title: s.title, cmds: s.cmds.map(x => x.show) })),
  });
}));

app.post('/api/setup/apply', setupGuard(async (req, res, conn, session, sessionId) => {
  const det = await detectSetup(conn, session);
  const plan = buildSetupPlan(req.body || {}, det);
  if (plan.errors.length) return res.status(400).json({ error: plan.errors[0], errors: plan.errors });

  // Keep a text copy of the config too, so the Backup → Config Diff tab can show what changed
  try { await takeConfigSnapshot(conn, sessionId, 'Before Quick Setup'); } catch {}

  const results = [];
  let failedStep = null;
  for (const step of plan.steps.filter(s => !s.deferred)) {
    const r = { id: step.id, title: step.title, ok: true, cmds: [] };
    for (const item of step.cmds) {
      const cr = await runSetupCmd(conn, item);
      r.cmds.push(cr);
      if (!cr.ok && !cr.optional) { r.ok = false; break; }
    }
    results.push(r);
    if (!r.ok) { failedStep = step.id; break; }
    if (r.cmds.length && r.cmds.every(c => !c.ok)) r.ok = false; // optional (the backup): carry on, but show it failed
  }
  const backupOk = results[0] && results[0].id === 'backup' && results[0].cmds.every(c => c.ok);
  const deferred = failedStep ? [] : plan.steps.filter(s => s.deferred);
  for (const s of deferred) results.push({ id: s.id, title: s.title, ok: true, deferred: true, cmds: [] });
  const backupInfo = backupOk ? (results[0].cmds.find(c => c.backup) || {}).backup : null;
  const failed = failedStep && results[results.length - 1];
  const error = failed && `Setup stopped at "${failed.title}": ${(failed.cmds.find(c => !c.ok && !c.optional) || {}).out || 'the router refused a command'}. The steps before it were applied.`;
  res.status(failedStep ? 500 : 200).json({ success: !failedStep, failedStep, ...(error ? { error } : {}), steps: results.map(r => ({ ...r, cmds: (r.cmds || []).map(({ backup, ...c }) => c) })), backupName: backupOk ? 'xplobox-before-setup.backup' : null, backupEncrypted: backupInfo ? backupInfo.encrypted : null, reconnectAt: plan.reconnectAt || null });

  // Steps that can cut our own connection to the router (old LAN address removal)
  // run only after the response has been sent.
  if (deferred.length) setTimeout(async () => {
    for (const s of deferred) for (const item of s.cmds) await runSetupCmd(conn, item);
  }, 1500);
}));

// Quick "am I online?" check used right after setup
app.get('/api/setup/test', setupGuard(async (req, res, conn) => {
  const ping = async (host) => {
    let out = '';
    try { out = await conn.execute(pingCmd(host)); } catch { return false; }
    if (rosError(out)) return false;
    const r = pingTotals(out);
    return !!r && r.received > 0;
  };
  let internet = await ping('1.1.1.1');
  let dns = internet ? await ping('google.com') : false;
  // Some providers drop pings. Then a name that can be looked up proves the line works.
  if (!dns) {
    try { await conn.execute('/ip dns cache flush'); } catch { /* the old answers are then used */ }
    if (await resolveName(conn, 'google.com')) { dns = true; internet = true; }
  }
  let wanAddress = '';
  try {
    const st = await fetchWanStatus(conn);
    const up = Array.isArray(st) ? st.find(w => w.ip) : null;
    if (up) wanAddress = up.ip;
  } catch {}
  res.json({ internet, dns, wanAddress });
}));

// ========== INTERNET NOT WORKING? ==========

const internetCheck = createInternetCheck({
  rosPrint, rosPrintSafe, rosRun, rosEscape, internetWorks, resolveName, serverFinds, dnsSettings, badInput, conflict, lines: fetchWanStatus,
  pings: async (conn, host) => { const out = await conn.execute(pingCmd(host, 2, ' interval=200ms')), r = rosError(out) ? null : pingTotals(out); return !!r && r.received > 0; },
  pausedDevices: async (conn) => new Set([...await pausedMacs(conn), ...await pausedMacs(conn, LIMIT_TAG)]),
  look: (conn, who) => checker.look(conn, who),
});
app.get('/api/internet-check/:step', setupGuard(async (req, res, conn, session) => {
  res.json(await internetCheck.run(conn, req.params.step, { session, browser: normalizeIp(req.socket.remoteAddress) }));
}));
app.post('/api/internet-check/fix', setupGuard(async (req, res, conn) => { res.json(await internetCheck.fix(conn, String(req.body.id || ''), String(req.body.port || ''))); }));

// ========== DEVICES — PAUSE INTERNET & RENAME ==========

const PAUSE_TAG = 'xplobox-pause-';

// Read which devices are paused: their MAC addresses (uppercase) from our tagged firewall rules.
const LIMIT_TAG = 'xplobox-limit-'; // paused because a data limit was reached
async function pausedMacs(conn, tag = PAUSE_TAG) {
  const rules = await rosPrintSafe(conn, '/ip firewall filter');
  const set = new Set();
  for (const r of rules) {
    const m = String(r.comment || '').startsWith(tag) ? normMac(r.comment.slice(tag.length)) : null;
    if (m) set.add(m);
  }
  return set;
}

// Does this router hand out public IPv6 addresses? Then a block needs IPv6 rules as well.
async function hasIpv6(conn) {
  return (await rosPrintSafe(conn, '/ipv6 address')).some(a => /^[23]/.test(String(a.address || '')) && !a.disabled);
}

// Internet off or on for one device. Rules go first, so "fasttrack"/"accept established"
// rules can't let traffic past.
async function setDeviceInternet(conn, tag, mac, ip, off) {
  const c = `comment="${tag}${mac}"`;
  await rosRun(conn, `/ip firewall filter remove [find ${c}]`, 'Remove pause rules');
  if ((await rosPrintSafe(conn, '/ipv6 firewall filter', { where: { comment: tag + mac } })).length) await rosRun(conn, `/ipv6 firewall filter remove [find ${c}]`, 'Remove pause rules (IPv6)');
  if (!off) return;
  const add = async (menu, match) => rosRun(conn, `${menu} add chain=forward ${match} action=drop ${c}${await placeBefore(conn, menu)}`, 'Pause rule');
  await add('/ip firewall filter', `src-mac-address=${mac}`);
  if (ip) await add('/ip firewall filter', `dst-address=${ip}`);
  if (await hasIpv6(conn)) await add('/ipv6 firewall filter', `src-mac-address=${mac}`);
  // Existing connections (a video that's already playing) would otherwise keep going.
  if (ip) await endConnections(conn, ip);
}
async function endConnections(conn, ip) {
  if (!ipv4Re.test(ip || '')) return;
  const re = rosEscape(connectionRegex(ip));
  const end = async () => { for (const side of ['src', 'dst']) { try { await conn.execute(`/ip firewall connection remove [find ${side}-address~"${re}"]`); } catch { /* it may have ended by itself */ } } };
  await end();
  // RouterOS renews its list about once a second: a connection opened just now is not in it yet.
  setTimeout(() => { if (!conn.ended) end(); }, 2000).unref();
}

app.post('/api/devices/pause', setupGuard(async (req, res, conn, session, sessionId) => {
  const mac = normMac(req.body.mac);
  const ip = req.body.ip ? String(req.body.ip).trim() : '';
  const paused = req.body.paused !== false;
  if (!mac) return res.status(400).json({ error: 'A valid MAC address is required' });
  if (ip && !ipv4Re.test(ip)) return res.status(400).json({ error: 'Invalid IP address' });
  await setDeviceInternet(conn, PAUSE_TAG, mac, ip, paused);
  // "Resume" also lifts a pause by the data limit, for the rest of this month.
  if (!paused && (await pausedMacs(conn, LIMIT_TAG)).has(mac)) {
    const w = monitor && monitor.of(sessionId), l = w && monitor.data(w).limits[mac];
    if (l) { l.allowed = monitor.dayOf(Date.now()).slice(0, 7); await monitor.idle(w); l.paused = false; monitor.save(w); }
    await setDeviceInternet(conn, LIMIT_TAG, mac, '', false);
  }
  res.json({ success: true, paused });
}));

app.post('/api/devices/rename', setupGuard(async (req, res, conn) => {
  const mac = normMac(req.body.mac);
  const name = String(req.body.name ?? '').trim();
  if (!mac) return res.status(400).json({ error: 'A valid MAC address is required' });
  if (name.length > 60 || /[\r\n\t]/.test(name)) return res.status(400).json({ error: 'Names can be up to 60 characters on one line' });

  const leases = await printRows(conn, '/ip dhcp-server lease');
  const lease = leases.find(l => normMac(l.mac_address) === mac);
  if (!lease) return res.status(404).json({ error: 'This device has no address from the router, so it can\'t be named here' });

  // A dynamic lease disappears when it expires, taking the name with it: make it permanent first.
  if (truthy(lease.dynamic) || String(lease._flags || '').includes('D')) {
    const out = await conn.execute(`/ip dhcp-server lease make-static [find mac-address="${mac}" dynamic=yes]`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
  }
  const out = await conn.execute(`/ip dhcp-server lease set [find mac-address="${mac}"] comment="${rosEscape(name)}"`);
  if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
  res.json({ success: true, name });
}));

// ========== HEALTH CHECK ==========
// A short list of things that commonly go wrong, each with a plain explanation and (where safe) a one-click fix.

async function runHealthChecks(conn, session) {
  const checks = [];
  const add = (c) => checks.push(c);
  const [wan, filter, services, members, files, nat, policies] = await Promise.all([
    fetchWanStatus(conn).catch(() => []),
    rosPrintSafe(conn, '/ip firewall filter'),
    rosPrintSafe(conn, '/ip service'),
    rosPrintSafe(conn, '/interface list member'),
    rosPrintSafe(conn, '/file'),
    rosPrintSafe(conn, '/ip firewall nat'),
    rosPrintSafe(conn, '/ip ipsec policy'),
  ]);

  // 1. Internet
  const up = (wan || []).filter(w => w.status === 'up');
  if (up.length) add({ id: 'wan', status: 'ok', title: 'Internet connection is up', detail: up.map(w => `${w.name}: ${w.ip}`).join(', ') });
  else if ((wan || []).length) add({ id: 'wan', status: 'bad', title: 'The internet connection is down', detail: `${wan.map(w => `${w.name} — ${w.detail}`).join(', ')}. Check the cable from your modem, or run Quick Setup again.`, action: 'setup' });
  else add({ id: 'wan', status: 'bad', title: 'No internet port is set up', detail: 'XploBox could not find which port connects to the internet. Quick Setup can set it up.', action: 'setup' });

  // 2. Firewall: is anything blocking access from the internet to the router itself?
  const wanListSet = members.some(m => m.list === 'WAN' && !truthy(m.disabled));
  const wanNames = new Set((wan || []).map(w => w.name));
  const inputDrop = filter.some(r => r.chain === 'input' && (r.action === 'drop' || r.action === 'reject') && !truthy(r.disabled) &&
    !r.protocol && !r.dst_port && !r.src_address && (r.in_interface_list === 'WAN' || r.in_interface_list === '!LAN' || wanNames.has(r.in_interface) || (!r.in_interface && !r.in_interface_list && !r.connection_state)));
  if (inputDrop) add({ id: 'firewall', status: 'ok', title: 'The router is protected from the internet', detail: 'A firewall rule blocks logins and probes coming from the internet.' });
  else add({
    id: 'firewall', status: 'bad', title: 'The router is open to the internet',
    detail: 'There is no firewall rule blocking access from the internet. Anyone could try to log in to it.',
    fix: wanListSet ? 'firewall' : undefined, action: wanListSet ? undefined : 'setup',
    fixLabel: 'Turn on protection',
    warning: wanListSet && session && ipv4Re.test(session.host) && !isPrivateIp(ipToInt(session.host)) ? 'You seem to be connected from the internet. After this, you\'ll need to be at home (or on a VPN) to log in.' : undefined,
  });

  // An office VPN needs its traffic left alone by internet sharing
  const offices = officePolicies(policies).filter(p => !p.disabled);
  if (offices.length) {
    const bad = natProblems(nat, offices, new Set((wan || []).map(w => w.name)));
    if (bad.length) add({
      id: 'vpn-nat', status: 'warn', title: 'Internet sharing can break your office VPN',
      detail: `${bad.length === 1 ? 'A masquerade rule changes' : `${bad.length} masquerade rules change`} the sender address of traffic to ${[...new Set(offices.map(p => p.dst))].join(', ')}, so it can miss the VPN. The fix adds "ipsec-policy=out,none" to ${bad.length === 1 ? 'that rule' : 'those rules'}; internet sharing stays on.`,
      fix: 'vpn-nat', fixLabel: 'Leave VPN traffic alone',
    });
    else add({ id: 'vpn-nat', status: 'ok', title: 'Internet sharing leaves your office VPN alone', detail: `Traffic to ${[...new Set(offices.map(p => p.dst))].join(', ')} keeps its own address.` });
  }

  // 3. Services that send passwords unencrypted
  const usingApi = session && session.connectionType === 'api';
  const risky = services.filter(s => !truthy(s.disabled) && !truthy(s.dynamic) && (['telnet', 'ftp'].includes(s.name) || (s.name === 'api' && !usingApi)));
  if (!risky.length) add({ id: 'services', status: 'ok', title: 'No unsafe login methods are turned on', detail: 'Telnet and FTP are off.' });
  else add({
    id: 'services', status: risky.some(s => s.name !== 'api') ? 'bad' : 'warn',
    title: `Unsafe login methods are on: ${risky.map(s => s.name).join(', ')}`,
    detail: 'These send passwords without encryption. XploBox doesn\'t need them.', fix: 'services', fixLabel: 'Turn them off',
  });

  // 4. Password
  if (session && session.emptyPassword) add({ id: 'password', status: 'bad', title: `"${session.username}" has no password`, detail: 'Anyone on your network can change the router\'s settings. Set a password in Quick Setup or Users.', action: 'setup' });
  else add({ id: 'password', status: 'ok', title: 'The router account has a password', detail: session ? `Logged in as "${session.username}".` : '' });

  // 5. RouterOS version (uses the last check the router did; doesn't contact MikroTik)
  try {
    const u = await readUpdateInfo(conn);
    if (u.updateAvailable) add({ id: 'update', status: 'warn', title: `RouterOS ${u.latest} is available`, detail: `You have ${u.installed}. Updates fix security problems.`, action: 'update' });
    else if (u.installed) add({ id: 'update', status: 'ok', title: `RouterOS ${u.installed}`, detail: u.latest ? 'This is the latest version.' : 'Open Settings → Updates to check for a newer version.' });
  } catch {}

  // 6. A backup on the router
  const backups = files.filter(f => /\.backup$/i.test(f.name || '') || f.type === 'backup');
  if (backups.length) add({ id: 'backup', status: 'ok', title: 'A backup is saved on the router', detail: backups.map(f => f.name).slice(0, 3).join(', ') });
  else add({ id: 'backup', status: 'warn', title: 'No backup saved', detail: 'A backup lets you undo a mistake in seconds.', fix: 'backup', fixLabel: 'Save a backup now' });

  const score = Math.max(0, 100 - checks.reduce((n, c) => n + (c.status === 'bad' ? 25 : c.status === 'warn' ? 10 : 0), 0));
  return { score, checks };
}

app.get('/api/health-check', setupGuard(async (req, res, conn, session) => {
  res.json(await runHealthChecks(conn, session));
}));

app.post('/api/health-check/fix', setupGuard(async (req, res, conn, session, sessionId) => {
  const id = String(req.body.id || '');
  let cmds;
  if (id === 'firewall') {
    const det = await detectSetup(conn, session);
    const wanList = await rosPrintSafe(conn, '/interface list member', { where: { list: 'WAN' } });
    if (!wanList.length) return res.status(400).json({ error: 'The internet port isn\'t marked yet. Run Quick Setup first.' });
    try { await takeConfigSnapshot(conn, sessionId, 'Before turning on protection'); } catch {}
    cmds = protectCmds(det);
  } else if (id === 'services') {
    const usingApi = session.connectionType === 'api';
    cmds = ['telnet', 'ftp', ...(usingApi ? [] : ['api'])].map(n => ({ service: n, show: `/ip service disable ${n}` }));
  } else if (id === 'vpn-nat') {
    const [wan, nat, policies] = await Promise.all([fetchWanStatus(conn), rosPrintWithIds(conn, '/ip firewall nat'), rosPrintSafe(conn, '/ip ipsec policy')]);
    const bad = natProblems(nat, officePolicies(policies), new Set(wan.map(w => w.name)));
    if (bad.some(r => !r.id)) throw conflict('The NAT rules changed while XploBox was reading them. Try again.');
    cmds = bad.map(r => ({ cmd: `/ip firewall nat set ${r.id} ipsec-policy=out,none`, show: `/ip firewall nat set ${r.id} ipsec-policy=out,none` }));
  } else if (id === 'backup') {
    cmds = [safetyBackupItem(`xplobox-${backupStamp()}`, isMac(conn))];
  } else {
    return res.status(400).json({ error: 'Unknown fix' });
  }
  const results = [];
  for (const item of cmds) {
    const r = await runSetupCmd(conn, item);
    results.push(r);
    if (!r.ok && !r.optional) return res.status(500).json({ error: r.out || 'The router refused the change', results });
  }
  res.json({ success: true, results });
}));

// ========== GUEST NETWORK ==========
// Turns one LAN port into a separate network for visitors: its own addresses, internet access,
// no access to your home devices or to the router's settings. Plug a Wi-Fi access point into it
// for guest Wi-Fi. Everything is tagged so it can be removed cleanly.

const GUEST_TAG = 'xplobox-guest';
const GUEST_BRIDGE = 'guest';
const GUEST_NETS = ['10.10.10.0/24', '10.10.20.0/24', '172.16.50.0/24'];

async function detectGuest(conn) {
  const [ifaces, bports, bridges, addrs, members, leases, hosts, filter] = await Promise.all([
    printRows(conn, '/interface'), printRows(conn, '/interface bridge port'), printRows(conn, '/interface bridge'),
    printRows(conn, '/ip address'), rosPrintSafe(conn, '/interface list member'), printRows(conn, '/ip dhcp-server lease'),
    rosPrintSafe(conn, '/interface bridge host'), placeBefore(conn, '/ip firewall filter').catch(() => ''),
  ]);
  const guestAddr = addrs.find(a => a.comment === GUEST_TAG);
  const guestPorts = bports.filter(p => p.bridge === GUEST_BRIDGE).map(p => p.interface);
  const lanBridge = (bridges.find(b => b.name !== GUEST_BRIDGE) || {}).name || 'bridge';
  const wanIfaces = new Set(members.filter(m => m.list === 'WAN').map(m => m.interface));
  const nameByMac = new Map(leases.map(l => [normMac(l.mac_address), l.comment || l.host_name || l.address]));
  const used = addrs.map(a => parseCidr(a.address)).filter(Boolean);
  const free = GUEST_NETS.find(n => { const c = parseCidr(n); return !used.some(u => u.net <= c.bcast && c.net <= u.bcast); });

  const ports = ifaces.filter(i => (i.type || '') === 'ether' && i.name).map(i => {
    const bp = bports.find(p => p.interface === i.name);
    const hasAddr = addrs.some(a => a.interface === i.name);
    let usable = true, why = '';
    if (wanIfaces.has(i.name)) { usable = false; why = 'This is your internet port'; }
    else if (!bp && hasAddr) { usable = false; why = 'Used for something else (it has its own address)'; }
    const devices = hosts.filter(h => h.on_interface === i.name && !truthy(h.local)).map(h => nameByMac.get(normMac(h.mac_address)) || normMac(h.mac_address)).filter(Boolean);
    return { name: i.name, label: describePort(i.name, false), running: truthy(i.running), inLan: !!bp && bp.bridge !== GUEST_BRIDGE, inGuest: bp && bp.bridge === GUEST_BRIDGE, usable, why, devices };
  });
  return {
    enabled: !!guestAddr, network: guestAddr ? guestAddr.address : null, ports: guestPorts,
    candidates: ports, lanBridge, wanReady: wanIfaces.size > 0, freeNet: free || null, filterTop: filter, connectedVia: isMac(conn) ? 'mac' : undefined,
  };
}

function buildGuestPlan(input, det) {
  const errors = [], warnings = [];
  const port = String(input.port || '');
  const p = det.candidates.find(c => c.name === port);
  if (det.enabled) errors.push('The guest network is already on. Turn it off first to change it.');
  if (!p) errors.push('Choose a port for the guest network.');
  else if (!p.usable) errors.push(`${port} can't be used: ${p.why.toLowerCase()}.`);
  if (!det.wanReady) errors.push('The internet port isn\'t marked yet. Run Quick Setup first.');
  if (!det.freeNet) errors.push('Couldn\'t find a free address range for guests.');
  if (errors.length) return { errors, warnings, steps: [] };
  if (p.devices.length) warnings.push(`These devices are on ${port} now and will move to the guest network: ${p.devices.slice(0, 6).join(', ')}. If the computer you're using is one of them, you'll lose the connection to the router.`);

  const T = GUEST_TAG, B = GUEST_BRIDGE;
  const net = parseCidr(det.freeNet);
  const gw = intToIp(net.net + 1);
  const c = (cmd, extra = {}) => ({ cmd, show: extra.show || cmd, ...extra });
  const EXISTS = /already|exists|in use/i;

  // Firewall rules in the order they must end up. With an existing rule table they go to the top
  // so they apply before any "accept" or "drop" already there. The position is the first rule's
  // internal id: a number would mean FastTrack's built-in counter rule, which can't be moved.
  const rules = [
    `chain=input in-interface=${B} protocol=udp dst-port=53,67 action=accept comment="${T}"`,
    `chain=input in-interface=${B} protocol=tcp dst-port=53 action=accept comment="${T}"`,
    `chain=input in-interface=${B} action=drop comment="${T}"`,
    `chain=forward in-interface=${B} out-interface-list=!WAN action=drop comment="${T}"`,
  ];
  const fw = rules.map(r => c(`/ip firewall filter add ${r}${det.filterTop || ''}`));
  const steps = [
    { id: 'backup', title: 'Save a backup of the current settings', cmds: [
      safetyBackupItem('xplobox-before-guest', det.connectedVia === 'mac'),
    ]},
    { id: 'port', title: `Take ${port} out of your home network`, cmds: [
      c(`/interface bridge add name=${B} comment="${T}"`, { okIf: EXISTS }),
      c(`/interface bridge port remove [find interface="${rosEscape(port)}"]`),
      c(`/interface bridge port add bridge=${B} interface="${rosEscape(port)}" comment="${T}"`),
    ]},
    { id: 'dhcp', title: `Give guests addresses in ${det.freeNet}`, cmds: [
      c(`/ip address add address=${gw}/${net.prefix} interface=${B} comment="${T}"`),
      c('/ip pool remove [find name="xplobox-guest"]'),
      c(`/ip pool add name=xplobox-guest ranges=${intToIp(net.net + 10)}-${intToIp(net.bcast - 1)}`),
      c(`/ip dhcp-server network add address=${det.freeNet} gateway=${gw} dns-server=${gw} comment="${T}"`),
      c(`/ip dhcp-server add name=guest-dhcp interface=${B} address-pool=xplobox-guest lease-time=1h disabled=no`),
    ]},
    { id: 'firewall', title: 'Let guests use the internet only (not your devices or the router settings)', cmds: fw },
  ];
  return { errors, warnings, steps, network: det.freeNet };
}

app.get('/api/guest', setupGuard(async (req, res, conn) => {
  const det = await detectGuest(conn);
  delete det.filterTop;
  res.json(det);
}));

app.post('/api/guest/preview', setupGuard(async (req, res, conn) => {
  const plan = buildGuestPlan(req.body || {}, await detectGuest(conn));
  res.json({ errors: plan.errors, warnings: plan.warnings, network: plan.network || null, steps: plan.steps.map(s => ({ id: s.id, title: s.title, cmds: s.cmds.map(x => x.show) })) });
}));

async function removeGuest(conn, det) {
  const B = GUEST_BRIDGE, T = GUEST_TAG;
  const spot = (await rosPrintSafe(conn, '/ip hotspot')).some(h => h.name === HOTSPOT_TAG);
  const cmds = [
    ...(spot ? [{ cmd: `/ip hotspot remove [find name="${HOTSPOT_TAG}"]` }, { cmd: `/ip hotspot profile remove [find name="${HOTSPOT_TAG}"]` }] : []),
    { cmd: `/ip firewall filter remove [find comment="${T}"]` },
    { cmd: '/ip dhcp-server remove [find name="guest-dhcp"]' },
    { cmd: `/ip dhcp-server network remove [find comment="${T}"]` },
    { cmd: '/ip pool remove [find name="xplobox-guest"]' },
    { cmd: `/ip address remove [find comment="${T}"]` },
    { cmd: `/interface bridge port remove [find bridge=${B}]` },
    ...det.ports.map(p => ({ cmd: `/interface bridge port add bridge="${rosEscape(det.lanBridge)}" interface="${rosEscape(p)}"`, okIf: /already|exists/i })),
    { cmd: `/interface bridge remove [find name=${B} comment="${T}"]` },
  ];
  const results = [];
  for (const item of cmds) results.push(await runSetupCmd(conn, { ...item, show: item.cmd }));
  return results;
}

app.post('/api/guest/apply', setupGuard(async (req, res, conn, session, sessionId) => {
  const det = await detectGuest(conn);
  const plan = buildGuestPlan(req.body || {}, det);
  if (plan.errors.length) return res.status(400).json({ error: plan.errors[0], errors: plan.errors });
  try { await takeConfigSnapshot(conn, sessionId, 'Before guest network'); } catch {}
  const results = [];
  for (const step of plan.steps) {
    const r = { id: step.id, title: step.title, ok: true, cmds: [] };
    for (const item of step.cmds) {
      const cr = await runSetupCmd(conn, item);
      r.cmds.push(cr);
      if (!cr.ok && !cr.optional) { r.ok = false; break; }
    }
    results.push(r);
    if (!r.ok) {
      // Don't leave a half-made guest network behind
      const undo = await removeGuest(conn, { ...det, ports: [String(req.body.port)] });
      const left = undo.filter(u => !u.ok);
      const why = (r.cmds.find(c => !c.ok && !c.optional) || {}).out;
      return res.status(500).json({ error: `Couldn't finish "${step.title}"${why ? ` (${why})` : ''}. ${left.length ? `Undoing it was not complete either: turn the guest network off, or remove what is marked "${GUEST_TAG}" by hand.` : 'Everything was undone.'}`, steps: results, undo });
    }
  }
  res.json({ success: true, network: plan.network, steps: results });
}));

app.post('/api/guest/disable', setupGuard(async (req, res, conn) => {
  const det = await detectGuest(conn);
  if (!det.enabled && !det.ports.length) return res.json({ success: true, results: [] });
  const results = await removeGuest(conn, det);
  const failed = results.filter(r => !r.ok);
  if (failed.length) return res.status(500).json({ error: `The guest network was not completely removed: ${failed[0].out || 'the router refused a command'}`, results });
  res.json({ success: true, results });
}));

// ========== AI ASSISTANT (item 21) ==========
// Registered after the routes it may use: each AI operation runs through one of them.
assistant = registerAssistant(app, {
  dataDir: DATA_DIR, sessions, connections, newId: newSecureId, setupGuard, auditLog, rosError, rosErrorLine, parseVersion,
  requireAdmin: requireRouterAdmin, services: BLOCK_SERVICE_DOMAINS, rows: rosPrintSafe,
  checkCommands: (commands, conn, session) => checker.ofCommands(commands, { conn, session }), refuse: checker.refuse, protect: safeUndo.protect, pageOf,
  // Menus with one set of values (/system resource, /ip dns): keys like cpu_load.
  one: async (conn, menu) => { try { return parseRouterOSKeyValue(await conn.execute(`${menu} print`))[0] || {}; } catch { return {}; } },
  // The port watchdog is left out: it switches ports off and on, also ones with nothing plugged in.
  recipes: {
    'daily-backup': { tag: 'xplobox-daily-backup', desc: 'save the settings to a file on the router every night' },
    'wan-health-check': { tag: 'xplobox-wan-health', desc: 'restart the internet connection when 1.1.1.1 stops answering' },
    'log-rotation': { tag: 'xplobox-log-rotation', desc: 'keep the router log tidy' },
    'block-office-hours': { tag: 'xplobox-office-block', desc: 'block YouTube, Facebook and TikTok Monday to Friday 9:00 to 17:00' },
    'bandwidth-alert': { tag: 'xplobox-resource-alert', desc: 'write a warning to the log when the router is overloaded' },
  },
  // Why an address can't be a device on this network, or null.
  wanSafe: async (conn, ip) => {
    if (!ipv4Re.test(String(ip))) return `${String(ip).slice(0, 40)} is not an IP address`;
    const nets = (await rosPrintSafe(conn, '/ip address')).filter(a => !truthy(a.disabled)).map(a => ({ own: String(a.address).split('/')[0], cidr: parseCidr(a.address) }));
    if (nets.some(n => n.own === ip)) return `${ip} is the router itself, not a device`;
    const n = ipToInt(ip);
    return nets.some(x => x.cidr && n > x.cidr.net && n < x.cidr.bcast) ? null : `${ip} is not on any network of this router`;
  },
  fetchWan: fetchWanStatus, fetchDevices: fetchDhcpClients, fetchLogs, detectGuest, healthChecks: runHealthChecks,
  appSecrets: () => { const c = loadNotifConfig(); return [c.telegram && c.telegram.token, c.webhook && c.webhook.url]; },
  askLimiter: rateLimit({ windowMs: 60 * 1000, limit: parseInt(process.env.XPLOBOX_API_RATE_LIMIT, 10) || 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many questions in a minute. Wait a moment.' } }),
});

// ========== QR CODES ==========

app.post('/api/qr', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId || !sessions.has(sessionId)) return res.status(401).json({ error: 'No session' });
    const text = req.body.text;
    if (typeof text !== 'string' || !text || text.length > 2000) return res.status(400).json({ error: 'Text required (max 2000 characters)' });
    const dataUrl = await QRCode.toDataURL(text, { errorCorrectionLevel: 'M', margin: 1, width: 512 });
    res.json({ dataUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== SERVE THE WEB APP ==========
// Only the built app and the React runtime are served. The project folder itself is
// never exposed (it holds notif-config.json with notification tokens).

const DIST_DIR = path.join(__dirname, 'dist');
const SOURCE_HTML = path.join(__dirname, 'xplobox-api-integrated.html');
let builtOk = false;
try {
  builtOk = packaged || require('./build.js').ensureBuilt({ quiet: true });
} catch (err) {
  console.warn('Frontend build failed, falling back to in-browser compilation (needs internet):', err.message);
}

// A file of the app: from disk, or from inside the packaged program. Text is compressed once and
// kept in memory (the app is 5 times smaller that way, which a phone on weak Wi-Fi notices).
const appFiles = new Map();
function sendAppFile(req, res, file) {
  const at = packaged ? 0 : fs.statSync(file).mtimeMs;
  let f = appFiles.get(file);
  if (!f || f.at !== at) {
    const raw = packaged ? Buffer.from(asset(path.relative(__dirname, file).split(path.sep).join('/'))) : fs.readFileSync(file);
    f = { at, raw, gz: /\.(js|html)$/.test(file) ? zlib.gzipSync(raw, { level: 9 }) : null, br: null }; appFiles.set(file, f);
    // A quarter smaller, but it takes a second: made aside, for the next one who asks.
    if (f.gz) zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }, (e, br) => { if (!e) f.br = br; });
  }
  res.type(path.extname(file));
  if (f.gz) {
    res.vary('Accept-Encoding');
    const how = f.br && req.acceptsEncodings('br') ? 'br' : req.acceptsEncodings('gzip') ? 'gzip' : '';
    if (how) { res.setHeader('Content-Encoding', how); return res.send(how === 'br' ? f.br : f.gz); }
  }
  return res.send(f.raw);
}

const VENDOR_FILES = {
  'react.production.min.js': path.join(__dirname, 'node_modules/react/umd/react.production.min.js'),
  'react-dom.production.min.js': path.join(__dirname, 'node_modules/react-dom/umd/react-dom.production.min.js'),
};
app.get('/vendor/:file', (req, res) => {
  const f = VENDOR_FILES[req.params.file];
  if (!f) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  sendAppFile(req, res, f);
});

// Logo files from the XploBox logo pack, served unchanged.
const BRAND_DIR = path.join(__dirname, 'assets', 'brand');
const BRAND_FILES = new Set(['favicon.ico', 'xplobox-favicon-32.png', 'xplobox-apple-touch-icon-180.png', 'xplobox-logo-transparent-1024.png', 'xplobox-icon-512.png']);
app.get('/favicon.ico', (req, res) => { res.setHeader('Cache-Control', 'public, max-age=86400'); sendAppFile(req, res, path.join(BRAND_DIR, 'favicon.ico')); });
app.get('/brand/:file', (req, res) => {
  if (!BRAND_FILES.has(req.params.file)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  sendAppFile(req, res, path.join(BRAND_DIR, req.params.file));
});

// The two fonts of the page (SIL Open Font License, see assets/fonts/OFL.txt).
app.get('/fonts/:file', (req, res) => {
  if (!['inter.woff2', 'jetbrains-mono.woff2'].includes(req.params.file)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=2592000');
  sendAppFile(req, res, path.join(__dirname, 'assets', 'fonts', req.params.file));
});

const sameRouter = (conn) => [...sessions.values()].filter(s => { const c = connections.get(s.sessionId); return c && c.config && c.config.host === conn.config.host; });
createUsers({
  app, setupGuard, rosPrint, rosPrintWithIds, rosPrintSafe, rosRun, rosEscape, V, badInput, conflict, covers: addressListCovers, rightsChanged: (conn) => rights.forget(sameRouter(conn)),
  // Logins of XploBox with this account: keep them in step, so that they can reconnect.
  passwordChanged: (conn, name, password, sessionId) => {
    const watched = monitor && monitor.of(sessionId);
    for (const c of [...connections.values(), watched && watched.own]) if (c && c.config && c.config.password !== null && c.config.host === conn.config.host && c.config.username === name) c.config.password = password;
  },
});
createLogins({
  app, setupGuard, sessions, endSession, rights, badInput, isHere: isLoopbackReq, audit: (e) => auditLog.note(e), forbidden: (m) => { const e = new Error(m); e.status = 403; return e; },
  leave: async (id) => { if (connections.has(id)) await safeUndo.leave(connections.get(id)); }, network: { status: () => network.status(), share: (on) => network.share(on), set: (o) => network.set(o), get lookOnly() { return !!network && network.lookOnly; } },
});

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

// index.html names them with a number that changes with their text, so a browser may keep them.
app.get(/^\/((?:app|boot|lang-[a-z]{2})\.js)$/, (req, res, next) => {
  const name = req.params[0], file = path.join(DIST_DIR, name);
  if (!builtOk || !(packaged ? hasAsset(`dist/${name}`) : fs.existsSync(file))) return next();
  res.setHeader('Cache-Control', /^[0-9a-f]{12}$/.test(String(req.query.v)) ? 'public, max-age=31536000, immutable' : 'no-cache');
  sendAppFile(req, res, file);
});

app.get('/{*splat}', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Unknown API endpoint' });
  res.setHeader('Cache-Control', 'no-cache');
  if (builtOk) {
    res.setHeader('Content-Security-Policy', APP_CSP);
    return sendAppFile(req, res, path.join(DIST_DIR, 'index.html'));
  }
  res.sendFile(SOURCE_HTML);
});

// ========== ERROR HANDLING ==========

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'Bad request' });
  lifecycle.logError('request', err); console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ========== STARTUP ==========

const PORT = parseInt(process.env.PORT, 10) || 4444;
// Default: only this computer can open XploBox. The router password travels from the
// browser to XploBox on every login, so access from the network is an explicit choice.
const HOST = process.env.HOST || '127.0.0.1';
// Your own certificate: XPLOBOX_TLS_CERT and XPLOBOX_TLS_KEY (PEM files). Without one XploBox makes
// a certificate itself as soon as other devices may open it (lib/network-access.js).
function createServer() {
  const certFile = process.env.XPLOBOX_TLS_CERT, keyFile = process.env.XPLOBOX_TLS_KEY;
  if (certFile && keyFile) {
    return https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }, app);
  }
  return http.createServer(app);
}
const server = createServer();
const USING_TLS = server instanceof https.Server;
live = createLive({
  getConnection, isAllowedHostHeader, isSameOrigin, onTerminal: terminalSocketMessage, isPlainAllowed: (req) => network.mayStayPlain(req),
  // What a page can ask to be kept up to date about.
  topics: {
    '/api/system-stats': (conn, sessionId) => fetchSystemStats(conn, sessionId), '/api/interfaces': fetchInterfaces, '/api/wan-status': fetchWanStatus, '/api/firewall': fetchFirewall,
    '/api/bandwidth': fetchBandwidth, '/api/dhcp-clients': fetchDhcpClients, '/api/wireless': fetchWireless, '/api/vpn': fetchVpn, '/api/logs': fetchLogs,
  },
});
live.attach(server);
const ENCRYPT = !USING_TLS && !/^(off|no|0|false)$/i.test(process.env.XPLOBOX_HTTPS || '');
network = createNetworkAccess({ app, main: server, attach: (s) => live.attach(s), dataDir: DATA_DIR, hostnameOf, encrypt: ENCRYPT });
lifecycle.atStop(() => network.stop());

function isLoopbackHost(h) { return h === '127.0.0.1' || h === 'localhost' || h === '::1'; }

function announce(host, port) {
  console.log(`XploBox is running.`);
  console.log(`  On this computer:  ${USING_TLS ? 'https' : 'http'}://localhost:${port}`);
  const net = network.status();
  if (!net.on) return console.log('  Other devices cannot open it. For phones and tablets: Settings → Phones and other devices.');
  for (const u of net.urls) console.log(`  On your network:   ${u}`);
  if (net.problem) console.warn(`  WARNING: other devices cannot open it: ${net.problem}`);
  if (!net.encrypted) console.warn('  WARNING: not encrypted (XPLOBOX_HTTPS=off). Anyone on this network can see the router password while you log in.');
  else if (net.fingerprint) console.log(`  Each device warns once, because XploBox made its certificate itself. Fingerprint:\n    ${net.fingerprint}`);
  return undefined;
}

function start(port = PORT, host = HOST, { quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const onNetwork = !isLoopbackHost(host), l = onNetwork && !USING_TLS ? network.createListener() : server;
    l.once('error', reject);
    l.listen(port, host, async () => {
      l.off('error', reject);
      try { await network.started(l.address().port, onNetwork); } catch (e) { l.close(); return reject(e); }
      if (!quiet) announce(host, l.address().port);
      return resolve(l);
    });
  });
}

module.exports = { app, server, start, announce, install: lifecycle.install, stop: lifecycle.stop, neededBy, usingTls: USING_TLS, setInstanceId: (id) => { instanceId = id; }, setProgram: (p) => { program = p; }, _internals: { serviceAt, wifi,
  sessions, connections, endSession, SESSION_MAX_MS, SESSION_IDLE_MS,
  rosEscape, rosToken, normMac, discoverRouters, isValidRouterHost, buildL7Regexp, _cliTokenize, buildMultiWanPlan, buildMultiWanRemoval, noteTargetFailure, isAllowedHostHeader, isSameOrigin, V, parseTerse, parseLog, parseRouterOSKeyValue, uptimeSeconds, parseRouterOSOutput, buildSetupPlan, buildGuestPlan, protectCmds,
  parseCidr, ipToInt, intToIp, isPrivateIp, parseVersion, versionNewer, parseSize, legacyRenameText, legacyRenameRow,
  validateWebhookUrl, blockedTargetAddress, httpPost, addressListCovers,
  TERMINAL_LIMITS, auditLog, network, get monitor() { return monitor; },
} };

if (require.main === module) {
  lifecycle.install();
  start().catch(err => {
    if (err.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Is XploBox already running? Set PORT=xxxx to use another port.`);
    else console.error('Failed to start:', err.message);
    process.exit(1);
  });
}
