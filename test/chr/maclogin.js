// Logs in by MAC address many times: a correct password must never be refused.
//   sudo ip netns exec pc node test/chr/maclogin.js [times]      (after boot.sh and probe.js prepare)
// Only the made-up passwords below are used; the keys printed for a refused login are thrown away.
'use strict';
const { execFileSync } = require('child_process');
const { Client } = require('ssh2');
const { MacConsole } = require('../../lib/mac-telnet.js');
const N = Number(process.argv[2]) || 60, mac = '52:54:00:00:00:03', sleep = (ms) => new Promise(r => setTimeout(r, ms));
const ip = (...a) => { try { execFileSync('ip', a, { stdio: 'ignore' }); } catch { /* already so */ } };
async function login(username, password) {
  const con = new MacConsole({ mac, username, password }), seen = {}, field = con._field.bind(con);
  con._field = (f) => { if (f.type === 1) Object.assign(seen, { secret: con.secret.toString('hex'), own: con.own.x.toString('hex'), odd: con.own.odd, router: f.data.toString('hex') }); return field(f); };
  const t = Date.now();
  try { await con.connect(); con.close(); return { ok: true, ms: Date.now() - t }; } catch (e) { con.close(); return { ok: false, ms: Date.now() - t, why: e.message, ...seen }; }
}
async function many(name, one) {
  const bad = [], times = []; let next = 0; const end = Date.now() + 100000;
  await Promise.all([0, 1, 2].map(async () => { while (next < N && Date.now() < end) { const i = next++, r = await one(i); if (r.ok) times.push(r.ms); else { bad.push(r); console.log(`     refused ${JSON.stringify(r)}`); } } }));
  times.sort((a, b) => a - b); console.log(`${bad.length ? 'FAIL' : 'ok  '} ${name}: ${times.length} logins, ${bad.length} refused, middle ${times[times.length >> 1]} ms, longest ${times.at(-1)} ms`);
  return bad.length;
}
(async () => {
  ip('addr', 'add', '192.168.88.50/24', 'dev', 'xbtap0');
  const ssh = new Client(); await new Promise((yes, no) => ssh.on('ready', yes).on('error', no).connect({ host: '192.168.88.1', username: 'admin', password: '', readyTimeout: 10000 }));
  const run = (cmd) => new Promise((yes, no) => ssh.exec(cmd, (e, s) => { if (e) return no(e); let o = ''; s.on('data', d => { o += d; }).on('close', () => yes(o)); }));
  await run('/user add name=stay group=full password="Str0ng-pass-5"'); await sleep(2000);
  let bad = 0;
  bad += await many('admin without a password', () => login('admin', ''));
  bad += await many('a user with a password', () => login('stay', 'Str0ng-pass-5'));
  bad += await many('a user made a moment ago', async (i) => { await run(`/user add name=n${i} group=full password="Str0ng-pass-${i}"`); return login(`n${i}`, `Str0ng-pass-${i}`); });
  if (bad) console.log((await run('/log print where topics~"account|critical|error"')).split('\n').slice(-12).join('\n'));
  await run('/user remove [find name!="admin"]'); ssh.end(); ip('addr', 'del', '192.168.88.50/24', 'dev', 'xbtap0');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.log('FAIL', e.message); process.exit(1); });
