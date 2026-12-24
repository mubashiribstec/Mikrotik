'use strict';
/*
 * Connection to a router by MAC address: works without any IP address on the router and past
 * its IP firewall, as long as this computer is on the same cable or switch.
 *
 * It speaks MikroTik's MAC-Telnet protocol (UDP broadcast, port 20561) and drives the router's
 * console through it:
 *   packets     22-byte header, a counter per direction, one unanswered packet at a time
 *   login       EC-SRP5 (RouterOS 6.43 and newer): the password itself is never sent and can't be
 *               guessed from a recording. The old MD5 login only if the user allowed it.
 *   after login the text is NOT encrypted. Everybody on the same network segment can read it.
 *
 * Written from the public protocol descriptions; no code was copied. No extra packages.
 */
const crypto = require('crypto');
const dgram = require('dgram');
const os = require('os');

// Tests point these at a mock router on this computer.
const settings = { port: 20561, listenPort: 20561, links: null, startWaits: [500, 800, 1200, 2000, 2000], resend: [60, 120, 250, 500, 800, 1200, 1500, 2000, 2000], commandMs: 25000, loginMs: 20000, silentMs: 7000 };

// ---------- EC-SRP5: Curve25519, y^2 = x^3 + 486662x^2 + x ----------
const P = 2n ** 255n - 19n;
const ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
const A = 486662n;
const mod = (n) => { const r = n % P; return r < 0n ? r + P : r; };
const power = (b, e) => { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = r * b % P; b = b * b % P; e >>= 1n; } return r; };
function inverse(n) {
  let [a, b, x, y] = [mod(n), P, 1n, 0n];
  while (b) { const q = a / b; [a, b] = [b, a - q * b]; [x, y] = [y, x - q * y]; }
  return mod(x);
}
const SQRT_M1 = power(2n, (P - 1n) / 4n);
function squareRoot(n) {
  n = mod(n);
  let r = power(n, (P + 3n) / 8n);
  if (r * r % P !== n) r = r * SQRT_M1 % P;
  return r * r % P === n ? r : null;
}
// Points are [x, y]; null is the point at infinity.
function addPoints(p, q) {
  if (!p) return q;
  if (!q) return p;
  if (p[0] === q[0] && mod(p[1] + q[1]) === 0n) return null;
  const slope = p[0] === q[0] ? mod((3n * p[0] * p[0] + 2n * A * p[0] + 1n) * inverse(2n * p[1])) : mod((q[1] - p[1]) * inverse(q[0] - p[0]));
  const x = mod(slope * slope - A - p[0] - q[0]);
  return [x, mod(slope * (p[0] - x) - p[1])];
}
function multiply(k, p) { let r = null; while (k > 0n) { if (k & 1n) r = addPoints(r, p); p = addPoints(p, p); k >>= 1n; } return r; }
// The point with this x whose y is odd (or even); null when x is not on the curve.
function pointAt(x, odd) {
  x = mod(x);
  const y = squareRoot(x * x * x + A * x * x + x);
  if (y === null) return null;
  return [x, (y & 1n) === (odd ? 1n : 0n) ? y : mod(-y)];
}
const BASE = pointAt(9n, false);
const toInt = (buf) => BigInt('0x' + (buf.toString('hex') || '0'));
const toBytes = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const sha256 = (...parts) => { const h = crypto.createHash('sha256'); parts.forEach(p => h.update(p)); return h.digest(); };

// RouterOS leaves out the zeros in front of two numbers before it hashes them: the shared number
// (1 login in 128 has one) and the start of blindPoint (1 user in 256, who could then never log in).
// Everything else keeps them. Checked on RouterOS 6.49, 7.16 and 7.25 (test/chr/maclogin.js).
function withoutZeros(b) { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; return b.subarray(i); }

function publicKey(secret) { const p = multiply(toInt(secret), BASE); return { x: toBytes(p[0]), odd: Number(p[1] & 1n) }; }
// A point that depends on the password check value and has no known multiple of the base.
function blindPoint(x, odd) {
  for (let seed = toInt(sha256(x)); ; seed++) { const p = pointAt(toInt(sha256(withoutZeros(toBytes(seed)))), odd); if (p) return p; }
}
const passwordSecret = (user, password, salt) => sha256(salt, sha256(Buffer.from(`${user}:${password}`, 'utf8')));

// What the client sends to show it knows the password.
function loginProof({ user, password, salt, secret, own, server, serverOdd }) {
  const theirs = pointAt(toInt(server), serverOdd);
  if (!theirs) throw new Error('The router sent an invalid login key');
  const v = passwordSecret(user, password, salt);
  const both = sha256(own, server);
  const base = addPoints(theirs, blindPoint(publicKey(v).x, true));
  const shared = multiply((toInt(v) * toInt(both) + toInt(secret)) % ORDER, base);
  if (!shared) throw new Error('The router sent an invalid login key');
  return sha256(both, withoutZeros(toBytes(shared[0])));
}
const oldLoginProof = (password, salt) => Buffer.concat([Buffer.from([0]), crypto.createHash('md5').update(Buffer.concat([Buffer.from([0]), Buffer.from(password, 'utf8'), salt])).digest()]);

// ---------- Packets ----------
const TYPE = { start: 0, data: 1, ack: 2, end: 255 };
const FIELD = { begin: 0, key: 1, proof: 2, user: 3, terminal: 4, width: 5, height: 6, done: 9 };
const MAGIC = Buffer.from([0x56, 0x34, 0x12, 0xff]);
const CLIENT = 0x0015;
const HEADER = 22;
const macBytes = (mac) => Buffer.from(mac.replace(/[:-]/g, ''), 'hex');

function packet({ type, from, to, session, counter, body = Buffer.alloc(0), fromServer = false }) {
  const h = Buffer.alloc(HEADER);
  h[0] = 1; h[1] = type; from.copy(h, 2); to.copy(h, 8);
  h.writeUInt16BE(fromServer ? CLIENT : session, 14); h.writeUInt16BE(fromServer ? session : CLIENT, 16);
  h.writeUInt32BE(counter >>> 0, 18);
  return Buffer.concat([h, body]);
}
function readPacket(msg) {
  if (msg.length < HEADER || msg[0] !== 1) return null;
  const a = msg.readUInt16BE(14), b = msg.readUInt16BE(16);
  return { type: msg[1], from: msg.subarray(2, 8), to: msg.subarray(8, 14), session: a === CLIENT ? b : a, counter: msg.readUInt32BE(18), body: msg.subarray(HEADER) };
}
function field(type, data = Buffer.alloc(0)) {
  const h = Buffer.alloc(9); MAGIC.copy(h); h[4] = type; h.writeUInt32BE(data.length, 5);
  return Buffer.concat([h, data]);
}
// Control fields first, then plain terminal text.
function readFields(body) {
  const fields = [];
  let i = 0;
  while (body.length - i >= 9 && body.subarray(i, i + 4).equals(MAGIC)) {
    const len = body.readUInt32BE(i + 5);
    if (i + 9 + len > body.length) break;
    fields.push({ type: body[i + 4], data: body.subarray(i + 9, i + 9 + len) }); i += 9 + len;
  }
  return { fields, text: body.subarray(i) };
}
const u16le = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };

// ---------- Network: one listener for all sessions, one sender per network card ----------
function localLinks() {
  if (settings.links) return settings.links;
  const links = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.internal || (a.family !== 'IPv4' && a.family !== 4) || !a.mac || /^(00:){5}00$/.test(a.mac)) continue;
      const ip = a.address.split('.').map(Number), mask = a.netmask.split('.').map(Number);
      // macOS only sends a broadcast through the right card when it is the network's own one.
      const send = process.platform === 'darwin' ? ip.map((o, i) => (o & mask[i]) | (~mask[i] & 255)).join('.') : '255.255.255.255';
      links.push({ name, address: a.address, netmask: a.netmask, mac: a.mac.toUpperCase(), send });
    }
  }
  return links;
}

const hub = { sessions: new Set(), opening: null, all: null, links: [] };
function bindSocket(port, address) {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.once('error', (e) => { try { s.close(); } catch {} reject(e); });
    s.bind(port, address, () => {
      s.removeAllListeners('error'); s.on('error', () => {});
      try { s.setBroadcast(true); } catch {}
      s.on('message', (msg) => { const p = readPacket(msg); if (p) for (const c of [...hub.sessions]) c._receive(p); });
      resolve(s);
    });
  });
}
async function openHub() {
  const all = await bindSocket(settings.listenPort, '0.0.0.0').catch(() => bindSocket(0, '0.0.0.0'));
  hub.all = all; hub.links = [];
  await refreshLinks();
}
// One link per network card. The card's address can change while we are connected (the router
// just started its DHCP server, for example), so links are updated in place.
async function refreshLinks() {
  const now = localLinks(), all = hub.all;
  for (const l of now.filter((x, i) => now.findIndex(y => y.mac === x.mac) === i)) {
    let link = hub.links.find(x => x.mac === l.mac);
    if (link && now.some(x => x.mac === link.mac && x.address === link.address)) continue;
    if (!link) { link = { macBuf: macBytes(l.mac) }; hub.links.push(link); }
    // Sending from the card's own address is what makes the broadcast leave through that card.
    const s = await bindSocket(all.address().port, l.address).catch(() => null);
    if (hub.all !== all) { if (s) s.close(); return; } // closed meanwhile
    const old = link.socket;
    Object.assign(link, l, { socket: s, write: (buf) => { try { (s || all).send(buf, settings.port, l.send, () => {}); } catch {} } });
    if (old) try { old.close(); } catch {}
  }
}
let refreshing = null;
const refreshSoon = () => { refreshing ||= refreshLinks().catch(() => {}).finally(() => { refreshing = null; }); return refreshing; };
async function joinHub(session) {
  hub.sessions.add(session);
  const first = !hub.opening;
  hub.opening ||= openHub();
  try { await hub.opening; if (!first) await refreshSoon(); } catch (e) { leaveHub(session); throw e; }
}
function leaveHub(session) {
  if (!hub.sessions.delete(session) || hub.sessions.size) return;
  const sockets = [hub.all, ...hub.links.map(l => l.socket)].filter(Boolean);
  hub.all = null; hub.links = []; hub.opening = null;
  // Let the last packet (the goodbye) leave first.
  setTimeout(() => sockets.forEach(s => { try { s.close(); } catch {} }), 50);
}

// ---------- Console text ----------
const WIDTH = 511, HEIGHT = 4098;
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*\x07|[()#][A-Za-z0-9]|[=>78A-Z])/g;
const ANSI_PART = /\x1b(?:\[[0-9;?]*[ -/]*|\][^\x07]*|[()#])?$/;
const PROMPT = /(?:^|\n)\[[^\n\]]*@[^\n]*\] ?(?:<SAFE> ?)?(?:\/[^\n>]*)?> ?$/;
const PAGER = /-- \[Q quit\|[^\]\n]*\]/;
// RouterOS writes important log lines into every open console, also in the middle of an answer.
const LOG_NOISE = /^(?:(?:[a-z]{3}\/\d\d(?:\/\d{4})?|\d{4}-\d\d-\d\d) )?\d\d:\d\d:\d\d (?=[a-z0-9,-]*\b(?:critical|error)\b)[a-z0-9,-]+ .*(?:\n|$)/gm;

// Text as it stands on the screen: a carriage return goes back to the start of the line.
function screenText(s) {
  return s.replace(/\r+\n/g, '\n').split('\n').map(l => { if (!l.includes('\r')) return l; const parts = l.split('\r').filter(Boolean); return parts.length ? parts[parts.length - 1] : ''; }).join('\n');
}
// Long rows that the console broke at its right edge belong together again.
function joinWrapped(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.length && prev.length % WIDTH === 0 && line && !/^\s*\d+\s/.test(line)) out[out.length - 1] = prev + line;
    else out.push(line);
  }
  return out.join('\n');
}
// Several lines become one console line; a tab would start completion, so it becomes a space.
function oneLine(command) {
  return command.replace(/\r/g, '').split('\n').filter(l => !/^\s*#/.test(l)).join('\n').replace(/\\\n\s*/g, '').replace(/\n+/g, '; ')
    .replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
}

const LOST = 'The MAC connection to the router was lost';

// The number of a connection. The router may still be closing the one that ended a moment ago,
// so a number does not come back until many others were used.
const usedNumbers = new Set();
function freshNumber() {
  let n; do n = crypto.randomInt(1, 65536); while (usedNumbers.has(n));
  usedNumbers.add(n);
  if (usedNumbers.size > 5000) usedNumbers.delete(usedNumbers.values().next().value);
  return n;
}

class MacConsole {
  constructor({ mac, username, password, allowOldLogin = false }) {
    Object.assign(this, { mac, username, password, allowOldLogin });
    this.target = macBytes(mac);
    this.session = freshNumber();
    this.state = 'new';
    this.sent = 0; this.lastIn = -1; this.lastLen = 0; this.gap = null;
    this.out = []; this.waiting = null;
    this.jobs = []; this.job = null; this.seq = 0;
    this.text = ''; this.part = ''; this.link = null; this.onClose = () => {};
    this.decoder = new TextDecoder('utf-8');
  }

  // ---------- transport ----------
  _write(type, counter, body, link = this.link) {
    if (link) link.write(packet({ type, from: link.macBuf, to: this.target, session: this.session, counter, body }));
  }
  _queue(body) { this.out.push(body); this._next(); }
  _next() {
    if (this.waiting || !this.out.length || this.state === 'closed') return;
    const body = this.out.shift();
    const counter = this.sent;
    this.sent = (this.sent + body.length) >>> 0;
    const w = this.waiting = { until: this.sent, tries: 0, timer: null };
    const send = () => {
      if (w.tries > settings.resend.length) return this._closed(new Error(LOST));
      if (w.tries >= 3) refreshSoon(); // no answer: did this computer's address change?
      this._write(TYPE.data, counter, body);
      w.timer = setTimeout(send, settings.resend[Math.min(w.tries++, settings.resend.length - 1)]);
    };
    send();
  }
  _receive(p) {
    if (this.state === 'closed' || p.session !== this.session || !p.from.equals(this.target)) return;
    const link = this.link || hub.links.find(l => l.macBuf.equals(p.to));
    if (!link || !link.macBuf.equals(p.to)) return;
    this.lastHeard = Date.now();
    if (p.type === TYPE.end) { this._write(TYPE.end, this.sent, undefined, link); return this._closed(new Error(LOST), true); }
    if (p.type === TYPE.ack) {
      if (this.state === 'start') { this.link = link; return this._hello(); }
      if (this.waiting && p.counter === this.waiting.until) { clearTimeout(this.waiting.timer); this.waiting = null; this._next(); }
      return;
    }
    if (p.type !== TYPE.data || !this.link) return;
    const wrapped = this.lastIn - p.counter > 0x7fffffff;
    if (p.counter <= this.lastIn && !wrapped) return this._write(TYPE.ack, p.counter + p.body.length); // seen before
    const expected = this.lastIn < 0 ? p.counter : (this.lastIn + this.lastLen) >>> 0;
    if (p.counter !== expected) {
      // One packet is missing. Without our answer the router sends it again.
      this.gap = this.gap && this.gap.counter === p.counter ? { counter: p.counter, n: this.gap.n + 1 } : { counter: p.counter, n: 1 };
      if (this.gap.n < 4) return;
      if (this.job) this.job.damaged = true;
    }
    this.gap = null;
    this._write(TYPE.ack, p.counter + p.body.length);
    this.lastIn = p.counter; this.lastLen = p.body.length;
    const { fields, text } = readFields(p.body);
    for (const f of fields) this._field(f);
    if (text.length) this._text(this.decoder.decode(text, { stream: true }));
  }

  // ---------- login ----------
  async connect() {
    this.state = 'start';
    try { await joinHub(this); } catch (e) { this.state = 'closed'; throw new Error(`Could not open the network for a MAC connection: ${e.message}`); }
    if (!hub.links.length) { this._closed(new Error('This computer has no active network connection. Plug it into the MikroTik with a cable.')); throw this.error; }
    return new Promise((resolve, reject) => {
      const tooLong = () => this._closed(new Error('The router did not finish the login in time'));
      this.login = { resolve, reject, timer: setTimeout(tooLong, settings.loginMs) };
      // It answered, and then nothing more came, not even a repeated packet.
      this.silent = setInterval(() => { if (this.state !== 'start' && Date.now() - this.lastHeard > settings.silentMs) tooLong(); }, Math.min(500, settings.silentMs / 4));
      let n = 0;
      const start = () => {
        if (this.state !== 'start') return;
        if (n >= settings.startWaits.length) return this._closed(Object.assign(new Error('No answer to the MAC address'), { noAnswer: true }));
        for (const l of hub.links) this._write(TYPE.start, 0, undefined, l);
        this.startTimer = setTimeout(start, settings.startWaits[n++]);
      };
      start();
    });
  }
  // c, t: no colours and no terminal detection; then the size, so nothing is cut or paged.
  get loginName() { return `${this.username}+ct${WIDTH}w${HEIGHT}h`; }
  _hello() {
    clearTimeout(this.startTimer);
    for (const l of hub.links) if (l !== this.link) this._write(TYPE.end, 0, undefined, l); // a second path to the same router
    this.state = 'login';
    this.secret = crypto.randomBytes(32);
    this.own = publicKey(this.secret);
    this._queue(Buffer.concat([field(FIELD.begin), field(FIELD.key, Buffer.concat([Buffer.from(this.loginName, 'utf8'), Buffer.from([0]), this.own.x, Buffer.from([this.own.odd])]))]));
  }
  _field(f) {
    if (f.type === FIELD.key && this.state === 'login' && !this.proved) {
      let proof;
      if (f.data.length === 49) {
        try { proof = loginProof({ user: this.username, password: this.password, salt: f.data.subarray(33), secret: this.secret, own: this.own.x, server: f.data.subarray(0, 32), serverOdd: f.data[32] }); }
        catch (e) { return this._closed(e); }
      } else if (f.data.length === 16) {
        // A recording of the old login can be used to guess the password, and anybody can ask for it.
        if (!this.allowOldLogin) return this._closed(Object.assign(new Error('Old login'), { oldLogin: true }));
        proof = oldLoginProof(this.password, f.data);
      } else return this._closed(new Error('invalid user name or password'));
      this.proved = true;
      this._queue(Buffer.concat([field(FIELD.proof, proof), field(FIELD.user, Buffer.from(this.loginName, 'utf8')), field(FIELD.terminal, Buffer.from('vt102')), field(FIELD.width, u16le(WIDTH)), field(FIELD.height, u16le(HEIGHT))]));
    } else if (f.type === FIELD.done && this.state === 'login') this.state = 'console';
  }

  // ---------- console ----------
  _text(chunk) {
    let s = this.part + chunk;
    this.part = (ANSI_PART.exec(s) || [''])[0];
    if (this.part) s = s.slice(0, -this.part.length);
    if (s.includes('\x1b[6n')) this._queue(Buffer.from(`\x1b[${HEIGHT};${WIDTH}R`));
    if (s.includes('\x1b[c') || s.includes('\x1bZ')) this._queue(Buffer.from('\x1b[?6c'));
    this.text += s.replace(ANSI, '').replace(/[\x00\x07]/g, '');
    if (this.login) this._loginText(); else if (this.job) this._jobText(); else this.text = '';
  }
  _loginText() {
    const t = screenText(this.text);
    // Only at the very start: after a good login RouterOS shows old warnings, such as
    // "… system,error,critical login failure for user x", to a user it has not shown them to.
    if (/^\s*(?:login failed|incorrect user|invalid user)/i.test(t)) return this._closed(new Error('invalid user name or password'));
    const said = (re, answer) => { if (re.test(t)) { this.text = ''; this._queue(Buffer.from(answer)); return true; } return false; };
    if (said(/software license\?[^\n]*$/i, 'n')) return;
    // "r" here would remove the router's default settings: only ever "any other key".
    if (said(/(?:any other key|any key)[^\n]*\n*$/i, '\r')) return;
    if (said(/new password> ?$/i, '\x03')) { this.passwordAsked = true; return; }
    clearTimeout(this.promptTimer);
    if (PROMPT.test(t)) this.promptTimer = setTimeout(() => {
      if (!this.login) return;
      const { resolve, timer } = this.login;
      clearTimeout(timer); clearInterval(this.silent); this.login = null; this.password = null; this.text = '';
      this.alive = setInterval(async () => { await refreshSoon(); this._write(TYPE.ack, (this.lastIn + this.lastLen) >>> 0); }, 10000); this.alive.unref();
      resolve();
    }, 150);
  }

  /*
   * Run one command and resolve to the text it printed. The command is wrapped so that its answer
   * starts after a marker; the marker is written in two halves, so the echo of our own typing is
   * never mistaken for it. The answer ends where the router shows its prompt again.
   */
  exec(command, { answer, onData, timeoutMs = settings.commandMs } = {}) {
    if (this.state !== 'console' || this.login) return Promise.reject(new Error(LOST));
    let job;
    const promise = new Promise((resolve, reject) => { job = { command: oneLine(command), answer, onData, timeoutMs, resolve, reject, shown: 0 }; });
    this.jobs.push(job); this._runNext();
    return Object.assign(promise, { stop: () => this._stop(job), started: () => this.job === job || !this.jobs.includes(job) });
  }
  _runNext() {
    if (this.job || !this.jobs.length || this.state !== 'console') return;
    const job = this.job = this.jobs.shift();
    job.id = `${crypto.randomBytes(3).toString('hex')}${(this.seq++).toString(36)}`;
    this.text = '';
    if (job.timeoutMs) job.timer = setTimeout(() => { this._settle(job, new Error(`The router did not answer within ${Math.round(job.timeoutMs / 1000)} s`)); this._stop(job); }, job.timeoutMs);
    const line = Buffer.from(`{ :put ("XB"."${job.id}"); ${job.command} }\r`, 'utf8');
    for (let i = 0; i < line.length; i += 1000) this._queue(line.subarray(i, i + 1000));
  }
  _stop(job) {
    if (job !== this.job) { const i = this.jobs.indexOf(job); if (i >= 0) { this.jobs.splice(i, 1); this._settle(job, null, ''); } return; }
    if (job.stopped) return;
    job.stopped = true;
    this._queue(Buffer.from('\x03'));
    job.stopTimer = setTimeout(() => { if (this.job === job) this._closed(new Error(LOST)); }, 5000);
  }
  _jobText() {
    const job = this.job;
    if (!job.began) {
      const at = new RegExp(`(?:^|[\\r\\n])\\s*XB${job.id}\\r*\\n`).exec(this.text);
      if (at) { job.began = true; this.text = this.text.slice(at.index + at[0].length); }
    }
    clearTimeout(job.quiet);
    let t = screenText(this.text);
    if (!job.began) {
      // The router refused the line as a whole (a typing error): it only prints the reason.
      const end = PROMPT.exec(t), before = end ? t.slice(0, end.index) : '';
      const echoed = t.includes(`"XB"."${job.id}"`);
      if (end && job.stopped) job.quiet = setTimeout(() => this._finish(job, ''), 300);
      else if (end && (echoed ? before.includes('\n') : before.trim())) job.quiet = setTimeout(() => this._finish(job, refusalText(before)), echoed ? 300 : 2000);
      return;
    }
    const page = PAGER.exec(t);
    if (page) { this._queue(Buffer.from(/pause/i.test(page[0]) ? 'q' : 'd')); this.text = this.text.replace(PAGER, ''); t = screenText(this.text); }
    if (job.answer && /\[y\/n\][:?]? ?$/i.test(t)) { this._queue(Buffer.from(job.answer.trim())); job.answer = null; }
    const end = PROMPT.exec(t);
    if (end) return this._finish(job, t.slice(0, end.index + (end[0][0] === '\n' ? 1 : 0)));
    // Pass on what is certain: whole lines only, since the last one may still become the prompt.
    if (job.onData) this._show(job, t.slice(0, t.lastIndexOf('\n') + 1));
  }
  _show(job, text) { const clean = text.replace(LOG_NOISE, ''); if (clean.length > job.shown) { job.onData(clean.slice(job.shown)); job.shown = clean.length; } }
  _finish(job, text) {
    if (this.job !== job) return;
    clearTimeout(job.stopTimer);
    let out = /^\/?log\b|^\/log /.test(job.command) ? text : text.replace(LOG_NOISE, '');
    if (/\bterse\b/.test(job.command)) out = joinWrapped(out);
    if (!out.trim()) out = '';
    if (job.onData && !job.settled) this._show(job, text);
    this._settle(job, job.damaged ? new Error('Part of the router\'s answer was lost on the way. Try again.') : null, out);
    this.job = null; this.text = '';
    this._runNext();
  }
  _settle(job, error, value) {
    if (job.settled) return;
    job.settled = true; clearTimeout(job.timer); clearTimeout(job.quiet);
    if (error) job.reject(error); else job.resolve(value);
  }

  close() { this.unwanted = true; if (this.state !== 'closed') { this._write(TYPE.end, this.sent); this._closed(new Error(LOST), true); } }
  _closed(error, quiet = false) {
    if (this.state === 'closed') return;
    const early = this.login && this.state !== 'start';
    if (!quiet) { for (const l of this.link ? [this.link] : []) this._write(TYPE.end, this.sent, undefined, l); }
    // The router ends the connection by itself after a wrong password.
    const refused = early && quiet && this.proved && !this.unwanted;
    this.error = refused ? new Error('invalid user name or password') : error;
    // The router let go of the login without saying that the password is wrong: worth a second try.
    this.error.again = !!early && !refused && !this.unwanted && (error.message === LOST || /in time$/.test(error.message));
    this.state = 'closed'; this.password = null; this.secret = null;
    for (const t of [this.startTimer, this.promptTimer, this.waiting && this.waiting.timer, this.login && this.login.timer]) clearTimeout(t);
    clearInterval(this.alive); clearInterval(this.silent);
    if (this.job) clearTimeout(this.job.stopTimer);
    const jobs = [this.job, ...this.jobs].filter(Boolean);
    this.job = null; this.jobs = [];
    leaveHub(this);
    if (this.login) { const { reject } = this.login; this.login = null; reject(this.error); }
    for (const j of jobs) this._settle(j, new Error(LOST));
    this.onClose();
  }
}

// Logs in. A busy router sometimes forgets a login halfway; a new connection then works at once.
// Only one more try, and never after a wrong password. prepare(console) runs before each try.
async function openConsole(options, prepare = () => {}) {
  for (let n = 1; ; n++) {
    const con = new MacConsole(options); prepare(con, n);
    try { await con.connect(); return con; } catch (e) { if (!e.again || n > 1) throw e; }
  }
}

// The reason a whole line was refused, without the column number of our wrapped line.
function refusalText(t) {
  const lines = t.split('\n').map(l => l.trim()).filter(Boolean);
  const at = lines.findIndex(l => /^(syntax error|bad command|expected |unexpected|no such|input does not match|invalid |ambiguous|missing |unknown |not enough permissions|failure:)/i.test(l));
  return (at < 0 ? 'failure: the router did not run the command' : lines.slice(at).join('\n').replace(/ ?\(line \d+ column \d+\)/g, '')) + '\n';
}

module.exports = { MacConsole, openConsole, settings, localLinks, _test: { P, ORDER, BASE, addPoints, multiply, pointAt, blindPoint, publicKey, passwordSecret, loginProof, oldLoginProof, packet, readPacket, field, readFields, screenText, joinWrapped, oneLine, toInt, toBytes, sha256, TYPE, FIELD, PROMPT, hub } };
