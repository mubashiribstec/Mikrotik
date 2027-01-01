'use strict';
// XploBox on a real RouterOS (MikroTik's virtual router), with a real PC behind it.
//   sudo ip netns exec pc node test/chr/chr.test.js        (after test/chr/boot.sh)
// This program runs ON the PC: what it can open or not is what a device at home would see.
const os = require('os'), fs = require('fs'), path = require('path'), dns = require('dns'), net = require('net');
const { execFileSync } = require('child_process');
const assert = require('node:assert/strict');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-chr-'));
process.env.XPLOBOX_API_RATE_LIMIT = '1000000'; process.env.XPLOBOX_MONITOR_MS = '3000';
const mod = require('../../server-enhanced.js');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const sh = (...a) => execFileSync(a[0], a.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
const host = (...a) => sh('nsenter', '-t', '1', '-n', ...a); // outside the PC: the "provider"
const MAC = '02:00:00:00:00:50', PROBES = ['1.1.1.1', '1.1.1.2', '9.9.9.10', '94.140.14.14', '208.67.222.220', '9.9.9.9'];
const REFUSED = /expected end of command|bad command name|syntax error|bad parameter|failure:|input does not match|expected |invalid value|no such item|out of range|unknown parameter|missing value|no such command/i;
// Questions a router without that part answers with "no such menu". Only prints.
const FINE = /^\/(interface (wifi|wireless|wireguard)|ipv6|system routerboard|routing table)\b.* print|^\/(interface (wifi|wireless|wireguard)|system routerboard) print|^:put \[:len \[\/|^\/ipv6 /;

let base, sid, conn, lan = '', at = '', v6 = false;
const refused = [], failed = []; let passed = 0;
// check: like the page, which asks what can go wrong; accept: the risks the person said yes to
const call = async (p, body, { undo, check, accept } = {}) => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(sid ? { 'x-session-id': sid } : {}), ...(undo || check === true ? { 'x-safe-undo': '1' } : {}), ...(check ? { 'x-check': '1' } : {}), ...(accept ? { 'x-accept-risk': accept.join() } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, undoId: r.headers.get('x-undo-id'), body: await r.json().catch(() => ({})) }; };
const ok = async (p, body, o) => { const r = await call(p, body, o); assert.equal(r.status, 200, `${p} ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`); return r.body; };
const raw = async (cmd) => String(await conn._executeRaw(cmd));
async function until(what, fn, ms = 30000) { const end = Date.now() + ms; let last; for (;;) { try { const v = await fn(); if (v) return v; last = v; } catch (e) { last = e.message; } if (Date.now() > end) throw new Error(`waited ${ms / 1000}s for: ${what} (last: ${JSON.stringify(last)})`); await sleep(500); } }
async function login(address = '192.168.88.1') {
  const L = { host: address, port: 22, username: 'admin', password: '', connectionType: 'ssh' };
  await until('login', async () => { let r = await call('/api/login', L); if (r.status === 409) r = await call('/api/login', { ...L, acceptFingerprint: r.body.hostKey.fingerprint }); if (r.status === 200) sid = r.body.sessionId; return r.status === 200; }, 90000);
  conn = mod._internals.connections.get(sid);
  const real = conn._executeRaw.bind(conn);
  conn._executeRaw = async (cmd, ...a) => { const o = await real(cmd, ...a); if (REFUSED.test(String(o).slice(0, 300)) && !FINE.test(cmd)) refused.push(`[${at}] ${cmd.slice(0, 260)}\n      → ${String(o).trim().slice(0, 160)}`); return o; };
}
const dhcp = () => sh('udhcpc', '-i', 'xbtap0', '-n', '-q', '-t', '15', '-s', path.join(__dirname, 'home.sh'));
// Can this PC open something on the internet? By address, so blocked names don't matter.
const online = (ms = 3000, ip = '104.16.132.229', port = 443) => new Promise(r => { const s = net.connect({ host: ip, port, timeout: ms }); const end = (v) => { s.destroy(); r(v); }; s.on('connect', () => end(true)); s.on('timeout', () => end(false)); s.on('error', () => end(false)); });
// An open connection to the internet, and whether the router still lists it (its list is about a second old).
const open = async () => { const c = net.connect(443, '104.16.132.229'); c.on('error', () => {}); await new Promise((yes, no) => { c.on('connect', yes); setTimeout(() => no(new Error('no connection')), 5000).unref(); }); const port = c.localPort; await until('the router lists it', () => listed(port)); return { port, end: () => c.destroy() }; };
const listed = async (port) => new RegExp(`src-address=${lan.replace(/\./g, '\\.')}(:| src-port=)${port}\\b`).test(await raw('/ip firewall connection print terse'));
const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
const lookup = async (name) => { resolver.setServers(['192.168.88.1']);  try { return (await resolver.resolve4(name))[0]; } catch (e) { return e.code; } };
const step = async (name, fn, limit = 150) => { at = name; const t = Date.now(); try { let timer; await Promise.race([fn(), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`took longer than ${limit} seconds`)), limit * 1000); })]).finally(() => clearTimeout(timer)); passed++; console.log(`ok   ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)`); } catch (e) { failed.push(name); console.log(`FAIL ${name}\n     ${String(e.stack || e).split('\n').slice(0, 6).join('\n     ')}`); await recover().catch(x => console.log('     recover:', x.message)); } };
// After a failed step: show what the router says, and undo the step, so the next one is tested for itself.
async function recover() {
  if (!sid) return;
  const log = await raw('/log print').catch(e => e.message); console.log('     log: ' + log.replace(/\r/g, '').trim().split('\n').slice(-10).join('\n          '));
  if (at === 'Quick Setup') return;
  const mac = MAC;
  for (const [p, b] of [['/api/devices/pause', { mac, ip: lan, paused: false }], ['/api/devices/schedule', { mac, remove: true }], ['/api/undo/now', {}], ['/api/internet-lines/remove-all', {}], ['/api/wan/remove-lb', {}], ['/api/hotspot/off', {}], ['/api/pppoe/remove', {}], ['/api/bandwidth/fair', {}], ['/api/guest/disable', {}]]) await call(p, b).catch(() => {});
  await raw('/ip firewall filter remove [find comment=lab-fast]').catch(() => {});
  for (const p of PROBES) { try { host('ip', 'route', 'del', 'blackhole', `${p}/32`); } catch { /* not there */ } try { host('ip', 'addr', 'add', `${p}/32`, 'dev', 'lo'); } catch { /* there */ } }
  if (!(await until('internet again', () => online()).catch(() => false))) {
    console.log('     STILL OFFLINE'); for (const x of ['/ip firewall filter print terse', '/ip firewall nat print terse', '/ip route print terse', '/ip dhcp-client print terse']) console.log(`     ${x}\n${(await raw(x)).slice(0, 2500)}`);
  }
}

(async () => {
  // Some steps wait for a command without giving XploBox (same program) a turn: an open connection must survive that.
  const srv = await mod.start(0, '127.0.0.1', { quiet: true }); srv.keepAliveTimeout = 600000; base = `http://127.0.0.1:${srv.address().port}`;
  for (const p of PROBES) { try { host('ip', 'addr', 'add', `${p}/32`, 'dev', 'lo'); } catch { /* there already */ } } // answers pings instead of the internet
  // Some GitHub machines let pings out, others don't. Here nobody but the lab answers one, so that "no internet" is the same everywhere.
  try { host('iptables', '-I', 'OUTPUT', '-p', 'icmp', '-d', '8.8.8.8', '-j', 'DROP'); } catch (e) { console.log('     iptables:', e.message.slice(0, 200)); }
  sh('ip', 'addr', 'replace', '192.168.88.50/24', 'dev', 'xbtap0');
  await login(); console.log('RouterOS', (await ok('/api/terminal/info')).version); v6 = /^6/.test((await ok('/api/terminal/info')).version);
  const tidy = async () => {
    for (const m of ['/ip firewall filter', '/ip firewall nat', '/ip firewall mangle', '/ip firewall layer7-protocol', '/ip firewall address-list', '/ip dns static', '/system scheduler', '/system script', '/tool netwatch', '/queue simple', '/interface vlan', '/ppp secret', '/interface wireguard']) await raw(`${m} remove [find]`);
    await raw('/ip route remove [find comment="" dst-address="10.9.0.0/24"]'); await raw('/user remove [find name!="admin"]'); await raw('/file remove [find name~"xb1|daily|xplobox"]'); await raw('/interface l2tp-server server set enabled=no'); refused.length = 0;
  };
  await tidy(); // what probe.js and survey.js left behind

  await step('dashboard has real numbers', async () => { const s = await ok('/api/system-stats'); assert.match(s.version, /^\d+\.\d+/); assert.ok(s.memory > 0 && s.uptime !== 'unknown' && s.memoryDetail && s.model, JSON.stringify(s)); });
  await step('Quick Setup', async () => {
    const r = await ok('/api/setup/apply', { wan: { iface: 'ether1', type: 'dhcp' }, lan: { ports: ['ether3'], address: '192.168.88.1/24', dhcpStart: '192.168.88.10', dhcpEnd: '192.168.88.200' }, dns: 'google', protect: true });
    const bad = r.steps.filter(s => !s.ok); assert.deepEqual(bad, []); await sleep(4000);
    sh('ip', 'addr', 'flush', 'dev', 'xbtap0'); dhcp(); lan = os.networkInterfaces().xbtap0.find(a => a.family === 'IPv4').address; console.log('     the PC got', lan);
    await until('internet on the PC', () => online());
    const t = await ok('/api/setup/test'); assert.deepEqual([t.internet, t.dns], [true, true]);
    await raw('/interface list member add list=WAN interface=ether2'); await raw('/ip firewall nat add chain=srcnat out-interface=ether2 action=masquerade');
    if (v6) await raw('/ip dhcp-client add interface=ether2 disabled=no default-route-distance=2');
  });
  if (!sid || failed.includes('Quick Setup')) throw new Error('nothing else can work without Quick Setup');
  await step('every page answers', async () => { // app-update asks GitHub, and the lab has no internet: test/unit/app-update.test.js
    const src = fs.readFileSync(path.join(__dirname, '../../server-enhanced.js'), 'utf8'), bad = [];
    for (const p of new Set([...src.matchAll(/^app\.get\('(\/api\/[^':]+)'/gm)].map(m => m[1]).filter(x => !/discover|download|access-repair|config\/compare|app-update/.test(x)))) { const r = await call(p + (p.endsWith('test-domain') ? '?domain=example.com' : p.endsWith('/qr') ? '?text=x' : '')); if (r.status !== 200) bad.push(`${p} ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`); }
    assert.deepEqual(bad, []);
    const d = (await ok('/api/dhcp-clients')).find(x => x.mac === MAC); assert.equal(d && d.ip, lan);
  });
  await step('Internet not working?: every fault is found and repaired', async () => {
    const look = async () => { const seen = []; for (let id = 'cable'; id;) { const r = await ok(`/api/internet-check/${id}`); seen.push(r); id = r.state === 'bad' ? null : r.next; } return seen.at(-1).state === 'bad' ? seen.at(-1) : { state: seen.every(x => x.state === 'ok') ? 'ok' : JSON.stringify(seen.filter(x => x.state !== 'ok')) }; };
    const fine = () => until('everything works', async () => { const r = await look(); return r.state === 'ok' || (console.log('     ' + JSON.stringify(r).slice(0, 200)), false); }, 45000);
    const state = async () => { for (const c of ['/ip dhcp-client print detail without-paging', '/ip route print detail without-paging where dst-address=0.0.0.0/0']) console.log(`     ${c}\n` + (await raw(c)).replace(/\r/g, '').trim().split('\n').map(l => '       ' + l.slice(0, 220)).join('\n')); };
    // One line only, so that the first fault is the whole story. The lab has two.
    await raw('/interface disable ether2'); await sleep(1500);
    try {
    await fine(); const dnsWas = (await raw(':put [/ip dns get servers]')).trim().replace(/;/g, ','), t = Date.now(); await look(); console.log(`     all seven steps in ${Date.now() - t} ms`);
    for (const [broken, id, text] of [
      ['/ip dhcp-client disable [find interface=ether1]', null, /DHCP client is switched off/],
      ['/ip dhcp-client set [find interface=ether1] add-default-route=no; /ip dhcp-client release [find interface=ether1]', 'internet', /no default route/],
      ['/ip dhcp-client set [find interface=ether1] use-peer-dns=no; /ip dns set servers=192.0.2.99', 'names', /not found \(DNS\)/],
      ['/ip firewall nat disable [find action=masquerade]', 'sharing', /sharing is switched off/],
      ['/ip dhcp-server disable [find]', 'devices', /DHCP server is switched off/],
      ['/ip dns set allow-remote-requests=no', 'devices', /not allowed to answer/],
    ]) {
      await raw(broken); let r; for (let i = 0; i < 8; i++) { await sleep(1500); r = await look(); if (text.test(r.text || '')) break; } // a new address takes a few seconds
      if (!text.test(r.text || '')) await state();
      console.log(`     ${r.id}: ${r.text}`); assert.match(r.text || JSON.stringify(r), text); if (id) assert.equal(r.id, id); assert.ok(r.fix, 'a button');
      const f = await ok(r.fix.path, r.fix.body); await sleep((f.wait || 2) * 1000); await fine();
    }
    await raw(`/ip dhcp-client set [find interface=ether1] use-peer-dns=yes; /ip dns set servers=${dnsWas}`);
    // Two lines, one switched off: the internet works, the line gets its button.
    await raw('/interface enable ether2'); await until('the second line', async () => (await ok('/api/wan-status')).filter(l => l.status === 'up').length === 2, 30000);
    await raw('/ip dhcp-client disable [find interface=ether1]'); await sleep(1500); const w = await ok('/api/internet-check/address'); console.log(`     two lines: ${w.state} ${w.text}`); assert.equal(w.state, 'warn'); await ok(w.fix.path, w.fix.body);
    } finally {
      for (const c of ['/interface enable ether2', '/ip dhcp-client enable [find]', '/ip dhcp-client set [find interface=ether1] add-default-route=yes', '/ip firewall nat enable [find action=masquerade]', '/ip dhcp-server enable [find]', '/ip dns set allow-remote-requests=yes', '/ip dhcp-client release [find interface=ether1]']) { const said = (await raw(c)).trim(); if (said) console.log(`     ${c}: ${said}`); }
      await sleep(3000);
      // Without its DHCP server the router forgot the PC: it asks for an address again, like after plugging in.
      try { dhcp(); } catch (e) { console.log('     udhcpc', e.message.slice(0, 200)); } lan = os.networkInterfaces().xbtap0.find(a => a.family === 'IPv4').address; console.log('     the PC has', lan, '\n' + (await raw('/ip arp print detail without-paging')).replace(/\r/g, '').trimEnd() + '\n' + (await raw('/ip dns print')).replace(/\r/g, '').split('\n').slice(0, 5).join('\n'));
      await until('both lines again', async () => (await ok('/api/wan-status')).filter(l => l.status === 'up').length === 2, 30000);
    }
  });
  await step('every command in the built-in help is one RouterOS knows', async () => {
    const help = require('../../lib/help'), main = v6 ? 6 : 7, wrong = [], minor = parseInt((await ok('/api/terminal/info')).version.split('.')[1], 10); let n = 0, no = 0;
    for (const a of help.ARTICLES) for (const [cmd, , ros] of a.cmds) {
      const need = String(ros || a.v || ''); if (a.hw || (need && (parseInt(need, 10) !== main || (need.includes('.') && minor < Number(need.split('.')[1]))))) { no++; continue; }
      const said = (await raw(`:put [:typeof [:parse "${cmd.replace(/[\\"$]/g, m => '\\' + m)}"]]`)).trim(); n++;
      if (said !== 'code' && !(/^\/interface (wireless|wifi)/.test(cmd) && /bad command name (wireless|wifi)/.test(said))) wrong.push(`${a.id}: ${cmd}\n        ${said.slice(0, 160)}`);
    }
    refused.splice(0, refused.length, ...refused.filter(r => !/^\[every command in the built-in help/.test(r)));
    console.log(`     ${n} commands read by RouterOS, ${no} for another version or model`); for (const w of wrong) console.log('     ' + w); assert.equal(wrong.length, 0);
  });
  await step('login by MAC address', async () => {
    const seen = await ok('/api/discover'); console.log('     found', JSON.stringify(seen).slice(0, 300));
    const mac = /mac-address=([0-9A-F:]{17})/.exec(await raw('/interface print terse where type=bridge'))[1];
    await ok('/api/users/add', { name: 'bymac', group: 'full', password: 'Str0ng-pass-4' });
    for (const [username, password] of [['bymac', 'Str0ng-pass-4'], ['admin', '']]) {
      const t = Date.now(), r = await call('/api/login', { host: mac, username, password, connectionType: 'mac' }); assert.equal(r.status, 200, `${username}: ${JSON.stringify(r.body)}`);
      const mine = sid, get = async (p) => { sid = r.body.sessionId; try { return await ok(p); } finally { sid = mine; } };
      const [a, b] = [await get('/api/interfaces'), await ok('/api/interfaces')]; assert.deepEqual(a.map(x => x.name), b.map(x => x.name)); const s = await get('/api/system-stats'); assert.ok(s.memory > 0, JSON.stringify(s)); await get('/api/firewall'); await get('/api/logs');
      console.log(`     ${username}: login and 4 screens in ${Date.now() - t} ms`); mod._internals.endSession(r.body.sessionId);
    }
    const no = await call('/api/login', { host: mac, username: 'bymac', password: 'wrong', connectionType: 'mac' }); assert.equal(no.status, 401, JSON.stringify(no.body));
    await raw('/user remove [find name=bymac]');
  });
  await step('pause and resume', async () => {
    const old = await open(), fresh = net.connect(443, '104.16.132.229'); fresh.on('error', () => {}); await new Promise(r => fresh.on('connect', r)); // the second one is newer than the router's list
    await ok('/api/devices/pause', { mac: MAC, ip: lan, paused: true }); assert.equal(await online(), false);
    await until('both open connections are cut', async () => !(await listed(old.port)) && !(await listed(fresh.localPort)), 8000);
    old.end(); fresh.destroy(); await ok('/api/devices/pause', { mac: MAC, ip: lan, paused: false }); assert.equal(await online(), true);
  });
  await step('bedtime', async () => {
    const clock = async () => (await ok('/api/devices/schedules')).clock, days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const c = await clock(); console.log('     clock', JSON.stringify(c)); const [h, m] = c.time.split(':').map(Number), p = (min) => { const x = ((min % 1440) + 1440) % 1440; return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`; }, now = h * 60 + m;
    const rules = async () => (await raw('/ip firewall filter print terse where comment~"^xplobox-bed"')).split('\n').filter(l => /xplobox-bed/.test(l)).map(l => l.trim().slice(0, 12)).join(' | ');
    // set during its own hours
    let t = Date.now(); const a = await open(); await ok('/api/devices/schedule', { mac: MAC, from: p(now - 40), to: p(now + 90), days }); t = Date.now();
    assert.equal((await ok('/api/devices/schedules')).schedules[0].activeNow, true); console.log('     rules at once:', await rules());
    await until('no internet at bedtime', async () => !(await online(1500)), 70000); console.log(`     no internet ${((Date.now() - t) / 1000).toFixed(1)} s after it was set:`, await rules());
    await until('the open connection ended', async () => !(await listed(a.port)), 8000); a.end();
    // outside its hours
    await ok('/api/devices/schedule', { mac: MAC, from: p(now + 120), to: p(now + 240), days }); assert.equal((await ok('/api/devices/schedules')).schedules[0].activeNow, false);
    t = Date.now(); await until('internet outside bedtime', () => online(1500), 70000); console.log(`     internet ${((Date.now() - t) / 1000).toFixed(1)} s after the change`);
    // the router starts it by itself, and ends what is open
    let n = await clock(), [hh, mm, ss] = n.time.split(':').map(Number); if (ss > 40) { await sleep((61 - ss) * 1000); n = await clock(); [hh, mm, ss] = n.time.split(':').map(Number); }
    await ok('/api/devices/schedule', { mac: MAC, from: p(hh * 60 + mm + 1), to: p(hh * 60 + mm + 90), days }); const start = Date.now() + (60 - ss) * 1000, b = await open(); assert.equal(await online(1500), true);
    await until('bedtime begins', async () => {
      if (await online(1000)) return false; if (Date.now() >= start - 1500) return true;
      const again = await online(3000); console.log(`     one lost connection ${((start - Date.now()) / 1000).toFixed(1)} s early; again: ${again}`, (await ok('/api/devices/schedules')).clock.time, (await raw('/ip firewall filter print stats where comment~"^xplobox-bed"')).trim().split('\n').pop());
      assert.equal(again, true, 'bedtime began too early'); return false;
    }, 130000); console.log(`     internet stopped ${((Date.now() - start) / 1000).toFixed(1)} s after the start time`);
    await until('the open connection ended', async () => !(await listed(b.port)), 60000); console.log(`     the open connection ended ${((Date.now() - start) / 1000).toFixed(1)} s after the start time`); b.end();
    await ok('/api/devices/schedule', { mac: MAC, remove: true }); assert.equal((await ok('/api/devices/schedules')).schedules.length, 0); await until('internet', () => online(1500));
  }, 330);
  await step('blocking a website and a service', async () => {
    assert.match(await lookup('example.org'), /^\d/); await ok('/api/firewall/block-domain', { domain: 'example.org' });
    for (const n of ['example.org', 'www.example.org']) assert.equal(await lookup(n), 'ENOTFOUND', n);
    assert.equal((await ok('/api/firewall/test-domain?domain=www.example.org')).blocked, true);
    assert.match(await lookup('example.com'), /^\d/, 'others still work');
    for (const [serviceId, blockMethod] of [['youtube', 'dns'], ['youtube', 'comprehensive'], ['tiktok', 'layer7'], ['facebook', 'mangle'], ['torrents', 'comprehensive']]) {
      await ok('/api/firewall/service/toggle', { serviceId, block: true, blockMethod }); assert.ok((await ok('/api/firewall/service-status')).blocked.includes(serviceId), `${serviceId} ${blockMethod}`);
      if (serviceId === 'youtube') assert.equal(await lookup('www.youtube.com'), 'ENOTFOUND');
      await ok('/api/firewall/service/toggle', { serviceId, block: false }); assert.deepEqual((await ok('/api/firewall/service-status')).blocked, [], `${serviceId} ${blockMethod} is gone`);
    }
    await ok('/api/dns/safe-search', { enabled: true }); const google = await lookup('www.google.com'); await ok('/api/dns/safe-search', { enabled: false }); console.log('     safe search answer', google);
  });
  await step('speed test on both lines, and what it leaves', async () => {
    const before = [await raw('/ip route print count-only'), await raw('/ip dns static print count-only')];
    for (const line of ['ether1', 'ether2']) { const r = await ok('/api/monitor/speed-test', { line }); console.log('    ', line, r.mbps, 'Mbit/s', r.bytes, 'bytes', r.ms, 'ms'); assert.ok(r.mbps > 1); }
    assert.deepEqual([await raw('/ip route print count-only'), await raw('/ip dns static print count-only')], before);
  });
  await step('data use per device', async () => {
    await ok('/api/monitor/settings', { usage: true }); await sleep(4000);
    // slowly enough for a sample to see it, like a video
    const ip = await lookup('speed.cloudflare.com'); let n = 0; const t = Date.now();
    const body = await new Promise((yes, no) => require('https').get({ host: ip, servername: 'speed.cloudflare.com', headers: { host: 'speed.cloudflare.com' }, path: '/__down?bytes=8000000' }, yes).on('error', no)); assert.equal(body.statusCode, 200);
    const port = body.socket.localPort, seen = [], look = setInterval(async () => { // the router's own numbers, printed when the total is wrong
      const l = (await raw('/ip firewall connection print detail without-paging')).replace(/\r?\n {4,}/g, ' ').split('\n').find(x => new RegExp(`[:=]${port}\\b`).test(x)); seen.push(l ? (l.match(/(tcp-state|timeout|[a-z-]*bytes|[a-z-]*rate)=\S+/g) || [l.slice(0, 300)]).join(' ') : 'not listed');
    }, 2000);
    for await (const part of body) { n += part.length; if (n / 1e6 > (Date.now() - t) / 1000) await sleep(150); } await sleep(13000); // the next sample can be 10 s away
    clearInterval(look);
    const u = await ok('/api/usage'), me = u.devices.find(d => d.mac === MAC); console.log('     counted', me && me.down, 'of', n); if (!(me && me.down > n * 0.9 && me.down < n * 1.2)) { const w = [...mod._internals.monitor.watchers.values()][0]; console.log('     sample took', w.usageLast, 'ms, busy', w.busy, 'failed', w.failed, w.lastError || ''); console.log('     ' + seen.join('\n     ')); } assert.ok(me && me.down > n * 0.8 && me.down < n * 1.4, JSON.stringify(u.devices));
    await ok('/api/usage/limit', { mac: MAC, gb: 0.1, action: 'alert' }); await ok('/api/usage/limit', { mac: MAC, remove: true }); await ok('/api/monitor/settings', { usage: false });
  });
  // a second network card on the same cable asks for an address, like a phone that joins
  const joins = async (card, mac) => {
    await until('watching', async () => { const m = await ok('/api/monitor'); return m.lastOk && Date.now() - m.lastOk < 10000; }, 90000);
    sh('ip', 'link', 'add', 'link', 'xbtap0', 'name', card, 'address', mac, 'type', 'macvlan', 'mode', 'bridge'); sh('ip', 'link', 'set', card, 'up'); await sleep(1000);
    await raw('/system logging add topics=dhcp,debug action=memory');
    let said = ''; const ask = () => { try { said += execFileSync('sh', ['-c', `udhcpc -i ${card} -n -q -t 8 -s /bin/true 2>&1`], { encoding: 'utf8', timeout: 40000 }); } catch (e) { said += `FAILED ${e.stdout}`; } }; ask(); const t = Date.now();
    try { await until('alert', async () => (await ok('/api/monitor')).events.some(e => e.kind === 'newDevice' && e.text.includes(mac)), 40000); console.log(`     told after ${((Date.now() - t) / 1000).toFixed(1)} s`); }
    catch (e) { const m = await ok('/api/monitor'); console.log('     udhcpc:', said.trim().replace(/\n/g, ' / ')); console.log((await raw('/log print where topics~"dhcp"')).split('\n').slice(-60).join('\n').slice(0, 5000)); console.log('     monitor', JSON.stringify({ ...m, lines: undefined, ago: Date.now() - m.lastOk }).slice(0, 700)); for (const x of ['/ip dhcp-server lease print terse', '/ip arp print terse']) console.log(`     ${x}\n${(await raw(x)).slice(0, 1500)}`); throw e; }
    await raw('/system logging remove [find topics~"dhcp"]');
    assert.equal((await ok('/api/monitor')).events.filter(e => e.kind === 'newDevice' && !/:(51|52|77)\)/.test(e.text)).length, 0, 'only new ones');
  };
  await step('new device alert', () => joins('xbnew1', '02:00:00:00:00:51'));
  await step('a line for this PC, failure and return', async () => {
    await ok('/api/monitor/enable-checks', {}); let v = await until('both lines answer', async () => { const m = await ok('/api/monitor'); return m.lines.length === 2 && m.lines.every(l => l.ok && l.checks === 'internet') && m; });
    const target = Object.fromEntries(v.lines.map(l => [l.name, l.target])); console.log('     test addresses', JSON.stringify(target));
    await ok('/api/internet-lines/assign', { target: { type: 'device', id: MAC }, primary: 'ether2', backup: 'ether1' });
    const uses = async () => { assert.equal(await online(5000), true); const m = new RegExp(`src-address=${lan.replace(/\./g, '\\.')}.*?reply-dst-address=(\\S+)`).exec((await raw('/ip firewall connection print detail without-paging where dst-address~"104.16.132.229"')).replace(/\s+/g, ' ')); return m ? m[1] : ''; };
    await until('the PC uses line 2', async () => /^10\.0\.3\./.test(await uses()));
    host('ip', 'addr', 'del', `${target.ether2}/32`, 'dev', 'lo'); host('ip', 'route', 'replace', 'blackhole', `${target.ether2}/32`); // line 2 has no internet any more
    await sleep(6000); console.log('     ping by the router:', (await raw(`/ping address=${target.ether2} count=2`)).replace(/\s+/g, ' ').trim().slice(-160));
    await until('alert: line 2 failed', async () => (await ok('/api/monitor')).events.some(e => e.tone === 'bad' && /ether2 stopped working/.test(e.text)), 60000);
    await until('alert: on backup', async () => (await ok('/api/monitor')).events.some(e => /now uses its backup line ether1/.test(e.text)), 60000);
    assert.equal(await online(5000), true, 'still online over the backup');
    host('ip', 'route', 'del', 'blackhole', `${target.ether2}/32`); host('ip', 'addr', 'add', `${target.ether2}/32`, 'dev', 'lo');
    await until('alert: back', async () => (await ok('/api/monitor')).events.some(e => /is back on ether2/.test(e.text)), 60000);
    console.log('    ', (await ok('/api/monitor')).events.map(e => e.text).reverse().join(' | '));
    await ok('/api/internet-lines/remove-all', {}); assert.doesNotMatch(await raw('/export'), /xplobox-line/); await until('internet', () => online());
  });
  // The address of the line a new connection to this address leaves by.
  const leaves = async (ip) => { assert.equal(await online(4000, ip), true, `no internet (${ip})`); return until('the router lists it', async () => (new RegExp(`src-address=${lan.replace(/\./g, '\\.')}.*?dst-address=${ip.replace(/\./g, '\\.')}.*?reply-dst-address=([\\d.]+)`).exec((await raw(`/ip firewall connection print detail without-paging where dst-address~"${ip}"`)).replace(/\s+/g, ' ')) || [])[1], 5000); };
  await step('load balancing on and off', async () => {
    await ok('/api/wan/apply-lb', { method: 'pcc', wans: [{ name: 'ether1' }, { name: 'ether2' }], healthCheck: true }); await until('internet', () => online());
    // In the first seconds everything still leaves by line 1, then it is one in two for each address. Ten connections on
    // one line by chance happen about once in 170 runs, forty never.
    const by = []; for (let n = 200; n < 240 && (by.length < 10 || new Set(by).size < 2); n++) by.push(await leaves(`104.16.133.${n}`)); console.log(`     ${by.length} connections left by`, by.join(' ')); assert.equal(new Set(by).size, 2, 'both lines are used');
    await ok('/api/wan/remove-lb', {}); assert.doesNotMatch(await raw('/export'), /xplobox-lb/); await until('internet', () => online());
  });
  await step('second line as backup, failure and return', async () => {
    await ok('/api/wan/apply-lb', { method: 'failover', wans: [{ name: 'ether1' }, { name: 'ether2' }], healthCheck: true }); await sleep(3000); assert.match(await leaves('104.16.134.229'), /^10\.0\.2\./);
    // One lost ping (of one every 10 seconds) must not move the internet to the other line.
    const watch = async () => /status="?down/.test(await raw('/tool netwatch print detail without-paging where comment="xplobox-lb-ether1-watch"')), off = async () => Number((await raw('/ip route print count-only where comment="xplobox-lb-ether1-probe"')).trim()) && /250/.test(await raw('/ip dhcp-client print detail without-paging where interface=ether1'));
    let seen = false; for (let i = 0; i < 4 && !seen; i++) {
      host('ip', 'addr', 'del', '1.1.1.1/32', 'dev', 'lo'); host('ip', 'route', 'replace', 'blackhole', '1.1.1.1/32'); const end = Date.now() + 8500; while (Date.now() < end) { await sleep(400); }
      host('ip', 'route', 'del', 'blackhole', '1.1.1.1/32'); host('ip', 'addr', 'add', '1.1.1.1/32', 'dev', 'lo');
      for (const stop = Date.now() + 16000; Date.now() < stop;) { seen = seen || await watch(); assert.ok(!(await off()), 'one lost ping switched the line off'); await sleep(700); }
    }
    assert.ok(seen, 'the lost ping was not seen');
    let t = Date.now(); host('ip', 'addr', 'del', '1.1.1.1/32', 'dev', 'lo'); host('ip', 'route', 'replace', 'blackhole', '1.1.1.1/32'); let n = 1;
    await until('the backup line takes over', async () => /^10\.0\.3\./.test(await leaves(`104.16.135.${n++}`)), 90000); console.log(`     on the backup after ${Math.round((Date.now() - t) / 1000)} s`);
    t = Date.now(); host('ip', 'route', 'del', 'blackhole', '1.1.1.1/32'); host('ip', 'addr', 'add', '1.1.1.1/32', 'dev', 'lo');
    await until('the first line is used again', async () => /^10\.0\.2\./.test(await leaves(`104.16.136.${n++}`)), 90000); console.log(`     back after ${Math.round((Date.now() - t) / 1000)} s`);
    await ok('/api/wan/remove-lb', {}); assert.doesNotMatch(await raw('/export'), /xplobox-lb/); await until('internet', () => online());
  }, 330);
  await step('logins: groups, addresses, off and on, and what a login may change', async () => {
    const users = async (n) => (await ok('/api/users')).find(u => u.name === n), pass = 'Str0ng-pass-7';
    // As somebody else: another login of XploBox on the same router.
    const as = async (username, fn) => {
      const boss = sid; sid = undefined;
      try { const r = await call('/api/login', { host: '192.168.88.1', port: 22, username, password: pass, connectionType: 'ssh' }); if (r.status !== 200) return { refused: r.status, error: r.body.error }; sid = r.body.sessionId; const out = await fn(); await call('/api/logout', {}); return out; } finally { sid = boss; }
    };
    const g = await ok('/api/users/groups'); console.log('     rights:', g.all.join(' ')); for (const x of g.groups) console.log(`     ${x.name}: ${x.rights.join(' ')}`);
    assert.deepEqual(g.groups.filter(x => x.builtIn).map(x => x.name).sort(), ['full', 'read', 'write']); assert.deepEqual(g.groups.filter(x => x.manages).map(x => x.name), ['full']);
    await ok('/api/users/add', { name: 'desk', group: 'write', password: pass, comment: 'Front desk', areas: ['devices'] }); assert.match(await raw('/user print detail'), /Front desk \[xplobox devices\]/);
    const me = await as('desk', async () => ({ me: (await ok('/api/logins')).me, dns: await call('/api/dns/static/add', { name: 'desk.lan', address: '192.168.88.9' }), rename: await call('/api/devices/rename', { mac: MAC, name: 'Desk PC' }) }));
    console.log('     as desk:', JSON.stringify(me).slice(0, 600));
    assert.deepEqual([me.me.group, me.me.areas, me.me.manages], ['write', ['devices'], false]); assert.equal(me.dns.status, 403); assert.equal(me.rename.status, 200); assert.doesNotMatch(await raw('/ip dns static print terse'), /desk\.lan/);
    // allowed addresses: this PC, then somewhere else, then everywhere again
    await ok('/api/users/set', { name: 'desk', address: '192.168.88.0/24, 192.168.77.5' }); assert.equal((await users('desk')).address, '192.168.88.0/24, 192.168.77.5/32'); assert.equal((await as('desk', async () => 1)), 1);
    await ok('/api/users/set', { name: 'desk', address: '192.168.77.0/24' }); const far = await as('desk', async () => 1); assert.ok(far.refused, JSON.stringify(far)); console.log('     from another address:', far.refused, far.error);
    await ok('/api/users/set', { name: 'desk', address: '' }); assert.equal((await users('desk')).address, ''); assert.equal(await as('desk', async () => 1), 1);
    assert.equal((await call('/api/users/set', { name: 'admin', address: '192.168.77.0/24' })).status, 409, 'never lock out the login XploBox uses');
    await ok('/api/users/set', { name: 'desk', disabled: true }); assert.equal((await users('desk')).disabled, true); assert.ok((await as('desk', async () => 1)).refused); await ok('/api/users/set', { name: 'desk', disabled: false });
    // a group of our own
    const rights = ['ssh', 'read', 'test', 'winbox', 'api']; await ok('/api/users/groups/save', { name: 'helpdesk', rights }); const own = (await ok('/api/users/groups')).groups.find(x => x.name === 'helpdesk'); assert.deepEqual([...own.rights].sort(), [...rights].sort());
    await ok('/api/users/groups/save', { name: 'helpdesk', rights: ['ssh', 'read'] }); assert.deepEqual((await ok('/api/users/groups')).groups.find(x => x.name === 'helpdesk').rights.sort(), ['read', 'ssh']);
    await ok('/api/users/set', { name: 'desk', group: 'helpdesk', areas: null }); const u = await users('desk'); assert.deepEqual([u.group, u.areas, u.comment], ['helpdesk', null, 'Front desk']);
    const low = await as('desk', async () => ({ me: (await ok('/api/logins')).me, dns: await call('/api/dns/static/add', { name: 'low.lan', address: '192.168.88.9' }) })); console.log('     only read:', JSON.stringify(low).slice(0, 400)); assert.notEqual(low.dns.status, 200);
    assert.equal((await call('/api/users/groups/remove', { name: 'helpdesk' })).status, 409); await ok('/api/users/remove', { name: 'desk' }); await ok('/api/users/groups/remove', { name: 'helpdesk' }); assert.doesNotMatch(await raw('/user print detail'), /desk/);
  });
  await step('everything else that changes the router', async () => {
    const items = async (menu, name) => (await ok(menu)).find(x => x.name === name);
    await ok('/api/dns/static/add', { name: 'nas.lan', address: '192.168.88.9' }); await ok('/api/dns/static/remove', { id: (await items('/api/dns/static', 'nas.lan')).id, name: 'nas.lan' });
    await ok('/api/routes/add', { destination: '10.9.0.0/24', gateway: '192.168.88.2', distance: 1 }); const rt = (await ok('/api/routes')).find(r => r.destination === '10.9.0.0/24'); await ok('/api/routes/remove', { id: rt.id, destination: rt.destination });
    await ok('/api/bandwidth/queue/add', { name: 'q1', target: lan, up: '5M', down: '10M' }); await ok('/api/vlans/add', { name: 'vlan20', vlanId: 20, interface: 'ether3' });
    await ok('/api/users/add', { name: 'tester', group: 'read', password: 'Str0ng-pass-1' });
    await ok('/api/scripts/add', { name: 's1', source: ':log info "hello name=x"' }); const run = await ok('/api/scripts/execute', { scriptName: 's1' });
    await until('script done', async () => { const o = await ok(`/api/scripts/${run.executionId}/output`); assert.notEqual(o.status, 'error', JSON.stringify(o)); return o.status === 'done'; }); assert.match(await raw('/log print'), /hello name=x/);
    await ok('/api/scheduler/add', { name: 'j1', onEvent: 's1', startTime: '03:00:00', interval: '1d' }); const j = await items('/api/scheduler', 'j1'); assert.deepEqual([j.onEvent, j.interval, j.startTime], ['s1', '1d', '03:00:00']);
    // The search finds things by name, and never sees a password.
    const f = await ok('/api/find'), has = (page, name) => assert.ok(f.items.some(i => i.page === page && i.name === name), `${page}: ${name} is not found in ${JSON.stringify(f.items.map(i => `${i.page}: ${i.name}`)).slice(0, 1500)}`);
    for (const [page, name] of [['Interfaces', 'ether1'], ['Interfaces', 'vlan20'], ['Bandwidth', 'q1'], ['Users', 'tester'], ['Scripts', 's1'], ['Automation', 'j1'], ['IP Addresses', '192.168.88.1/24']]) has(page, name);
    assert.ok(f.items.some(i => i.page === 'Firewall'), 'firewall rules'); assert.ok(!/Str0ng-pass/.test(JSON.stringify(f))); assert.ok(f.services.length > 10);
    for (const recipeId of ['daily-backup', 'wan-health-check', 'log-rotation', 'block-office-hours', 'interface-watchdog', 'bandwidth-alert']) { await ok('/api/automation/deploy-recipe', { recipeId }); await ok('/api/automation/remove-recipe', { recipeId }); }
    const ping = await ok('/api/network/ping', { host: '10.0.2.2', count: 3 }); assert.match(JSON.stringify(ping), /10\.0\.2\.2/); await ok('/api/network/traceroute', { host: '10.0.2.2' });
    await ok('/api/netwatch/add', { host: '10.0.2.2', interval: '10s', upScript: ':log info "up name=x"' }); const nw = (await ok('/api/netwatch')).find(n => n.host === '10.0.2.2'); assert.equal(nw.upScript, ':log info "up name=x"');
    await ok('/api/nat/port-forward', { externalPort: 8080, internalIp: lan, internalPort: 80, protocol: 'tcp', comment: 'cam' });
    await ok('/api/dhcp/reserve', { mac: MAC, ip: '192.168.88.77' }); await ok('/api/devices/rename', { mac: MAC, name: 'Test PC' }); assert.equal((await ok('/api/dhcp-clients')).find(d => d.mac === MAC).hostname, 'Test PC');
    if (!v6) {
      await ok('/api/vpn/wireguard/create', { name: 'wg1', listenPort: 51820 });
      const { publicKey } = await ok('/api/vpn/wireguard/generate-keys', {}); await ok('/api/vpn/peer/add', { name: 'Lost phone', allowedIps: '10.77.0.2/32', publicKey });
      const phone = async () => (await ok('/api/vpn')).wireguard.peers.find(p => p.publicKey === publicKey);
      let p = await phone(); assert.deepEqual([p.name, p.enabled, p.connected], ['Lost phone', true, false], 'never used, so not connected');
      await ok('/api/vpn/peer/toggle', { publicKey, enabled: false }); p = await phone(); assert.equal(p.enabled, false); await ok('/api/vpn/peer/toggle', { publicKey, enabled: true }); p = await phone(); assert.equal(p.enabled, true);
      await ok('/api/vpn/peer/remove', { publicKey }); assert.equal(await phone(), undefined);
      // One button: no address given, the router's own network is found or made.
      const next = (await ok('/api/vpn/peer/next')).address, k2 = (await ok('/api/vpn/wireguard/generate-keys', {})).publicKey, one = await ok('/api/vpn/peer/add', { name: 'One button', publicKey: k2, setupNetwork: true, createInterface: true }); assert.match(next, /^10\.0\.0\.2\/32$|^1[07]/);
      assert.equal(one.peer.allowedAddress, next); assert.ok(one.network.every(n => n.ok), JSON.stringify(one.network)); assert.match((await ok('/api/vpn/peer/next')).address, /\.3\/32$/); await ok('/api/vpn/peer/remove', { publicKey: k2 });
    }
    const ddns = (await raw(':put [/ip cloud get ddns-enabled]')).trim(); assert.match(ddns, /^(yes|no|true|false|auto)$/); assert.equal((await raw(`/ip cloud set ddns-enabled=${ddns === 'auto' ? 'auto' : 'no'}`)).trim(), ''); console.log('     fixed name:', ddns);
    await ok('/api/vpn/l2tp/toggle', { enabled: true, ipsecSecret: 'Shared-key-123' }); await ok('/api/vpn/l2tp/user/add', { name: 'ali', password: 'Str0ng-pass-2' });
    await ok('/api/vpn/l2tp/user/add', { name: 'left', password: 'Str0ng-pass-2' }); await ok('/api/vpn/ppp-secret/remove', { name: 'left' }); assert.ok(!JSON.stringify(await ok('/api/vpn/ppp-secrets')).includes('"left"'));
    await ok('/api/firewall/geo-block', { country: 'KP', block: true }); await ok('/api/firewall/geo-block', { country: 'KP', block: false });
    const copy = await ok('/api/config/snapshot', {}); assert.deepEqual((await ok(`/api/config/compare?from=${copy.id}`)).added, []); await ok('/api/ip-addresses/add', { address: '10.78.0.1/24', interface: 'ether4', comment: 'since the copy' });
    const since = await ok(`/api/config/compare?from=${copy.id}`); assert.equal(since.added.length, 1, JSON.stringify(since).slice(0, 400)); assert.match(JSON.stringify(since.added), /10\.78\.0\.1/); const extra = (await ok('/api/ip-addresses')).find(a => a.address === '10.78.0.1/24'); await ok('/api/ip-addresses/remove', { id: extra.id, address: extra.address });
    const b = await ok('/api/backup/create', { name: 'xb1', password: 'Str0ng-pass-3' });
    const file = Buffer.from(await (await fetch(`${base}/api/backup/download?file=${encodeURIComponent(b.filename)}`, { headers: { 'x-session-id': sid } })).arrayBuffer()); console.log('     backup', b.filename, file.length, 'bytes, starts with', file.subarray(0, 4).toString('hex')); assert.ok(file.length > 2000 && !file.includes('Shared-key-123'));
    const text = JSON.stringify(await ok('/api/config/export')); assert.match(text, /xplobox-setup/); for (const secret of ['Shared-key-123', 'Str0ng-pass']) assert.ok(!text.includes(secret), `exported settings contain ${secret}`); assert.doesNotMatch(text, /private-key=/);
    await ok('/api/access/allowed-ip/add', { address: '192.168.88.0/24' }); await ok('/api/access/apply', { ports: [22, 8291], bruteForce: true, confirm: 'RESTRICT' }); await ok('/api/access/remove', {});
    await ok('/api/health-check'); await ok('/api/health-check/fix', { id: 'services' });
  });
  await step('the script examples do what they say', async () => {
    const page = fs.readFileSync(path.join(__dirname, '../../xplobox-api-integrated.html'), 'utf8');
    const examples = Object.values(new Function(`return (${/const SCRIPT_TEMPLATES = (\{[\s\S]*?\n\});/.exec(page)[1]})`)()); assert.ok(examples.length > 5);
    const SAYS = { system_info: /CPU \d+%, free memory \d+ MB, up \d/, health_check: /The router is (fine|busy): CPU \d+%/, cleanup_logs: /The log was emptied by a script/, check_dns: /DNS (works: example\.com is \d|does not work)/, firewall_stats: /rule "[^"]*": \d+ packets, \d+ bytes/, dhcp_status: /Devices with an address: \d+/, vpn_check: /WireGuard devices connected: \d+/ };
    for (const x of examples.filter(e => !(v6 && e.needs === 7))) {
      await ok('/api/scripts/add', { name: x.name, source: x.source });
      const { executionId } = await ok('/api/scripts/execute', { scriptName: x.name }), end = await until(`${x.name} to finish`, async () => { const r = await ok(`/api/scripts/${executionId}/output`); return r.status !== 'running' && r; });
      assert.equal(end.status, 'done', `${x.name}: ${end.output}`); assert.ok(SAYS[x.name], `${x.name}: what does it say?`);
      const line = await until(`${x.name} in the log`, async () => (SAYS[x.name].exec(await raw('/log print')) || [])[0], 10000); console.log(`     ${x.name}: ${line}`);
      if (x.name === 'cleanup_logs') { assert.ok((await raw('/log print')).trim().split('\n').length < 12, 'the log is empty'); assert.doesNotMatch(await raw('/system logging action print terse where name=memory'), /memory-lines=1\b/); }
      await ok('/api/scripts/remove', { name: x.name });
    }
  });
  await step('guest network', async () => {
    const g = await ok('/api/guest'); console.log('     free ports', JSON.stringify(g.candidates.filter(p => p.usable).map(p => p.name)).slice(0, 200)); await ok('/api/guest/apply', { port: 'ether4' });
    assert.equal((await ok('/api/guest')).enabled, true); await until('internet', () => online()); await ok('/api/guest/disable', {}); assert.equal((await ok('/api/guest')).enabled, false); assert.doesNotMatch(await raw('/export'), /xplobox-guest/);
  });
  // Somebody else's computer on the free port: a visitor, then a customer.
  const visitor = (...a) => host('ip', 'netns', 'exec', 'visitor', ...a), out = (...a) => { try { return visitor(...a); } catch (e) { return `${e.stdout || ''}${e.stderr || ''}` || e.message; } };
  const opens = (dev, url, ...more) => out('curl', '-sk', '-m', '5', '-o', '/dev/null', '-w', '%{http_code} %{remote_ip} %{exitcode} %{redirect_url}', '--interface', dev, ...more, url);
  const reaches = (dev, ip, port) => { const t = out('curl', '-s', '-m', '3', '-v', '--interface', dev, `telnet://${ip}:${port}`); return /Connected to|Established connection/i.test(t); };
  await step('speed limits hold although FastTrack is on', async () => {
    const hits = async () => Number((await raw(':put [/ip firewall filter get [find comment="xplobox-nofast:src"] packets]')).trim()) || 0, name = 'PC limit';
    const names = async () => (await ok('/api/bandwidth/limits')).queues.map(x => x.name).join(), find = async (n) => (await ok('/api/bandwidth/limits')).queues.find(x => x.name === n);
    // MikroTik's standard settings have FastTrack; a blank virtual router and Quick Setup do not.
    assert.equal((await raw('/ip firewall filter add chain=forward action=fasttrack-connection connection-state=established,related comment=lab-fast place-before=[:pick [find where chain=forward] 0]')).trim(), '');
    // (RouterOS can say 0 the first time it is asked for the numbers.)
    // q1 is a limit for this PC from an earlier step: a second one would do nothing, so it is refused.
    const no = await call('/api/bandwidth/queue/add', { name, target: lan, down: '8M', up: '4M' }); assert.equal(no.status, 409, JSON.stringify(no.body));
    await until('the limit that is there counts', async () => (await find('q1')).downBytes > 0, 10000);
    await ok('/api/bandwidth/queue/remove', { name: 'q1' });
    await ok('/api/bandwidth/queue/add', { name: 'house', target: '192.168.88.0/24', down: '90M', up: '90M' });
    await ok('/api/bandwidth/queue/add', { name, target: lan, down: '8M', up: '4M' }); let v = await ok('/api/bandwidth/limits'); let q = v.queues.find(x => x.name === name); assert.deepEqual([v.fasttrack, v.escapes, q.down, q.up, q.behind], [true, false, '8M', '4M', ''], JSON.stringify(v)); assert.equal(await names(), `${name},house`);
    for (let i = 0; i < 5; i++) { (await open()).end(); }
    await until('the limit counts', async () => { q = await find(name); return q.upBytes > 0 && q.downBytes > 0; }, 15000); await until('kept out of FastTrack', async () => await hits() > 0, 10000); console.log('     bytes in the limit', q.upBytes, q.downBytes, '| kept out of FastTrack', await hits());
    // Another device: in front of the wider limit; Undo puts it back to the end, and in front of the next one.
    await ok('/api/bandwidth/queue/add', { name: 'far', target: '10.99.0.5', down: '1M', up: '1M' }); let last; const undo = () => ok('/api/undo/last', { id: last }), sent = async (p, b) => { const r = await call(p, b, { check: 'no timer' }); assert.equal(r.status, 200, `${p} ${JSON.stringify(r.body)}`); last = r.undoId; assert.ok(last, 'there is an Undo'); }; const far = async () => { await sent('/api/bandwidth/queue/set', { id: (await find('far')).id, name: 'far', target: '192.168.88.78', down: '1M', up: '1M' }); return names(); };
    assert.equal(await far(), `${name},far,house`); await undo(); assert.equal(await names(), `${name},house,far`);
    await ok('/api/bandwidth/queue/add', { name: 'end', target: '10.99.0.6', down: '1M', up: '1M' }); assert.equal(await far(), `${name},far,house,end`); await undo(); assert.equal(await names(), `${name},house,far,end`);
    for (const n of ['house', 'far', 'end']) await ok('/api/bandwidth/queue/remove', { id: (await find(n)).id, name: n });
    await ok('/api/bandwidth/queue/set', { id: q.id, name, target: lan, down: '2M', up: '1M' }); await sent('/api/bandwidth/queue/toggle', { id: q.id, name, disabled: true }); assert.equal((await find(name)).disabled, true); assert.doesNotMatch(await raw('/export'), /xplobox-nofast/);
    await undo(); assert.match(await raw('/export'), /xplobox-nofast/);
    await ok('/api/bandwidth/fair', { down: 100, up: 20 }); v = await ok('/api/bandwidth/limits'); assert.ok(v.queues.findIndex(x => x.fair) > v.queues.findIndex(x => x.name === name)); await until('internet', () => online()); await ok('/api/bandwidth/fair', {});
    await ok('/api/bandwidth/queue/remove', { id: q.id, name }); assert.doesNotMatch(await raw('/export'), /xplobox-(nofast|limited|fair)/);
    console.log('     blocked by the firewall', (await ok('/api/firewall')).droppedPackets);
    await raw('/ip firewall filter remove [find comment=lab-fast]'); await until('internet', () => online());
  });
  await step('login page: a visitor needs a voucher', async () => {
    try { host('ip', 'netns', 'add', 'visitor'); } catch { /* there */ } host('ip', 'link', 'set', 'xbtap4', 'netns', 'visitor'); visitor('ip', 'link', 'set', 'lo', 'up'); visitor('ip', 'link', 'set', 'xbtap4', 'address', '02:00:00:00:00:77', 'up');
    await ok('/api/guest/apply', { port: 'ether4' }); const s = await ok('/api/hotspot/setup', {}); console.log('     login page', s.login); await sleep(2000); assert.doesNotMatch(await raw('/ip hotspot print terse'), /^\s*\d+\s+\w*I/m);
    const ip = out('udhcpc', '-i', 'xbtap4', '-n', '-q', '-t', '15', '-s', path.join(__dirname, 'visitor.sh')); console.log('     the visitor got', out('ip', '-4', '-br', 'addr', 'show', 'xbtap4').trim(), ip.trim().split('\n').at(-1).slice(0, 80));
    const first = opens('xbtap4', 'http://104.16.132.229/'); console.log('     first page:', first); assert.match(first, /^30\d .*\/login/);
    // The login page answers on port 443 itself, so a connection says nothing: look who answers. A port it does not know must be closed.
    const inet = () => { const r = opens('xbtap4', 'http://104.16.132.229/'); return /^[2-5]\d\d /.test(r) && !/\/login/.test(r); };
    assert.equal(inet(), false, 'no internet before the login'); assert.equal(reaches('xbtap4', '104.16.132.229', 8443), false, 'other ports neither');
    await ok('/api/hotspot/package', { name: 'lab', down: '5M', up: '2M', devices: 1 }); const { codes } = await ok('/api/hotspot/vouchers', { count: 2, package: 'lab', hours: 1, gb: 1 });
    console.log('     login:', out('curl', '-s', '-m', '8', '-o', '/dev/null', '-w', '%{http_code} %{redirect_url}', '--data-urlencode', `username=${codes[0]}`, '--data-urlencode', `password=${codes[0]}`, `${s.login}`)); await until('the voucher opens the internet', inet, 15000);
    let u = (await ok('/api/hotspot/view')).users.find(x => x.name === codes[0]); assert.equal(u.online.length, 1, JSON.stringify(u)); assert.equal(u.time, 3600); assert.equal(u.data, 1e9);
    assert.equal(reaches('xbtap4', '192.168.88.1', 22), false, 'the login of the router'); assert.equal(reaches('xbtap4', lan, 22), false); assert.match(await raw('/queue simple print terse'), /max-limit=2M\/5M/);
    await ok('/api/hotspot/user/set', { id: u.id, name: u.name, disabled: true }); await until('paused: no internet', () => !inet(), 10000); await until('the home network goes on', () => online());
    await ok('/api/hotspot/off', {}); await until('without the login page', inet, 20000); await ok('/api/guest/disable', {}); assert.doesNotMatch(await raw('/export'), /xplobox-(guest|hotspot)/);
    for (const c of (await ok('/api/hotspot/view')).users) await ok('/api/hotspot/user/remove', { id: c.id, name: c.name, type: 'hotspot' });
  }, 240);
  await step('PPPoE server: a customer dials in and gets internet, and nothing else', async () => {
    visitor('ip', 'addr', 'flush', 'dev', 'xbtap4'); const ports = async () => (await raw('/interface bridge port print terse')).split('\n').find(l => /interface=ether4/.test(l)) || ''; const inHome = await ports(); await raw('/ip firewall filter add chain=forward action=fasttrack-connection connection-state=established,related comment=lab-fast place-before=[:pick [find where chain=forward] 0]'); console.log('     the port before:', inHome.trim().slice(0, 120));
    const r = await ok('/api/pppoe/setup', { place: 'ether4' }); assert.match(await ports(), /^\s*\d+\s+\w*X/, 'out of the home network'); assert.equal(r.net, '10.20.0.0/22'); await ok('/api/pppoe/package', { name: 'lab10', down: '10M', up: '5M' });
    await ok('/api/pppoe/customer/add', { name: 'Ali Khan', password: 'Lab pass 1', package: 'lab10', note: 'House 5' }); let v = await ok('/api/pppoe'); assert.equal(v.servers[0].on, true); assert.equal(v.packages.find(p => p.name === 'lab10').customers, 1);
    const dial = () => { try { visitor('pppd', 'plugin', process.env.PPPOE_PLUGIN || 'pppoe.so', 'nic-xbtap4', 'user', 'Ali Khan', 'password', 'Lab pass 1', 'noauth', 'nodefaultroute', 'unit', '7', 'noipv6', 'updetach', 'maxfail', '1', 'debug'); return ''; } catch (e) { return `${e.stdout || ''}${e.stderr || ''}${e.message}`.slice(-900); } };
    const bad = dial(); if (bad) { console.log('     dial:', bad); if (/plugin|module|not supported|Couldn't create|\/dev\/ppp|ENOENT/i.test(bad)) console.log('     NOT CHECKED: this machine can not dial in'); else throw new Error('the customer could not log in'); }
    else {
      visitor('ip', 'route', 'replace', '104.16.132.229/32', 'dev', 'ppp7'); visitor('ip', 'route', 'replace', '192.168.88.0/24', 'dev', 'ppp7');
      await until('internet for the customer', () => reaches('ppp7', '104.16.132.229', 443), 15000); assert.equal(reaches('ppp7', '192.168.88.1', 22), false, 'the login of the router'); assert.equal(reaches('ppp7', '10.20.0.1', 22), false); assert.equal(reaches('ppp7', lan, 22), false, 'the home network');
      v = await ok('/api/pppoe'); const c = v.customers.find(x => x.name === 'Ali Khan'); console.log('     online:', JSON.stringify(c)); assert.match(c.online.address, /^10\.20\./); assert.match(await raw('/queue simple print terse'), /max-limit=5M\/10M/); assert.match(await raw('/ip firewall address-list print terse'), /list=xplobox-limited/);
      await ok('/api/pppoe/customer/pause', { id: c.id, name: c.name, disabled: true }); await until('cut off', async () => !(await ok('/api/pppoe')).customers[0].online, 10000); assert.match(dial(), /./, 'a paused customer can not come back'); await ok('/api/pppoe/customer/pause', { id: c.id, name: c.name, disabled: false });
      await until('back again', () => !dial(), 30000);
    }
    v = await ok('/api/pppoe'); const c = v.customers[0]; await ok('/api/pppoe/customer/remove', { id: c.id, name: c.name }); const p = (await ok('/api/pppoe')).packages.find(x => x.name === 'lab10'); await ok('/api/pppoe/package/remove', { id: p.id, name: 'lab10' }); await ok('/api/pppoe/remove', {}); await raw('/ip firewall filter remove [find comment=lab-fast]'); assert.doesNotMatch(await raw('/export'), /xplobox-(pppoe|limited|nofast)/); assert.doesNotMatch(await ports(), /^\s*\d+\s+\w*X/, 'the port is at home again'); await until('internet', () => online());
  }, 240);
  // The virtual router has no radio, but on RouterOS 7 it can manage access points: the profiles are real, and so is the syntax.
  await step('the name and password of the Wi-Fi', async () => {
    // A change of the Wi-Fi one uses oneself has to go on without the connection, over the API too.
    // (Quick Setup switched the API off, because it is not encrypted.)
    await raw('/ip service set [find name=api] disabled=no'); await until('the API', async () => /^false/m.test(await raw(':put [/ip service get [find name=api] disabled]')), 5000);
    const r = await call('/api/login', { host: '192.168.88.1', apiPort: 8728, username: 'admin', password: '', connectionType: 'api' }); assert.equal(r.status, 200, JSON.stringify(r.body));
    await mod._internals.connections.get(r.body.sessionId).send(['/execute', '=script=:delay 1s; :log info "xb-api \\"one\\" \\$x"; :log info xb-api-two']); mod._internals.endSession(r.body.sessionId);
    await until('the script goes on after the connection is closed', async () => /xb-api "one" \$x[\s\S]*xb-api-two/.test(await raw('/log print where message~"^xb-api"')), 10000);
    await raw('/ip service set [find name=api] disabled=yes');
    // "Fix access" does this over the MAC address, also while somebody is connected by SSH: newer versions may list open connections as services.
    console.log('     services named ssh while SSH is used:', (await raw('/ip service print terse where name=ssh')).trim().split('\n').map(l => l.trim().slice(0, 120)).join(' | '));
    assert.equal((await raw(`/ip service set ${await mod._internals.serviceAt(conn, 'ssh')} disabled=no`)).trim(), '');
    const pass = 'Lab$word "1"; x\\y', name = 'Lab; "two" $x';
    if (/bad command name|expected end/i.test(await raw('/interface wifi configuration print terse'))) console.log('     no menu for the newer Wi-Fi here');
    else {
      await raw('/interface wifi security add name=xbs authentication-types=wpa2-psk,wpa3-psk passphrase="first pass"'); await raw('/interface wifi configuration add name=xbc ssid="Lab one" security=xbs');
      const v = await ok('/api/wifi'); assert.deepEqual(v.networks.map(n => [n.name, n.protection]), [['Lab one', 'password']]); assert.equal((await ok('/api/wifi/password', { network: 'Lab one' })).password, 'first pass');
      await ok('/api/wifi/change', { network: 'Lab one', name, password: pass }); assert.equal((await ok('/api/wifi')).networks[0].name, name); assert.equal((await ok('/api/wifi/password', { network: name })).password, pass);
      // What runs when the person is on this Wi-Fi: the router does it a second later, by itself.
      console.log('     the router shows:', (await raw('/interface wifi configuration print terse')).trim().slice(0, 300));
      const now = async (n) => { const r = await call('/api/wifi/password', { network: n }); return r.status === 200 && r.body.password; };
      await mod._internals.wifi.change(conn, { network: name, name: 'Lab; "3" $x', password: 'third $pass "3"' }, { mine: true }); await until('the script of the router', async () => await now('Lab; "3" $x') === 'third $pass "3"', 10000);
      await raw('/interface wifi configuration remove [find name=xbc]'); await raw('/interface wifi security remove [find name=xbs]');
    }
    if (/bad command name|expected end/i.test(await raw('/interface wireless security-profiles print terse'))) return console.log('     no menu for the older Wi-Fi here');
    assert.equal((await raw('/interface wireless security-profiles add name=xbp mode=none')).trim(), ''); assert.equal((await raw('/interface wireless security-profiles set [find name="xbp"] mode=dynamic-keys authentication-types=wpa2-psk wpa2-pre-shared-key="Lab\\$word \\"1\\"; x"')).trim(), '');
    assert.equal((await raw(':put [/interface wireless security-profiles get [find name=xbp] wpa2-pre-shared-key]')).trim(), 'Lab$word "1"; x'); await raw('/interface wireless security-profiles remove [find name=xbp]');
  });
  await step('safe undo: a small change, by the router', async () => {
    const before = await raw('/ip address print count-only');
    const undo = async () => { const ev = await raw(':put [/system scheduler get [find name="xplobox-undo"] on-event]'), a = await ok('/api/undo/now', {}), log = await raw('/log print'); if (a.restarts || /warning,? *XploBox safe undo: one step/.test(log)) { console.log('     undo went wrong:', JSON.stringify(a), '\n     ', ev.trim()); for (const m of ev.matchAll(/:do \{([^{}]*)\} on-error/g)) console.log('      by hand:', (await raw(m[1])).trim() || 'accepted'); throw new Error('the undo did not work'); } };
    let r = await ok('/api/ip-addresses/add', { address: '10.50.0.1/24', interface: 'ether2' }, { undo: true }); assert.equal(r.undo.restarts, false);
    await undo(); assert.equal(await raw('/ip address print count-only'), before);
    r = await ok('/api/dns/update', { servers: ['9.9.9.9'], allowRemoteRequests: true }, { undo: true }); await undo(); assert.match(await raw('/ip dns print'), /8\.8\.8\.8/);
    await ok('/api/routes/add', { destination: '10.8.0.0/24', gateway: '192.168.88.2' }); const rt = (await ok('/api/routes')).find(x => x.destination === '10.8.0.0/24');
    await ok('/api/routes/remove', { id: rt.id, destination: rt.destination }, { undo: true }); await undo(); assert.ok((await ok('/api/routes')).some(x => x.destination === '10.8.0.0/24' && x.gateway === '192.168.88.2'), 'the removed route is back');
    const nat = (await ok('/api/nat')).filter(x => !x.dynamic); await ok('/api/nat/remove', { id: nat[0].id, action: nat[0].action }, { undo: true }); await undo();
    const strip = (x) => JSON.stringify(x.filter(y => !y.dynamic).map(({ id, ...y }) => y)); assert.equal(strip(await ok('/api/nat')), strip(nat), 'the NAT rule is back in its place');
    await ok('/api/interfaces/toggle', { name: 'ether2', disable: true }, { undo: true }); await undo(); assert.equal((await ok('/api/interfaces')).find(i => i.name === 'ether2').disabled, false);
    await ok('/api/masquerade/toggle', { enabled: false }, { undo: true }); const off = await raw('/ip firewall nat print terse where action=masquerade'); assert.ok(off.trim().split('\n').every(l => /^\s*\d+\s+X/.test(l)), off); if (await online()) console.log('     still internet without masquerade:', off.trim()); await undo(); await until('internet', () => online());
  });
  await step('the check before a change: right, and only reading', async () => {
    const all = async () => (await raw('/export terse')).split('\n').filter(l => !l.startsWith('#')).join('\n'), before = await all(), bad = [];
    // A router where only the own network may log in: without its rule, nobody can.
    // Both on top: a rule further up that also lets the PC in would make chk-in needless.
    for (const [i, c] of ['action=accept src-address=192.168.88.0/24 comment=chk-in', 'action=drop comment=chk-drop'].entries()) await raw(`/ip firewall filter add chain=input ${c} place-before=[:pick [/ip firewall filter find dynamic=no] ${i}]`);
    console.log((await raw('/ip firewall filter print terse where chain=input')).replace(/\r/g, '').trim().split('\n').map(l => '     ' + l.slice(0, 200)).join('\n'));
    const start = await all(), addr = (await ok('/api/ip-addresses')).find(a => a.address === '192.168.88.1/24');
    for (const [want, p, b] of [
      ['cut-port', '/api/interfaces/toggle', { name: 'ether3', disable: true }], ['cut-address', '/api/ip-addresses/remove', { id: addr.id, address: addr.address }], ['line-off', '/api/interfaces/toggle', { name: 'ether1', disable: true }],
      ['net-sharing', '/api/masquerade/toggle', { enabled: false }], ['own-off', '/api/devices/pause', { mac: MAC, ip: lan, paused: true }], ['overlap', '/api/ip-addresses/add', { address: '192.168.88.7/24', interface: 'ether4' }],
      ['cut-firewall', '/api/terminal/exec', { command: '/ip firewall filter add chain=input action=drop place-before=0' }], ['cut-firewall', '/api/terminal/exec', { command: '/ip firewall filter disable [find comment=chk-in]' }], ['cut-service', '/api/terminal/exec', { command: '/ip service disable ssh' }],
    ]) { await call('/api/terminal/mode', { readOnly: false }); const seen = [await raw('/interface bridge host print terse'), await raw('/interface bridge port print terse')].map(x => x.replace(/\s+/g, ' ')); const r = await call(p, b, { check: true }), got = ((r.body.check || r.body).risks || []).map(x => x.id); if (want === 'cut-port' && got.includes('cut-maybe')) { console.log('     the port of this PC was not known:', JSON.stringify(seen)); got.push(want); } // a warning all the same
      if (![428, 409].includes(r.status) || !got.includes(want)) bad.push(`${p} ${JSON.stringify(b)}: ${r.status} ${JSON.stringify(got)}, expected ${want}`);
      // It was done, not refused: say which one before the connection is gone.
      if (r.status === 200) { console.log('     DONE WITHOUT A WARNING:', p, JSON.stringify(b), JSON.stringify(seen)); break; } }
    const end = await all(); await raw('/ip firewall filter remove [find comment~"^chk-"]'); assert.deepEqual(bad, []); assert.equal(end, start, 'nothing was changed'); assert.equal(await all(), before);
    for (const [p, b] of [['/api/dns/static/add', { name: 'nas2.lan', address: '192.168.88.9' }], ['/api/scripts/add', { name: 'fine', source: ':put 1' }]]) { const r = await call(p, b, { check: true }); assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.body).slice(0, 300)}`); }
    await raw('/ip dns static remove [find name="nas2.lan"]'); await raw('/system script remove [find name=fine]');
  });
  await step('a change that works stays by itself, one that breaks the internet does not', async () => {
    const timer = async () => /xplobox-undo/.test(await raw('/system scheduler print terse')), state = async () => (await ok('/api/undo'));
    let r = await call('/api/ip-addresses/add', { address: '10.50.0.1/24', interface: 'ether2' }, { check: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(await timer());
    await until('kept by itself', async () => { await state(); return !(await timer()); }, 60000); assert.equal((await state()).last.auto, true);
    await ok('/api/undo/last', { id: r.undoId }); assert.doesNotMatch(await raw('/ip address print terse'), /10\.50\.0\.1/);
    r = await call('/api/routes/add', { destination: '1.1.1.0/24', gateway: '192.168.88.2' }, { check: true }); assert.equal(r.status, 200, JSON.stringify(r.body));
    await until('seen', async () => ((await state()).pending || {}).problem === 'internet', 60000); await sleep(20000); assert.ok(await timer(), 'the timer stays'); await ok('/api/undo/now', {}); assert.doesNotMatch(await raw('/ip route print terse'), /1\.1\.1\.0\/24/);
  }, 200);
  await step('the Undo button puts back exactly what was there', async () => {
    const key = `${'B'.repeat(42)}A=`, look = async (m) => { const l = (await raw(`${m} export terse${v6 ? '' : ' show-sensitive'}`)).replace(/\r/g, '').split('\n').filter(x => /^(add|set|\/)/.test(x)); return (/nat|queue/.test(m) ? l : l.sort()).join('\n'); };
    for (const c of ['/ip dns static add name=nas.lan address=192.168.88.7 ttl=12h comment="the \\"NAS\\""', '/queue simple add name=TV target=192.168.88.21/32 max-limit=5M/20M burst-limit=6M/24M burst-threshold=4M/16M burst-time=8s/8s priority=3/3', '/queue simple add name=rest target=192.168.88.0/24 max-limit=50M/50M',
      '/system script add name=hello policy=read,write source=":log info \\"a \\$x b\\"\\r\\n:put 1"', '/system scheduler add name=nightly interval=1d start-time=03:00:00 policy=read,write on-event="hello; :put \\"x = 1\\""', '/tool netwatch add host=192.168.88.9 interval=30s up-script=":log info \\"it is up\\"" comment=box',
      '/ppp secret add name=ali password="pa ss\\"1" service=l2tp comment="Ali"', '/ip hotspot user add name=guest1 password=abc limit-uptime=2h', '/ip firewall address-list add list=mine address=192.168.88.0/25 comment=home', '/ip route add dst-address=10.8.8.0/24 gateway=192.168.88.2 distance=3 comment=shop',
      '/ip firewall nat add chain=dstnat action=dst-nat protocol=tcp dst-port=8081 in-interface=ether1 to-addresses=192.168.88.50 to-ports=81 comment="door"', ...(v6 ? [] : ['/interface wireguard add name=wgu listen-port=13299', `/interface wireguard peers add interface=wgu public-key="${key}" allowed-address=10.9.0.2/32 comment="phone" preshared-key="${key}"`])]) { const o = (await raw(c)).trim(); if (REFUSED.test(o)) console.log('     set-up:', c, '→', o); }
    const id = async (p, f) => (await ok(p)).find(f)?.id, bad = [];
    const nat = await id('/api/nat', x => /door/.test(JSON.stringify(x))), first = (await ok('/api/nat')).filter(x => !x.dynamic)[0];
    for (const [menu, p, b] of [
      ['/ip dns static', '/api/dns/static/remove', { id: await id('/api/dns/static', x => x.name === 'nas.lan'), name: 'nas.lan' }], ['/queue simple', '/api/bandwidth/queue/remove', { name: 'TV' }], ['/system script', '/api/scripts/remove', { name: 'hello' }], ['/system script', '/api/scripts/add', { name: 'hello', source: ':put 2' }],
      ['/system scheduler', '/api/scheduler/remove', { name: 'nightly' }], ['/system scheduler', '/api/scheduler/toggle', { name: 'nightly', disabled: true }], ['/tool netwatch', '/api/netwatch/remove', { id: await id('/api/netwatch', x => x.host === '192.168.88.9'), host: '192.168.88.9' }],
      ['/ppp secret', '/api/vpn/ppp-secret/remove', { name: 'ali' }], ['/ip hotspot user', '/api/hotspot/user/remove', { id: await id('/api/hotspot/users', x => x.name === 'guest1'), name: 'guest1' }], ['/ip route', '/api/routes/remove', { id: await id('/api/routes', x => x.destination === '10.8.8.0/24'), destination: '10.8.8.0/24' }],
      ['/ip firewall address-list', '/api/address-lists/remove', { id: await id('/api/address-lists', x => x.address === '192.168.88.0/25'), address: '192.168.88.0/25' }], ['/ip firewall nat', '/api/nat/remove', { id: nat, action: 'dst-nat' }], ['/ip firewall nat', '/api/nat/remove', { id: first.id, action: first.action }], ['/ip firewall nat', '/api/masquerade/toggle', { enabled: false }],
      ['/ip firewall nat', '/api/nat/port-forward', { externalPort: 8085, internalIp: '192.168.88.21', protocol: 'tcp+udp' }], ['/ip dns', '/api/dns/update', { servers: ['1.1.1.1'], allowRemoteRequests: true }], ['/interface ethernet', '/api/interfaces/toggle', { name: 'ether4', disable: true }], ['/ip address', '/api/ip-addresses/add', { address: '10.51.0.1/24', interface: 'ether4' }],
      ['/ip route', '/api/routes/add', { destination: '10.52.0.0/24', gateway: '192.168.88.2' }], ['/ip firewall address-list', '/api/address-lists/add', { list: 'mine', address: '192.168.88.77' }],
      ...(v6 ? [] : [['/interface wireguard peers', '/api/vpn/peer/remove', { publicKey: key }], ['/interface wireguard peers', '/api/vpn/peer/toggle', { publicKey: key, enabled: false }]]),
    ]) {
      try {
        const was = await look(menu); let r = await call(p, b, { check: true }); const asked = r.status === 428 ? r.body.check.risks.map(x => x.id) : []; if (asked.length) r = await call(p, b, { check: true, accept: asked });
        if (r.status !== 200 || !r.undoId) { bad.push(`${p}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}, no undo`); continue; }
        if (await look(menu) === was) bad.push(`${p}: nothing changed`);
        const u = await call('/api/undo/last', { id: r.undoId }); if (u.status !== 200) bad.push(`${p}: undo ${u.status} ${JSON.stringify(u.body)}`);
        const now = await look(menu); if (now !== was) bad.push(`${p}\n   was ${was.split('\n').filter(l => !now.includes(l)).join(' | ')}\n   now ${now.split('\n').filter(l => !was.includes(l)).join(' | ')}`);
      } catch (e) { bad.push(`${p}: ${e.message}`); }
    }
    for (const x of bad) console.log('     ' + x); assert.equal(bad.length, 0, `${bad.length} not put back exactly`);
    for (const c of ['/ip dns static remove [find name=nas.lan]', '/queue simple remove [find name~"^(TV|rest)$"]', '/system script remove [find name=hello]', '/system scheduler remove [find name=nightly]', '/tool netwatch remove [find comment=box]', '/ppp secret remove [find name=ali]', '/ip hotspot user remove [find name=guest1]', '/ip route remove [find comment=shop]', '/ip firewall nat remove [find comment=door]', '/ip firewall address-list remove [find list=mine]', ...(v6 ? [] : ['/interface wireguard remove [find name=wgu]'])]) await raw(c);
    await until('internet', () => online());
  }, 200);
  await step('safe undo: a big change, with a backup and a restart', async () => {
    await ok('/api/undo/start', { minutes: 5 });
    await ok('/api/ip-addresses/add', { address: '10.60.0.1/24', interface: 'ether2' });
    // The router's own timer, only sooner than 5 minutes; then a mistake that locks everybody out.
    await raw('/system scheduler set [find name="xplobox-undo"] interval=15s'); await raw('/ip firewall filter add chain=input action=drop comment="oops" place-before=[:pick [/ip firewall filter find dynamic=no] 0]').catch(() => {});
    await sleep(3000); assert.equal(await online(2000, '192.168.88.1', 22), false, 'the mistake locks everybody out'); console.log('     locked out');
    await sleep(20000); sid = null; await login();
    const out = await raw('/export'); assert.doesNotMatch(out, /10\.60\.0\.1|oops|xplobox-undo/); assert.match(out, /xplobox-setup|192\.168\.88\.1/); await until('internet', () => online(), 60000);
    assert.equal((await ok('/api/undo')).pending, null);
  });
  await step('new device alert, after the restart', () => joins('xbnew2', '02:00:00:00:00:52'));
  await step('a restart while the first line is dead: the backup line', async () => {
    await ok('/api/wan/apply-lb', { method: 'failover', wans: [{ name: 'ether1' }, { name: 'ether2' }], healthCheck: true }); if (!v6) assert.match(await raw(':put [/tool netwatch get [find comment="xplobox-lb-ether1-watch"] startup-delay]'), /^(00:00:30|30s)/);
    host('ip', 'addr', 'del', '1.1.1.1/32', 'dev', 'lo'); host('ip', 'route', 'replace', 'blackhole', '1.1.1.1/32');
    await raw(':execute "/system reboot"').catch(() => {}); await until('the restart', async () => !(await online(1000, '192.168.88.1', 22)), 40000); sid = null; await login(); let n = 1;
    await until('the backup line takes over', async () => /^10\.0\.3\./.test(await leaves(`104.16.137.${n++}`)), 120000);
    const up = (await raw(':put [/system resource get uptime]')).trim(); console.log(`     on the backup ${up} after the start`); assert.match(up, /^(00:0[0-3]:|[1-3]m|\d+s)/);
    host('ip', 'route', 'del', 'blackhole', '1.1.1.1/32'); host('ip', 'addr', 'add', '1.1.1.1/32', 'dev', 'lo');
    await until('the first line is used again', async () => /^10\.0\.2\./.test(await leaves(`104.16.138.${n++}`)), 90000); await ok('/api/wan/remove-lb', {}); await until('internet', () => online());
  }, 330);
  const once = [...new Set(refused)]; console.log(`\n===== ${once.length} commands RouterOS refused =====`); for (const x of once) console.log(x);
  console.log(`\n${passed} passed, ${failed.length} failed${failed.length ? ': ' + failed.join(', ') : ''}`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('TEST STOPPED', e); process.exit(1); });
