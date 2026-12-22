// Runs XploBox's own routes against a virtual RouterOS (CHR) and prints every router command
// that RouterOS refused, plus what each screen got.   node test/chr/survey.js [ssh|api]
'use strict';
const os = require('os'), fs = require('fs'), path = require('path');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-chr-')); process.env.XPLOBOX_API_RATE_LIMIT = '1000000';
const mod = require('../../server-enhanced.js');
const type = process.argv[2] || 'ssh', sleep = (ms) => new Promise(r => setTimeout(r, ms));
const REFUSED = /expected end of command|bad command name|syntax error|bad parameter|failure:|input does not match|expected |invalid value|no such item|value of .* out of range|unknown parameter|missing value/i;
(async () => {
  const srv = await mod.start(0, '127.0.0.1', { quiet: true }); const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (p, b, sid) => { const x = await fetch(base + p, { method: b ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(sid ? { 'x-session-id': sid } : {}) }, body: b && JSON.stringify(b) }); return { s: x.status, b: await x.json().catch(() => ({})) }; };
  const L = { host: '127.0.0.1', port: 2222, apiPort: 8728, username: 'admin', password: '', connectionType: type };
  let r; for (let i = 0; i < 90; i++) { r = await call('/api/login', L); if (r.s === 409 || r.s === 200) break; await sleep(1500); mod._internals.targetFailures?.clear(); }
  if (r.s === 409) r = await call('/api/login', { ...L, acceptFingerprint: r.b.hostKey.fingerprint });
  console.log('login', r.s, JSON.stringify(r.b).slice(0, 300)); const sid = r.b.sessionId; const conn = mod._internals.connections.get(sid);
  const refused = []; let at = 'start';
  const raw = conn._executeRaw.bind(conn); conn._executeRaw = async (cmd, ...a) => { try { const o = await raw(cmd, ...a); if (REFUSED.test(String(o).slice(0, 400))) refused.push(`[${at}] ${cmd.slice(0, 230)}\n      → ${String(o).trim().slice(0, 160)}`); return o; } catch (e) { refused.push(`[${at}] ${cmd.slice(0, 230)}\n      → THROWN ${e.message}`); throw e; } };
  const go = async (p, b) => { at = p; const t = Date.now(); const x = await call(p, b, sid); console.log(`${x.s === 200 ? 'ok ' : 'BAD'} ${b ? 'POST' : 'GET '} ${p} ${x.s} ${Date.now() - t}ms ${JSON.stringify(x.b).slice(0, b ? 260 : 420)}`); return x; };
  const src = fs.readFileSync(path.join(__dirname, '../../server-enhanced.js'), 'utf8');
  await go('/api/ip-addresses/add', { address: '192.168.88.1/24', interface: 'ether3' });
  for (const g of new Set([...src.matchAll(/^app\.get\('(\/api\/[^':]+)'/gm)].map(m => m[1]).filter(p => !/discover|download/.test(p)))) await go(g + (g.endsWith('test-domain') ? '?domain=youtube.com' : ''));
  for (const [p, b] of [
    ['/api/dns/static/add', { name: 'nas.lan', address: '192.168.88.9' }], ['/api/dns/static/remove', { name: 'nas.lan', address: '192.168.88.9' }], ['/api/dns/safe-search', { enabled: true }], ['/api/dns/safe-search', { enabled: false }],
    ['/api/routes/add', { destination: '10.9.0.0/24', gateway: '192.168.88.2', distance: 1 }], ['/api/firewall/service/toggle', { serviceId: 'youtube', block: true }], ['/api/firewall/test-domain?domain=youtube.com'], ['/api/firewall/service/toggle', { serviceId: 'youtube', block: false }],
    ['/api/firewall/service/toggle', { serviceId: 'torrents', block: true }], ['/api/firewall/service/toggle', { serviceId: 'torrents', block: false }], ['/api/firewall/block-domain', { domain: 'example.org' }],
    ['/api/bandwidth/queue/add', { name: 'q1', target: '192.168.88.50', up: '5M', down: '10M' }], ['/api/bandwidth/queue/remove', { name: 'q1' }], ['/api/vlans/add', { name: 'vlan20', vlanId: 20, interface: 'ether3' }], ['/api/users/add', { name: 'tester', group: 'read', password: 'Str0ng-pass-1' }], ['/api/users/remove', { name: 'tester' }],
    ['/api/scripts/add', { name: 's1', source: ':log info "hello name=x"' }], ['/api/scripts/execute', { scriptName: 's1' }], ['/api/scheduler/add', { name: 'j1', onEvent: 's1', startTime: '03:00:00', interval: '1d' }], ['/api/scheduler/toggle', { name: 'j1', disabled: true }], ['/api/scheduler'], ['/api/scheduler/remove', { name: 'j1' }], ['/api/scripts/remove', { name: 's1' }],
    ...['daily-backup', 'wan-health-check', 'log-rotation', 'block-office-hours', 'bandwidth-alert'].flatMap(id => [['/api/automation/deploy-recipe', { recipeId: id }], ['/api/automation/remove-recipe', { recipeId: id }]]),
    ['/api/network/ping', { host: '10.0.2.2', count: 3 }], ['/api/network/traceroute', { host: '10.0.2.2' }], ['/api/netwatch/add', { host: '10.0.2.2', interval: '10s' }], ['/api/nat/port-forward', { externalPort: 8080, internalIp: '192.168.88.50', internalPort: 80, protocol: 'tcp', comment: 'cam' }],
    ['/api/devices/pause', { mac: '02:00:00:00:00:50', ip: '192.168.88.50', paused: true }], ['/api/devices/pause', { mac: '02:00:00:00:00:50', ip: '192.168.88.50', paused: false }], ['/api/vpn/wireguard/create', { name: 'wg1', listenPort: 51820, address: '10.7.0.1/24' }], ['/api/vpn/wireguard/generate-keys', {}],
    ['/api/vpn/l2tp/toggle', { enabled: true, ipsecSecret: 'Shared-key-123' }], ['/api/vpn/l2tp/user/add', { name: 'ali', password: 'Str0ng-pass-2' }], ['/api/access/allowed-ip/add', { address: '10.0.2.0/24' }], ['/api/access/apply', { ports: [8291], bruteForce: true, confirm: 'RESTRICT' }], ['/api/access/remove', {}],
    ['/api/firewall/geo-block', { country: 'KP', block: true }], ['/api/firewall/geo-block', { country: 'KP', block: false }], ['/api/config/snapshot', {}], ['/api/backup/create', { name: 'xb1', password: 'Str0ng-pass-3' }], ['/api/health-check'],
    ['/api/internet-lines'], ['/api/internet-lines/remove-all', {}], ['/api/wan/preview-lb', { method: 'pcc', wans: [{ name: 'ether1' }, { name: 'ether2' }] }], ['/api/terminal/exec', { command: '/ip address print' }], ['/api/top-talkers'], ['/api/firewall/connections'], ['/api/access-repair/status'],
  ]) await go(p, b);
  console.log(`\n===== ${refused.length} commands RouterOS refused =====`); for (const x of new Set(refused)) console.log(x);
  process.exit(0);
})().catch(e => { console.error('SURVEY FAILED', e); process.exit(1); });
