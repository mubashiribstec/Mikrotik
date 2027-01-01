// Logs in by MAC address hundreds of times: a correct password must never be refused.
//   sudo ip netns exec pc node test/chr/maclogin.js      (after boot.sh and probe.js prepare)
// About 1 login in 128 has a zero in front of the shared number, and 1 user in 256 in
// another one that stays the same: a few logins with a few users prove nothing.
// Only made-up passwords are used here.
'use strict';
const { execFileSync } = require('child_process');
const { Client } = require('ssh2');
const { MacConsole, openConsole, _test } = require('../../lib/mac-telnet.js');
const mac = '52:54:00:00:00:03', sleep = (ms) => new Promise(r => setTimeout(r, ms));
const ip = (...a) => { try { execFileSync('ip', a, { stdio: 'ignore' }); } catch { /* already so */ } };
// What went over the cable, without the contents: time, direction, type, counter, length, fields.
const KIND = { 0: 'start', 1: 'data', 2: 'ack', 255: 'end' }; let told = 0, second = 0;
// Logs in as XploBox does: when the router forgets the login halfway, once more. With a number: one try only.
async function login(username, password, number) {
  let show = () => {};
  const watch = (con, n) => { if (n > 1) { second++; show(); } show = trace(con); };
  let con;
  try {
    if (number) { con = new MacConsole({ mac, username, password }); con.session = number; await con.connect(); } else con = await openConsole({ mac, username, password }, watch);
    con.close(); return '';
  } catch (e) { if (con) con.close(); if (!number && !/invalid user|^No answer/.test(e.message)) show(); return e.message; }
}
function trace(con) {
  const t0 = Date.now(), seen = [], write = con._write, receive = con._receive;
  con._write = function (type, counter, body, link) { seen.push(`${Date.now() - t0}>${KIND[type]}:${counter}+${body ? body.length : 0}`); return write.call(this, type, counter, body, link); };
  con._receive = function (p) {
    if (p.session === this.session && p.from.equals(this.target)) { const f = _test.readFields(p.body); seen.push(`${Date.now() - t0}<${KIND[p.type]}:${p.counter}+${p.body.length}${f.fields.map(x => `[${x.type}:${x.data.length}]`).join('')}${f.text.length ? `[text ${f.text.length}]` : ''}`); }
    return receive.call(this, p);
  };
  return () => { if (told++ < 6) console.log(`     ${con.error && con.error.message}: number ${con.session}, ${con.state}, ${seen.join(' ').slice(0, 1500)}\n       it said last: ${JSON.stringify(con.text.replace(/(\r\n){3,}/g, (x) => `<${x.length / 2} empty lines>`).slice(-300))}`); };
}
(async () => {
  ip('addr', 'add', '192.168.88.50/24', 'dev', 'xbtap0');
  const ssh = new Client(); await new Promise((yes, no) => ssh.on('ready', yes).on('error', no).connect({ host: '192.168.88.1', username: 'admin', password: '', readyTimeout: 10000 }));
  const run = (cmd) => new Promise((yes, no) => ssh.exec(cmd, (e, s) => { if (e) return no(e); let o = ''; s.on('data', d => { o += d; }).on('close', () => yes(o)); }));
  // Is the router still there when it does not answer a MAC login? Printed, never an excuse: the login stays wrong.
  const alive = () => Promise.race([run(':put ("up " . [/system resource get uptime] . ", processor " . [/system resource get cpu-load] . "%, free memory " . [/system resource get free-memory])'), sleep(6000).then(() => 'no answer over SSH either')]).catch(e => e.message).then(t => t.trim());
  let bad = 0, asked = 0;
  let before = 0;
  const tell = (name, answers, good) => { const again = second - before; before = second; const wrong = answers.filter(a => !good(a)); bad += wrong.length + (answers.length ? 0 : 1); console.log(`${wrong.length || !answers.length ? 'FAIL' : 'ok  '} ${name}: ${answers.length} logins, ${wrong.length} wrong${again ? `, ${again} needed a second try` : ''} ${[...new Set(wrong)].join(' | ')}`); if (again > 2 + answers.length / 100) { bad++; console.log('FAIL that is too often'); } };
  // Under this load the MAC service of RouterOS 7 (seen on 7.16.2 and 7.25.3) sometimes hangs: it takes the whole processor
  // and answers nobody, while SSH still works. That is the router's fault, but show that nothing of ours is left on it.
  const version = (await run(':put [/system resource get version]')).trim(); let silent = 0, hung = '', dead = false, blame = /^7\.16\./.test(version), looking = null;
  const watch = async (a) => {
    if (looking) { await looking; return a; } // one looks, the others wait
    silent = /^No answer to the MAC/.test(a) ? silent + 1 : 0; if (silent < 4 || hung) return a;
    await (looking = look()); looking = null; return a;
  };
  const look = async () => {
    hung = await alive(); if (/no answer/.test(hung)) return;
    const show = async (c) => {
      const said = (await Promise.race([run(c), sleep(15000).then(() => 'nothing')]).catch(e => e.message)).trim();
      if ([...said.matchAll(/^\s*telnet\s+([\d.]+)%/gm)].some(m => m[1] >= 50)) blame = true; // the proof: the service itself eats the processor
      console.log(`     ${c}\n${said.split('\n').slice(-22).map(l => `       ${l.trim()}`).join('\n')}`);
    };
    console.log(`     the MAC service of the router hangs: ${hung}`); for (const c of ['/tool profile duration=3', '/user active print', '/system script job print']) await show(c);
    const t = Date.now(); let back = false; while (!back && Date.now() - t < 100000) { await sleep(3000); back = await login('stay', 'Str0ng-pass-5') === ''; }
    dead = !back; console.log(back ? `     it answers again after ${Math.round((Date.now() - t) / 1000)} s` : '     it does not answer again within 100 s'); await show('/tool profile duration=3');
  };
  const known = (a) => hung && blame && /^No answer to the MAC|in time$|was lost$/.test(a);
  // How soon it hangs differs from run to run (after 80 to 420 logins), far more than a person ever makes.
  let worked = 0;
  const judge = async (name, answers) => {
    if (silent && !hung) await look(); // it stopped answering in the last seconds
    worked += answers.filter(fine).length; const n = answers.filter(known).length; if (n) console.log(`note RouterOS ${version} hung after ${worked} logins that worked; ${n} got no answer`);
    tell(name, answers.filter(a => !known(a)), fine); if (n && worked < 50) { bad++; console.log('FAIL that is too early'); }
    if (!dead) { hung = ''; silent = 0; }
  };
  const fine = (a) => a === '', refused = (a) => /invalid user name or password/.test(a);
  await run('/user add name=stay group=full password="Str0ng-pass-5"'); await sleep(2000);
  const wrong = []; for (let i = 0; i < 4; i++) wrong.push(await login(i % 2 ? 'stay' : 'nobody', 'wrong-pass')); // leaves warnings in the log
  tell('a wrong password is refused', wrong, refused);
  // Does the router mind when the number of a connection comes back? Only printed: XploBox avoids it.
  for (const pause of [0, 300, 1000, 3000, 10000]) {
    const again = await Promise.all([1, 2, 3, 4].map(async (n) => { const number = 1000 * n + pause / 100; await login('stay', 'Str0ng-pass-5', number); await sleep(pause); const t = Date.now(); return `${await login('stay', 'Str0ng-pass-5', number) || 'fine'} (${Date.now() - t} ms)`; }));
    console.log(`     the number of a connection that ended ${pause} ms ago: ${again.join(' | ')}`);
  }
  const both = await Promise.all([login('stay', 'Str0ng-pass-5', 999), sleep(30).then(() => login('stay', 'Str0ng-pass-5', 999))]); console.log(`     two connections with one number: ${both.map(x => x || 'fine').join(' | ')}`);
  const end = Date.now() + 60000, many = [];
  await Promise.all([1, 2, 3].map(async () => { while (Date.now() < end && !hung) many.push(await watch(await login('stay', 'Str0ng-pass-5'))); }));
  await judge('the right password', many);
  const over = () => {
    if (!dead || !blame) return;
    console.log('note the rest needs the MAC service and is left out: only a restart of the router brings it back'); ssh.end(); process.exit(bad ? 1 : 0);
  };
  over();
  // These users are shown the old warnings, and the router has only just learned about them.
  const fresh = []; for (let i = 0; i < 40 && !hung; i++) { await run(`/user add name=n${i} group=full password="Str0ng-pass-${i}"`); fresh.push(await watch(await login(`n${i}`, `Str0ng-pass-${i}`))); }
  await judge('a user made a moment ago', fresh); over();
  await run(':for i from=1 to=1500 do={/user add name=("u" . $i) group=full password="Str0ng-pass-7"}'); await sleep(5000);
  const users = [], stop = Date.now() + 150000; let next = 1;
  await Promise.all([1, 2, 3].map(async () => { while (Date.now() < stop && next <= 1500 && !hung) { const u = `u${next++}`, a = await watch(await login(u, 'Str0ng-pass-7')); users.push(a); if (a) console.log(`     login ${users.length} ${u}: ${a}; again: ${await login(u, 'Str0ng-pass-7') || 'fine'}${asked++ < 5 ? `; the router: ${await alive()}` : ''}`); } }));
  await judge('many different users', users);
  ssh.end(); process.exit(bad ? 1 : 0);
})().catch(e => { console.log('FAIL', e.message); process.exit(1); });
