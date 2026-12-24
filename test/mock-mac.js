'use strict';
/*
 * A router that answers MAC-Telnet: the server half of the protocol, written separately from
 * lib/mac-telnet.js. The curve is calculated in its short Weierstrass form here, so a mistake
 * in the client's formulas can't hide behind the same mistake in the test.
 * Commands run on a startMockRouter() configuration.
 */
const crypto = require('crypto');
const dgram = require('dgram');

const P = (1n << 255n) - 19n;
const m = (n) => ((n % P) + P) % P;
const pow = (b, e) => { let r = 1n; b = m(b); for (; e; e >>= 1n) { if (e & 1n) r = r * b % P; b = b * b % P; } return r; };
const inv = (n) => pow(n, P - 2n);
const SHIFT = m(486662n * inv(3n));
const WA = m((3n - 486662n ** 2n) * inv(3n)); // a of the Weierstrass form
const add = (p, q) => {
  if (!p || !q) return p || q;
  if (p.x === q.x && m(p.y + q.y) === 0n) return null;
  const l = p.x === q.x ? m((3n * p.x * p.x + WA) * inv(2n * p.y)) : m((q.y - p.y) * inv(q.x - p.x));
  const x = m(l * l - p.x - q.x);
  return { x, y: m(l * (p.x - x) - p.y) };
};
const mul = (k, p) => { let r = null; for (const bit of k.toString(2)) { r = add(r, r); if (bit === '1') r = add(r, p); } return r; };
const lift = (mx, odd) => {
  mx = m(mx); const yy = m(mx ** 3n + 486662n * mx * mx + mx);
  let y = pow(yy, (P + 3n) / 8n); if (m(y * y) !== yy) y = m(y * pow(2n, (P - 1n) / 4n)); if (m(y * y) !== yy) return null;
  if ((y & 1n) !== BigInt(odd)) y = P - y;
  return { x: m(mx + SHIFT), y };
};
const out = (p) => [Buffer.from(m(p.x - SHIFT).toString(16).padStart(64, '0'), 'hex'), Number(p.y & 1n)];
const int = (b) => BigInt('0x' + b.toString('hex'));
const sha = (...b) => crypto.createHash('sha256').update(Buffer.concat(b)).digest();
const G = lift(9n, 0);
const hidden = (x) => { let s = int(sha(x)); for (;;) { const h = s.toString(16), p = lift(int(sha(Buffer.from(h.length % 2 ? `0${h}` : h, 'hex'))), 0); if (p) return p; s++; } };

const MAGIC = Buffer.from('563412ff', 'hex');
const cp = (t, d = Buffer.alloc(0)) => { const h = Buffer.alloc(9); MAGIC.copy(h); h[4] = t; h.writeUInt32BE(d.length, 5); return Buffer.concat([h, d]); };

/*
 * opts: user, password, oldLogin (RouterOS before 6.43), license / newPassword / defaults (first
 * login questions), silent (never answers), loss (every n-th packet in each direction is
 * dropped), twice (every packet is sent twice), color, noise (a log line in the middle),
 * forget / forgetLate (so many connections get no more answer, before or after the password).
 */
function startMockMac(router, opts = {}) {
  const o = { mac: '48:A9:8A:00:00:01', user: 'admin', password: 'test', prompt: '[admin@MikroTik] > ', ...opts };
  const me = Buffer.from(o.mac.replace(/:/g, ''), 'hex');
  const sock = dgram.createSocket('udp4');
  const clients = new Map(), log = [], typed = [], ended = [];
  const count = { in: 0, out: 0, started: 0 };

  function client(key, from, session, to) {
    const c = { state: 'new', in: 0, sent: 0, queue: [], waiting: null, line: '', name: '', columns: 80, ask: null };
    const raw = (type, counter, body = Buffer.alloc(0)) => {
      const h = Buffer.alloc(22); h[0] = 1; h[1] = type; me.copy(h, 2); from.copy(h, 8);
      h.writeUInt16BE(0x15, 14); h.writeUInt16BE(session, 16); h.writeUInt32BE(counter >>> 0, 18);
      for (let i = 0; i < (o.twice ? 2 : 1); i++) { if (o.loss && ++count.out % o.loss === 0) continue; sock.send(Buffer.concat([h, body]), to.port, to.address, () => {}); }
    };
    const next = () => {
      if (c.waiting || !c.queue.length) return;
      const body = c.queue.shift(), at = c.sent; c.sent += body.length;
      const send = () => raw(1, at, body);
      c.waiting = { until: c.sent, timer: setInterval(send, 60) }; send();
    };
    const send = (body) => { for (let i = 0; i < body.length; i += 1100) c.queue.push(body.subarray(i, i + 1100)); next(); };
    const print = (s) => send(Buffer.from(s.replace(/\r?\n/g, '\r\n')));
    const showPrompt = () => print(`\n${o.color ? '[\x1b[m\x1b[36madmin\x1b[m@\x1b[32mMikroTik\x1b[m] > ' : o.prompt}`);
    const questions = [o.license && ['Do you want to see the software license? [Y/n]: ', 'n'], o.defaults && ['The following default configuration has been installed on your router.\nYou can type "r" to remove this default configuration.\nHit any other key to continue.\n', '\r'], o.newPassword && ['Change your password\nnew password> ', '\x03']].filter(Boolean);
    const greet = () => { if (questions.length) { c.ask = questions.shift(); print(c.ask[0]); } else { c.ask = null; print('\n  MikroTik RouterOS 7.16.1 (c) 1999-2024\n\nPress F1 for help\n'); if (o.oldWarnings) print('2026-12-22 10:00:01 system,error,critical login failure for user x from 10.0.0.9 via ssh\nlogin failure for user y\n'); showPrompt(); } };
    const wrap = (s) => s.split('\n').map(l => l.replace(new RegExp(`(.{${c.columns}})(?=.)`, 'g'), '$1\n')).join('\n');

    function run(line) {
      typed.push(line);
      const w = /^\{ :put \("XB"\."(\w+)"\); ([\s\S]*) \}$/.exec(line);
      if (!w) return showPrompt();
      const cmd = w[2];
      if ((cmd.match(/(?<!\\)"/g) || []).length % 2 || /^\/bad/.test(cmd)) { print(`bad command name bad (line 1 column 24)`); return showPrompt(); }
      log.push(cmd);
      print(`XB${w[1]}\n`);
      const live = /^\/ping (\S+)$/.exec(cmd);
      if (live) { let n = 0; c.live = setInterval(() => print(`    ${n++} ${live[1]}  56  57 1${n % 10}ms\n`), 30); return; }
      if (/^\/system backup load /.test(cmd)) { c.ask = ['', null, (k) => { print(/y/i.test(k) ? '\nSystem configuration restored, rebooting now\n' : '\naction cancelled\n'); showPrompt(); }]; return print('Restore and reboot? [y/N]: '); }
      if (cmd === '/hang') return;
      let text; try { text = router.run(cmd); } catch (e) { text = `failure: mock error ${e.message}\n`; }
      if (/ print/.test(cmd)) text = wrap(text);
      if (o.noise) { const at = text.indexOf('\n') + 1; text = `${text.slice(0, at)}2026-12-22 10:00:01 system,error,critical login failure for user x from 10.0.0.9 via ssh\n${text.slice(at)}`; }
      print(text.replace(/\n$/, '')); showPrompt();
    }
    function keys(s) {
      for (const part of s.split(/(?<=[\r\x03])/)) {
        const text = part.replace(/[\r\x03]/g, '');
        if (text && !c.ask && !o.noEcho) print(text);
        for (const ch of part) press(ch);
      }
    }
    function press(ch) {
      if (c.ask) {
        const [, want, then] = c.ask;
        if (then) { c.ask = null; then(ch); } else { typed.push(`<${JSON.stringify(ch)}>`); if (ch !== want) o.wrongAnswer = ch; greet(); }
      } else if (ch === '\x03') { clearInterval(c.live); c.line = ''; showPrompt(); }
      else if (ch === '\r') { const l = c.line; c.line = ''; print('\n'); run(l); }
      else c.line += ch;
    }
    function auth(t, d) {
      if (t === 1 && !o.oldLogin) {
        const z = d.indexOf(0); c.name = d.subarray(0, z).toString(); c.pub = d.subarray(z + 1, z + 33); c.odd = d[z + 33];
        c.salt = o.salt || crypto.randomBytes(16); const user = c.name.split('+')[0];
        c.v = mul(int(sha(c.salt, sha(Buffer.from(`${o.user}:${o.password}`)))), G);
        c.b = int(crypto.randomBytes(32)); const [x, odd] = out(add(mul(c.b, G), hidden(out(c.v)[0]))); c.serverPub = x;
        send(cp(1, user === o.user ? Buffer.concat([x, Buffer.from([odd]), c.salt]) : Buffer.concat([x, Buffer.from([odd])])));
      } else if (t === 0 && o.oldLogin) { c.salt = crypto.randomBytes(16); send(cp(1, c.salt)); }
      else if (t === 2) c.proof = d;
      else if (t === 3) c.name = d.toString();
      else if (t === 5) c.columns = d.readUInt16LE(0);
      else if (t === 6) {
        let good;
        if (o.oldLogin) good = Buffer.concat([Buffer.alloc(1), crypto.createHash('md5').update(Buffer.concat([Buffer.alloc(1), Buffer.from(o.password), c.salt])).digest()]);
        else { const h = sha(c.pub, c.serverPub); let x = out(mul(c.b, add(lift(int(c.pub), c.odd), mul(int(h), c.v))))[0]; while (x.length > 1 && !x[0]) x = x.subarray(1); good = sha(h, x); } // RouterOS drops zeros in front
        c.state = 'console'; send(cp(9));
        if (c.name.split('+')[0] === o.user && good.equals(c.proof)) greet();
        else { print('Login failed, incorrect username or password\n'); setTimeout(() => raw(255, c.sent), 40); }
      }
    }
    c.packet = (type, counter, body) => {
      if (type === 0) return raw(2, 0);
      if (type === 255) { ended.push(session); clearInterval(c.live); if (c.waiting) clearInterval(c.waiting.timer); clients.delete(key); return; }
      if (type === 2) { if (c.waiting && counter === c.waiting.until) { clearInterval(c.waiting.timer); c.waiting = null; next(); } return; }
      if (type !== 1) return;
      if (counter > c.in) return;
      raw(2, counter + body.length);
      if (counter < c.in) return;
      c.in += body.length;
      let i = 0; while (body.length - i >= 9 && body.subarray(i, i + 4).equals(MAGIC)) { const n = body.readUInt32BE(i + 5); auth(body[i + 4], body.subarray(i + 9, i + 9 + n)); i += 9 + n; }
      if (i < body.length && c.state === 'console') keys(body.subarray(i).toString());
    };
    c.stop = () => { clearInterval(c.live); if (c.waiting) clearInterval(c.waiting.timer); };
    c.hangup = () => raw(255, c.sent);
    return c;
  }

  sock.on('message', (msg, from) => {
    if (o.silent || (o.loss && ++count.in % o.loss === 0) || msg.length < 22 || !msg.subarray(8, 14).equals(me)) return;
    const session = msg.readUInt16BE(14), key = `${msg.subarray(2, 8).toString('hex')}/${session}`;
    if (!clients.has(key)) { if (msg[1] !== 0) return; clients.set(key, client(key, Buffer.from(msg.subarray(2, 8)), session, from)); clients.get(key).number = ++count.started; }
    const c = clients.get(key);
    if (msg[1] !== 255 && ((c.number <= o.forget && c.pub) || (c.number <= o.forgetLate && c.state === 'console'))) return c.stop();
    c.packet(msg[1], msg.readUInt32BE(18), msg.subarray(22));
  });
  return new Promise(resolve => sock.bind(0, '127.0.0.1', () => resolve({ port: sock.address().port, mac: o.mac, opts: o, log, typed, ended, clients, count, close: () => { for (const c of clients.values()) c.stop(); sock.close(); } })));
}

// Make lib/mac-telnet.js talk to the mock instead of the network.
function useMockMac(settings, mock, pc = {}) {
  Object.assign(settings, { port: mock.port, listenPort: 0, links: [{ name: 'eth0', address: '127.0.0.1', netmask: '255.0.0.0', mac: '02:00:00:00:00:99', send: '127.0.0.1', ...pc }], startWaits: [60, 120, 250, 300], resend: [30, 60, 120, 250, 250, 250, 250, 250] });
}

module.exports = { startMockMac, useMockMac };
