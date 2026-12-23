// Logs in by MAC address hundreds of times: a correct password must never be refused.
//   sudo ip netns exec pc node test/chr/maclogin.js      (after boot.sh and probe.js prepare)
// About 1 login in 128 has a zero in front of the shared number, so a few logins prove nothing.
// Only made-up passwords are used here.
'use strict';
const { execFileSync } = require('child_process');
const { Client } = require('ssh2');
const { MacConsole, _test: T } = require('../../lib/mac-telnet.js');
const mac = '52:54:00:00:00:03', sleep = (ms) => new Promise(r => setTimeout(r, ms));
const ip = (...a) => { try { execFileSync('ip', a, { stdio: 'ignore' }); } catch { /* already so */ } };
const crypto = require('crypto'), sha = (...p) => { const h = crypto.createHash('sha256'); p.forEach(x => h.update(x)); return h.digest(); };
const int = (b) => BigInt('0x' + b.toString('hex')), bytes = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
let last = {};
async function login(username, password) {
  const con = new MacConsole({ mac, username, password }), field = con._field.bind(con), show = con._text.bind(con); const me = { text: '' }; last[username] = me;
  con._text = (t) => { me.text += t; return show(t); };
  con._field = (f) => { if (f.type === 1) { me.len = f.data.length; const v = T.passwordSecret(username, password, f.data.subarray(33)), key = T.publicKey(v), both = sha(con.own.x, f.data.subarray(0, 32)); let s = int(sha(key.x)), n = 0; while (!T.pointAt(s, true)) { s++; n++; } me.zeros = Object.entries({ key: key.x, v, both, salt: f.data.subarray(33), own: con.own.x, server: f.data, seed: bytes(s) }).filter(([, b]) => !b[0]).map(([k]) => k).join('+'); me.steps = n; me.key = key.x.toString('hex'); me.salt = f.data.subarray(33).toString('hex'); } return field(f); };
  try { await con.connect(); return ''; } catch (e) { return e.message; } finally { con.close(); }
}
(async () => {
  ip('addr', 'add', '192.168.88.50/24', 'dev', 'xbtap0');
  const ssh = new Client(); await new Promise((yes, no) => ssh.on('ready', yes).on('error', no).connect({ host: '192.168.88.1', username: 'admin', password: '', readyTimeout: 10000 }));
  const run = (cmd) => new Promise((yes, no) => ssh.exec(cmd, (e, s) => { if (e) return no(e); let o = ''; s.on('data', d => { o += d; }).on('close', () => yes(o)); }));
  let bad = 0;
  const tell = (name, answers, good) => { const wrong = answers.filter(a => !good(a)); bad += wrong.length + (answers.length ? 0 : 1); console.log(`${wrong.length || !answers.length ? 'FAIL' : 'ok  '} ${name}: ${answers.length} logins, ${wrong.length} wrong ${[...new Set(wrong)].join(' | ')}`); };
  const fine = (a) => a === '', refused = (a) => /invalid user name or password/.test(a);
  await run('/user add name=stay group=full password="Str0ng-pass-5"'); await sleep(2000);
  const wrong = []; for (let i = 0; i < 4; i++) wrong.push(await login(i % 2 ? 'stay' : 'nobody', 'wrong-pass')); // leaves warnings in the log
  tell('a wrong password is refused', wrong, refused);
  const end = Date.now() + 20000, many = [];
  await Promise.all([1, 2, 3].map(async () => { while (Date.now() < end) many.push(await login('stay', 'Str0ng-pass-5')); }));
  tell('the right password', many, fine);
  const again = async (u, p) => { const l = last[u], o = []; for (let i = 0; i < 4; i++) { await sleep(400); o.push(await login(u, p) || 'fine'); } console.log(`     ${u} refused: zeros ${l.zeros || '-'} steps ${l.steps} len ${l.len} key ${l.key} salt ${l.salt} text ${JSON.stringify(l.text.slice(0, 200))}; again: ${o.join(', ')}`); };
  const stats = {}; const count = (u, a) => { const k = last[u].zeros || '-'; (stats[k] ||= [0, 0])[a ? 1 : 0]++; };
  const fresh = [], e2 = Date.now() + 60000; for (let i = 0; Date.now() < e2; i++) { await run(`/user add name=n${i} group=full password="Str0ng-pass-${i}"`); const a = await login(`n${i}`, `Str0ng-pass-${i}`); fresh.push(a); count(`n${i}`, a); if (a) await again(`n${i}`, `Str0ng-pass-${i}`); }
  tell('a user made a moment ago', fresh, fine); console.log('    ', JSON.stringify(stats)); for (const k of Object.keys(stats)) delete stats[k];
  await run(':for i from=1 to=1500 do={/user add name=("u" . $i) group=full password="Str0ng-pass-7"}'); await sleep(5000);
  const many2 = [], e3 = Date.now() + 130000; let next = 1;
  await Promise.all([1, 2, 3].map(async () => { while (Date.now() < e3 && next <= 1500) { const u = `u${next++}`, a = await login(u, 'Str0ng-pass-7'); many2.push(a); count(u, a); if (a) await again(u, 'Str0ng-pass-7'); } }));
  tell('many different users', many2, fine); console.log('    ', JSON.stringify(stats));
  ssh.end(); process.exit(bad ? 1 : 0);
})().catch(e => { console.log('FAIL', e.message); process.exit(1); });
