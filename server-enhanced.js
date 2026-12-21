const express = require('express');
const ssh2 = require('ssh2');
const path = require('path');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const WebSocket = require('ws');
const http = require('http');
const https = require('https');
const { rateLimit } = require('express-rate-limit');
const QRCode = require('qrcode');

// ========== NOTIFICATION CONFIG ==========

// XPLOBOX_DATA_DIR keeps settings outside the app folder (Docker volume, service installs).
// Router passwords are never stored; this file only holds notification settings.
const DATA_DIR = process.env.XPLOBOX_DATA_DIR || __dirname;
const NOTIF_CONFIG_PATH = path.join(DATA_DIR, 'notif-config.json');
let notifConfigCache = null;

function loadNotifConfig() {
  if (notifConfigCache) return notifConfigCache;
  try {
    notifConfigCache = JSON.parse(fs.readFileSync(NOTIF_CONFIG_PATH, 'utf8'));
  } catch {
    notifConfigCache = {
      type: 'none',
      telegram: { token: '', chatId: '' },
      webhook: { url: '' },
      thresholds: { cpu: 90, memory: 95 },
      events: { cpuHigh: true, memHigh: true, wanDown: true },
    };
  }
  return notifConfigCache;
}

function saveNotifConfig(cfg) {
  notifConfigCache = cfg;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(NOTIF_CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 }); // holds a bot token
  } catch (e) { console.warn(`Could not save ${NOTIF_CONFIG_PATH}: ${e.message}`); }
}

// ========== ROUTER IDENTITY PINS (trust on first use) ==========
// The first time XploBox connects to a router it shows the router's SSH host-key (or
// API-SSL certificate) fingerprint and asks the user to trust it. The pin is stored here;
// later logins with a different key are refused until the user re-accepts the new one.
// Keys are "<kind>:<host>:<port>"; values hold only public fingerprints.
const KNOWN_HOSTS_PATH = path.join(DATA_DIR, 'known-routers.json');
let knownHostsCache = null;
function loadKnownHosts() {
  if (knownHostsCache) return knownHostsCache;
  try { knownHostsCache = JSON.parse(fs.readFileSync(KNOWN_HOSTS_PATH, 'utf8')); }
  catch { knownHostsCache = {}; }
  if (!knownHostsCache || typeof knownHostsCache !== 'object' || Array.isArray(knownHostsCache)) knownHostsCache = {};
  return knownHostsCache;
}
const pinKey = (kind, host, port) => `${kind}:${String(host).trim().toLowerCase()}:${port}`;
function getPin(kind, host, port) { const p = loadKnownHosts()[pinKey(kind, host, port)]; return p && p.fingerprint || null; }
function savePin(kind, host, port, fingerprint) {
  const all = loadKnownHosts();
  all[pinKey(kind, host, port)] = { fingerprint, trustedAt: new Date().toISOString() };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(KNOWN_HOSTS_PATH, JSON.stringify(all, null, 2), { mode: 0o600 });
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

function httpPost(url, body) {
  return new Promise((resolve, reject) => {
    try {
      const u = new URL(url);
      const mod = u.protocol === 'https:' ? https : http;
      const req = mod.request({
        hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: 10000,
      }, res => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      req.write(body); req.end();
    } catch (e) { reject(e); }
  });
}

async function sendNotification(msg) {
  const cfg = loadNotifConfig();
  if (cfg.type === 'telegram' && cfg.telegram.token && cfg.telegram.chatId) {
    await httpPost(
      `https://api.telegram.org/bot${cfg.telegram.token}/sendMessage`,
      JSON.stringify({ chat_id: cfg.telegram.chatId, text: `🔔 XploBox Alert\n${msg}`, parse_mode: 'HTML' })
    );
  } else if (cfg.type === 'webhook' && cfg.webhook.url) {
    await httpPost(cfg.webhook.url, JSON.stringify({ text: msg, source: 'xplobox', ts: Date.now() }));
  }
}

// Cooldown per alert type (global — avoids duplicate alerts across sessions)
const alertCooldowns = new Map(); // alertType → lastSentMs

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

// Rate limiting for all API calls — 600/min allows 5-sec polling on all screens
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  limit: 600,
  message: { error: 'Too many requests, please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ========== SESSION & CONNECTION POOL ==========
const sessions = new Map();
const connections = new Map();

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
        this.isConnected = true;
        this.lastActivity = Date.now();
        settle(resolve);
      });

      client.on('error', (err) => {
        this.isConnected = false;
        this._connectPromise = null;
        if (this.hostKeyProblem) return settle(reject, new HostKeyError(this.hostKeyProblem));
        settle(reject, new Error(`SSH Connection failed: ${err.message}`));
      });

      client.on('close', () => {
        this.isConnected = false;
        this._connectPromise = null;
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

  async _executeRaw(command) {
    if (!this.isConnected) {
      await this.connect();
    }

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';

      this.conn.exec(command, (err, stream) => {
        if (err) {
          // SSH channel error — mark disconnected so next call reconnects
          this.isConnected = false;
          return reject(err);
        }

        const timeout = setTimeout(() => {
          stream.destroy();
          reject(new Error(`Command timed out: ${command}`));
        }, 25000);

        stream.on('close', () => {
          clearTimeout(timeout);
          this.lastActivity = Date.now();
          resolve(stdout + stderr);
        });

        stream.on('data', (data) => { stdout += data.toString(); });
        stream.stderr.on('data', (data) => { stderr += data.toString(); });
      });
    });
  }

  async close() {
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
    else if (t.includes('=')) { const eq = t.indexOf('='); params.push(`=${t.slice(0, eq)}=${t.slice(eq + 1)}`); }
    else if (t === 'detail') params.push('=detail=');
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
        if (this.config.apiSsl) {
          const cert = sock.getPeerCertificate();
          if (!cert || !cert.fingerprint256) { sock.destroy(); return done(reject, new Error('API-SSL: the router sent no certificate')); }
          const fp = 'SHA256:' + cert.fingerprint256;
          this.fingerprint = fp;
          const problem = checkRouterIdentity('api-ssl', this.config, this.port, fp);
          if (problem) { sock.destroy(); return done(reject, new HostKeyError(problem)); }
        }
        this.socket = sock;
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
        for (const req of this.pending.values()) req.reject(new Error('API connection closed'));
        this.pending.clear();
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
    else if (type === '!done') { clearTimeout(req.timer); req.resolve(req.rows); this.pending.delete(tagWord.slice(5)); }
    else if (type === '!trap' || type === '!fatal') {
      clearTimeout(req.timer);
      const msg = (data.find(w => w.startsWith('=message=')) || '=message=unknown error').slice(9);
      req.reject(new Error(msg)); this.pending.delete(tagWord.slice(5));
    }
  }

  async _send(words) {
    const tag = String(this.tagSeq++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(tag); reject(new Error(`API timeout: ${words[0]}`)); }, 25000);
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
      this.client = new RouterOSAPIClient(this.config);
      try { await this.client.connect(); }
      catch (e) { this._connectPromise = null; this.hostFingerprint = this.client.fingerprint; throw e; }
      this.hostFingerprint = this.client.fingerprint;
      this.isConnected = true; this._connectPromise = null;
    })();
    return this._connectPromise;
  }

  async execute(cmd) { return legacyAwareExecute(this, cmd); }

  async _executeRaw(cmd) {
    if (!this.isConnected) await this.connect();
    this.lastActivity = Date.now();
    try {
      const spec = _cliToApi(cmd.trim());
      if (!spec) return '';

      // Two-step: [find ...] → get .id → execute. The API has no regex query, so
      // key~"regex" conditions are applied here on the printed rows.
      const reKeys = Object.keys(spec.findRegex || {});
      if (spec.findQuery && (Object.keys(spec.findQuery).length > 0 || reKeys.length > 0)) {
        const printPath = spec.path.replace(/\/(set|remove|enable|disable|unset|make-static)$/, '/print');
        const qWords = [printPath, `=.proplist=${['.id', ...reKeys].join(',')}`];
        for (const [k, v] of Object.entries(spec.findQuery)) qWords.push(`?=${k}=${v}`);
        let found = await this.client.sendCommand(qWords);
        for (const k of reKeys) {
          const re = new RegExp(spec.findRegex[k]);
          found = found.filter(row => { const w = row.find(x => x.startsWith(`=${k}=`)); return w ? re.test(w.slice(k.length + 2)) : false; });
        }
        if (!found.length) return '';
        for (const row of found) {
          const idW = row.find(w => w.startsWith('=.id=')); if (!idW) continue;
          await this.client.sendCommand([spec.path, `=.id=${idW.slice(5)}`, ...spec.setAfterFind.map(p => `=${p}`)]);
        }
        return '';
      }

      // Handle numbers=N (find by index, then execute by .id)
      const numParam = spec.params.find(p => p.startsWith('=numbers='));
      if (numParam && !spec.path.endsWith('/print')) {
        const idx = parseInt(numParam.slice(9));
        const printPath = spec.path.replace(/\/(set|remove|enable|disable|unset|make-static)$/, '/print');
        const found = await this.client.sendCommand([printPath, '=.proplist=.id']);
        if (idx >= found.length) return '';
        const idW = found[idx].find(w => w.startsWith('=.id=')); if (!idW) return '';
        const otherParams = spec.params.filter(p => !p.startsWith('=numbers='));
        await this.client.sendCommand([spec.path, `=.id=${idW.slice(5)}`, ...otherParams]);
        return '';
      }

      // Direct command
      const rows = await this.client.sendCommand([spec.path, ...spec.params]);
      if (!spec.path.endsWith('/print') && !spec.path.endsWith('/monitor')) return '';
      if (!rows.length) return '';
      // Single row → key-value format; multiple rows → tabular
      return rows.length === 1 ? _apiRowToKeyValue(rows[0]) : _apiRowsToTabular(rows);
    } catch (err) {
      return `failure: ${err.message}`;
    }
  }

  async close() {
    this.isConnected = false; this._connectPromise = null;
    if (this.client) { try { this.client.close(); } catch {} this.client = null; }
  }
}

// ========== HELPERS ==========

function getConnection(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) throw new Error('Invalid or expired session');
  return connections.get(sessionId);
}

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
  const out = await conn._executeRaw(cmd);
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
    const m = line.match(/^\s*(\d+)((?:\s+[A-Za-z+*]{1,8}(?=\s))*)\s*/);
    if (!m) continue;
    const row = { numbers: m[1], _flags: (m[2] || '').replace(/\s+/g, '') };
    for (const f of Object.values(TERSE_FLAG_MAP)) row[f] = false;
    for (const ch of row._flags) if (TERSE_FLAG_MAP[ch]) row[TERSE_FLAG_MAP[ch]] = true;
    let i = m[0].length;
    const s = line;
    while (i < s.length) {
      while (s[i] === ' ') i++;
      const km = /^([a-z0-9][a-z0-9.\-]*)=/.exec(s.slice(i));
      if (!km) break;
      const key = _normKey(km[1]);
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
        const next = rest.search(/ [a-z0-9][a-z0-9.\-]*=/);
        val = next === -1 ? rest.trimEnd() : rest.slice(0, next);
        i += next === -1 ? rest.length : next;
      }
      row[key] = val;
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

// Print a RouterOS menu as an array of objects, over either SSH or the API.
//   await rosPrint(conn, '/interface', { where: { type: 'ether' } })
// Throws an Error carrying the router's message if the command fails.
async function rosPrint(conn, menu, { where = null, stats = false } = {}) {
  const pathStr = menu.trim().replace(/\s+/g, ' ');
  if (conn instanceof RouterAPIConnection) {
    if (!conn.isConnected) await conn.connect();
    const words = ['/' + pathStr.replace(/^\/+/, '').split(/[\/ ]+/).join('/') + '/print'];
    if (stats) words.push('=stats=');
    if (where) for (const [k, v] of Object.entries(where)) words.push(`?${k}=${v}`);
    const rows = await conn.client.sendCommand(words);
    return rows.map(_apiRowToObject).map(legacyRenameRow);
  }
  let cmd = `${pathStr} print${stats ? ' stats' : ''} terse`;
  if (where) {
    const conds = Object.entries(where).map(([k, v]) => `${k}="${rosEscape(v)}"`);
    if (conds.length) cmd += ` where ${conds.join(' and ')}`;
  }
  const out = await conn.execute(cmd);
  if (rosError(out)) throw new Error(out.trim().split('\n')[0]);
  return parseTerse(out);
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

  const row = {};
  for (const line of output.trim().split('\n')) {
    // Match lines like "   uptime: 1d2h3m" or "cpu-load: 5"
    // RouterOS keys are lowercase; this skips headers such as "Flags:" and "Columns:"
    const m = line.match(/^\s*([a-z][\w-]*):\s*(.*)$/);
    if (m) {
      row[m[1].toLowerCase().replace(/-/g, '_')] = m[2].trim();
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

async function printRows(conn, menu, opts) {
  const rows = await rosPrintSafe(conn, menu, opts);
  if (rows.length) return rows;
  try { return legacyRows(await conn.execute(`${menu} print${opts && opts.stats ? ' stats' : ''}`)); } catch { return []; }
}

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
    if (r.disabled) continue;
    const gw = (r.gateway || '').split(',')[0].trim();
    let iface = null;
    const imm = (r.immediate_gw || '').split('%');
    if (imm.length === 2) iface = imm[1];
    else if (byName.has(gw)) iface = gw;
    else iface = ifaceForIp(addresses, gw);
    if (iface) add(iface, { gateway: gw, routeActive: r.active || (r._flags || '').includes('A') });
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
      comment:   iface.comment || addr?.comment || '',
      weight:    1,
    };
  });
}

async function fetchFirewall(conn) {
  const rulesOutput = await conn.execute('/ip firewall filter print');
  const rules = parseRouterOSOutput(rulesOutput);

  const blocked = rules
    .filter(r => (r.action === 'drop' || r.action === 'reject') && r.comment)
    .map(r => r.comment);

  let activeConnections = 0;
  try {
    const connOut = await conn.execute('/ip firewall connection print count-only');
    activeConnections = parseInt(connOut.trim()) || 0;
  } catch (e) { /* optional */ }

  let droppedPackets = 0;
  try {
    const statsOut = await conn.execute('/ip firewall filter print stats');
    const statsRows = parseRouterOSOutput(statsOut);
    for (const statsRow of statsRows) {
      // Stats output may or may not include the action column; fall back to matching rule
      let action = (statsRow.action || '').toLowerCase();
      if (!action) {
        const matchingRule = rules.find(r => r.numbers === statsRow.numbers);
        action = (matchingRule?.action || '').toLowerCase();
      }
      if (action === 'drop' || action === 'reject') {
        // RouterOS formats large numbers with spaces: "16 543 045" → strip spaces
        const pkts = parseInt((statsRow.packets || '').replace(/[\s,]/g, '')) || 0;
        droppedPackets += pkts;
      }
    }
  } catch (e) { /* optional */ }

  return {
    blocked: blocked.length > 0 ? blocked : ['(No drop rules configured)'],
    activeConnections: Math.max(0, activeConnections),
    droppedPackets: Math.max(0, droppedPackets),
  };
}

async function fetchBandwidth(conn) {
  const output = await conn.execute('/queue simple print');
  const queues = parseRouterOSOutput(output);

  let statsRows = [];
  try {
    const statsOut = await conn.execute('/queue simple print stats');
    statsRows = parseRouterOSOutput(statsOut);
  } catch {}

  const data = queues.map(q => {
    const prio = parseInt(q.priority) || 8;
    const priorityLabel = prio <= 3 ? 'high' : prio <= 5 ? 'normal' : 'low';
    const stats = statsRows.find(s => s.name === q.name) || {};
    const rxBytes = parseInt(stats.bytes ? stats.bytes.split('/')[0] : 0) || 0;
    const txBytes = parseInt(stats.bytes ? stats.bytes.split('/')[1] : 0) || 0;
    return {
      name:     q.name || 'queue',
      target:   q.target || 'all',
      down:     q.max_limit ? q.max_limit.split('/')[0] : 'unlimited',
      up:       q.max_limit ? q.max_limit.split('/')[1] : 'unlimited',
      priority: priorityLabel,
      util:     0,
      rxBytes,
      txBytes,
      packets: stats.packets || '0/0',
      dropped: stats.dropped || '0/0',
    };
  });

  return data.length > 0 ? data : [];
}

async function fetchDhcpClients(conn) {
  const [clients, arpData, paused] = await Promise.all([
    printRows(conn, '/ip dhcp-server lease'), printRows(conn, '/ip arp'), pausedMacs(conn),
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
      lease: leaseHours,
      tx: 0,
      rx: 0,
    };
  });
}

async function fetchWireless(conn) {
  // Try RouterOS 7 wifi first, then legacy wireless
  let rows = [];
  try {
    const out = await conn.execute('/interface wifi print');
    rows = parseRouterOSOutput(out);
    if (rows.length === 0) throw new Error('no wifi interfaces');
  } catch {
    try {
      const out = await conn.execute('/interface wireless print');
      rows = parseRouterOSOutput(out);
    } catch { rows = []; }
  }
  return rows.map(w => ({
    name: w.name || '',
    ssid: w.ssid || w.configuration_ssid || '',
    channel: w.channel || w.frequency || '',
    band: w.band || w.configuration_band || '',
    clients: parseInt(w.registered_clients || w.clients || '0') || 0,
    running: w.running === 'true' || w.active === 'true',
    disabled: w.disabled === 'true',
    macAddress: w.mac_address || '',
    txPower: w.tx_power || '',
  }));
}

async function fetchVpn(conn) {
  const result = {
    wireguard: { enabled: false, interfaces: [], peers: [] },
    l2tp: { enabled: false, peers: 0 },
    pptp: { enabled: false, peers: 0 },
    ovpn: { enabled: false, peers: 0 },
  };

  // WireGuard
  try {
    const wgIfaces = parseRouterOSOutput(await conn.execute('/interface wireguard print'));
    if (wgIfaces.length > 0) {
      result.wireguard.enabled = true;
      result.wireguard.interfaces = wgIfaces.map(wg => ({
        name: wg.name,
        port: parseInt(wg.listen_port) || 51820,
        disabled: wg.disabled === 'true',
        publicKey: wg.public_key || '',
        mtu: wg.mtu || '1420',
      }));

      // Fetch WireGuard peers
      try {
        const peerOut = await conn.execute('/interface wireguard peers print detail');
        const peerRows = parseRouterOSOutput(peerOut);
        result.wireguard.peers = peerRows.map(p => ({
          interface: p.interface || '',
          name: p.comment || p.public_key?.substring(0, 8) || '(unnamed)',
          publicKey: p.public_key || '',
          allowedAddress: p.allowed_address || '',
          lastHandshake: p.last_handshake_time || 'never',
          rx: parseInt(p.rx) || 0,
          tx: parseInt(p.tx) || 0,
          enabled: p.disabled !== 'true',
          endpoint: p.endpoint_address ? `${p.endpoint_address}:${p.endpoint_port || '51820'}` : '',
        }));
      } catch {}
    }
  } catch {}

  // L2TP
  try {
    const l2tpOut = await conn.execute('/interface l2tp-server server print');
    const l2tp = parseRouterOSKeyValue(l2tpOut)[0] || {};
    result.l2tp.enabled = l2tp.enabled === 'yes';
    if (result.l2tp.enabled) {
      try {
        const conns = parseRouterOSOutput(await conn.execute('/interface l2tp-server print'));
        result.l2tp.peers = conns.length;
      } catch {}
    }
  } catch {}

  // PPTP
  try {
    const pptpOut = await conn.execute('/interface pptp-server server print');
    const pptpRows = parseRouterOSKeyValue(pptpOut);
    const pptpCfg = pptpRows[0] || {};
    result.pptp = { enabled: pptpCfg.enabled === 'yes', peers: 0 };
    const pptpActive = parseRouterOSOutput(await conn.execute('/interface pptp-server print'));
    result.pptp.peers = pptpActive.length;
  } catch { result.pptp = { enabled: false, peers: 0 }; }

  // OpenVPN server (RouterOS 7+ only)
  try {
    const ovpnOut = await conn.execute('/interface ovpn-server server print');
    const ovpn = parseRouterOSKeyValue(ovpnOut)[0] || {};
    result.ovpn.enabled = ovpn.enabled === 'yes';
    if (result.ovpn.enabled) {
      try {
        const conns = parseRouterOSOutput(await conn.execute('/interface ovpn-server print'));
        result.ovpn.peers = conns.length;
      } catch {}
    }
  } catch {}

  return result;
}

async function fetchLogs(conn) {
  const output = await conn.execute('/log print');
  const data = [];

  // Try structured parse first (RouterOS returns columns including topics)
  const rows = parseRouterOSOutput(output);
  if (rows.length > 0 && (rows[0].topics || rows[0].topic || rows[0].time)) {
    for (const r of rows) {
      const topic = (r.topics || r.topic || 'system').split(',')[0].trim() || 'system';
      const source = r.topics?.includes('interface') ? 'interface' : (r.topics?.includes('dhcp') ? 'DHCP' : 'system');
      data.push({ time: r.time || '', topic, source, msg: (r.message || r.msg || '').substring(0, 100) });
    }
    return data.slice(-50).reverse();
  }

  // Fallback: line-by-line parse
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    const timestamp = `${parts[0] || ''} ${parts[1] || ''}`.trim();
    const rest = parts.slice(2).join(' ');

    let topic = 'system';
    if (line.includes('interface')) topic = 'interface';
    else if (line.includes('firewall')) topic = 'firewall';
    else if (line.includes('dhcp') || line.includes('lease')) topic = 'dhcp';
    else if (line.includes('wireless') || line.includes('wlan')) topic = 'wireless';
    else if (line.includes('vpn') || line.includes('ipsec')) topic = 'vpn';

    let source = 'system';
    if (line.includes('ether')) source = 'ether';
    else if (line.includes('wlan')) source = 'wireless';
    else if (line.includes('dhcp')) source = 'DHCP';

    data.push({ time: timestamp, topic, source, msg: rest.substring(0, 100) });
  }

  return data.slice(-50).reverse();
}

// Rolling traffic history per session (180 data-points = 15 min at 5s intervals)
const trafficHistory = new Map();
// CPU/memory history per session (28 points for sparklines)
const statsHistory = new Map();
// Config snapshots per session (max 10)
const configSnapshots = new Map();

async function fetchTraffic(sessionId, conn) {
  const statsOut = await conn.execute('/interface print stats');
  const ifaces = parseRouterOSOutput(statsOut);

  let totalRx = 0, totalTx = 0;
  const ifaceBytes = {};
  for (const iface of ifaces) {
    const rx = parseInt(iface.rx_byte) || 0;
    const tx = parseInt(iface.tx_byte) || 0;
    totalRx += rx;
    totalTx += tx;
    ifaceBytes[iface.name] = { rx, tx };
  }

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
      lastTime: now,
    });
    return { rx: new Array(180).fill(0), tx: new Array(180).fill(0), perIface: {} };
  }

  const hist = trafficHistory.get(sessionId);
  const elapsed = Math.max(1, (now - hist.lastTime) / 1000);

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

// Turn low-level connection errors into advice a non-technical user can act on.
function friendlyConnectError(err, { host, port, useApi, apiSsl, legacyAlgorithms }) {
  const m = String(err && err.message || err);
  const via = apiSsl ? `API-SSL (port ${port})` : useApi ? `the RouterOS API (port ${port})` : `SSH (port ${port})`;
  if (!useApi && !legacyAlgorithms && /no matching|handshake failed|unsupported .*algorithm/i.test(m)) {
    return `${host} only offers old SSH encryption. Turn on "Old RouterOS (6.x) compatibility" below, or better, update RouterOS (and set /ip ssh strong-crypto=yes).`;
  }
  if (apiSsl && /no certificate|SSL|TLS|alert|wrong version/i.test(m)) {
    return `API-SSL on ${host} did not complete a secure connection. The router needs a certificate assigned to the api-ssl service (IP → Services → api-ssl). Use SSH if unsure.`;
  }
  if (/authentication|auth fail|cannot log in|invalid user name or password|login failure/i.test(m)) return 'Wrong username or password.';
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
    const finish = () => { try { sock.close(); } catch {} resolve([...found.values()]); };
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
      const ip = dev.address || dev.ip;
      found.set(dev.mac || ip, { ...dev, ip });
    });
    sock.bind(5678, () => {
      try {
        sock.setBroadcast(true);
        sock.send(Buffer.alloc(4), 5678, '255.255.255.255');
      } catch {}
      setTimeout(finish, timeoutMs);
    });
  });
}

const discoverLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Please wait a moment before searching again.' } });

// Loopback = the browser runs on the same computer as XploBox.
function isLoopbackReq(req) {
  const a = String(req.socket && req.socket.remoteAddress || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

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

app.post('/api/login', loginLimiter, async (req, res) => {
  try {
    const { host, port = 22, username, connectionType = 'ssh', apiPort = 8728 } = req.body || {};
    let { password } = req.body || {};

    // An empty password is allowed: older MikroTik devices ship with "admin" and no password.
    if (typeof host !== 'string' || !host || typeof username !== 'string' || !username || (typeof password !== 'string' && password !== undefined)) {
      return res.status(400).json({ error: 'Missing credentials: host and username are required' });
    }
    password = password || '';

    if (host.length > 255 || username.length > 255 || password.length > 255) {
      return res.status(400).json({ error: 'Invalid input length' });
    }

    if (!isValidRouterHost(host)) {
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

    if (!['ssh', 'api', 'api-ssl'].includes(connectionType)) return res.status(400).json({ error: 'connectionType must be ssh, api or api-ssl' });
    const { acceptFingerprint, replacePin, legacyAlgorithms } = req.body || {};
    if (acceptFingerprint !== undefined && (typeof acceptFingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/:=]{20,200}$/.test(acceptFingerprint))) {
      return res.status(400).json({ error: 'Invalid fingerprint' });
    }
    const useApi = connectionType === 'api' || connectionType === 'api-ssl';
    const apiSsl = connectionType === 'api-ssl';
    const trust = { acceptFingerprint, replacePin: replacePin === true };
    const config = useApi
      ? { host, apiPort: parsedApiPort, apiSsl, username, password, ...trust }
      : { host, port: parsedPort, username, password, legacyAlgorithms: legacyAlgorithms === true, ...trust };
    const pinKind = useApi ? 'api-ssl' : 'ssh';
    const pinPort = useApi ? parsedApiPort : parsedPort;

    // Open the connection once and KEEP IT — don't open+close+open a second one
    const conn = useApi ? new RouterAPIConnection(config) : new RouterConnection(config);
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
      noteTargetFailure(targetKey);
      return res.status(401).json({ error: friendlyConnectError(err, { host, port: pinPort, useApi, apiSsl, legacyAlgorithms: config.legacyAlgorithms }) });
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
    const connPort = useApi ? parseInt(apiPort) : parseInt(port);
    sessions.set(sessionId, {
      sessionId, host, port: connPort, username, connectionType, emptyPassword: password === '',
      createdAt: Date.now(), lastActivity: Date.now(),
    });
    connections.set(sessionId, conn);

    // Periodic cleanup — check every 30 minutes, remove if inactive for 2 hours
    const cleanupInterval = setInterval(() => {
      const sess = sessions.get(sessionId);
      if (!sess || Date.now() - sess.lastActivity > 7200000) {
        clearInterval(cleanupInterval);
        const c = connections.get(sessionId);
        if (c) c.close();
        sessions.delete(sessionId);
        connections.delete(sessionId);
        trafficHistory.delete(sessionId);
        statsHistory.delete(sessionId);
        configSnapshots.delete(sessionId);
      }
    }, 30 * 60 * 1000);
    cleanupInterval.unref();

    const warnings = [];
    if (connectionType === 'api') warnings.push('The RouterOS API on port 8728 is not encrypted: the password and all settings cross the network in plain text. Prefer SSH or API-SSL (8729).');
    if (config.legacyAlgorithms) warnings.push('Old RouterOS compatibility is on: weak SSH algorithms are allowed for this connection. Update RouterOS and turn it off when you can.');
    res.json({ sessionId, message: 'Connected successfully', router: `${host}:${connPort}`, connectionType, hostFingerprint: conn.hostFingerprint || null, pinned, warnings });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/logout', (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId || !sessions.has(sessionId)) return res.status(401).json({ error: 'No session' });

    const conn = connections.get(sessionId);
    if (conn) conn.close();

    sessions.delete(sessionId);
    connections.delete(sessionId);
    trafficHistory.delete(sessionId);
    statsHistory.delete(sessionId);
    configSnapshots.delete(sessionId);

    res.json({ message: 'Logged out' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== PROTECTED API ENDPOINTS ==========

app.use('/api/', apiLimiter);

// Touch session activity on every authenticated request
app.use('/api/', (req, res, next) => {
  const sessionId = req.headers['x-session-id'];
  if (sessionId) {
    const sess = sessions.get(sessionId);
    if (sess) sess.lastActivity = Date.now();
  }
  next();
});

app.get('/api/system-stats', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchSystemStats(getConnection(sessionId), sessionId));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/interfaces', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchInterfaces(getConnection(sessionId)));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/wan-status', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const data = await fetchWanStatus(getConnection(sessionId));
    res.json(data.length > 0 ? data : [{ name: 'ether2', status: 'unknown', util: 0, ip: 'not-configured' }]);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/firewall', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchFirewall(getConnection(sessionId)));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/bandwidth', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchBandwidth(getConnection(sessionId)));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/dhcp-clients', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const data = await fetchDhcpClients(getConnection(sessionId));
    res.json(data);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/wireless', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const data = await fetchWireless(getConnection(sessionId));
    res.json(data);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/vpn', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchVpn(getConnection(sessionId)));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/logs', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    res.json(await fetchLogs(getConnection(sessionId)));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/scripts', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    // 'print detail' includes the source field; plain 'print' does not
    const output = await conn.execute('/system script print detail');
    const scripts = parseRouterOSOutput(output);

    const data = scripts.map(s => ({
      name: s.name || 'unknown',
      lastRun: s.last_started || 'never',
      runCount: parseInt(s.run_count) || 0,
      policy: s.policy || '',
      source: s.source || '',
      comment: s.comment || '',
    }));

    res.json(data.length > 0 ? data : []);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/backups', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const output = await conn.execute('/file print');
    const files = parseRouterOSOutput(output);

    const backupFiles = files.filter(f =>
      f.name && (f.name.endsWith('.backup') || f.name.endsWith('.bin'))
    );

    const data = backupFiles.slice(0, 10).map(file => {
      let sizeStr = '0 MB';
      const sizeBytes = parseInt(file.size);
      if (!isNaN(sizeBytes)) {
        sizeStr = (sizeBytes / (1024 * 1024)).toFixed(1) + ' MB';
      }

      let trigger = 'Manual';
      if (file.name && (file.name.includes('scheduled') || file.name.includes('auto') || file.name.includes('daily'))) {
        trigger = 'Scheduled';
      }

      return {
        filename: file.name || 'unknown.backup',
        size: sizeStr,
        timestamp: file.creation_time || file.modification_time || new Date().toLocaleString(),
        trigger,
      };
    });

    res.json(data);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== IP ADDRESSES ==========

app.get('/api/ip-addresses', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const output = await conn.execute('/ip address print');
    const addresses = parseRouterOSOutput(output);

    const data = addresses.map(addr => ({
      id: addr.numbers || '',
      address: addr.address || '',
      interface: addr.interface || '',
      disabled: addr.disabled === 'true',
      comment: addr.comment || '',
    }));

    res.json(data);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ip-addresses/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { address, interface: iface, comment } = req.body;
    if (!address || !iface) return res.status(400).json({ error: 'Address and interface required' });
    if (!/^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(address)) return res.status(400).json({ error: 'Invalid IP address format' });

    const conn = getConnection(sessionId);
    await conn.execute(`/ip address add address=${address} interface=${iface}${comment ? ` comment="${comment}"` : ''}`);

    res.json({ success: true, message: 'IP address added' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ip-addresses/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'ID required' });

    await getConnection(sessionId).execute(`/ip address remove numbers=${id}`);
    res.json({ success: true, message: 'IP address removed' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== ROUTES ==========

app.get('/api/routes', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const output = await conn.execute('/ip route print');
    const routes = parseRouterOSOutput(output);

    const data = routes.map(route => ({
      id: route.numbers || '',
      destination: route.dst_address || '',
      gateway: route.gateway || '',
      distance: route.distance || '0',
      disabled: route.disabled === 'true',
      comment: route.comment || '',
    }));

    res.json(data);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/routes/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { destination, gateway, distance, comment } = req.body;
    if (!destination || !gateway) return res.status(400).json({ error: 'Destination and gateway required' });
    if (!/^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(destination)) return res.status(400).json({ error: 'Invalid destination format' });

    let cmd = `/ip route add dst-address=${destination} gateway=${gateway}`;
    if (distance) cmd += ` distance=${distance}`;
    if (comment) cmd += ` comment="${comment}"`;

    await getConnection(sessionId).execute(cmd);
    res.json({ success: true, message: 'Route added' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/routes/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'Route ID required' });

    await getConnection(sessionId).execute(`/ip route remove numbers=${id}`);
    res.json({ success: true, message: 'Route removed' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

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
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/dns/update', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { servers, allowRemoteRequests, flush } = req.body;
    const conn = getConnection(sessionId);

    if (flush) {
      await conn.execute('/ip dns cache flush');
      return res.json({ success: true, message: 'DNS cache flushed' });
    }

    if (!Array.isArray(servers) || servers.length === 0) {
      return res.status(400).json({ error: 'At least one DNS server required' });
    }

    const cmd = `/ip dns set servers=${servers.join(',')} allow-remote-requests=${allowRemoteRequests ? 'yes' : 'no'}`;
    await conn.execute(cmd);
    res.json({ success: true, message: 'DNS settings updated' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== NAT ==========

app.get('/api/nat', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const output = await conn.execute('/ip firewall nat print');
    const rules = parseRouterOSOutput(output);

    const data = rules.map(r => ({
      id: r.numbers || '',
      chain: r.chain || '',
      action: r.action || '',
      protocol: r.protocol || '',
      srcAddress: r.src_address || '',
      dstAddress: r.dst_address || '',
      dstPort: r.dst_port || '',
      toAddresses: r.to_addresses || '',
      toPort: r.to_ports || '',
      inInterface: r.in_interface || '',
      disabled: r.disabled === 'true',
      comment: r.comment || '',
    }));

    res.json(data.length > 0 ? data : []);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/nat/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { chain, action, protocol, srcAddress, dstAddress, dstPort, toAddresses, toPort, inInterface, comment } = req.body;
    if (!chain || !action) return res.status(400).json({ error: 'Chain and action required' });

    let cmd = `/ip firewall nat add chain=${chain} action=${action}`;
    if (protocol)    cmd += ` protocol=${protocol}`;
    if (srcAddress)  cmd += ` src-address=${srcAddress}`;
    if (dstAddress)  cmd += ` dst-address=${dstAddress}`;
    if (dstPort)     cmd += ` dst-port=${dstPort}`;
    if (toAddresses) cmd += ` to-addresses=${toAddresses}`;
    if (toPort)      cmd += ` to-ports=${toPort}`;
    if (inInterface) cmd += ` in-interface="${inInterface}"`;
    if (comment)     cmd += ` comment="${rosEscape(comment)}"`;

    await getConnection(sessionId).execute(cmd);
    res.json({ success: true, message: 'NAT rule added' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/nat/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'Rule ID required' });

    await getConnection(sessionId).execute(`/ip firewall nat remove numbers=${id}`);
    res.json({ success: true, message: 'NAT rule removed' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== DNS STATIC ENTRIES ==========

app.get('/api/dns/static', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const out = await conn.execute('/ip dns static print');
    const rows = parseRouterOSOutput(out);
    res.json(rows.map(r => ({
      id: r.numbers || '',
      name: r.name || '',
      address: r.address || r.data || '',
      ttl: r.ttl || '',
      type: r.type || 'A',
      disabled: r.disabled === 'true',
      matchSubdomain: r.match_subdomain === 'yes',
      comment: r.comment || '',
    })));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/dns/static/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, address, type = 'A', ttl, comment, matchSubdomain } = req.body;
    if (!name || !address) return res.status(400).json({ error: 'Name and address required' });
    if (!/^(\*\.)?[a-zA-Z0-9]([a-zA-Z0-9._-]{0,251}[a-zA-Z0-9])?$/.test(name) && name !== '*') {
      return res.status(400).json({ error: 'Invalid domain name' });
    }

    const conn = getConnection(sessionId);
    let cmd = `/ip dns static add name="${name}" address=${address} type=${type}`;
    if (matchSubdomain) cmd += ' match-subdomain=yes';
    if (ttl) cmd += ` ttl=${ttl}`;
    if (comment) cmd += ` comment="${comment}"`;

    const out = await conn.execute(cmd);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `DNS entry for ${name} added` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/dns/static/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'ID required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/ip dns static remove numbers=${id}`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: 'DNS entry removed' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== MASQUERADE ==========

app.get('/api/masquerade', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const output = await conn.execute('/ip firewall nat print');
    const rules = parseRouterOSOutput(output);

    const masq = rules.find(r => r.action === 'masquerade');
    if (masq) {
      res.json({
        enabled: masq.disabled !== 'true',
        srcAddress: masq.src_address || '',
        outInterface: masq.out_interface || '',
        protocols: masq.protocol ? [masq.protocol] : [],
        comment: masq.comment || '',
      });
    } else {
      res.json({ enabled: false, srcAddress: '', outInterface: '', protocols: [], comment: '' });
    }
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/masquerade/toggle', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { enabled } = req.body;
    const cmd = `/ip firewall nat set [find action=masquerade] disabled=${enabled ? 'no' : 'yes'}`;
    await getConnection(sessionId).execute(cmd);
    res.json({ success: true, message: `Masquerade ${enabled ? 'enabled' : 'disabled'}` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== HOTSPOT ==========

app.get('/api/hotspot', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);

    const output = await conn.execute('/ip hotspot print');
    const hotspots = parseRouterOSOutput(output);

    let activeUsers = 0;
    try {
      const activeOut = await conn.execute('/ip hotspot active print count-only');
      activeUsers = parseInt(activeOut.trim()) || 0;
    } catch (e) { /* optional */ }

    let profiles = [];
    try {
      const profOut = await conn.execute('/ip hotspot user profile print');
      profiles = parseRouterOSOutput(profOut).map(p => p.name || 'default');
    } catch (e) { /* optional */ }

    res.json({
      enabled: hotspots.length > 0 && hotspots[0].disabled !== 'true',
      activeUsers,
      profiles,
    });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/hotspot/users', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const output = await conn.execute('/ip hotspot user print');
    const users = parseRouterOSOutput(output);

    // Fetch active sessions to enrich with live IP and uptime
    let activeSessions = [];
    try {
      activeSessions = parseRouterOSOutput(await conn.execute('/ip hotspot active print'));
    } catch (e) { /* optional */ }

    const hsData = users.map(u => {
      const active = activeSessions.find(a => a.user === u.name);
      return {
        id:       u.numbers || '',
        name:     u.name || '',
        type:     'hotspot',
        profile:  u.profile || 'default',
        disabled: u.disabled === 'true',
        comment:  u.comment || '',
        address:  active?.address || '',
        uptime:   active?.uptime  || '',
        bytesIn:  parseInt((active?.bytes_in || '').replace(/[\s,]/g, '')) || 0,
      };
    });

    // Also merge PPPoE secrets so the PPPoE tab has data
    let pppoeData = [];
    try {
      const pppoeRows = parseRouterOSOutput(await conn.execute('/ppp secret print'));
      let pppoeActive = [];
      try {
        pppoeActive = parseRouterOSOutput(await conn.execute('/ppp active print'));
      } catch (e) { /* optional */ }

      pppoeData = pppoeRows.map(p => {
        const active = pppoeActive.find(a => a.name === p.name);
        return {
          id:       p.name || '',
          name:     p.name || '',
          type:     'pppoe',
          profile:  p.profile || 'default',
          disabled: p.disabled === 'true',
          comment:  p.comment || '',
          address:  active?.address || '',
          uptime:   active?.uptime  || '',
          bytesIn:  0,
        };
      });
    } catch (e) { /* PPPoE not configured */ }

    res.json([...hsData, ...pppoeData]);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/hotspot/user/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { username, password, profile, comment } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
    const safeProfile = rosToken(profile) || 'default';

    let cmd = `/ip hotspot user add name="${rosEscape(username)}" password="${rosEscape(password)}" profile=${safeProfile}`;
    if (comment) cmd += ` comment="${rosEscape(comment)}"`;


    await getConnection(sessionId).execute(cmd);
    res.json({ success: true, message: 'Hotspot user added' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/hotspot/user/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { id, type } = req.body;
    if (!id) return res.status(400).json({ error: 'id required' });
    const conn = getConnection(sessionId);
    if (type === 'pppoe') {
      // PPPoE users are /ppp secret entries — escape name to prevent bracket injection
      await conn.execute(`/ppp secret remove [find name="${rosEscape(id)}"]`);
    } else {
      // hotspot user IDs are numeric item numbers from RouterOS print output
      const numId = parseInt(id, 10);
      if (!Number.isInteger(numId) || numId < 0) return res.status(400).json({ error: 'Invalid user ID' });
      await conn.execute(`/ip hotspot user remove numbers=${numId}`);
    }
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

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
    const existing = parseRouterOSOutput(await conn.execute('/system script print'));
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
        execution.output = await conn.execute(`/system script run "${scriptName}"`);
        if (!execution.output) execution.output = '(script completed — no output)';
        execution.status = 'done';
        execution.exitCode = 0;
      } catch (err) {
        execution.output = `Error: ${err.message}`;
        execution.status = 'error';
        execution.exitCode = 1;
      }
    })();

    res.json({ executionId, status: 'queued' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/scripts/:executionId/output', (req, res) => {
  try {
    const execution = scriptExecutions.get(req.params.executionId);
    if (!execution) return res.status(404).json({ error: 'Execution not found' });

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
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/top-talkers', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);

    // Use connection counts per source IP as activity proxy, enriched with DHCP hostnames
    const [leasesOut, connOut] = await Promise.allSettled([
      conn.execute('/ip dhcp-server lease print'),
      conn.execute('/ip firewall connection print'),
    ]);
    const leases = leasesOut.status === 'fulfilled' ? parseRouterOSOutput(leasesOut.value) : [];
    const conns = connOut.status === 'fulfilled' ? parseRouterOSOutput(connOut.value) : [];

    // Build hostname map from DHCP
    const hostMap = {};
    for (const l of leases) { if (l.address) hostMap[l.address] = l.host_name || l.address; }

    // Count connections per source IP
    const connCount = {};
    for (const c of conns) {
      const ip = (c.src_address || '').split(':')[0];
      if (ip) connCount[ip] = (connCount[ip] || 0) + 1;
    }

    // Build result: active DHCP clients ranked by connection count
    const data = leases.slice(0, 10)
      .map(l => ({
        ip: l.address || '',
        mac: l.mac_address || '',
        hostname: l.host_name || l.address || '',
        connections: connCount[l.address] || 0,
        rx: 0, tx: 0,
      }))
      .sort((a, b) => b.connections - a.connections)
      .slice(0, 5);

    res.json(data.length > 0 ? data : [{ ip: '0.0.0.0', mac: '', hostname: '', connections: 0, rx: 0, tx: 0 }]);
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

const APP_VERSION = (() => { try { return require('./package.json').version; } catch { return '0.0.0'; } })();

// Public liveness check: deliberately no version number (don't help anyone fingerprint it).
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/api/app-info', (req, res) => {
  const sid = req.headers['x-session-id'];
  if (!sid || !sessions.has(sid)) return res.status(401).json({ error: 'Invalid session' });
  res.json({ app: 'XploBox', version: APP_VERSION });
});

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
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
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
    let backup = await conn.execute('/system backup save name=xplobox-before-update dont-encrypt=yes');
    if (rosError(backup)) backup = await conn.execute('/system backup save name=xplobox-before-update');
    try { await takeConfigSnapshot(conn, sessionId, `before RouterOS ${info.latest}`); } catch {}

    // Install reboots the router, so don't wait for the command to return.
    conn.execute('/system package update install').catch(() => {});
    res.json({ success: true, message: `Installing RouterOS ${info.latest}. The MikroTik will reboot; reconnect in about 3 minutes.`, backupName: rosError(backup) ? null : 'xplobox-before-update.backup' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== INTERFACE TOGGLE ==========

app.post('/api/interfaces/toggle', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { name, disable } = req.body;
    if (!name || typeof name !== 'string') return res.status(400).json({ error: 'Interface name required' });

    const action = disable ? 'disable' : 'enable';
    await getConnection(sessionId).execute(`/interface ${action} "${name}"`);
    res.json({ success: true, message: `Interface "${name}" ${action}d` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== INTERFACES — RENAME & MAC RESET ==========

app.post('/api/interfaces/rename', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, newName } = req.body;
    if (!name || !newName) return res.status(400).json({ error: 'name and newName required' });
    if (!/^[a-zA-Z0-9._-]{1,30}$/.test(newName)) return res.status(400).json({ error: 'Invalid interface name' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/interface set [find name="${rosEscape(name)}"] name="${rosEscape(newName)}"`);
    if (/failure|error|bad command/i.test(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `Renamed ${name} → ${newName}` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/interfaces/reset-mac', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Interface name required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/interface ethernet reset-mac-address [find name="${name}"]`);
    if (/failure|error|bad command/i.test(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `MAC address reset for ${name}` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== SCRIPTS — ADD/REMOVE ==========

app.post('/api/scripts/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, source, policy } = req.body;
    if (!name || !source) return res.status(400).json({ error: 'name and source required' });
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(name)) return res.status(400).json({ error: 'Invalid script name' });
    const conn = getConnection(sessionId);
    const pol = policy || 'read,write,policy,test';
    // Upsert: try add, fall back to set if name already exists
    const addOut = await conn.execute(`/system script add name="${name}" policy="${pol}" source="${source.replace(/"/g, '\\"')}"`);
    if (rosError(addOut)) {
      const setOut = await conn.execute(`/system script set [find name="${name}"] policy="${pol}" source="${source.replace(/"/g, '\\"')}"`);
      if (rosError(setOut)) return res.status(500).json({ error: setOut.trim().split('\n')[0] || 'Failed to save script' });
    }
    res.json({ success: true, message: `Script "${name}" saved` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/scripts/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Script name required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/system script remove [find name="${name}"]`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `Script "${name}" removed` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== USERS — /user management (RouterOS top-level, NOT /ip user) ==========

app.get('/api/users', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const out = await conn.execute('/user print');
    const users = parseRouterOSOutput(out);
    res.json(users.map(u => ({
      id: u.numbers || '',
      name: u.name || '',
      group: u.group || 'read',
      address: u.address || '',
      disabled: u.disabled === 'true',
      comment: u.comment || '',
      lastLogin: u.last_logged_in || '',
    })));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, password, group = 'read', comment } = req.body;
    if (!name || !password) return res.status(400).json({ error: 'name and password required' });
    if (!/^[a-zA-Z0-9._-]{1,32}$/.test(name)) return res.status(400).json({ error: 'Invalid username' });
    const conn = getConnection(sessionId);
    const safeComment = (comment || '').replace(/["\\]/g, '');
    let cmd = `/user add name="${name}" password="${password}" group="${group}"`;
    if (safeComment) cmd += ` comment="${safeComment}"`;
    const out = await conn.execute(cmd);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] || 'Failed to add user' });
    res.json({ success: true, message: `User "${name}" added` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Username required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/user remove [find name="${name}"]`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `User "${name}" removed` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/set-password', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, password } = req.body;
    if (!name || !password) return res.status(400).json({ error: 'name and password required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/user set [find name="${rosEscape(name)}"] password="${rosEscape(password)}"`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `Password updated for ${name}` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== FIREWALL — SERVICE BLOCK/UNBLOCK ==========

// RouterOS sends errors as stdout text (conn.execute always resolves).
// This detects RouterOS application errors in command output.
function rosError(output) {
  return /^\s*(failure|bad command|no such item|syntax error|input does not match|invalid value|expected |ambiguous value|not enough permissions|value of .* out of range|missing value|unknown parameter|already have|couldn't|could not|cannot )/im.test(String(output || ''));
}

// A RouterOS command that the router refused. The message is the router's own first error
// line, never the command (which can contain passwords or secrets).
class RouterError extends Error {
  constructor(message, step) { super(message); this.name = 'RouterError'; this.step = step; }
}
function rosErrorLine(output) {
  const line = String(output || '').split('\n').map(l => l.trim()).find(l => rosError(l));
  return (line || 'the router refused the command').replace(/^failure:\s*/i, '').slice(0, 200);
}
// Run a command; throw RouterError if RouterOS reports an error. `step` is a human label.
async function rosRun(conn, cmd, step) {
  const out = await conn.execute(cmd);
  if (rosError(out)) throw new RouterError(`${step ? step + ': ' : ''}${rosErrorLine(out)}`, step);
  return out;
}
// Honest error response for handlers: 401 for a dead session, 400 for bad input,
// 500 for router failures. Never echoes the command.
function sendError(res, err) {
  const msg = String(err && err.message || err);
  if (/Invalid or expired session/.test(msg)) return res.status(401).json({ error: msg });
  if (err && err.status === 400) return res.status(400).json({ error: msg });
  return res.status(500).json({ error: msg });
}
function badInput(message) { const e = new Error(message); e.status = 400; return e; }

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
  const comment = 'xplobox-svc-torrents';

  // 1. Layer-7 protocol pattern
  const l7AddOut = await conn.execute(`/ip firewall layer7-protocol add name="xplobox-layer7-torrent" comment="${comment}" regexp="${L7_TORRENT_REGEXP}"`);
  if (rosError(l7AddOut)) {
    await conn.execute(`/ip firewall layer7-protocol set [find name="xplobox-layer7-torrent"] regexp="${L7_TORRENT_REGEXP}" comment="${comment}"`);
  }

  // 2. Mark L7-detected torrent sources into address list (skip if duplicate)
  const f1Out = await conn.execute(`/ip firewall filter add action=add-src-to-address-list address-list=xplobox-torrent-conn address-list-timeout=2m chain=forward layer7-protocol=xplobox-layer7-torrent comment="${comment}"`);
  if (rosError(f1Out)) { /* already exists, skip */ }

  // 3. Mark P2P-detected sources into address list
  const f2Out = await conn.execute(`/ip firewall filter add action=add-src-to-address-list address-list=xplobox-torrent-conn address-list-timeout=2m chain=forward p2p=all-p2p comment="${comment}"`);
  if (rosError(f2Out)) { /* already exists, skip */ }

  // 4. Drop TCP to non-standard ports for marked sources
  const f3Out = await conn.execute(`/ip firewall filter add action=drop chain=forward dst-port=!0-1024,8291,5900,5800,3389 protocol=tcp src-address-list=xplobox-torrent-conn comment="${comment}"`);
  if (rosError(f3Out)) { /* already exists, skip */ }

  // 5. Drop UDP to non-standard ports for marked sources
  const f4Out = await conn.execute(`/ip firewall filter add action=drop chain=forward dst-port=!0-1024,8291,5900,5800,3389 protocol=udp src-address-list=xplobox-torrent-conn comment="${comment}"`);
  if (rosError(f4Out)) { /* already exists, skip */ }

  // 6. Also DNS-block known torrent site domains
  for (const domain of (BLOCK_SERVICE_DOMAINS.torrents || [])) {
    const dnsOut = await conn.execute(`/ip dns static add name="${domain}" address=0.0.0.0 comment="${comment}"`);
    if (rosError(dnsOut)) {
      await conn.execute(`/ip dns static set [find name="${domain}"] address=0.0.0.0 comment="${comment}"`);
    }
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
    const place = filters.length ? ' place-before=0' : '';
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

// Returns which service IDs are currently blocked
app.get('/api/firewall/service-status', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);

    // Collect what's blocked via each method
    const methods = {}; // svcId → 'dns'|'mangle'|'layer7'

    // --- DNS check: domain-name matching (tabular print omits comment column) ---
    const dnsOut = await conn.execute('/ip dns static print');
    const dnsEntries = parseRouterOSOutput(dnsOut);
    const blockedDomains = new Set();
    for (const e of dnsEntries) {
      const addr = (e.address || e.data || '').trim();
      if (addr === '0.0.0.0') blockedDomains.add((e.name || '').toLowerCase());
    }

    // --- Mangle/address-list check ---
    const alOut = await conn.execute('/ip firewall address-list print');

    // --- Layer-7 check ---
    const l7Out = await conn.execute('/ip firewall layer7-protocol print');

    const blocked = [];
    for (const [svcId, domains] of Object.entries(BLOCK_SERVICE_DOMAINS)) {
      const comment = `xplobox-svc-${svcId}`;

      // Check DNS
      if (domains.some(d => blockedDomains.has(d.toLowerCase()))) {
        blocked.push(svcId); methods[svcId] = 'dns'; continue;
      }
      // Check address-list (mangle method)
      if (alOut.includes(comment)) {
        blocked.push(svcId); methods[svcId] = 'mangle'; continue;
      }
      // Check Layer-7
      if (l7Out.includes(comment)) {
        blocked.push(svcId); methods[svcId] = 'layer7'; continue;
      }
    }

    res.json({ blocked, methods });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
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
    if (applyTo !== 'all') return res.status(400).json({ error: 'Blocks apply to every device. For one device or a schedule, use Devices → Pause.' });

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

      // 2. DNS static entries → 0.0.0.0 (match-subdomain=yes on RouterOS 7.6+, plain on older)
      const dnsErrors = [];
      for (const domain of domains) {
        const o1 = await conn.execute(`/ip dns static add name="${domain}" match-subdomain=yes address=0.0.0.0 type=A comment="${comment}"`);
        if (!rosError(o1)) continue;
        const o2 = await conn.execute(`/ip dns static add name="${domain}" address=0.0.0.0 type=A comment="${comment}"`);
        if (!rosError(o2)) continue;
        const o3 = await conn.execute(`/ip dns static set [find name="${domain}"] address=0.0.0.0 type=A comment="${comment}"`);
        if (rosError(o3)) dnsErrors.push(`${domain}: ${rosErrorLine(o3)}`);
      }
      if (dnsErrors.length) throw new RouterError(`DNS block entries failed — ${dnsErrors.slice(0, 3).join('; ')}`);
      report.steps.push({ ok: true, name: `DNS: ${domains.length} domains answer 0.0.0.0` });

      // 3. Drop anything still sent to the DNS sink address.
      await rosRun(conn, `/ip firewall filter add chain=forward dst-address=0.0.0.0 action=drop comment="${comment}"`, 'Forward drop rule');
      report.steps.push({ ok: true, name: 'Forward drop rule added (visible in the Firewall screen)' });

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

    const check = (out) => { if (rosError(out)) throw new Error(`Router refused: ${out.trim().split('\n')[0]}`); };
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
      let out = await conn.execute(`/ip dns static add name="${d}" match-subdomain=yes address=0.0.0.0 type=A comment="xplobox-block-${d}"`);
      if (rosError(out)) out = await conn.execute(`/ip dns static add name="${d}" address=0.0.0.0 comment="xplobox-block-${d}"`);
      check(out);
      try { await conn.execute('/ip dns cache flush'); } catch {}
    }

    res.json({ success: true, message: `Domain "${d}" blocked via ${method || 'DNS'}` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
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
      const sink = e.address === '0.0.0.0' || e.address === '::' || (e.type || '').toUpperCase() === 'NXDOMAIN';
      if (hit && sink) { methods.push('dns'); details.push(`DNS entry "${e.name || e.regexp}" → ${e.address || e.type}`); break; }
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
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== BANDWIDTH — QUEUE MANAGEMENT ==========

app.post('/api/bandwidth/queue/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { name, target, down, up, priority, burst } = req.body;
    if (!name || !target) return res.status(400).json({ error: 'Name and target required' });
    if (!/^[a-zA-Z0-9._\-/ ]{1,64}$/.test(name)) return res.status(400).json({ error: 'Invalid queue name' });

    const prioMap = { high: 3, normal: 5, low: 7 };
    const prioNum = prioMap[priority] || 5;
    const maxLimit = `${down || '10M'}/${up || '10M'}`;

    let cmd = `/queue simple add name="${name}" target=${target} max-limit=${maxLimit} priority=${prioNum}`;
    if (burst) cmd += ' burst-time=8/8 burst-threshold=6M/6M burst-limit=20M/20M';

    await getConnection(sessionId).execute(cmd);
    res.json({ success: true, message: `Queue "${name}" created` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bandwidth/queue/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Queue name required' });

    await getConnection(sessionId).execute(`/queue simple remove [find name="${name}"]`);
    res.json({ success: true, message: `Queue "${name}" removed` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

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
    fix: routerAddr && peer && routerAddr.split('/')[0] !== peer.ipStr ? `/ip address add address=${routerAddr} interface=${iface.name} comment="xplobox-wg"` : null });
  const port = String(iface.listenPort);
  const open = filters.some(f => f.chain === 'input' && f.action === 'accept' && !f.disabled && f.protocol === 'udp' && String(f.dst_port || '').split(',').includes(port));
  checks.push({ id: 'firewall', ok: open, label: open ? `UDP ${port} is open on the router` : `UDP ${port} is not open: phones can't reach WireGuard from the internet`,
    fix: `/ip firewall filter add chain=input protocol=udp dst-port=${port} action=accept comment="xplobox-wg-${iface.name}"` });
  const inLan = members.some(m => m.list === 'LAN' && m.interface === iface.name);
  checks.push({ id: 'lan', ok: inLan, label: inLan ? `${iface.name} is in the LAN list (can use the router and the internet)` : `${iface.name} is not in the LAN list: the default firewall drops tunnel traffic`,
    fix: `/interface list member add list=LAN interface=${iface.name} comment="xplobox-wg"` });
  const masq = nat.some(r => r.chain === 'srcnat' && r.action === 'masquerade' && !r.disabled);
  checks.push({ id: 'nat', ok: masq, label: masq ? 'Internet sharing (masquerade) is on' : 'No masquerade rule: tunnel clients get no internet', fix: null });
  return checks;
}

// Public address to put in the client's Endpoint line (first WAN with an address).
async function wireguardEndpointHint(conn) {
  try {
    const wans = await fetchWanStatus(conn);
    const w = wans.find(x => x.ip && x.ip !== '—');
    if (!w) return null;
    const ip = w.ip.split('/')[0];
    if (!ipv4Re.test(ip)) return null;
    // Private or carrier-grade NAT (100.64/10): the router isn't reachable from the internet directly.
    const n = ipToInt(ip);
    return { ip, private: isPrivateIp(n) || (n >>> 22) === ((100 << 2) | 1) };
  } catch { return null; }
}

app.post('/api/vpn/peer/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, allowedIps, interfaceName, publicKey, setupNetwork = false } = req.body;

    if (typeof name !== 'string' || !name.trim() || name.length > 64) return res.status(400).json({ error: 'Peer name required (up to 64 characters)' });
    if (typeof publicKey !== 'string' || !WG_KEY_RE.test(publicKey)) return res.status(400).json({ error: "The peer's public key is required. Press Generate keys, or paste the public key from the WireGuard app." });
    const peer = parseCidr(allowedIps);
    if (!peer) return res.status(400).json({ error: 'Tunnel address must look like 10.0.0.2/32' });
    if (peer.prefix !== 32) return res.status(400).json({ error: 'A phone/laptop peer needs a single address: use /32 (e.g. 10.0.0.2/32)' });

    const conn = getConnection(sessionId);
    const ifaces = await rosPrint(conn, '/interface wireguard');
    if (!ifaces.length) return res.status(404).json({ error: 'No WireGuard interface yet. Create one first.' });
    const ifRow = interfaceName ? ifaces.find(i => i.name === interfaceName) : ifaces[0];
    if (!ifRow) return res.status(400).json({ error: `No WireGuard interface named "${interfaceName}"` });
    if (!rosToken(ifRow.name)) return res.status(400).json({ error: 'Unsupported interface name' });
    const iface = { name: ifRow.name, listenPort: parseInt(ifRow.listen_port, 10) || 51820, publicKey: ifRow.public_key || '' };
    if (publicKey === iface.publicKey) return res.status(400).json({ error: "That is the router's own key, not the peer's" });

    const existing = await rosPrintSafe(conn, '/interface wireguard peers');
    if (existing.some(p => p.public_key === publicKey)) return res.status(409).json({ error: 'A peer with this public key already exists' });
    if (existing.some(p => p.interface === iface.name && String(p.allowed_address || '').split(',').includes(peer.netCidr))) {
      return res.status(409).json({ error: `${peer.netCidr} is already used by another peer` });
    }

    await rosRun(conn, `/interface wireguard peers add interface=${iface.name} public-key="${publicKey}" allowed-address=${peer.netCidr} comment="${rosEscape(name.trim())}"`, 'Add peer');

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
          if (dropIdx >= 0) cmd += ` place-before=${filters[dropIdx].numbers}`;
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
    await rosRun(conn, `/interface wireguard add name="${safeName}" listen-port=${port} mtu=${m}`, 'Create interface');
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
    const safeProfile = rosToken(profile) || 'pptp-profile';
    await rosRun(conn, `/ppp secret add name="${rosEscape(name)}" password="${rosEscape(password)}" service=pptp profile=${safeProfile}`, 'Add user');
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
    const safeProfile = rosToken(profile) || 'l2tp-profile';
    await rosRun(conn, `/ppp secret add name="${rosEscape(name)}" password="${rosEscape(password)}" service=l2tp profile=${safeProfile}`, 'Add user');
    res.json({ success: true, message: `L2TP user "${name}" added` });
  } catch (err) { sendError(res, err); }
});

app.get('/api/vpn/ppp-secrets', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const rows = parseRouterOSOutput(await conn.execute('/ppp secret print'));
    res.json(rows.map(r => ({ name: r.name, service: r.service, profile: r.profile, comment: r.comment })));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/vpn/ppp-secret/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'name required' });
    const conn = getConnection(sessionId);
    await conn.execute(`/ppp secret remove [find name="${rosEscape(name)}"]`);
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== BACKUP — CREATE ==========

app.post('/api/backup/create', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const conn = getConnection(sessionId);
    const date = new Date().toISOString().replace(/[T:]/g, '-').substring(0, 16);
    const name = `xplobox-${date}`;

    // Save binary backup
    await conn.execute(`/system backup save name="${name}"`);
    res.json({ success: true, message: `Backup saved as ${name}.backup` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== DHCP — MAKE LEASE STATIC (RESERVE IP) ==========

app.post('/api/dhcp/reserve', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });

    const mac = normMac(req.body.mac);
    const ip = req.body.ip ? String(req.body.ip).trim() : '';
    if (!mac) return res.status(400).json({ error: 'A valid MAC address is required' });
    if (ip && !ipv4Re.test(ip)) return res.status(400).json({ error: 'Invalid IP address' });

    const conn = getConnection(sessionId);

    // Find the lease by MAC and make it static
    const leases = await printRows(conn, '/ip dhcp-server lease');
    const lease = leases.find(l => normMac(l.mac_address) === mac);
    if (!lease) return res.status(404).json({ error: 'Lease not found for this MAC address' });

    await conn.execute(`/ip dhcp-server lease make-static [find mac-address="${mac}" dynamic=yes]`);

    // Optionally set a specific IP if provided
    if (ip) {
      await conn.execute(`/ip dhcp-server lease set [find mac-address="${mac}"] address=${ip}`);
    }

    res.json({ success: true, message: `IP reservation created for ${mac}` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== WAN — MULTI-WAN (load balance / failover) ==========
//
// Everything XploBox adds is tagged "xplobox-lb" (per-WAN items "xplobox-lb-<wan>-…") so it
// can be removed again. Live failover can only be proven on a router with two real
// uplinks: UNVERIFIED-NEEDS-ROUTER. What IS verified (mock tests): the exact commands for
// RouterOS 6 and 7, input validation, and rollback when any command fails.

const LB_TAG = 'xplobox-lb';
const LB_PROBE_HOSTS = ['1.1.1.1', '9.9.9.9', '8.8.4.4', '208.67.222.222', '1.0.0.1', '149.112.112.112', '8.8.8.8', '208.67.220.220'];
const LB_GATEWAY_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}|[a-zA-Z0-9._@-]{1,64})$/;

async function detectMultiWan(conn) {
  const [wans, res, addrs, nat, dhcp, pppoe, routes] = await Promise.all([
    fetchWanStatus(conn),
    conn.execute('/system resource print'),
    rosPrintSafe(conn, '/ip address'),
    rosPrintSafe(conn, '/ip firewall nat'),
    rosPrintSafe(conn, '/ip dhcp-client'),
    rosPrintSafe(conn, '/interface pppoe-client'),
    rosPrintSafe(conn, '/ip route', { where: { 'dst-address': '0.0.0.0/0' } }),
  ]);
  const version = parseVersion((String(res).match(/version:\s*(\S+)/) || [])[1]);
  const members = await rosPrintSafe(conn, '/interface list member');
  const wanList = new Set(members.filter(m => (m.list || '').toUpperCase() === 'WAN' && !m.disabled).map(m => m.interface));
  const connected = [...new Set(addrs.filter(a => !a.disabled).map(a => parseCidr(a.address)?.netCidr).filter(Boolean))];
  return {
    rosMajor: version ? version[0] : 7,
    version: version ? version.join('.') : 'unknown',
    wans: wans.map(w => ({ name: w.name, gateway: w.gateway, kind: w.kind, status: w.status })),
    connected,
    wanList,
    masqLists: new Set(nat.filter(r => r.chain === 'srcnat' && r.action === 'masquerade' && !r.disabled).map(r => r.out_interface_list).filter(Boolean)),
    masqIfaces: new Set(nat.filter(r => r.chain === 'srcnat' && r.action === 'masquerade' && !r.disabled && !(r.comment || '').startsWith(LB_TAG)).map(r => r.out_interface).filter(Boolean)),
    dhcpDistance: Object.fromEntries(dhcp.filter(d => !d.disabled).map(d => [d.interface, d.default_route_distance || '1'])),
    pppoeDistance: Object.fromEntries(pppoe.filter(p => !p.disabled).map(p => [p.name, p.default_route_distance || '1'])),
    userDefaults: routes.filter(r => !r.dynamic && !(r.comment || '').startsWith(LB_TAG) && !r.disabled).map(r => r.gateway),
  };
}

// Commands that remove everything multi-WAN added. RouterOS 6 has no /routing table.
function buildMultiWanRemoval(det, { restoreDistances = null, distances = true } = {}) {
  const t = `comment~"^${LB_TAG}"`;
  const cmds = [
    { cmd: `/tool netwatch remove [find ${t}]`, label: 'Remove health checks' },
    { cmd: `/ip firewall mangle remove [find ${t}]`, label: 'Remove traffic marking' },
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
    if (!covered) add(`/ip firewall nat add chain=srcnat out-interface=${w.name} action=masquerade comment="${LB_TAG}-${w.name}-nat"`, `${w.name}: share the connection (masquerade)`);
  }

  if (method !== 'failover') {
    // 3. Routing tables (RouterOS 7 only) and per-WAN routes with fallback to the others.
    for (const w of wans) if (v7) add(`/routing table add name=${LB_TAG}-${w.name} fib comment="${LB_TAG}"`, `Routing table for ${w.name}`);
    for (const w of wans) {
      add(`/ip route add dst-address=0.0.0.0/0 gateway=${w.gateway} ${tableArg(`${LB_TAG}-${w.name}`)} distance=1 check-gateway=ping comment="${LB_TAG}-${w.name}-default"`, `${w.name}: route for its share of traffic`);
      let d = 2;
      for (const o of wans) {
        if (o.name === w.name) continue;
        add(`/ip route add dst-address=0.0.0.0/0 gateway=${o.gateway} ${tableArg(`${LB_TAG}-${w.name}`)} distance=${d++} check-gateway=ping comment="${LB_TAG}-${w.name}-fallback"`, `${w.name}'s share falls back to ${o.name} if it is down`);
      }
    }
    // 4. Local / LAN destinations are never load-balanced.
    for (const net of det.connected) add(`/ip firewall address-list add list=${LB_TAG}-local address=${net} comment="${LB_TAG}"`, `Keep ${net} local`);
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
      const down = `/ip route disable ${sel}${client ? `; ${client} default-route-distance=250` : ''}`;
      const up = `/ip route enable ${sel}${client ? `; ${client} default-route-distance=${i + 1}` : ''}`;
      add(`/tool netwatch add host=${host} interval=10s timeout=2s down-script="${rosEscape(down)}" up-script="${rosEscape(up)}" comment="${LB_TAG}-${w.name}-watch"`, `${w.name}: switch off when ${host} stops answering`);
    });
  }
  return { method, wans: wans.map(({ name, gateway, weight }) => ({ name, gateway, weight })), routerOs: det.version, notes, commands: plan };
}

async function runMultiWanCommands(conn, cmds) {
  const done = [];
  for (const c of cmds) {
    const out = await conn.execute(c.cmd);
    if (rosError(out)) return { done, failed: { label: c.label, error: rosErrorLine(out) } };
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
  await takeConfigSnapshot(conn, sessionId, 'Before multi-WAN');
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

// ========== SCHEDULER / AUTOMATION ==========

app.get('/api/scheduler', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const out = await conn.execute('/system scheduler print');
    const entries = parseRouterOSOutput(out);
    res.json(entries.map(e => ({
      id: e.numbers || '',
      name: e.name || '',
      startDate: e.start_date || '',
      startTime: e.start_time || '',
      interval: e.interval || '00:00:00',
      onEvent: e.on_event || '',
      policy: e.policy || '',
      runCount: parseInt(e.run_count) || 0,
      disabled: e.disabled === 'true',
      comment: e.comment || '',
      nextRun: e.next_run || '',
    })));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/scheduler/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, onEvent, startTime = '00:00:00', interval = '1d', comment, disabled = false } = req.body;
    if (!name || !onEvent) return res.status(400).json({ error: 'name and onEvent required' });
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(name)) return res.status(400).json({ error: 'Invalid scheduler name' });
    const conn = getConnection(sessionId);
    let cmd = `/system scheduler add name="${name}" on-event="${onEvent.replace(/"/g, '\\"')}" start-time=${startTime} interval=${interval} policy="read,write,policy,test"`;
    if (comment) cmd += ` comment="${comment}"`;
    if (disabled) cmd += ' disabled=yes';
    const out = await conn.execute(cmd);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `Scheduler task "${name}" created` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/scheduler/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Scheduler name required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/system scheduler remove [find name="${name}"]`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `Scheduler task "${name}" removed` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/scheduler/toggle', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, disabled } = req.body;
    if (!name) return res.status(400).json({ error: 'Scheduler name required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/system scheduler set [find name="${name}"] disabled=${disabled ? 'yes' : 'no'}`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `Task "${name}" ${disabled ? 'disabled' : 'enabled'}` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// Deploy a pre-built automation recipe — creates script + scheduler entry
app.post('/api/automation/deploy-recipe', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { recipeId } = req.body;
    if (!recipeId) return res.status(400).json({ error: 'recipeId required' });

    const conn = getConnection(sessionId);
    const steps = [];

    if (recipeId === 'daily-backup') {
      const scriptSrc = `/system backup save name=("auto-backup-" . [/system clock get date]);`;
      await conn.execute(`/system script remove [find name="nf-daily-backup"]`).catch(() => {});
      const sOut = await conn.execute(`/system script add name="nf-daily-backup" policy="read,write,policy,test" source="${scriptSrc}"`);
      if (!rosError(sOut)) steps.push('Script nf-daily-backup created');
      await conn.execute(`/system scheduler remove [find name="nf-daily-backup"]`).catch(() => {});
      const schOut = await conn.execute(`/system scheduler add name="nf-daily-backup" on-event="nf-daily-backup" start-time=02:00:00 interval=1d policy="read,write,policy,test" comment="XploBox: daily backup"`);
      if (!rosError(schOut)) steps.push('Scheduler: runs daily at 02:00');

    } else if (recipeId === 'wan-health-check') {
      // Netwatch: restart PPPoE/LTE on failure
      const ifaces = parseRouterOSOutput(await conn.execute('/interface print'));
      const wanIface = ifaces.find(i => {
        const t = (i.type || '').toLowerCase(); const n = (i.name || '').toLowerCase();
        return t === 'pppoe-out' || t === 'lte' || n.includes('wan') || n.includes('pppoe');
      });
      const target = '1.1.1.1';
      const downScript = wanIface
        ? `/interface disable "${wanIface.name}";\n:delay 2;\n/interface enable "${wanIface.name}";\n/log info "XploBox: restarted ${wanIface.name} on WAN failure";`
        : `/log warning "XploBox: WAN health check failed - no auto-restart (no PPPoE iface found)";`;
      await conn.execute(`/system script remove [find name="nf-wan-down"]`).catch(() => {});
      await conn.execute(`/system script add name="nf-wan-down" policy="read,write,policy,test" source="${downScript}"`);
      await conn.execute(`/tool netwatch remove [find comment="xplobox-wan-health"]`).catch(() => {});
      const nwOut = await conn.execute(`/tool netwatch add host=${target} interval=10s up-script="/system script run nf-wan-up" down-script="/system script run nf-wan-down" comment="xplobox-wan-health"`);
      if (rosError(nwOut)) return res.status(500).json({ error: nwOut.trim().split('\n')[0] });
      steps.push(`Netwatch: pings ${target} every 10s`);
      steps.push(wanIface ? `On failure: restarts ${wanIface.name}` : 'On failure: logs warning');

    } else if (recipeId === 'log-rotation') {
      const scriptSrc = `/log info "XploBox: log rotation check";\n/system logging action set [find type=memory] memory-lines=300;`;
      await conn.execute(`/system script remove [find name="nf-log-rotation"]`).catch(() => {});
      await conn.execute(`/system script add name="nf-log-rotation" policy="read,write,policy,test" source="${scriptSrc}"`);
      await conn.execute(`/system scheduler remove [find name="nf-log-rotation"]`).catch(() => {});
      await conn.execute(`/system scheduler add name="nf-log-rotation" on-event="nf-log-rotation" start-time=03:00:00 interval=7d policy="read,write,policy,test" comment="XploBox: weekly log rotation"`);
      steps.push('Weekly log rotation at 03:00 Sunday');

    } else if (recipeId === 'block-office-hours') {
      // Block social media during office hours Mon-Fri 9am-5pm
      const domains = [...(BLOCK_SERVICE_DOMAINS.youtube || []), ...(BLOCK_SERVICE_DOMAINS.facebook || []), ...(BLOCK_SERVICE_DOMAINS.tiktok || [])];
      const blockScript = `/ip dns static remove [find comment="nf-office-block"];\n` +
        domains.map(d => `/ip dns static add name="${d}" address=0.0.0.0 match-subdomain=yes comment="nf-office-block";`).join('\n') +
        `\n/log info "XploBox: office-hours content block activated";`;
      const unblockScript = `/ip dns static remove [find comment="nf-office-block"];\n/ip dns cache flush;\n/log info "XploBox: office-hours content block deactivated";`;
      for (const n of ['nf-office-block', 'nf-office-unblock']) await conn.execute(`/system script remove [find name="${n}"]`).catch(() => {});
      await conn.execute(`/system script add name="nf-office-block" policy="read,write,policy,test" source="${blockScript}"`);
      await conn.execute(`/system script add name="nf-office-unblock" policy="read,write,policy,test" source="${unblockScript}"`);
      for (const n of ['nf-block-weekday', 'nf-unblock-weekday']) await conn.execute(`/system scheduler remove [find name="${n}"]`).catch(() => {});
      await conn.execute(`/system scheduler add name="nf-block-weekday" on-event="nf-office-block" start-time=09:00:00 interval=1d day-of-week=mon,tue,wed,thu,fri policy="read,write,policy,test" comment="XploBox: block at 9am weekdays"`);
      await conn.execute(`/system scheduler add name="nf-unblock-weekday" on-event="nf-office-unblock" start-time=17:00:00 interval=1d day-of-week=mon,tue,wed,thu,fri policy="read,write,policy,test" comment="XploBox: unblock at 5pm weekdays"`);
      steps.push(`Content block: ${domains.length} domains`);
      steps.push('Active: Mon-Fri 09:00 to 17:00');

    } else if (recipeId === 'interface-watchdog') {
      // Monitor all ethernet interfaces, restart if down for >30s
      const scriptSrc = `:foreach i in=[/interface find type=ether disabled=no] do={\n  :if ([/interface get $i running] = false) do={\n    /interface disable $i;\n    :delay 3;\n    /interface enable $i;\n    /log warning ("XploBox: restarted iface " . [/interface get $i name]);\n  };\n};`;
      await conn.execute(`/system script remove [find name="nf-iface-watchdog"]`).catch(() => {});
      await conn.execute(`/system script add name="nf-iface-watchdog" policy="read,write,policy,test" source="${scriptSrc}"`);
      await conn.execute(`/system scheduler remove [find name="nf-iface-watchdog"]`).catch(() => {});
      await conn.execute(`/system scheduler add name="nf-iface-watchdog" on-event="nf-iface-watchdog" start-time=startup interval=1m policy="read,write,policy,test" comment="XploBox: interface watchdog"`);
      steps.push('Checks all ethernet interfaces every 60s');
      steps.push('Auto-restarts any interface that is down');

    } else if (recipeId === 'bandwidth-alert') {
      // Alert when CPU > 85% or memory > 90%
      const scriptSrc = `:local cpu [/system resource get cpu-load];\n:local mem [/system resource get free-memory];\n:local totMem [/system resource get total-memory];\n:local memPct (100 - (($mem * 100) / $totMem));\n:if ($cpu > 85) do={ /log warning ("XploBox CPU alert: " . $cpu . "%"); };\n:if ($memPct > 90) do={ /log warning ("XploBox MEM alert: " . $memPct . "%"); };`;
      await conn.execute(`/system script remove [find name="nf-resource-alert"]`).catch(() => {});
      await conn.execute(`/system script add name="nf-resource-alert" policy="read" source="${scriptSrc}"`);
      await conn.execute(`/system scheduler remove [find name="nf-resource-alert"]`).catch(() => {});
      await conn.execute(`/system scheduler add name="nf-resource-alert" on-event="nf-resource-alert" start-time=startup interval=5m policy="read,write,policy,test" comment="XploBox: resource alert"`);
      steps.push('Checks CPU & memory every 5 minutes');
      steps.push('Logs warning when CPU > 85% or memory > 90%');

    } else {
      return res.status(400).json({ error: `Unknown recipe: ${recipeId}` });
    }

    res.json({ success: true, steps, message: `Recipe "${recipeId}" deployed (${steps.length} steps)` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/automation/remove-recipe', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { recipeId } = req.body;
    const conn = getConnection(sessionId);
    const prefixMap = {
      'daily-backup':        ['nf-daily-backup'],
      'wan-health-check':    ['nf-wan-down'],
      'log-rotation':        ['nf-log-rotation'],
      'block-office-hours':  ['nf-office-block', 'nf-office-unblock', 'nf-block-weekday', 'nf-unblock-weekday'],
      'interface-watchdog':  ['nf-iface-watchdog'],
      'bandwidth-alert':     ['nf-resource-alert'],
    };
    const names = prefixMap[recipeId] || [];
    for (const n of names) {
      await conn.execute(`/system scheduler remove [find name="${n}"]`).catch(() => {});
      await conn.execute(`/system script remove [find name="${n}"]`).catch(() => {});
    }
    await conn.execute(`/ip dns static remove [find comment="nf-office-block"]`).catch(() => {});
    await conn.execute(`/tool netwatch remove [find comment="xplobox-wan-health"]`).catch(() => {});
    res.json({ success: true, message: `Recipe "${recipeId}" removed` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== NETWORK HEALTH & DIAGNOSTICS ==========

// In-memory ping history per session (max 60 samples per target)
const pingHistory = new Map();

app.post('/api/network/ping', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { host = '1.1.1.1', count = 5, size = 56 } = req.body;
    if (!/^[\w.\-:]+$/.test(host)) return res.status(400).json({ error: 'Invalid host' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/tool ping address=${host} count=${Math.min(count, 10)} size=${size}`);
    // Parse RouterOS ping output: extract avg/min/max
    const lines = out.split('\n').filter(l => l.trim());
    const stats = {};
    for (const line of lines) {
      const avgMatch = line.match(/avg-rtt=([.\d]+)ms/i) || line.match(/avg[=:]\s*([.\d]+)/i);
      if (avgMatch) stats.avg = parseFloat(avgMatch[1]);
      const minMatch = line.match(/min-rtt=([.\d]+)ms/i) || line.match(/min[=:]\s*([.\d]+)/i);
      if (minMatch) stats.min = parseFloat(minMatch[1]);
      const maxMatch = line.match(/max-rtt=([.\d]+)ms/i) || line.match(/max[=:]\s*([.\d]+)/i);
      if (maxMatch) stats.max = parseFloat(maxMatch[1]);
      const lossMatch = line.match(/packet-loss=(\d+)/i) || line.match(/(\d+)%.*loss/i);
      if (lossMatch) stats.loss = parseInt(lossMatch[1]);
      const sentMatch = line.match(/sent=(\d+)/i);
      if (sentMatch) stats.sent = parseInt(sentMatch[1]);
      const recvMatch = line.match(/received=(\d+)/i);
      if (recvMatch) stats.received = parseInt(recvMatch[1]);
    }
    stats.host = host;
    stats.raw = out.trim().split('\n').slice(-5).join('\n');

    // Store in history
    if (!pingHistory.has(sessionId)) pingHistory.set(sessionId, new Map());
    const sh = pingHistory.get(sessionId);
    if (!sh.has(host)) sh.set(host, []);
    const h = sh.get(host);
    h.push({ ts: Date.now(), avg: stats.avg || 0, loss: stats.loss || 0 });
    if (h.length > 60) h.shift();

    res.json({ ...stats, history: sh.get(host) });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/network/traceroute', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { host } = req.body;
    if (!host || !/^[\w.\-:]+$/.test(host)) return res.status(400).json({ error: 'Invalid host' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/tool traceroute address=${host} max-hops=20 once`);
    const hops = [];
    for (const line of out.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+([\d.]+)\s+([.\d]+)ms/);
      if (m) hops.push({ hop: parseInt(m[1]), address: m[2], rtt: parseFloat(m[3]) });
    }
    res.json({ host, hops, raw: out.trim() });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/netwatch', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const out = await conn.execute('/tool netwatch print');
    const rows = parseRouterOSOutput(out);
    res.json(rows.map(r => ({
      id: r.numbers || '',
      host: r.host || '',
      interval: r.interval || '10s',
      status: r.status || 'unknown',
      sinceTime: r.since || '',
      disabled: r.disabled === 'true',
      comment: r.comment || '',
      upScript: r.up_script || '',
      downScript: r.down_script || '',
    })));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/netwatch/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { host, interval = '10s', upScript = '', downScript = '', comment = '' } = req.body;
    if (!host || !/^[\w.\-:]+$/.test(host)) return res.status(400).json({ error: 'Invalid host' });
    const conn = getConnection(sessionId);
    let cmd = `/tool netwatch add host=${host} interval=${interval}`;
    if (upScript) cmd += ` up-script="${upScript.replace(/"/g, '\\"')}"`;
    if (downScript) cmd += ` down-script="${downScript.replace(/"/g, '\\"')}"`;
    if (comment) cmd += ` comment="${comment}"`;
    const out = await conn.execute(cmd);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `Netwatch added for ${host}` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/netwatch/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'ID required' });
    const conn = getConnection(sessionId);
    await conn.execute(`/tool netwatch remove numbers=${id}`);
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== PORT FORWARD WIZARD ==========

app.post('/api/nat/port-forward', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { externalPort, internalIp, internalPort, protocol = 'tcp', comment = '', wanInterface = '' } = req.body;
    if (!externalPort || !internalIp) return res.status(400).json({ error: 'externalPort and internalIp required' });

    const extPort = parseInt(externalPort);
    const intPort = parseInt(internalPort || externalPort);
    if (isNaN(extPort) || extPort < 1 || extPort > 65535) return res.status(400).json({ error: 'External port must be 1–65535' });
    if (isNaN(intPort) || intPort < 1 || intPort > 65535) return res.status(400).json({ error: 'Internal port must be 1–65535' });
    const conn = getConnection(sessionId);
    const label = rosEscape(comment || `port-forward-${externalPort}`);

    let cmd = `/ip firewall nat add chain=dstnat protocol=${protocol} dst-port=${extPort} action=dst-nat to-addresses=${internalIp} to-ports=${intPort} comment="xplobox-${label}"`;
    if (wanInterface) cmd += ` in-interface="${rosEscape(wanInterface)}"`;

    const out = await conn.execute(cmd);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `Port forward ${extPort}→${internalIp}:${intPort} (${protocol}) created` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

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

// Remove all xplobox access-control rules from a given chain
async function cleanAccessRules(conn) {
  // Try regex removal first (RouterOS 7), then fall back to individual removes
  try { await conn.execute('/ip firewall filter remove [find comment~"xplobox-access"]'); } catch {}
  try { await conn.execute('/ip firewall mangle remove [find comment~"xplobox-brute"]'); } catch {}
  try { await conn.execute('/ip firewall filter remove [find comment~"xplobox-brute-drop"]'); } catch {}
  try { await conn.execute('/ip firewall filter remove [find comment~"xplobox-brute-block"]'); } catch {}
  try { await conn.execute('/ip firewall mangle remove [find comment~"xplobox-brute-count"]'); } catch {}
  // Individual removes as fallback for older RouterOS
  for (const { name } of ACCESS_PORTS) {
    try { await conn.execute(`/ip firewall filter remove [find comment="xplobox-access-allow-${name}"]`); } catch {}
    try { await conn.execute(`/ip firewall filter remove [find comment="xplobox-access-drop-${name}"]`); } catch {}
    try { await conn.execute(`/ip firewall mangle remove [find comment="xplobox-brute-track-${name}"]`); } catch {}
    try { await conn.execute(`/ip firewall filter remove [find comment="xplobox-brute-drop-${name}"]`); } catch {}
    try { await conn.execute(`/ip firewall filter remove [find comment="xplobox-brute-block-${name}"]`); } catch {}
  }
  try { await conn.execute('/ip firewall filter remove [find comment="xplobox-brute-block"]'); } catch {}
  try { await conn.execute('/ip firewall filter remove [find comment="xplobox-brute-drop"]'); } catch {}
}

// GET /api/access/status
app.get('/api/access/status', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);

    const alOut = await conn.execute('/ip firewall address-list print');
    const alRows = parseRouterOSOutput(alOut);

    const allowedIps = alRows
      .filter(r => r.list === 'allowed_ips')
      .map(r => ({ id: r.numbers, address: r.address || '', comment: r.comment || '', disabled: r.disabled === 'true' }));

    const blockedIps = alRows
      .filter(r => r.list === 'blocked_ips' || r.list === 'login_attempts')
      .map(r => ({ id: r.numbers, address: r.address || '', list: r.list, comment: r.comment || '', timeout: r.timeout || '' }));

    const filterOut = await conn.execute('/ip firewall filter print');
    const active = filterOut.includes('xplobox-access');

    const mangleOut = await conn.execute('/ip firewall mangle print');
    const bruteForceActive = mangleOut.includes('xplobox-brute');

    res.json({ allowedIps, blockedIps, active, bruteForceActive });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/access/allowed-ip/add
app.post('/api/access/allowed-ip/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { address, comment } = req.body;
    if (!address) return res.status(400).json({ error: 'address required' });
    if (!/^[\d.:/]+$/.test(address) && !/^[\da-fA-F:./]+$/.test(address)) {
      return res.status(400).json({ error: 'Invalid IP/CIDR format' });
    }
    const conn = getConnection(sessionId);
    const commentPart = comment ? ` comment="${rosEscape(comment)}"` : '';
    const out = await conn.execute(`/ip firewall address-list add list=allowed_ips address=${address}${commentPart}`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: `${address} added to allowed_ips` });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/access/allowed-ip/remove
app.post('/api/access/allowed-ip/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { id } = req.body;
    if (id === undefined) return res.status(400).json({ error: 'id required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/ip firewall address-list remove numbers=${id}`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/access/apply — deploy full ruleset matching the user's reference script
app.post('/api/access/apply', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { ports = [8291, 22, 80, 443, 8728], bruteForce = true } = req.body;
    const conn = getConnection(sessionId);
    const report = [];

    // Safety: refuse to apply if no allowed IPs configured — would lock everyone out
    const alRows = parseRouterOSOutput(await conn.execute('/ip firewall address-list print where list=allowed_ips'));
    if (alRows.length === 0) {
      return res.status(400).json({ error: 'Add at least one allowed IP before applying — applying with an empty list locks everyone out.' });
    }

    // Clean up old xplobox access rules before re-applying
    await cleanAccessRules(conn);

    // Build filter rules: for each protected port:
    //   1. ACCEPT from allowed_ips (must come BEFORE the drop rule)
    //   2. DROP from all others
    // The two rules form a pair — accept first, drop second.
    const selectedPorts = ACCESS_PORTS.filter(p => ports.includes(p.port));
    for (const { port, name, proto } of selectedPorts) {
      const aOut = await conn.execute(
        `/ip firewall filter add chain=input protocol=${proto} dst-port=${port} ` +
        `src-address-list=allowed_ips action=accept comment="xplobox-access-allow-${name}"`
      );
      const dOut = await conn.execute(
        `/ip firewall filter add chain=input protocol=${proto} dst-port=${port} ` +
        `action=drop comment="xplobox-access-drop-${name}"`
      );
      report.push({
        port, name,
        accept: rosError(aOut) ? `FAIL: ${aOut.trim().split('\n')[0]}` : 'OK',
        drop:   rosError(dOut) ? `FAIL: ${dOut.trim().split('\n')[0]}` : 'OK',
      });
    }

    // Brute-force protection (3-strike / 5-attempt approach):
    //   Filter: drop immediately if already in blocked_ips
    //   Mangle: count new connections per port → login_attempts list (1m TTL)
    //   Filter: after 5 new connections in 1m, add to blocked_ips (1d)
    if (bruteForce) {
      // Track new connection attempts per port
      for (const { port, name, proto } of selectedPorts) {
        // Step 1: if already in blocked_ips, drop immediately
        await conn.execute(`/ip firewall filter add chain=input protocol=${proto} dst-port=${port} src-address-list=blocked_ips action=drop comment="xplobox-brute-drop-${name}"`);
        // Step 2: count new connections — add to login_attempts (5-attempt window)
        await conn.execute(`/ip firewall mangle add chain=prerouting protocol=${proto} dst-port=${port} connection-state=new action=add-src-to-address-list address-list=login_attempts address-list-timeout=1m comment="xplobox-brute-track-${name}"`);
      }
      // Step 3: after 5 entries in login_attempts (meaning 5 new connections in 1m), add to blocked_ips
      // RouterOS counts address-list entries — use a second list for the threshold
      await conn.execute(`/ip firewall mangle add chain=prerouting src-address-list=login_attempts action=add-src-to-address-list address-list=login_attempts_count address-list-timeout=1m comment="xplobox-brute-count"`);
      // Block IPs that have 5+ entries (approximated via connection-limit matcher)
      for (const { port, name, proto } of selectedPorts) {
        await conn.execute(`/ip firewall filter add chain=input protocol=${proto} dst-port=${port} connection-limit=5,32 src-address-list=!allowed_ips action=add-src-to-address-list address-list=blocked_ips address-list-timeout=1d comment="xplobox-brute-block-${name}"`);
      }
      report.push({ bruteForce: true });
    }

    res.json({ success: true, message: `Access control applied for ${selectedPorts.length} ports`, report });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/access/remove — disable all access control
app.post('/api/access/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    await cleanAccessRules(conn);
    res.json({ success: true, message: 'Access control rules removed' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/access/unblock-ip
app.post('/api/access/unblock-ip', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { id } = req.body;
    if (id === undefined) return res.status(400).json({ error: 'id required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/ip firewall address-list remove numbers=${id}`);
    if (rosError(out)) return res.status(500).json({ error: out.trim().split('\n')[0] });
    res.json({ success: true, message: 'IP unblocked' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== TERMINAL — EXECUTE COMMAND ==========

app.post('/api/terminal/exec', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { command } = req.body;
    if (!command || typeof command !== 'string') return res.status(400).json({ error: 'command required' });
    // Reject obviously destructive commands
    const danger = /^\s*(\/system\s+reset|\/system\s+shutdown|\/system\s+reboot|\/file\s+remove|\/file\s+print.*remove)/i;
    if (danger.test(command)) return res.status(403).json({ error: 'Blocked: use the UI buttons for reboot/reset/shutdown' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(command);
    res.json({ output: out || '(no output)' });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== VLANs ==========

app.get('/api/vlans', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const out = await conn.execute('/interface vlan print');
    const rows = parseRouterOSOutput(out);
    res.json(rows.map(r => ({
      id: r.numbers || '',
      name: r.name || '',
      vlanId: parseInt(r.vlan_id) || 0,
      interface: r.interface || '',
      running: r.running === 'true',
      disabled: r.disabled === 'true',
      comment: r.comment || '',
      mtu: r.mtu || '1500',
    })));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/vlans/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name, vlanId, interface: iface, comment = '' } = req.body;
    if (!name || !/^[a-zA-Z0-9._-]{1,30}$/.test(name)) return res.status(400).json({ error: 'Invalid VLAN name (alphanumeric/._- max 30 chars)' });
    const vid = parseInt(vlanId);
    if (!vid || vid < 1 || vid > 4094) return res.status(400).json({ error: 'VLAN ID must be 1-4094' });
    if (!iface) return res.status(400).json({ error: 'Interface required' });
    const conn = getConnection(sessionId);
    const cmd = `/interface vlan add name="${rosEscape(name)}" vlan-id=${vid} interface="${rosEscape(iface)}"${comment ? ` comment="${rosEscape(comment)}"` : ''}`;
    const out = await conn.execute(cmd);
    if (rosError(out)) return res.status(400).json({ error: out.trim() });
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/vlans/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Name required' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/interface vlan remove [find name="${rosEscape(name)}"]`);
    if (rosError(out)) return res.status(400).json({ error: out.trim() });
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== FIREWALL EXTRAS ==========

app.get('/api/firewall/services', (req, res) => {
  const sessionId = req.headers['x-session-id'];
  if (!sessionId) return res.status(401).json({ error: 'No session' });
  const cats = { youtube:'Streaming',facebook:'Social',instagram:'Social',whatsapp:'Messaging',messenger:'Messaging',discord:'Chat',twitter:'Social',reddit:'Social',twitch:'Streaming',tiktok:'Social',netflix:'Streaming',adult:'Adult',torrents:'P2P',gambling:'Gambling',crypto:'Mining',snapchat:'Social' };
  const labels = { youtube:'YouTube',facebook:'Facebook',instagram:'Instagram',whatsapp:'WhatsApp',messenger:'Messenger',discord:'Discord',twitter:'Twitter / X',reddit:'Reddit',twitch:'Twitch',tiktok:'TikTok',netflix:'Netflix',adult:'Adult Content',torrents:'Torrents',gambling:'Gambling',crypto:'Crypto Mining',snapchat:'Snapchat' };
  res.json(Object.keys(BLOCK_SERVICE_DOMAINS).map(id => ({
    id, label: labels[id] || id, category: cats[id] || 'Other', domainCount: BLOCK_SERVICE_DOMAINS[id].length,
  })));
});

app.get('/api/firewall/connections', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const out = await conn.execute('/ip firewall connection print');
    if (/connection tracking is disabled/i.test(out)) return res.json({ disabled: true, rows: [] });
    const rows = parseRouterOSOutput(out);
    res.json({
      disabled: false,
      rows: rows.slice(0, 200).map(r => ({
        protocol: r.protocol || '',
        src: r.src_address || '',
        dst: r.dst_address || '',
        state: r.tcp_state || r.connection_state || '',
        bytes: r.orig_bytes || '0',
        replyBytes: r.repl_bytes || '0',
      })),
    });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/address-lists', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const out = await conn.execute('/ip firewall address-list print');
    const rows = parseRouterOSOutput(out);
    res.json(rows.map(r => ({
      id: r.numbers || '',
      list: r.list || '',
      address: r.address || '',
      comment: r.comment || '',
      disabled: r.disabled === 'true',
      dynamic: r.dynamic === 'true',
    })));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/address-lists/add', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { list, address, comment = '' } = req.body;
    if (!list || !address) return res.status(400).json({ error: 'list and address required' });
    // Validate address is a bare IP or CIDR — no command chars allowed
    if (!/^[0-9a-fA-F.:\/]{1,50}$/.test(address)) return res.status(400).json({ error: 'Invalid address format' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/ip firewall address-list add list="${rosEscape(list)}" address="${rosEscape(address)}"${comment ? ` comment="${rosEscape(comment)}"` : ''}`);
    if (rosError(out)) return res.status(400).json({ error: out.trim() });
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/address-lists/remove', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'id required' });
    const numId = parseInt(id, 10);
    if (!Number.isInteger(numId) || numId < 0) return res.status(400).json({ error: 'Invalid ID' });
    const conn = getConnection(sessionId);
    const out = await conn.execute(`/ip firewall address-list remove numbers=${numId}`);
    if (rosError(out)) return res.status(400).json({ error: out.trim() });
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/firewall/geo-blocks', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const out = await conn.execute('/ip firewall address-list print');
    const rows = parseRouterOSOutput(out);
    const blocked = {};
    for (const cc of Object.keys(GEO_BLOCKS)) blocked[cc] = rows.some(r => r.list === `xplobox-geo-${cc}`);
    res.json({ countries: Object.entries(GEO_BLOCKS).map(([cc, info]) => ({ cc, label: info.label, cidrCount: info.ranges.length, blocked: blocked[cc] || false })) });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/firewall/geo-block', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const { country, block } = req.body;
    if (!country || !GEO_BLOCKS[country]) return res.status(400).json({ error: 'Unknown country code' });
    const conn = getConnection(sessionId);
    const listName = `xplobox-geo-${country}`;
    const comment = `xplobox-geo-${country}`;
    if (block) {
      for (const cidr of GEO_BLOCKS[country].ranges) {
        await conn.execute(`/ip firewall address-list add list="${listName}" address="${cidr}" comment="${comment}"`);
      }
      await conn.execute(`/ip firewall filter add chain=forward src-address-list="${listName}" action=drop comment="${comment}" place-before=0`);
    } else {
      await conn.execute(`/ip firewall address-list remove [find comment="${comment}"]`);
      await conn.execute(`/ip firewall filter remove [find comment="${comment}"]`);
    }
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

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
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== CONFIG DIFF & SNAPSHOTS ==========

app.get('/api/config/export', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const conn = getConnection(sessionId);
    const out = await conn.execute('/export');
    res.json({ config: out });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// Save a text export of the router config (used for Config Diff and as a safety net).
async function takeConfigSnapshot(conn, sessionId, label) {
  const out = await conn.execute('/export');
  if (rosError(out)) throw new Error(out.trim().split('\n')[0]);
  const snaps = configSnapshots.get(sessionId) || [];
  const snap = { id: Date.now().toString(), ts: new Date().toISOString(), size: out.length, text: out };
  if (label) snap.label = label;
  snaps.unshift(snap);
  if (snaps.length > 10) snaps.pop();
  configSnapshots.set(sessionId, snaps);
  return snap;
}

app.post('/api/config/snapshot', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    const snap = await takeConfigSnapshot(getConnection(sessionId), sessionId);
    res.json({ id: snap.id, ts: snap.ts, size: snap.size, lines: snap.text.split('\n').length });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/config/snapshots', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    getConnection(sessionId);
    const snaps = configSnapshots.get(sessionId) || [];
    res.json(snaps.map(({ id, ts, size }) => ({ id, ts, size })));
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/config/snapshot/:id', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) return res.status(401).json({ error: 'No session' });
    getConnection(sessionId);
    const snaps = configSnapshots.get(sessionId) || [];
    const snap = snaps.find(s => s.id === req.params.id);
    if (!snap) return res.status(404).json({ error: 'Snapshot not found' });
    res.json({ id: snap.id, ts: snap.ts, text: snap.text });
  } catch (err) {
    if (err.message.includes('Invalid or expired session')) return res.status(401).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ========== NOTIFICATIONS ==========

app.get('/api/notifications/settings', (req, res) => {
  const sessionId = req.headers['x-session-id'];
  if (!sessionId) return res.status(401).json({ error: 'No session' });
  try { getConnection(sessionId); } catch (err) { return res.status(401).json({ error: err.message }); }
  const cfg = loadNotifConfig();
  res.json({
    type: cfg.type,
    telegram: { token: cfg.telegram?.token ? '***' : '', chatId: cfg.telegram?.chatId || '' },
    webhook: { url: cfg.webhook?.url || '' },
    thresholds: cfg.thresholds || { cpu: 90, memory: 95 },
    events: cfg.events || { cpuHigh: true, memHigh: true, wanDown: true },
  });
});

app.post('/api/notifications/settings', (req, res) => {
  const sessionId = req.headers['x-session-id'];
  if (!sessionId) return res.status(401).json({ error: 'No session' });
  try { getConnection(sessionId); } catch (err) { return res.status(401).json({ error: err.message }); }
  const { type, telegram, webhook, thresholds, events } = req.body;
  if (!['none', 'telegram', 'webhook'].includes(type)) return res.status(400).json({ error: 'type must be none|telegram|webhook' });
  const existing = loadNotifConfig();
  const tgToken = (telegram?.token && telegram.token !== '***') ? telegram.token : (existing.telegram?.token || '');
  saveNotifConfig({
    type,
    telegram: { token: tgToken, chatId: telegram?.chatId || '' },
    webhook: { url: webhook?.url || '' },
    thresholds: { cpu: parseInt(thresholds?.cpu) || 90, memory: parseInt(thresholds?.memory) || 95 },
    events: { cpuHigh: !!events?.cpuHigh, memHigh: !!events?.memHigh, wanDown: !!events?.wanDown },
  });
  res.json({ success: true });
});

app.post('/api/notifications/test', async (req, res) => {
  const sessionId = req.headers['x-session-id'];
  if (!sessionId) return res.status(401).json({ error: 'No session' });
  try { getConnection(sessionId); } catch (err) { return res.status(401).json({ error: err.message }); }
  const cfg = loadNotifConfig();
  if (cfg.type === 'none') return res.status(400).json({ error: 'Notifications not configured' });
  try {
    await sendNotification('✅ XploBox test notification — your alerts are working!');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: `Failed to send: ${err.message}` });
  }
});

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
  const [resOut, rbOut, idOut, dnsOut, ifaces, addrs, dhcpc, pppoe, bports, bridges, wg] = await Promise.all([
    safe('/system resource print'), safe('/system routerboard print'), safe('/system identity print'), safe('/ip dns print'),
    printRows(conn, '/interface'), printRows(conn, '/ip address'), printRows(conn, '/ip dhcp-client'),
    printRows(conn, '/interface pppoe-client'), printRows(conn, '/interface bridge port'), printRows(conn, '/interface bridge'),
    printRows(conn, '/interface wireguard'),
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
  let connectedVia = 'unknown';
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
    c(`/ip firewall filter add chain=input in-interface-list=WAN action=drop comment="${T}"`),
    c(`/ip firewall filter add chain=forward connection-state=established,related,untracked action=accept comment="${T}"`),
    c(`/ip firewall filter add chain=forward connection-state=invalid action=drop comment="${T}"`),
    c(`/ip firewall filter add chain=forward connection-state=new connection-nat-state=!dstnat in-interface-list=WAN action=drop comment="${T}"`),
    c('/ip service disable [find name="telnet"]', { optional: true }),
    c('/ip service disable [find name="ftp"]', { optional: true }),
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
    c('/system backup save name=xplobox-before-setup dont-encrypt=yes', { optional: true, fallback: '/system backup save name=xplobox-before-setup' }),
  ]});

  if (identity) steps.push({ id: 'identity', title: `Name the router "${identity}"`, cmds: [
    c(`/system identity set name="${rosEscape(identity)}"`),
  ]});

  steps.push({ id: 'lists', title: 'Mark which side is internet and which is home', cmds: [
    c('/interface list add name=WAN', { okIf: EXISTS }),
    c('/interface list add name=LAN', { okIf: EXISTS }),
    c(`/interface list member remove [find comment="${T}"]`),
    // pppoe-wan doesn't exist yet when the list member is added, so add it after the PPPoE step instead
    ...[wanIface].map(i => c(`/interface list member add list=WAN interface="${rosEscape(i)}" comment="${T}"`, { okIf: EXISTS })),
    c(`/interface list member add list=LAN interface="${rosEscape(bridge)}" comment="${T}"`, { okIf: EXISTS }),
  ]});

  const lanCmds = [
    c(`/interface bridge add name="${rosEscape(bridge)}" comment="${T}"`, { okIf: EXISTS }),
    c(`/interface bridge port remove [find interface="${rosEscape(wanIface)}"]`),
    ...lanPorts.map(p => c(`/interface bridge port add bridge="${rosEscape(bridge)}" interface="${rosEscape(p)}"`, { okIf: EXISTS })),
  ];
  const routerIp = intToIp(lc.ip);
  const lanAddr = `${routerIp}/${lc.prefix}`;
  const sameAddr = det.lan.existing.includes(lanAddr);
  if (!sameAddr) lanCmds.push(c(`/ip address add address=${lanAddr} interface="${rosEscape(bridge)}" comment="${T}-lan"`, { okIf: EXISTS }));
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
    wanCmds.push(
      c(`/ip address add address=${intToIp(wanStatic.ip)}/${wanStatic.prefix} interface="${rosEscape(wanIface)}" comment="${T}-wan"`),
      c(`/ip route add dst-address=0.0.0.0/0 gateway=${wan.staticGateway} comment="${T}"`),
    );
  }
  const wanLabel = { dhcp: 'automatic (DHCP)', pppoe: 'username & password (PPPoE)', static: 'fixed IP' }[wanType];
  steps.push({ id: 'wan', title: `Connect to the internet on ${wanIface} — ${wanLabel}`, cmds: wanCmds });

  steps.push({ id: 'nat', title: 'Share the internet connection with all devices', cmds: [
    c(`/ip firewall nat remove [find comment="${T}"]`),
    c(`/ip firewall nat add chain=srcnat out-interface-list=WAN action=masquerade comment="${T}"`),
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
  let reconnectAt = null;
  if (!sameAddr) {
    const old = det.lan.existing.filter(a => a !== lanAddr);
    if (old.length) {
      steps.push({ id: 'oldlan', title: 'Remove the old home network address', deferred: true, cmds:
        old.map(a => c(`/ip address remove [find address="${a}" interface="${rosEscape(bridge)}"]`)) });
      if (old.some(a => a.split('/')[0] === det.sessionHost)) {
        reconnectAt = routerIp;
        warnings.push(`The router's address changes from ${det.sessionHost} to ${routerIp}. Your devices will get new addresses within a minute; then log in again using ${routerIp}.`);
      }
    }
  }
  if (newPassword) warnings.push('After the password changes, use the new password next time you log in.');

  return { errors, warnings, steps, reconnectAt };
}

async function runSetupCmd(conn, item) {
  let out = '';
  try { out = await conn.execute(item.cmd); } catch (e) { out = `failure: ${e.message}`; }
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
  }
  const backupOk = results[0] && results[0].id === 'backup' && results[0].cmds.every(c => c.ok);
  const deferred = failedStep ? [] : plan.steps.filter(s => s.deferred);
  for (const s of deferred) results.push({ id: s.id, title: s.title, ok: true, deferred: true, cmds: [] });
  res.json({ success: !failedStep, failedStep, steps: results, backupName: backupOk ? 'xplobox-before-setup.backup' : null, reconnectAt: plan.reconnectAt || null });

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
    try { out = await conn.execute(`/tool ping address=${host} count=3`); } catch { return false; }
    if (rosError(out)) return false;
    const recv = /received[=:\s]+(\d+)/i.exec(out);
    if (recv) return parseInt(recv[1], 10) > 0;
    return /\d+\s*ms|time=/i.test(out) && !/timeout/i.test(out.split('\n').filter(Boolean).slice(-1)[0] || '');
  };
  const internet = await ping('1.1.1.1');
  const dns = internet ? await ping('google.com') : false;
  let wanAddress = '';
  try {
    const st = await fetchWanStatus(conn);
    const up = Array.isArray(st) ? st.find(w => w.ip) : null;
    if (up) wanAddress = up.ip;
  } catch {}
  res.json({ internet, dns, wanAddress });
}));

// ========== DEVICES — PAUSE INTERNET & RENAME ==========

const PAUSE_TAG = 'xplobox-pause-';

// Read which devices are paused: their MAC addresses (uppercase) from our tagged firewall rules.
async function pausedMacs(conn) {
  const rules = await rosPrintSafe(conn, '/ip firewall filter');
  const set = new Set();
  for (const r of rules) {
    const m = String(r.comment || '').startsWith(PAUSE_TAG) ? normMac(r.comment.slice(PAUSE_TAG.length)) : null;
    if (m) set.add(m);
  }
  return set;
}

app.post('/api/devices/pause', setupGuard(async (req, res, conn) => {
  const mac = normMac(req.body.mac);
  const ip = req.body.ip ? String(req.body.ip).trim() : '';
  const paused = req.body.paused !== false;
  if (!mac) return res.status(400).json({ error: 'A valid MAC address is required' });
  if (ip && !ipv4Re.test(ip)) return res.status(400).json({ error: 'Invalid IP address' });
  const tag = PAUSE_TAG + mac;

  await conn.execute(`/ip firewall filter remove [find comment="${tag}"]`);
  if (!paused) return res.json({ success: true, paused: false });

  // Put the rules first, so the "fasttrack"/"accept established" rules can't let traffic past.
  const add = async (match) => {
    const base = `/ip firewall filter add chain=forward ${match} action=drop comment="${tag}"`;
    let out = await conn.execute(`${base} place-before=0`);
    if (rosError(out)) out = await conn.execute(base); // empty filter table: nothing to place before
    if (rosError(out)) throw new Error(out.trim().split('\n')[0]);
  };
  await add(`src-mac-address=${mac}`);
  if (ip) await add(`dst-address=${ip}`);

  // Existing connections (a video that's already playing) would otherwise keep going.
  if (ip) {
    const ipRe = ip.replace(/\./g, '\\\\.');
    try { await conn.execute(`/ip firewall connection remove [find src-address~"^${ipRe}:"]`); } catch {}
    try { await conn.execute(`/ip firewall connection remove [find dst-address~"^${ipRe}:"]`); } catch {}
  }
  res.json({ success: true, paused: true });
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
  const [wan, filter, services, members, files] = await Promise.all([
    fetchWanStatus(conn).catch(() => []),
    rosPrintSafe(conn, '/ip firewall filter'),
    rosPrintSafe(conn, '/ip service'),
    rosPrintSafe(conn, '/interface list member'),
    rosPrintSafe(conn, '/file'),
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

  // 3. Services that send passwords unencrypted
  const usingApi = session && session.connectionType === 'api';
  const risky = services.filter(s => !truthy(s.disabled) && (['telnet', 'ftp'].includes(s.name) || (s.name === 'api' && !usingApi)));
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
    cmds = ['telnet', 'ftp', ...(usingApi ? [] : ['api'])].map(n => ({ cmd: `/ip service disable [find name="${n}"]`, show: `/ip service disable ${n}`, optional: true }));
  } else if (id === 'backup') {
    const name = `xplobox-${new Date().toISOString().slice(0, 10)}`;
    cmds = [{ cmd: `/system backup save name=${name} dont-encrypt=yes`, fallback: `/system backup save name=${name}`, show: `/system backup save name=${name}` }];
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
    rosPrintSafe(conn, '/interface bridge host'), rosPrintSafe(conn, '/ip firewall filter'),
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
    candidates: ports, lanBridge, wanReady: wanIfaces.size > 0, freeNet: free || null, filterCount: filter.length,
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
  // (place-before=0, added in reverse), so they apply before any "accept" rules already there.
  const rules = [
    `chain=input in-interface=${B} protocol=udp dst-port=53,67 action=accept comment="${T}"`,
    `chain=input in-interface=${B} protocol=tcp dst-port=53 action=accept comment="${T}"`,
    `chain=input in-interface=${B} action=drop comment="${T}"`,
    `chain=forward in-interface=${B} out-interface-list=!WAN action=drop comment="${T}"`,
  ];
  const fw = det.filterCount ? [...rules].reverse().map(r => c(`/ip firewall filter add ${r} place-before=0`, { fallback: `/ip firewall filter add ${r}` }))
                             : rules.map(r => c(`/ip firewall filter add ${r}`));
  const steps = [
    { id: 'backup', title: 'Save a backup of the current settings', cmds: [
      c('/system backup save name=xplobox-before-guest dont-encrypt=yes', { optional: true, fallback: '/system backup save name=xplobox-before-guest' }),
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
  delete det.filterCount;
  res.json(det);
}));

app.post('/api/guest/preview', setupGuard(async (req, res, conn) => {
  const plan = buildGuestPlan(req.body || {}, await detectGuest(conn));
  res.json({ errors: plan.errors, warnings: plan.warnings, network: plan.network || null, steps: plan.steps.map(s => ({ id: s.id, title: s.title, cmds: s.cmds.map(x => x.show) })) });
}));

async function removeGuest(conn, det) {
  const B = GUEST_BRIDGE, T = GUEST_TAG;
  const cmds = [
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
      await removeGuest(conn, { ...det, ports: [String(req.body.port)] });
      return res.status(500).json({ error: `Couldn't finish: ${step.title}. Nothing was left changed.`, steps: results });
    }
  }
  res.json({ success: true, network: plan.network, steps: results });
}));

app.post('/api/guest/disable', setupGuard(async (req, res, conn) => {
  const det = await detectGuest(conn);
  if (!det.enabled && !det.ports.length) return res.json({ success: true, results: [] });
  const results = await removeGuest(conn, det);
  res.json({ success: true, results });
}));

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
  builtOk = require('./build.js').ensureBuilt({ quiet: true });
} catch (err) {
  console.warn('Frontend build failed, falling back to in-browser compilation (needs internet):', err.message);
}

const VENDOR_FILES = {
  'react.production.min.js': path.join(__dirname, 'node_modules/react/umd/react.production.min.js'),
  'react-dom.production.min.js': path.join(__dirname, 'node_modules/react-dom/umd/react-dom.production.min.js'),
};
app.get('/vendor/:file', (req, res) => {
  const f = VENDOR_FILES[req.params.file];
  if (!f) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  res.sendFile(f);
});

// Logo files from the XploBox logo pack, served unchanged.
const BRAND_DIR = path.join(__dirname, 'assets', 'brand');
const BRAND_FILES = new Set(['favicon.ico', 'xplobox-favicon-32.png', 'xplobox-apple-touch-icon-180.png', 'xplobox-logo-transparent-1024.png', 'xplobox-icon-512.png']);
app.get('/favicon.ico', (req, res) => { res.setHeader('Cache-Control', 'public, max-age=86400'); res.sendFile(path.join(BRAND_DIR, 'favicon.ico')); });
app.get('/brand/:file', (req, res) => {
  if (!BRAND_FILES.has(req.params.file)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(BRAND_DIR, req.params.file));
});

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

if (builtOk) {
  app.use(express.static(DIST_DIR, { index: false, maxAge: 0 }));
}

app.get('/{*splat}', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Unknown API endpoint' });
  res.setHeader('Cache-Control', 'no-cache');
  if (builtOk) {
    res.setHeader('Content-Security-Policy', APP_CSP);
    return res.sendFile(path.join(DIST_DIR, 'index.html'));
  }
  res.sendFile(SOURCE_HTML);
});

// ========== ERROR HANDLING ==========

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ========== WEBSOCKET SERVER ==========

const wsClients = new Map();
const lastDataCache = new Map();
const MAX_CACHE_SIZE = 1000;
let cacheSize = 0;

class WebSocketManager {
  constructor(wss) {
    this.wss = wss;
    this.subscriptions = new Map();
    this.startBroadcaster();
  }

  addClient(sessionId, ws) {
    if (!wsClients.has(sessionId)) wsClients.set(sessionId, new Set());
    wsClients.get(sessionId).add(ws);
    if (!this.subscriptions.has(sessionId)) this.subscriptions.set(sessionId, new Set());
  }

  removeClient(sessionId, ws) {
    const clients = wsClients.get(sessionId);
    if (clients) {
      clients.delete(ws);
      if (clients.size === 0) {
        wsClients.delete(sessionId);
        this.subscriptions.delete(sessionId);
      }
    }
  }

  subscribe(sessionId, endpoint) {
    if (!this.subscriptions.has(sessionId)) this.subscriptions.set(sessionId, new Set());
    this.subscriptions.get(sessionId).add(endpoint);
  }

  async broadcast(sessionId, endpoint, data) {
    const clients = wsClients.get(sessionId);
    if (!clients || !data) return;

    const cacheKey = `${sessionId}:${endpoint}`;
    const currentStr = JSON.stringify(data);
    const cached = lastDataCache.get(cacheKey);

    if (cached && cached.str === currentStr) return; // no change

    lastDataCache.set(cacheKey, { str: currentStr });
    cacheSize++;
    if (cacheSize > MAX_CACHE_SIZE) {
      lastDataCache.delete(lastDataCache.keys().next().value);
      cacheSize--;
    }

    const message = JSON.stringify({ type: endpoint, timestamp: Date.now(), data });

    clients.forEach(ws => {
      if (ws.readyState === WebSocket.OPEN) {
        const subs = this.subscriptions.get(sessionId);
        if (subs && subs.has(endpoint)) {
          ws.send(message, err => { if (err) console.error('WS send error:', err); });
        }
      }
    });
  }

  startBroadcaster() {
    // unref: this timer alone must not keep Node running (tests import this module)
    this.broadcaster = setInterval(async () => {
      for (const [sessionId, conn] of connections.entries()) {
        if (!conn.isConnected) continue;

        // Map each WebSocket endpoint to the real data-fetcher
        const fetchers = [
          ['/api/system-stats',  () => fetchSystemStats(conn, sessionId)],
          ['/api/interfaces',    () => fetchInterfaces(conn)],
          ['/api/wan-status',    () => fetchWanStatus(conn)],
          ['/api/firewall',      () => fetchFirewall(conn)],
          ['/api/bandwidth',     () => fetchBandwidth(conn)],
          ['/api/dhcp-clients',  () => fetchDhcpClients(conn)],
          ['/api/wireless',      () => fetchWireless(conn)],
          ['/api/vpn',           () => fetchVpn(conn)],
          ['/api/logs',          () => fetchLogs(conn)],
        ];

        for (const [endpoint, fetcher] of fetchers) {
          try {
            const data = await fetcher();
            if (data != null) await this.broadcast(sessionId, endpoint, data);
          } catch (err) {
            // Don't crash the broadcaster if one endpoint fails
          }
        }

        // Server-side threshold alert checker
        try {
          const cfg = loadNotifConfig();
          if (cfg.type !== 'none') {
            const sh = statsHistory.get(sessionId);
            const COOLDOWN = 5 * 60 * 1000;
            const now = Date.now();
            const check = (key, condition, msg) => {
              if (condition && (now - (alertCooldowns.get(key) || 0)) > COOLDOWN) {
                alertCooldowns.set(key, now);
                sendNotification(msg).catch(() => {});
              }
            };
            if (sh) {
              const lastCpu = sh.cpu[sh.cpu.length - 1] || 0;
              const lastMem = sh.memory[sh.memory.length - 1] || 0;
              check('cpu-high', cfg.events?.cpuHigh && lastCpu >= (cfg.thresholds?.cpu || 90),    `⚠️ CPU at ${lastCpu}% (threshold: ${cfg.thresholds?.cpu || 90}%)`);
              check('mem-high', cfg.events?.memHigh && lastMem >= (cfg.thresholds?.memory || 95), `⚠️ Memory at ${lastMem}% (threshold: ${cfg.thresholds?.memory || 95}%)`);
            }
          }
        } catch {}
      }
    }, 5000);
    this.broadcaster.unref();
  }
}

let wsManager;

// ========== STARTUP ==========

const PORT = parseInt(process.env.PORT, 10) || 4444;
// Default: only this computer can open XploBox. The router password travels from the
// browser to XploBox on every login, so LAN access over plain HTTP is an explicit opt-in.
const HOST = process.env.HOST || '127.0.0.1';
const LAN_WARNING = 'Anyone on this network can see the router password while you log in over HTTP.';

// Optional HTTPS with your own certificate: XPLOBOX_TLS_CERT and XPLOBOX_TLS_KEY (PEM files).
// Never required for localhost. Create a self-signed pair with:
//   openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=xplobox" -keyout key.pem -out cert.pem
function createServer() {
  const certFile = process.env.XPLOBOX_TLS_CERT, keyFile = process.env.XPLOBOX_TLS_KEY;
  if (certFile && keyFile) {
    return https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }, app);
  }
  return http.createServer(app);
}
const server = createServer();
const USING_TLS = server instanceof https.Server;
const wss = new WebSocket.Server({ server, path: '/ws' });

wsManager = new WebSocketManager(wss);

// WebSocket auth: the session id comes in the FIRST message ({action:'auth', sessionId}),
// never in the URL, where it would end up in logs, history and Referer headers.
const WS_AUTH_TIMEOUT = 5000;
wss.on('connection', (ws, req) => {
  // Refuse cross-site WebSocket connections (another website opened in the browser).
  // Same Host/Origin rules as HTTP (DNS rebinding, other websites).
  if (!isAllowedHostHeader(req.headers.host)) { ws.close(4003, 'Host not allowed'); return; }
  const origin = req.headers.origin;
  if (origin && !isSameOrigin(origin, req.headers.host)) { ws.close(4003, 'Origin not allowed'); return; }

  const url = new URL(req.url, 'http://localhost');
  if (url.searchParams.has('sessionId')) {
    ws.close(4001, 'Session id in URL not allowed; send it in the first message');
    return;
  }

  let sessionId = null;
  ws.isAlive = true;
  const authTimer = setTimeout(() => { if (!sessionId) ws.close(4001, 'Authentication timeout'); }, WS_AUTH_TIMEOUT);
  authTimer.unref();

  ws.on('message', (msg) => {
    let data;
    try { data = JSON.parse(msg); } catch { return; }
    if (!sessionId) {
      if (data && data.action === 'auth' && typeof data.sessionId === 'string' && sessions.has(data.sessionId)) {
        sessionId = data.sessionId;
        clearTimeout(authTimer);
        ws.sessionId = sessionId;
        wsManager.addClient(sessionId, ws);
        ws.send(JSON.stringify({ type: 'auth-ok' }));
      } else {
        ws.close(4001, 'Invalid session');
      }
      return;
    }
    if (data.action === 'subscribe' && typeof data.endpoint === 'string') {
      wsManager.subscribe(sessionId, data.endpoint);
      ws.send(JSON.stringify({ type: 'subscribed', endpoint: data.endpoint }));
    }
  });

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('close', () => { clearTimeout(authTimer); if (sessionId) wsManager.removeClient(sessionId, ws); });
  ws.on('error', (err) => { console.error('WS error:', err.message); });
});

function lanAddresses() {
  const out = [];
  for (const list of Object.values(require('os').networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

function isLoopbackHost(h) { return h === '127.0.0.1' || h === 'localhost' || h === '::1'; }

function start(port = PORT, host = HOST) {
  // Heartbeat: drop dead connections
  const hb = setInterval(() => {
    wss.clients.forEach(ws => {
      if (!ws.isAlive) { ws.terminate(); return; }
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);
  hb.unref();

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      const scheme = USING_TLS ? 'https' : 'http';
      console.log(`XploBox is running.`);
      console.log(`  On this computer:  ${scheme}://localhost:${actual}`);
      if (isLoopbackHost(host)) {
        console.log('  Local-only mode: other devices cannot open it. (Use HOST=0.0.0.0 or install --lan for phones/tablets.)');
      } else {
        const ips = (host === '0.0.0.0' || host === '::') ? lanAddresses() : [host];
        for (const ip of ips) console.log(`  On your network:   ${scheme}://${ip}:${actual}`);
        if (!USING_TLS) console.warn(`  WARNING: LAN mode over HTTP. ${LAN_WARNING}`);
      }
      resolve(server);
    });
  });
}

module.exports = { app, server, start, _internals: {
  rosEscape, rosToken, normMac, isValidRouterHost, buildL7Regexp, _cliTokenize, buildMultiWanPlan, buildMultiWanRemoval, noteTargetFailure, isAllowedHostHeader, isSameOrigin, parseTerse, parseRouterOSKeyValue, parseRouterOSOutput, buildSetupPlan, buildGuestPlan, protectCmds,
  parseCidr, ipToInt, intToIp, isPrivateIp, parseVersion, versionNewer, parseSize, legacyRenameText, legacyRenameRow,
} };

if (require.main === module) {
  start().catch(err => {
    if (err.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Is XploBox already running? Set PORT=xxxx to use another port.`);
    else console.error('Failed to start:', err.message);
    process.exit(1);
  });
}
