// Logs in by MAC address many times: a correct password must never be refused.
//   sudo ip netns exec pc node test/chr/maclogin.js      (after boot.sh and probe.js prepare)
// Only made-up passwords are used here.
'use strict';
const { execFileSync } = require('child_process');
const { Client } = require('ssh2');
const { MacConsole, _test: T } = require('../../lib/mac-telnet.js');
const crypto = require('crypto');
const mac = '52:54:00:00:00:03', sleep = (ms) => new Promise(r => setTimeout(r, ms));
const ip = (...a) => { try { execFileSync('ip', a, { stdio: 'ignore' }); } catch { /* already so */ } };
const sha = (...p) => { const h = crypto.createHash('sha256'); p.forEach(x => h.update(x)); return h.digest(); };
const int = (b) => BigInt('0x' + (b.toString('hex') || '0')), bytes = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const short = (b) => { let i = 0; while (i < b.length - 1 && !b[i]) i++; return b.subarray(i); }; // without zeros in front
const hidden = (x, cutSeed, cutX) => { for (let s = int(sha(cutX ? short(x) : x)); ; s++) { const p = T.pointAt(int(sha(cutSeed ? short(bytes(s)) : bytes(s))), true); if (p) return { p, first: s }; } };
// The same proof as in lib/mac-telnet.js, with every number that could start with a zero.
function proof(c, how) {
  const v = T.passwordSecret(c.user, c.password, c.salt), key = T.publicKey(v).x, both = sha(c.own, c.server);
  const h = hidden(key, how.seed, how.key), base = T.addPoints(T.pointAt(int(c.server), c.serverOdd), h.p);
  const x = bytes(T.multiply((int(v) * int(both) + int(c.secret)) % T.ORDER, base)[0]);
  return { out: sha(both, how.shared ? short(x) : x), zeros: [['shared', x], ['key', key], ['own', c.own], ['server', c.server], ['both', both], ['v', v], ['salt', c.salt], ['seed', bytes(h.first)]].filter(([, b]) => !b[0]).map(([n]) => n).join('+') || 'none' };
}
async function login(user, password, how = {}) {
  const con = new MacConsole({ mac, username: user, password }), c = { user, password }, field = con._field.bind(con), queue = con._queue.bind(con), r = {}; let text = '', at = 0;
  con._field = (f) => { if (f.type === 1) { Object.assign(c, { secret: con.secret, own: con.own.x, server: Buffer.from(f.data.subarray(0, 32)), serverOdd: f.data[32], salt: Buffer.from(f.data.subarray(33)) }); r.p = proof(c, how); r.same = proof(c, {}).out; } return field(f); };
  con._queue = (b) => { if (b.length > 41 && b[4] === 2) { at = Date.now(); if (Object.keys(how).length) { b = Buffer.from(b); r.p.out.copy(b, 9); } } return queue(b); };
  const show = con._text.bind(con); con._text = (t) => { text += t; return show(t); };
  const t = Date.now();
  try { await con.connect(); con.close(); r.ok = true; } catch (e) { r.ok = false; r.why = e.message; con.close(); }
  return { ok: r.ok, ms: Date.now() - t, after: at && Date.now() - at, zeros: r.p ? r.p.zeros : '?', why: r.why, text: r.ok ? '' : text.replace(/\s+/g, ' ').slice(0, 160) };
}
(async () => {
  ip('addr', 'add', '192.168.88.50/24', 'dev', 'xbtap0');
  const ssh = new Client(); await new Promise((yes, no) => ssh.on('ready', yes).on('error', no).connect({ host: '192.168.88.1', username: 'admin', password: '', readyTimeout: 10000 }));
  const run = (cmd) => new Promise((yes, no) => ssh.exec(cmd, (e, s) => { if (e) return no(e); let o = ''; s.on('data', d => { o += d; }).on('close', () => yes(o)); }));
  const tell = (name, list) => { const by = {}; for (const r of list) { const k = `zero in ${r.zeros}`; (by[k] ||= [0, 0])[r.ok ? 0 : 1]++; } console.log(`\n${name}: ${list.filter(r => r.ok).length} fine, ${list.filter(r => !r.ok).length} refused`); for (const [k, [a, b]] of Object.entries(by)) console.log(`   ${k}: ${a} fine, ${b} refused`); for (const r of list.filter(x => !x.ok).slice(0, 12)) console.log('   ', JSON.stringify(r)); };
  await run('/user add name=stay group=full password="Str0ng-pass-5"'); await sleep(3000);
  const timed = async (ms, one) => { const l = [], end = Date.now() + ms; for (let i = 0; Date.now() < end; i++) l.push(await one(i)); return l; };
  tell('one after the other, as it is now', await timed(40000, () => login('stay', 'Str0ng-pass-5')));
  tell('one after the other, zeros of the shared number left out', await timed(40000, () => login('stay', 'Str0ng-pass-5', { shared: true })));
  tell('three at the same time, zeros left out', (await Promise.all([1, 2, 3].map(() => timed(15000, () => login('stay', 'Str0ng-pass-5', { shared: true }))))).flat());
  tell('wrong password', await timed(4000, () => login('stay', 'wrong-pass'))); tell('unknown user', await timed(4000, () => login('nobody', 'wrong-pass')));
  for (const wait of [0, 200, 600, 1500]) { const l = []; for (let i = 0; i < 6; i++) { await run(`/user add name=w${wait}x${i} group=full password="Str0ng-pass-6"`); await sleep(wait); l.push(await login(`w${wait}x${i}`, 'Str0ng-pass-6', { shared: true })); } tell(`${wait} ms after the user was made`, l); }
  // Every user has its own fixed numbers: is there a user who can never log in?
  const M = 220; await run(`:for i from=1 to=${M} do={/user add name=("u" . $i) group=full password="Str0ng-pass-7"}`); await sleep(5000);
  const users = []; const end = Date.now() + 90000;
  for (let i = 1; i <= M && Date.now() < end; i++) { const r = await login(`u${i}`, 'Str0ng-pass-7', { shared: true }); users.push(r); if (!r.ok) for (const how of [{ shared: true }, { shared: true, seed: true }, { shared: true, key: true }, { shared: true, seed: true, key: true }]) { await sleep(300); const a = await login(`u${i}`, 'Str0ng-pass-7', how); console.log(`   u${i} (zero in ${r.zeros}) again with ${JSON.stringify(how)}: ${a.ok ? 'fine' : 'refused'}`); } }
  tell('many different users', users);
  process.exit(0);
})().catch(e => { console.log('FAIL', e.message); process.exit(1); });
