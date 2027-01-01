/*
 * A fake MikroTik RB5009 (RouterOS 7, factory "defconf") that speaks SSH.
 *
 * It keeps a small in-memory configuration and understands enough of the CLI for
 * XploBox's tests: `print`, `print terse`, `print detail`, `print stats`, `add`,
 * `set`, `remove`, `enable`, `disable` with `[find ...]`, `where`, `numbers=`, plus a
 * few special commands (`:resolve`, `/ping address=`, update checks, backups).
 *
 * Every command received is recorded in `router.log` (and optionally a file), so tests
 * can assert exactly what XploBox sent to the router.
 *
 *   const router = await startMockRouter({ port: 0 });   // random port
 *   ... login to 127.0.0.1:router.port with admin / test ...
 *   router.log  // array of commands
 *   await router.close();
 *
 * Run standalone:  node test/mock-router.js [port]   (default 2222)
 */
'use strict';

const { Server, utils: { sftp: { STATUS_CODE, OPEN_MODE } } } = require('ssh2');
const crypto = require('crypto');
const fs = require('fs');

const USER = 'admin';
const PASS = 'test';

// Read-only SFTP over the files in config['/file'] that have content (backups).
function serveSftp(sftp, config) {
  const handles = new Map(); let next = 1;
  const fileFor = (p) => (config['/file'] || []).find(f => f._content && (f.name === p || '/' + f.name === p));
  const attrsOf = (f) => ({ mode: 0o100644, uid: 0, gid: 0, size: f._content.length, atime: 0, mtime: 0 });
  sftp.on('STAT', (id, p) => { const f = fileFor(p); f ? sftp.attrs(id, attrsOf(f)) : sftp.status(id, STATUS_CODE.NO_SUCH_FILE); });
  sftp.on('LSTAT', (id, p) => { const f = fileFor(p); f ? sftp.attrs(id, attrsOf(f)) : sftp.status(id, STATUS_CODE.NO_SUCH_FILE); });
  sftp.on('OPEN', (id, p, flags) => {
    const f = fileFor(p);
    if (!f || (flags & OPEN_MODE.WRITE)) return sftp.status(id, f ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.NO_SUCH_FILE);
    const h = Buffer.alloc(4); h.writeUInt32BE(next, 0); handles.set(next++, f); sftp.handle(id, h);
  });
  const fileOf = (h) => handles.get(h.length === 4 ? h.readUInt32BE(0) : -1);
  sftp.on('FSTAT', (id, h) => { const f = fileOf(h); f ? sftp.attrs(id, attrsOf(f)) : sftp.status(id, STATUS_CODE.FAILURE); });
  sftp.on('READ', (id, h, offset, len) => {
    const f = fileOf(h); if (!f) return sftp.status(id, STATUS_CODE.FAILURE);
    if (offset >= f._content.length) return sftp.status(id, STATUS_CODE.EOF);
    sftp.data(id, f._content.subarray(offset, Math.min(f._content.length, offset + len)));
  });
  sftp.on('CLOSE', (id, h) => { if (h.length === 4) handles.delete(h.readUInt32BE(0)); sftp.status(id, STATUS_CODE.OK); });
}

function defaultConfig() {
  const ports = ['ether1', 'ether2', 'ether3', 'ether4', 'ether5', 'ether6', 'ether7', 'ether8', 'sfp-sfpplus1'];
  return {
    '/interface': [
      ...ports.map((name, i) => ({
        _flags: i === 0 ? 'R' : (i < 3 ? 'RS' : 'S'),
        name, 'default-name': name, type: 'ether', mtu: '1500', 'actual-mtu': '1500',
        'mac-address': `48:A9:8A:00:00:0${i}`, 'rx-byte': String((i + 1) * 123456789), 'tx-byte': String((i + 1) * 23456789),
        ...(i === 0 ? { comment: 'Internet' } : {}),
      })),
      { _flags: 'R', name: 'bridge', type: 'bridge', mtu: 'auto', 'actual-mtu': '1500', 'mac-address': '48:A9:8A:00:00:01', 'rx-byte': '999', 'tx-byte': '888' },
    ],
    '/interface bridge': [{ _flags: 'R', name: 'bridge', 'admin-mac': '48:A9:8A:00:00:01', 'auto-mac': 'no', comment: 'defconf' }],
    '/interface bridge port': ports.slice(1).map(p => ({ interface: p, bridge: 'bridge', comment: 'defconf' })),
    '/interface list': [{ name: 'WAN', comment: 'defconf' }, { name: 'LAN', comment: 'defconf' }],
    '/interface list member': [{ list: 'LAN', interface: 'bridge', comment: 'defconf' }, { list: 'WAN', interface: 'ether1', comment: 'defconf' }],
    '/interface pppoe-client': [],
    '/interface wireguard': [],
    '/interface wireguard peers': [],
    '/interface vlan': [],
    '/ip address': [
      { address: '192.168.88.1/24', network: '192.168.88.0', interface: 'bridge', comment: 'defconf' },
      { _flags: 'D', address: '100.64.10.20/24', network: '100.64.10.0', interface: 'ether1' },
    ],
    '/ip dhcp-client': [{ interface: 'ether1', 'use-peer-dns': 'yes', 'add-default-route': 'yes', status: 'bound', address: '100.64.10.20/24', gateway: '100.64.10.1', comment: 'defconf' }],
    '/ip route': [
      { _flags: 'DAd', 'dst-address': '0.0.0.0/0', gateway: '100.64.10.1', 'immediate-gw': '100.64.10.1%ether1', distance: '1' },
      { _flags: 'DAc', 'dst-address': '192.168.88.0/24', gateway: 'bridge', 'immediate-gw': 'bridge', distance: '0' },
    ],
    '/ip pool': [{ name: 'default-dhcp', ranges: '192.168.88.10-192.168.88.254' }],
    '/ppp profile': [{ name: 'default' }, { name: 'default-encryption' }],
    '/ppp secret': [],
    '/ip dhcp-server': [{ name: 'defconf', interface: 'bridge', 'address-pool': 'default-dhcp', 'lease-time': '30m' }],
    '/ip dhcp-server network': [{ address: '192.168.88.0/24', gateway: '192.168.88.1', 'dns-server': '192.168.88.1', comment: 'defconf' }],
    '/ip dhcp-server lease': [
      { _flags: 'D', address: '192.168.88.20', 'mac-address': 'AA:BB:CC:00:00:01', 'host-name': 'Johns-iPhone', server: 'defconf', status: 'bound', 'expires-after': '25m10s' },
      { _flags: 'D', address: '192.168.88.21', 'mac-address': 'AA:BB:CC:00:00:02', 'host-name': 'LivingRoom-TV', server: 'defconf', status: 'bound', 'expires-after': '12m' },
      { address: '192.168.88.5', 'mac-address': 'AA:BB:CC:00:00:03', 'host-name': 'printer', server: 'defconf', status: 'bound', comment: 'Office printer' },
    ],
    '/ip arp': [
      { _flags: 'DC', address: '192.168.88.20', 'mac-address': 'AA:BB:CC:00:00:01', interface: 'bridge' },
      { _flags: 'DC', address: '100.64.10.1', 'mac-address': '00:11:22:33:44:55', interface: 'ether1' },
    ],
    '/ip dns static': [],
    '/ip firewall connection': [
      { 'src-address': '192.168.88.20:51000', 'dst-address': '142.250.1.1:443', protocol: 'tcp', 'orig-bytes': '120000', 'repl-bytes': '9800000' },
      { 'src-address': '192.168.88.20:51001', 'dst-address': '142.250.1.2:443', protocol: 'tcp', 'orig-bytes': '5000', 'repl-bytes': '200000' },
      { 'src-address': '192.168.88.21:40000', 'dst-address': '52.1.1.1:443', protocol: 'tcp', 'orig-bytes': '1000', 'repl-bytes': '3000' },
    ],
    '/interface bridge host': [
      { _flags: 'D', 'mac-address': 'AA:BB:CC:00:00:01', 'on-interface': 'ether2', bridge: 'bridge' },
      { _flags: 'D', 'mac-address': 'AA:BB:CC:00:00:02', 'on-interface': 'ether3', bridge: 'bridge' },
      { _flags: 'DL', 'mac-address': '48:A9:8A:00:00:01', 'on-interface': 'bridge', bridge: 'bridge', local: 'yes' },
    ],
    '/file': [{ name: 'flash', type: 'directory' }, { name: 'flash/skins', type: 'directory' }],
    '/ip firewall address-list': [],
    '/ip firewall layer7-protocol': [],
    // With FastTrack on, RouterOS shows its own counter rule first; nothing can go before it.
    '/ip firewall filter': [
      { _flags: 'D', chain: 'forward', action: 'passthrough', comment: 'special dummy rule to show fasttrack counters' },
      { chain: 'input', action: 'accept', 'connection-state': 'established,related,untracked', comment: 'defconf: accept established,related,untracked' },
      { chain: 'input', action: 'drop', 'connection-state': 'invalid', comment: 'defconf: drop invalid' },
      { chain: 'input', action: 'accept', protocol: 'icmp', comment: 'defconf: accept ICMP' },
      { chain: 'input', action: 'drop', 'in-interface-list': '!LAN', comment: 'defconf: drop all not coming from LAN' },
      { chain: 'forward', action: 'fasttrack-connection', 'connection-state': 'established,related', comment: 'defconf: fasttrack' },
      { chain: 'forward', action: 'drop', 'connection-state': 'new', 'connection-nat-state': '!dstnat', 'in-interface-list': 'WAN', comment: 'defconf: drop all from WAN not DSTNATed' },
    ],
    '/ip firewall nat': [{ chain: 'srcnat', action: 'masquerade', 'out-interface-list': 'WAN', comment: 'defconf: masquerade' }],
    '/ip firewall mangle': [{ _flags: 'D', chain: 'prerouting', action: 'passthrough', comment: 'special dummy rule to show fasttrack counters' }],
    '/ip kid-control': [],
    '/ip kid-control device': [],
    '/ip service': [
      { name: 'telnet', port: '23', _flags: 'X' }, { name: 'ftp', port: '21', _flags: 'X' },
      { name: 'www', port: '80' }, { name: 'ssh', port: '22' }, { name: 'www-ssl', port: '443', _flags: 'X' },
      { name: 'api', port: '8728' }, { name: 'winbox', port: '8291' }, { name: 'api-ssl', port: '8729', _flags: 'X' },
    ],
    '/user': [{ name: 'admin', group: 'full' }],
    '/user group': [
      { name: 'full', policy: 'local,telnet,ssh,ftp,reboot,read,write,policy,test,winbox,password,web,sniff,sensitive,api,romon,rest-api' },
      { name: 'read', policy: 'local,telnet,ssh,reboot,read,!write,!policy,test,winbox,password,web,sniff,!sensitive,api,romon,rest-api' },
      { name: 'write', policy: 'local,telnet,ssh,reboot,read,write,!policy,test,winbox,password,web,sniff,!sensitive,api,romon,rest-api' },
    ],
    '/user active': [],
    '/queue simple': [],
    '/system scheduler': [], '/system script': [], '/ip hotspot user': [], '/ip hotspot': [], '/ip hotspot profile': [{ name: 'default' }], '/ip hotspot user profile': [{ name: 'default', 'shared-users': '1' }], '/ip hotspot active': [], '/ip hotspot cookie': [],
    '/interface pppoe-server server': [], '/ppp active': [],
    '/routing table': [{ name: 'main', _flags: 'D' }],
    '/tool netwatch': [],
    '/log': [
      { time: '10:00:01', topics: 'system,info', message: 'router rebooted' },
      { time: '10:00:05', topics: 'dhcp,info', message: 'defconf assigned 192.168.88.20 for AA:BB:CC:00:00:01 Johns-iPhone' },
    ],
  };
}

const SPECIAL = {
  '/system resource print': `                   uptime: 1d2h3m\n                  version: 7.16.1 (stable)\n               build-time: 2024-10-10 10:00:00\n              free-memory: 900.0MiB\n             total-memory: 1024.0MiB\n                      cpu: ARM64\n                cpu-count: 4\n                 cpu-load: 3%\n           free-hdd-space: 900.0MiB\n          total-hdd-space: 1024.0MiB\n                board-name: RB5009UG+S+\n                 platform: MikroTik\n`,
  '/system routerboard print': `       routerboard: yes\n             model: RB5009UG+S+\n     serial-number: HG1234567\n  current-firmware: 7.16.1\n  upgrade-firmware: 7.16.1\n`,
  '/system identity print': `  name: MikroTik\n`,
  '/ip dns print': `                      servers: \n              dynamic-servers: 100.64.10.1\n        allow-remote-requests: yes\n`,
  '/export': '# RouterOS 7.16.1\n# model = RB5009UG+S+\n/interface bridge\nadd admin-mac=48:A9:8A:00:00:01 auto-mac=no comment=defconf name=bridge\n',
  '/export compact': '# RouterOS 7.16.1\n/interface bridge\nadd admin-mac=48:A9:8A:00:00:01 auto-mac=no comment=defconf name=bridge\n',
  '/system package update print': `            channel: stable\n  installed-version: 7.16.1\n     latest-version: 7.16.2\n             status: New version is available\n`,
  '/system package update check-for-updates': `            channel: stable\n  installed-version: 7.16.1\n     latest-version: 7.16.2\n             status: New version is available\n`,
};

// ---------- tiny RouterOS CLI tokenizer ----------
function tokenize(cmd) {
  const out = []; let i = 0; const s = cmd.trim();
  while (i < s.length) {
    while (s[i] === ' ') i++;
    if (i >= s.length) break;
    if (s[i] === '[') {
      let depth = 0, j = i;
      for (; j < s.length; j++) { if (s[j] === '[') depth++; else if (s[j] === ']' && --depth === 0) { j++; break; } }
      out.push(s.slice(i, j)); i = j; continue;
    }
    let tok = '';
    while (i < s.length && s[i] !== ' ') {
      if (s[i] === '"') {
        i++;
        while (i < s.length && s[i] !== '"') { if (s[i] === '\\') { tok += ({ n: '\n', r: '\r', t: '\t' })[s[i + 1]] ?? s[i + 1]; i += 2; } else tok += s[i++]; }
        i++;
      } else tok += s[i++];
    }
    out.push(tok);
  }
  return out;
}

const BARE = ['fib', 'blackhole']; // settings RouterOS writes without a value
const kv = (tokens) => {
  const o = {};
  for (const t of tokens) {
    const re = /^([a-z0-9.-]+)~(.*)$/i.exec(t);
    if (re && !t.slice(0, t.indexOf('~')).includes('=')) { o[re[1] + '~'] = re[2]; continue; }
    const eq = t.indexOf('='); if (eq > 0) o[t.slice(0, eq)] = t.slice(eq + 1);
  }
  return o;
};

const ACTIONS = new Set(['print', 'add', 'set', 'remove', 'enable', 'disable', 'export', 'monitor', 'flush', 'check-for-updates', 'install', 'download', 'save', 'run', 'reboot', 'unset', 'move', 'reset-counters', 'make-static', 'generate']);

function quote(v) {
  return /^[A-Za-z0-9._:/%,+@!*-]*$/.test(v) && v !== '' ? v : `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const SETTINGS = new Set(Object.entries(require('../lib/ros-commands.js').MENUS || {}).filter(([, m]) => m.k === 'settings').map(([m]) => `/${m}`));
const terseValue = (v) => String(v).replace(/\n/g, '\\n').replace(/\r/g, '\\r');
const thousands = (v) => String(v).replace(/\B(?=(\d{3})+$)/g, ' ');
// RouterOS 7.25 prints the port of a tracked connection as its own property.
function splitPorts(entries, version) {
  if (!/^7\.2[1-9]/.test(version || '')) return entries;
  return entries.flatMap(([k, v]) => { const m = /^(\d+(?:\.\d+){3}):(\d+)$/.exec(String(v)); return m && k.endsWith('-address') ? [[k, m[1]], [k.replace('address', 'port'), m[2]]] : [[k, v]]; });
}

function matches(row, cond) {
  return Object.entries(cond).every(([k, v]) => {
    if (k.endsWith('~')) return new RegExp(v).test(String(row[k.slice(0, -1)] ?? ''));
    if (k === 'disabled') return (row._flags || '').includes('X') === (v === 'yes' || v === 'true');
    if (k === 'dynamic') return (row._flags || '').includes('D') === (v === 'yes' || v === 'true');
    return String(row[k] ?? '') === v;
  });
}

function startMockRouter({ port = 2222, host = '127.0.0.1', logFile = null, quiet = true, hostKey = null, password = PASS } = {}) {
  const config = defaultConfig();
  const log = [];
  if (logFile) fs.writeFileSync(logFile, '');

  // hostKey lets a test restart the "same" router with the same (or a new) SSH host key.
  const privateKey = hostKey || crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey;

  // Internal ids like RouterOS (*1, *2 …), stable per row object.
  const ids = new WeakMap(); let nextId = 1;
  const idOf = (row) => { if (!ids.has(row)) ids.set(row, '*' + (nextId++).toString(16).toUpperCase()); return ids.get(row); };

  const selectRows = (rows, rest) => {
    const byId = rest.find(t => /^\*[0-9A-Fa-f]+$/.test(t));
    if (byId) return rows.filter(r => idOf(r) === byId.toUpperCase());
    const find = rest.find(t => t.startsWith('[find'));
    if (find) {
      const cond = kv(tokenize(find.replace(/^\[find\s*/, '').replace(/\]$/, '')));
      return rows.filter(r => matches(r, cond));
    }
    const nums = kv(rest).numbers ?? rest.find(t => /^\d+(,\d+)*$/.test(t));
    if (nums !== undefined) return String(nums).split(',').map(n => rows[parseInt(n, 10)]).filter(Boolean);
    const bare = rest.find(t => !t.includes('=') && !t.startsWith('['));
    if (bare) return rows.filter(r => r.name === bare);
    return [];
  };

  function printRows(menu, rows, rest) {
    // A real router refuses this for its log and for menus with settings instead of a list.
    if (rest.includes('terse') && (menu === '/log' || SETTINGS.has(menu))) return /^6/.test(config._version || '7') ? 'expected end of command (line 1 column 12)\n' : 'bad parameter terse (line 1 column 12)\n';
    const only = rest.find(t => t.startsWith('proplist=')), v6 = /^6/.test(config._version || '7');
    if (only && v6) return 'expected end of command (line 1 column 24)\n'; // seen on 6.49.18
    let list = rows.map((r, i) => ({ r, i }));
    const w = rest.indexOf('where');
    if (w !== -1) {
      const cond = kv(rest.slice(w + 1).filter(t => t !== 'and'));
      list = list.filter(({ r }) => matches(r, cond));
    }
    if (only) { const keys = only.slice(9).split(','); list = list.map(({ r, i }) => ({ i, r: Object.fromEntries(Object.entries(r).filter(([k]) => k.startsWith('_') || keys.includes(k))) })); }
    if (rest.includes('count-only')) return `${list.length}\n`;
    // Seen on all three versions: the counters of a limit stand on lines of their own.
    if (rest.includes('stats') && menu === '/queue simple') return list.map(({ r, i }) => ` ${i}    name="${r.name}" target=${r.target} rate=0bps/0bps \n      total-rate=0bps packet-rate=0/0 bytes=${r.bytes || '0/0'} \n      packets=${r.packets || '0/0'} dropped=0/0 \n`).join('\n');
    if (rest.includes('terse') || rest.includes('detail')) {
      return list.map(({ r, i }) => {
        // Real `print terse` puts no quotes around values; `print detail` does.
        const show = rest.includes('detail') ? quote : terseValue;
        const last = menu === '/system scheduler' ? ['on-event', 'owner', 'policy', 'run-count'] : []; // the order RouterOS prints them in
        const list2 = Object.entries({ ...(last.length ? { owner: 'admin', policy: 'read,write', 'run-count': '0' } : {}), ...r }).filter(([k]) => !k.startsWith('_') && k !== 'comment').sort((a, b) => last.indexOf(a[0]) - last.indexOf(b[0]));
        const props = [r.comment !== undefined ? `comment=${show(r.comment)}` : '', ...(r._bare || []), ...splitPorts(list2, config._version).map(([k, v]) => `${k}=${/-(bytes|packets)$|^[rt]x-byte$/.test(k) ? thousands(v) : show(v)}`)].filter(Boolean).join(' ');
        const v7 = !/^6/.test(config._version || '7');
        const no = v7 && menu === '/ip route' && /D/.test(r._flags || '') ? '' : `${String(i).padStart(2)} `; // no number for dynamic routes
        return `${no}${(r._flags || '').padEnd(3)} ${props}`;
      }).join('\n') + (list.length ? '\n' : '');
    }
    // Tabular print, like RouterOS: header with '#', fixed-width columns.
    if (!list.length) return '';
    const cols = [...new Set(list.flatMap(({ r }) => Object.keys(r).filter(k => !k.startsWith('_') && k !== 'comment')))];
    const widths = cols.map(c => Math.max(c.length, ...list.map(({ r }) => String(r[c] ?? '').length)) + 2);
    let out = 'Flags: X - disabled, R - running, D - dynamic\n' + ' #'.padEnd(6) + cols.map((c, j) => c.toUpperCase().padEnd(widths[j])).join('') + '\n';
    for (const { r, i } of list) {
      if (r.comment) out += `;;; ${r.comment}\n`;
      out += ` ${i} ${(r._flags || '').padEnd(3)}` + cols.map((c, j) => String(r[c] ?? '').padEnd(widths[j])).join('') + '\n';
    }
    return out;
  }

  // Tests can make the router refuse commands: router.failOn.push(/regex/).
  const failOn = [];
  // … or give a command a fixed answer: router.answers['/the command'] = 'text'.
  const answers = {};

  // RouterOS 7 has routing tables (which must exist first); RouterOS 6 only has routing marks.
  function routingError(menu, props, bare) {
    const v7 = !/^6/.test(config._version || '7');
    const known = (t) => config['/routing table'].some(x => x.name === t && (x.name === 'main' || (x._bare || []).includes('fib')));
    if (!v7 && (menu === '/routing table' || 'routing-table' in props || bare.length)) return 'expected end of command (line 1 column 9)\n';
    if (v7 && menu === '/ip route' && ('routing-mark' in props || 'type' in props)) return 'expected end of command (line 1 column 9)\n';
    if (v7 && 'routing-table' in props && !known(props['routing-table'])) return 'input does not match any value of routing-table\n';
    if (v7 && 'new-routing-mark' in props && !known(props['new-routing-mark'])) return 'input does not match any value of new-routing-mark\n';
    return '';
  }
  // Active routes: per table and destination the lowest distance whose gateway answers.
  // Tests take a line's internet down with router.config._dead = ['<probe address>'].
  function markActive() {
    const best = new Map(), key = (r) => `${r['routing-table'] || r['routing-mark'] || 'main'}|${r['dst-address']}`;
    const list = config['/ip route'].filter(r => !/D/.test(r._flags || '') && !/X/.test(r._flags || ''));
    for (const r of list) {
      if ((config._dead || []).includes(r.gateway)) continue;
      const d = Number(r.distance || 1); if (!best.has(key(r)) || d < Number(best.get(key(r)).distance || 1)) best.set(key(r), r);
    }
    for (const r of list) r._flags = best.get(key(r)) === r ? 'As' : 's';
  }

  // "Use this tunnel now" (lib/vpn-backup.js): what the script on a real router does with it.
  // config._vpnDead = ['two'] → the other office doesn't answer through that tunnel.
  function vpnOrder(name) {
    const timer = config['/system scheduler'].find(r => r.name === name); if (!timer) return;
    config['/system scheduler'] = config['/system scheduler'].filter(r => r !== timer);
    const [, id, n] = /:global xbv(\d+)W (\d+);/.exec(timer['on-event']), script = config['/system script'].find(r => r.name === `xplobox-vpn-${id}`); if (!script) return;
    const t = JSON.parse(script.source.split('\n')[0].replace('# xplobox-vpn ', '')).tunnels, to = t[n - 1];
    for (const p of config['/ip ipsec peer']) if (t.some(x => x.peer === p.name)) p._flags = p.name === to.peer ? '' : 'X';
    for (const r of config['/ip route']) if (r.comment === `xplobox-vpn:${id}:rt:${to.remote}`) r.gateway = to.gw;
    for (const p of config['/ip ipsec policy']) if (p.comment === `xplobox-vpn:${id}`) Object.assign(p, { peer: to.peer, proposal: to.prop });
    config['/log'].push({ time: '10:10:10', topics: 'script,warning', message: `XploBox office VPN ${id}: now through ${to.peer} on ${to.line}` });
  }
  const vpnSilent = (ip) => (config['/ip ipsec policy'] || []).some(p => /^192\.168\.77\./.test(ip) && String(p['dst-address']).startsWith('192.168.77.') && !/X/.test(p._flags || '') && (config._vpnDead || []).includes(p.peer));

  // What a scheduler does when its time comes. A backup it loads puts every setting back and restarts the router.
  let reboot = () => {};
  function fire(name) {
    const row = config['/system scheduler'].find(r => r.name === name); if (!row) return false;
    const src = row['on-event'];
    const steps = /:do \{/.test(src) ? [...src.matchAll(/:do \{([\s\S]*?)\} on-error=\{:log [^}]*\}/g)].map(m => m[1]) : src.split('; ').slice(1);
    run(src.split('; ')[0]); // never runs twice
    for (const c of steps) {
      const load = /^\/system backup load name="([^"]+)"/.exec(c);
      if (!load) { log.push(`(scheduler) ${c}`); run(c); continue; }
      const f = config['/file'].find(x => x.name === load[1]); if (!f || !f._snapshot) return false;
      const files = config['/file'], keep = Object.fromEntries(Object.entries(config).filter(([k]) => /^_(dead|version)$/.test(k)));
      for (const k of Object.keys(config)) delete config[k];
      Object.assign(config, structuredClone(f._snapshot), keep, { '/file': files });
      reboot();
    }
    const last = src.split('; ').at(-1); if (/^\/system scheduler remove /.test(last)) run(last);
    return true;
  }

  function run(cmd) {
    const c = cmd.trim();
    // Undo of a new route, as the timer does it: every route to a place, by its gateway.
    const each = c.match(/^:foreach r in=\[\/ip route find dst-address="([^"]+)"\] do=\{:if \(\[:tostr \[\/ip route get \$r gateway\]\] = "([^"]+)"\) do=\{:do \{\/ip route remove \$r\} on-error=\{\}\}\}$/);
    if (each) { config['/ip route'] = config['/ip route'].filter(r => r['dst-address'] !== each[1] || r.gateway !== each[2] || /D/.test(r._flags || '')); return ''; }
    if (failOn.some(re => re.test(c))) return 'failure: injected test failure\n';
    if (answers[c] !== undefined) return answers[c];
    if (c === ':put [/system resource get version]') return `${config._version || '7.16.1'} (stable)\n`;
    if (c === '/system resource print' && config._version) return SPECIAL[c].replace('7.16.1', config._version);
    // /ip dns has one set of values that `set` changes
    const dnsSet = c.match(/^\/ip dns set (.+)$/);
    if (dnsSet) { config._dns = { ...(config._dns || {}), ...kv(tokenize(dnsSet[1])) }; return ''; }
    if (c === '/ip dns print' && config._dns) {
      return SPECIAL[c].replace('servers: \n', `servers: ${(config._dns.servers || '').split(',').join(config._listLines ? `\n${' '.repeat(31)}` : ',')}\n`) /* _listLines: like RouterOS 7.25 */.replace('allow-remote-requests: yes', `allow-remote-requests: ${config._dns['allow-remote-requests'] || 'yes'}`);
    }
    if (config._answers && config._answers[c] !== undefined) return config._answers[c]; // set by a test
    if (SPECIAL[c] !== undefined) return SPECIAL[c];
    if (c === '/system clock print') { const t = new Date(Date.now() + (config._clockOff || 0)).toISOString(); return `                  time: ${t.slice(11, 19)}\n                  date: ${t.slice(0, 10)}\n        time-zone-name: UTC\n            gmt-offset: +00:00\n`; }
    if (/^\/export( hide-sensitive)?$/.test(c) && /^6/.test(config._version || '')) return `# RouterOS ${config._version}\n/interface l2tp-server server\nset enabled=yes${c === '/export' ? ' ipsec-secret=Vpn-Key-6' : ''}\n`;
    if (/^\/tool fetch /.test(c) && config._fetchReset) { config._fetchReset--; return config._fetchError || 'failure: SSL: internal error: Connection reset by peer (6)\n'; }
    if (/^\/tool fetch /.test(c)) return config._fetchFails ? '  status: failed\n\nfailure: closing connection: <404 Not Found>\n' : '      status: finished\n  downloaded: 976KiB\n';
    // /system backup save name="x" [password="y"]  → a file whose content records the password
    const bk = c.match(/^\/system backup save name="?([^"\s]+)"?(?: password="((?:[^"\\]|\\.)*)"| dont-encrypt="?yes"?)?$/);
    if (bk) {
      const name = `${bk[1]}.backup`;
      config['/file'] = config['/file'].filter(f => f.name !== name);
      config['/file'].push({ name, type: 'backup', size: '345.1KiB', _password: bk[2] || '', _snapshot: structuredClone(Object.fromEntries(Object.entries(config).filter(([k]) => k !== '/file' && k !== '/system scheduler').concat([['/system scheduler', config['/system scheduler']]]))), _content: Buffer.from(`MOCK-BACKUP ${name} ${bk[2] ? 'encrypted' : 'plain'}\n` + 'x'.repeat(70000)) });
      return 'Configuration backup saved\n';
    }
    if (/^\/system backup save/.test(c)) return 'failure: mock does not know these backup options\n';
    if (/^\/ip dhcp-client (release|renew) \[find interface="[^"]+"\]$/.test(c)) return '';
    const ping = c.match(/^\/ping address=(\S+)/);
    if (ping && ((config._dead || []).includes(ping[1]) || vpnSilent(ping[1]))) return '  SEQ HOST                                     SIZE TTL TIME       STATUS\n    0 ' + ping[1] + '                                                        timeout\n    sent=3 received=0 packet-loss=100%\n';
    if (ping) return '  SEQ HOST                                     SIZE TTL TIME       STATUS\n    0 1.1.1.1                                    56  57 11ms355us\n    sent=3 received=3 packet-loss=0% min-rtt=10ms avg-rtt=11ms max-rtt=12ms\n';
    const res = c.match(/^:put \[:resolve "?([^"\]\s]+)"?(?: server=(\S+?))?\]$/);
    if (res) {
      if (res[2] && ((config._noDns && ((config._dns && config._dns.servers) || '100.64.10.1').split(',').includes(res[2])) || (config._dead || []).includes(res[2]))) return 'failure: dns server timeout\n';
      const name = res[1].toLowerCase();
      const hit = config['/ip dns static'].find(e => !(e._flags || '').includes('X') && (e.name === name || (e['match-subdomain'] === 'yes' && name.endsWith('.' + e.name))));
      if (!hit && config._noDns) return 'failure: dns server failure\n';
      return (hit ? hit.address : '93.184.216.34') + '\n';
    }
    // :put [<menu> find (where …)]  →  "*1;*2"     :put [<menu> get *1 prop]  →  value
    // also :put [:len [<menu> find …]]  →  count
    const putFind = c.match(/^:put \[(:len \[)?(\/[a-z0-9 /-]+?) find(?:\s+(?:where\s+)?(.*?))?\](\])?$/);
    if (putFind && !!putFind[1] === !!putFind[4]) {
      const menu = '/' + putFind[2].replace(/^\/+/, '').split(/[/ ]+/).filter(Boolean).join(' ');
      const rows = config[menu]; if (!rows) return 'bad command name\n';
      const cond = putFind[3] ? kv(tokenize(putFind[3]).filter(t => t !== 'and')) : null;
      const hit = rows.filter(r => !cond || matches(r, cond));
      return (putFind[1] ? String(hit.length) : hit.map(idOf).join(';')) + '\n';
    }
    const putGet = c.match(/^:put \[(\/[a-z0-9 /-]+?) get (\*[0-9A-Fa-f]+) ([a-z0-9.-]+)\]$/);
    if (putGet) {
      const menu = '/' + putGet[1].replace(/^\/+/, '').split(/[/ ]+/).filter(Boolean).join(' ');
      const row = (config[menu] || []).find(r => idOf(r) === putGet[2].toUpperCase());
      if (!row) return 'no such item\n';
      return (row[putGet[3]] ?? '') + '\n';
    }
    // :put [/ip cloud get ddns-enabled]: a menu with one set of values
    const putOne = c.match(/^:put \[(\/[a-z0-9 /-]+?) get ([a-z0-9.-]+)\]$/);
    if (putOne && config[putOne[1]] && !Array.isArray(config[putOne[1]])) return `${config[putOne[1]][putOne[2]] ?? ''}\n`;
    const putGetLen = c.match(/^:put \[:len \[(\/[a-z0-9 /-]+?) get (\[find .*?\]) ([a-z0-9.-]+)\]\]$/);
    if (putGetLen) {
      const row = selectRows(config['/' + putGetLen[1].slice(1).split(/[/ ]+/).join(' ')] || [], [putGetLen[2]])[0];
      return row ? `${Buffer.byteLength(String(row[putGetLen[3]] ?? ''))}\n` : 'no such item\n';
    }
    const putGetFind = c.match(/^:put \[(\/[a-z0-9 /-]+?) get (\[find .*?\]) ([a-z0-9.-]+)\]$/);
    if (putGetFind) {
      const row = selectRows(config['/' + putGetFind[1].slice(1).split(/[/ ]+/).join(' ')] || [], [putGetFind[2]])[0];
      return row ? String(row[putGetFind[3]] ?? '').replace(/\r?\n/g, '\r\n') + '\r\n' : 'no such item\r\n'; // the terminal's own line ends
    }
    const putStr = c.match(/^:put "([^"]*)"$/);
    if (putStr) return putStr[1] + '\n';
    // Runs by itself on the router, also when the login is gone.
    const job = c.match(/^:execute script="((?:[^"\\]|\\.)*)"$/s);
    if (job) {
      const text = job[1].replace(/\\(.)/gs, '$1'), parts = text.match(/(?:[^";]|"(?:[^"\\]|\\.)*")+/gs) || [];
      setTimeout(() => { for (const p of parts.map(x => x.trim())) if (p && !p.startsWith(':delay')) { const out = run(p); if (out) log.push(`(job failed) ${out}`); } }, 50);
      return '*1\n';
    }
    // Counters: one line for each item.
    const loop = c.match(/^:put \[(\/[a-z0-9 /-]+?) find\]; :foreach i in=\[\1 find\] do=\{((?:(?:; )?:put \[\1 get \$i [a-z-]+\])+)\}$/);
    if (loop) { const all = config[loop[1]] || [], props = [...loop[2].matchAll(/get \$i ([a-z-]+)\]/g)].map(m => m[1]); return [all.map(idOf).join(';'), ...all.flatMap(r => props.map(p => r[p] ?? (loop[1] === '/queue simple' ? '0/0' : '0')))].join('\n') + '\n'; }
    if (c.startsWith(':')) return '';

    const tokens = tokenize(c);
    const pathParts = []; let action = ''; let i = 0;
    for (; i < tokens.length; i++) {
      const t = tokens[i];
      if (ACTIONS.has(t)) { action = t; i++; break; }
      if (t.includes('=') || t.startsWith('[')) break;
      pathParts.push(t);
    }
    const rest = tokens.slice(i);
    const menu = '/' + pathParts.join(' ').replace(/^\/+/, '').split(/[/ ]+/).filter(Boolean).join(' ');
    const rows = config[menu];
    if (!rows) {
      if (action === 'print') return '';
      return action ? '' : `bad command name ${pathParts[0] || ''}\n`;
    }

    switch (action) {
      case 'print': if (menu === '/ip route') markActive(); return printRows(menu, rows, rest);
      case 'add': {
        const props = kv(rest);
        if (menu === '/ip dns static' && props.address === '0.0.0.0') return 'failure: bad A data: IPv4 address expected\n';
        if (menu === '/ip dns static' && rows.some(r => r.name && r.name === props.name)) return 'failure: entry already exists\n';
        // An interface that does not exist (yet) is refused, like on a real router.
        const exists = (n) => Object.entries(config).some(([m, list]) => /^\/interface( (bridge|vlan|wireguard|pppoe-client|bonding|[a-z0-9]+-(client|server)))?$/.test(m) && list.some(r => r.name === n));
        const nameOf = menu === '/interface bridge port' ? ['interface', 'bridge'] : /^\/(interface (list member|vlan|pppoe-client|wireguard peers)|ip (address|dhcp-server|dhcp-client))$/.test(menu) ? ['interface'] : [];
        for (const k of nameOf) if (props[k] && !exists(props[k])) return `input does not match any value of ${k}\n`;
        if (menu === '/interface list' && rows.some(r => r.name === props.name)) return 'failure: entry already exists\n';
        if (menu === '/interface bridge' && rows.some(r => r.name === props.name)) return 'failure: already have interface with such name\n';
        if (menu === '/interface bridge port' && rows.some(r => r.interface === props.interface)) return 'failure: device already added as bridge port\n';
        if (menu === '/ip kid-control device' && props.user && !config['/ip kid-control'].some(k => k.name === props.user)) return 'failure: input does not match any value of user\n';
        const row = { ...props };
        const bare = rest.filter(t => BARE.includes(t)); if (bare.length) row._bare = bare;
        const bad = routingError(menu, props, bare); if (bad) return bad;
        if (menu === '/ip firewall address-list' && rows.some(r => r.list === props.list && r.address === props.address)) return 'failure: already have such entry\n';
        if (menu === '/interface wireguard') {
          if (rows.some(r => r.name === props.name)) return 'failure: already have interface with such name\n';
          row['public-key'] = crypto.randomBytes(32).toString('base64');
          row['listen-port'] = row['listen-port'] || '51820';
        }
        if (menu === '/interface wireguard peers' && rows.some(r => r['public-key'] === props['public-key'])) return 'failure: peer with such public key already exists\n';
        if (props.disabled === 'yes') row._flags = 'X';
        delete row.disabled; // shown as a flag, never as a value
        if ('place-before' in props) {
          const pb = String(props['place-before']);
          const at = /^\*/.test(pb) ? rows.findIndex(r => idOf(r) === pb.toUpperCase()) : parseInt(pb, 10);
          delete row['place-before'];
          if (!(at >= 0 && at < rows.length)) return 'failure: no such item\n';
          if ((rows[at]._flags || '').includes('D')) return 'failure: can not place before a builtin rule\n';
          rows.splice(at, 0, row);
        } else rows.push(row);
        if (menu === '/system scheduler' && /^xplobox-vpn-\d+-now$/.test(row.name)) setTimeout(() => vpnOrder(row.name), 60);
        return '';
      }
      case 'set': case 'enable': case 'disable': case 'unset': {
        const targets = selectRows(rows, rest);
        if (menu === '/ip service' && targets.some(r => /D/.test(r._flags || ''))) return 'failure: this is configured elsewhere (/ip/service/set *0 = telnet) (/ip/service/set; line 1)\n'; // RouterOS 7.25: an open connection
        const props = kv(rest.filter(t => !t.startsWith('[') && !t.startsWith('numbers=')));
        for (const r of targets) {
          if (action === 'enable') r._flags = (r._flags || '').replace('X', '');
          else if (action === 'disable') { if (!(r._flags || '').includes('X')) r._flags = 'X' + (r._flags || ''); }
          else if (action === 'unset') delete r[props.value_name || rest.find(t => !t.includes('=') && !t.startsWith('['))];
          else {
            for (const [k, v] of Object.entries(props)) {
              if (k === 'disabled') { r._flags = v === 'yes' ? 'X' + (r._flags || '').replace('X', '') : (r._flags || '').replace('X', ''); }
              else if (menu === '/user group' && k === 'policy') { // RouterOS 6: what is not named stays as it is
                const all = config[menu].find(g => g.name === 'full').policy.split(','), named = v.split(','), was = String(r.policy || '').split(',');
                r.policy = all.map(x => (named.includes(x) ? x : named.includes(`!${x}`) ? `!${x}` : was.includes(x) ? x : `!${x}`)).join(',');
              } else r[k] = v;
            }
          }
        }
        if (menu === '/system scheduler' && props.interval === '3s') setTimeout(() => targets.forEach(r => fire(r.name)), 300);
        return '';
      }
      case 'make-static': {
        for (const r of selectRows(rows, rest)) r._flags = (r._flags || '').replace('D', '');
        return '';
      }
      case 'move': {
        const where = c.match(/ destination=(\*[0-9A-Fa-f]+|\[find .*\])$/), dest = !!where, [row] = selectRows(rows, rest), to = where ? selectRows(rows, [where[1]])[0] : null;
        if (!row || (dest && !to)) return 'no such item\n';
        if (row === to) return '';
        rows.splice(rows.indexOf(row), 1); rows.splice(to ? rows.indexOf(to) : rows.length, 0, row);
        return '';
      }
      case 'remove': {
        const targets = new Set(selectRows(rows, rest));
        config[menu] = rows.filter(r => !targets.has(r));
        return '';
      }
      default: return '';
    }
  }

  const clients = new Set();
  reboot = () => { for (const c of clients) { try { c.end(); } catch { /* gone */ } } };
  const restored = [];
  const streams = []; // streamed commands that have ended: { command, lines }
  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    clients.add(client); client.on('close', () => clients.delete(client));
    client.setNoDelay(true);
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && (ctx.username === USER || config['/user'].some(u => u.name === ctx.username && !/X/.test(u._flags || ''))) && ctx.password === password) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept();
      session.on('sftp', (acc) => serveSftp(acc(), config));
      session.on('exec', (acc, rej, info) => {
        const stream = acc();
        log.push(info.command);
        if (logFile) fs.appendFileSync(logFile, info.command + '\n');
        // /system backup load asks "Restore and reboot? [y/N]:" and waits for an answer.
        const ld = info.command.match(/^\/system backup load name="?([^"\s]+)"?(?: password="((?:[^"\\]|\\.)*)")?$/);
        if (ld && !failOn.some(re => re.test(info.command))) {
          const file = config['/file'].find(f => f.name === ld[1]);
          if (!file) { stream.write('failure: no such file\n'); stream.exit(0); stream.end(); return; }
          if ((file._password || '') !== (ld[2] || '')) { stream.write('failure: wrong password\n'); stream.exit(0); stream.end(); return; }
          stream.write('Restore and reboot? [y/N]: ');
          stream.once('data', (d) => {
            if (/^y/i.test(String(d))) { restored.push(ld[1]); stream.write('\nRestoring system configuration\nSystem configuration restored, rebooting now\n'); }
            else stream.write('\naction cancelled\n');
            stream.exit(0); stream.end();
          });
          return;
        }
        // Commands that keep printing until the client closes the channel (terminal streaming).
        const live = info.command.match(/^\/(?:ping ((?!address=)\S+)(?: count=(\d+))?|log print follow(?:-only)?)$/);
        if (live && !failOn.some(re => re.test(info.command))) {
          let n = 0;
          const line = () => { stream.write(live[1] ? `    ${n} ${live[1]}  56  57 1${n % 10}ms\n` : `12:00:${String(n % 60).padStart(2, '0')} system,info mock log line ${n}\n`); n++; if (live[2] && n >= Number(live[2])) { clearInterval(t); stream.exit(0); stream.end(); } };
          const t = setInterval(line, 40); line();
          stream.resume(); // 'close' only fires once stdin has been read
          stream.on('close', () => { clearInterval(t); streams.push({ command: info.command, lines: n }); });
          return;
        }
        let out = '';
        try { out = run(info.command); } catch (e) { out = `failure: mock error ${e.message}\n`; }
        const answer = () => { stream.write(out.replace(/\r?\n/g, '\r\n')); stream.exit(0); stream.end(); }; // like the real one
        if (config._slow && config._slow.match.test(info.command)) setTimeout(answer, config._slow.ms); else answer();
      });
    }));
    client.on('error', () => {});
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      if (!quiet) console.log(`Mock RB5009 listening on ${host}:${actual} (user ${USER}, password ${PASS})`);
      resolve({
        port: actual, host, log, config, idOf, run, fire, failOn, answers, restored, streams, user: USER, password, hostKey: privateKey,
        close: () => new Promise(r => { server.close(() => r()); for (const c of clients) { try { c.end(); } catch {} } }),
      });
    });
  });
}

// ---------- Minimal RouterOS API server (port 8728 / API-SSL 8729) ----------
// /login (new style) and /system/identity/print; with router:<startMockRouter()> it also answers
// print/add/set/remove/ping from that router's configuration, and refuses scripting (`:put`) like
// the real API does. Pass tls:{key,cert} for API-SSL.
function apiEncWord(w) {
  const b = Buffer.from(w, 'utf8'); const n = b.length;
  const len = n < 0x80 ? Buffer.from([n]) : Buffer.from([(n >> 8) | 0x80, n & 0xFF]);
  return Buffer.concat([len, b]);
}
const apiSentence = (words) => Buffer.concat([...words.map(apiEncWord), Buffer.from([0])]);
function apiAnswer(router, words) {
  const parts = words[0].slice(1).split('/'), action = parts.pop(), menu = '/' + parts.join(' ');
  if (words[0].includes(':')) return { trap: 'no such command prefix' };
  const args = words.slice(1).filter(w => w.startsWith('=')).map(w => { const i = w.indexOf('=', 1); return [w.slice(1, i), w.slice(i + 1)]; });
  if (action === 'ping') return { rows: [{ seq: '0', host: '1.1.1.1', time: '11ms', sent: '3', received: /packet-loss=100/.test(router.run(`/ping address=${Object.fromEntries(args).address}`)) ? '0' : '3', 'packet-loss': '0' }] };
  if (action === 'print' && words.includes('=count-only=')) return { rows: [], ret: String((router.config[menu] || []).length) };
  if (action === 'print') {
    if (!router.config[menu]) { const t = router.run(`${menu} print`); return { rows: t ? [Object.fromEntries(t.split('\n').filter(l => l.includes(':')).map(l => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim()]))] : [] }; }
    router.run(`${menu} print`);
    // Like the real API: some menus have no such property, and then no comparison with it is true.
    const flags = { disabled: 'X', ...(/^\/(system|log|file|user|tool netwatch|ppp secret)/.test(menu) ? {} : { dynamic: 'D' }), running: 'R', active: 'A', ...(menu === '/ip arp' ? { complete: 'C' } : {}) };
    const rows = router.config[menu].map(r => ({ '.id': router.idOf(r), ...Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('_'))), ...Object.fromEntries((r._bare || []).map(b => [b, ''])), ...Object.fromEntries(Object.entries(flags).map(([k, f]) => [k, String((r._flags || '').includes(f))])) }));
    const q = words.slice(1).filter(w => w.startsWith('?')).map(w => w.slice(1).replace(/^=/, '')), matches = (r) => {
      const stack = [];
      for (const w of q) { if (w === '#!') { stack.push(!stack.pop()); continue; } const eq = w.indexOf('='), k = w.slice(0, eq); stack.push(r[k] !== undefined && r[k] !== '' && String(r[k]) === w.slice(eq + 1)); }
      return stack.every(Boolean);
    };
    return { rows: rows.filter(matches) };
  }
  const cmd = [menu, action, ...args.map(([k, v]) => k === '.id' ? v : BARE.includes(k) && v === '' ? k : `${k}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)].join(' ');
  const out = router.run(cmd);
  return /failure|input does not|expected |bad command|no such item/.test(out) ? { trap: out.trim() } : { rows: [] };
}
function startMockApi({ port = 0, host = '127.0.0.1', tls = null, router = null } = {}) {
  const log = [];
  const onConn = (sock) => {
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const words = []; let pos = 0; let complete = false;
        while (pos < buf.length) {
          let len = buf[pos]; let skip = 1;
          if (len & 0x80) { if (pos + 1 >= buf.length) break; len = ((len & 0x3F) << 8) | buf[pos + 1]; skip = 2; }
          pos += skip;
          if (len === 0) { complete = true; break; }
          if (pos + len > buf.length) break;
          words.push(buf.subarray(pos, pos + len).toString('utf8')); pos += len;
        }
        if (!complete) return;
        buf = buf.subarray(pos);
        const tag = (words.find(w => w.startsWith('.tag=')) || '').slice(5);
        const t = tag ? [`.tag=${tag}`] : [];
        log.push(words.filter(w => !w.startsWith('=password=')).join(' '));
        if (words[0] === '/login') {
          const ok = words.includes(`=name=${USER}`) && words.includes(`=password=${PASS}`);
          sock.write(ok ? apiSentence(['!done', ...t]) : apiSentence(['!trap', '=message=invalid user name or password (6)', ...t]));
          if (!ok) sock.write(apiSentence(['!done', ...t]));
        } else if (words[0] === '/execute') {
          const job = `:execute script="${(words.find(w => w.startsWith('=script=')) || '').slice(8).replace(/([\\"$?])/g, '\\$1')}"`; router.log.push(job); router.run(job); sock.write(apiSentence(['!done', '=ret=*1', ...t]));
        } else if (words[0] === '/system/identity/print') {
          sock.write(Buffer.concat([apiSentence(['!re', '=name=MikroTik', ...t]), apiSentence(['!done', ...t])]));
        } else if (router) {
          const a = apiAnswer(router, words);
          if (a.trap) sock.write(Buffer.concat([apiSentence(['!trap', `=message=${a.trap}`, ...t]), apiSentence(['!done', ...t])]));
          else sock.write(Buffer.concat([...a.rows.map(row => apiSentence(['!re', ...Object.entries(row).map(([k, v]) => `=${k}=${v}`), ...t])), apiSentence(['!done', ...(a.ret ? [`=ret=${a.ret}`] : []), ...t])]));
        } else {
          sock.write(apiSentence(['!done', ...t]));
        }
      }
    });
  };
  const server = tls ? require('tls').createServer({ key: tls.key, cert: tls.cert }, onConn) : require('net').createServer(onConn);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ port: server.address().port, log, close: () => new Promise(r => server.close(() => r())) }));
  });
}

// An office with four internet lines, four PCs, a VPN server and VPN tunnels.
// A router with Wi-Fi: 'wifi' (new driver), 'managed' (new driver, access points through CAPsMAN) or 'wireless' (old driver).
function wifiRouter(c, kind = 'wifi') {
  const device = (iface) => ({ interface: iface, 'mac-address': 'AA:BB:CC:00:00:01', signal: '-52' });
  if (kind === 'wireless') {
    c['/interface wireless'] = [{ _flags: 'R', name: 'wlan1', ssid: 'Home', band: '2ghz-b/g/n', frequency: '2437', mode: 'ap-bridge', 'security-profile': 'default' }, { _flags: 'R', name: 'wlan2', ssid: 'Home', band: '5ghz-a/n/ac', frequency: '5180', mode: 'ap-bridge', 'security-profile': 'default' }, { _flags: 'R', name: 'wlan3', ssid: 'Visitors', band: '2ghz-b/g/n', mode: 'ap-bridge', 'security-profile': 'open' }];
    c['/interface wireless security-profiles'] = [{ name: 'default', mode: 'dynamic-keys', 'authentication-types': 'wpa-psk,wpa2-psk', 'wpa-pre-shared-key': 'old house 12', 'wpa2-pre-shared-key': 'old house 12' }, { name: 'open', mode: 'none', 'authentication-types': '' }];
    c['/interface wireless registration-table'] = [device('wlan2')];
    return c;
  }
  const managed = kind === 'managed', radio = (name, band, extra) => ({ _flags: managed ? 'MDBR' : 'MBR', name, 'mac-address': '48:A9:8A:00:01:00', 'channel.band': band, 'configuration.mode': 'ap', ...extra });
  c['/interface wifi'] = managed ? [radio('cap-wifi1', '2ghz-ax', { configuration: 'cfg-home' }), radio('cap-wifi2', '5ghz-ax', { configuration: 'cfg-home' })]
    : [radio('wifi1', '2ghz-ax', { 'configuration.ssid': 'Home', 'security.authentication-types': 'wpa2-psk,wpa3-psk', 'security.passphrase': 'old house 12' }), radio('wifi2', '5ghz-ax', { 'configuration.ssid': 'Home 5G', security: 'sec-home' }), radio('wifi1-guest', '', { 'configuration.ssid': 'Visitors' })];
  c['/interface wifi configuration'] = managed ? [{ name: 'cfg-home', ssid: 'Home', security: 'sec-home' }, { name: 'cfg-guest', ssid: 'Visitors', security: 'sec-home' }] : [];
  c['/interface wifi security'] = [{ name: 'sec-home', 'authentication-types': 'wpa2-psk,wpa3-psk', passphrase: 'old house 12' }];
  c['/interface wifi registration-table'] = [device(managed ? 'cap-wifi2' : 'wifi2')];
  return c;
}

function officeRouter(c) {
  // Four internet lines: two DHCP, one PPPoE, one static.
  c['/interface bridge port'] = c['/interface bridge port'].filter(p => !['sfp-sfpplus1', 'ether8', 'ether7'].includes(p.interface));
  for (const i of c['/interface']) if (['sfp-sfpplus1', 'ether8', 'ether7'].includes(i.name)) i._flags = 'R';
  c['/interface'].push({ _flags: 'R', name: 'pppoe-out1', type: 'pppoe-out', comment: 'Fiber' });
  c['/interface pppoe-client'].push({ _flags: 'R', name: 'pppoe-out1', interface: 'ether7', user: 'x' });
  c['/ip dhcp-client'].push({ interface: 'sfp-sfpplus1', 'add-default-route': 'yes', status: 'bound', address: '203.0.113.10/24', gateway: '203.0.113.1' });
  c['/ip address'].push({ _flags: 'D', address: '203.0.113.10/24', network: '203.0.113.0', interface: 'sfp-sfpplus1' }, { address: '198.51.100.2/24', network: '198.51.100.0', interface: 'ether8' }, { _flags: 'D', address: '81.2.3.4/32', network: '81.2.3.1', interface: 'pppoe-out1' });
  c['/ip route'].push({ 'dst-address': '0.0.0.0/0', gateway: '198.51.100.1', 'immediate-gw': '198.51.100.1%ether8', distance: '5' });
  for (const i of ['sfp-sfpplus1', 'ether8']) c['/interface list member'].push({ list: 'WAN', interface: i });
  c['/ip dhcp-server lease'].push({ _flags: 'D', address: '192.168.88.23', 'mac-address': 'AA:BB:CC:00:00:04', 'host-name': 'pc4', server: 'defconf', status: 'bound' });
  // VPN server and tunnels
  c['/ip pool'].push({ name: 'l2tp-pool', ranges: '10.1.0.10-10.1.0.20' });
  c['/ppp profile'].push({ name: 'l2tp-profile', 'local-address': '10.1.0.1', 'remote-address': 'l2tp-pool' });
  c['/ppp secret'].push({ name: 'boss home', service: 'l2tp', profile: 'l2tp-profile', password: 'x' }, { name: 'plain', service: 'l2tp', profile: 'default', password: 'x' });
  c['/ppp active'] = [];
  c['/interface wireguard'].push({ name: 'wg1' });
  c['/interface wireguard peers'].push({ interface: 'wg1', 'public-key': 'P'.repeat(42) + 'A=', 'allowed-address': '10.0.0.2/32', comment: 'Phone' });
  c['/ip ipsec peer'] = [{ name: 'branch', address: '192.0.2.50/32' }, { name: 'anyone', address: '0.0.0.0/0', passive: 'yes' }];
  c['/ip ipsec mode-config'] = [];
  c['/interface l2tp-client'] = [{ name: 'l2tp-hq', 'connect-to': 'vpn.example.com' }];
}

// An office with three lines (fixed addresses) and three IPsec tunnels to another office, the
// first one in use. Tunnels one and three end at the same address. Example addresses only.
const VPN_LINES = [['ether1', '198.51.100.2', '198.51.100.1', 'Fiber'], ['ether3', '203.0.113.2', '203.0.113.1', 'Cable'], ['ether4', '198.51.100.66', '198.51.100.65', 'Radio']];
function vpnRouter(c) {
  const wan = VPN_LINES.map(l => l[0]);
  c['/interface bridge port'] = c['/interface bridge port'].filter(p => !wan.includes(p.interface));
  c['/ip dhcp-client'] = []; c['/interface pppoe-client'] = [];
  c['/ip address'] = [{ address: '192.168.88.1/24', network: '192.168.88.0', interface: 'bridge' }, ...VPN_LINES.map(([i, ip]) => ({ address: `${ip}/29`, network: ip.replace(/\d+$/, n => String(n & 248)), interface: i }))];
  c['/ip route'] = [...VPN_LINES.map(([i, , gw], n) => ({ 'dst-address': '0.0.0.0/0', gateway: gw, 'immediate-gw': `${gw}%${i}`, distance: String(n + 1), 'check-gateway': 'ping' })), { 'dst-address': '192.0.2.11/32', gateway: '198.51.100.1', distance: '1', comment: 'old route A' }];
  c['/interface list member'] = [{ list: 'LAN', interface: 'bridge' }, ...wan.map(i => ({ list: 'WAN', interface: i }))];
  for (const [i, , , comment] of VPN_LINES) Object.assign(c['/interface'].find(x => x.name === i), { _flags: 'R', comment });
  c['/ip firewall nat'] = [{ chain: 'srcnat', action: 'masquerade', 'out-interface-list': 'WAN', 'ipsec-policy': 'out,none' }];
  const peer = (name, address, n, x) => ({ ...(x ? { _flags: 'X' } : {}), name, address: `${address}/32`, 'local-address': VPN_LINES[n][1], profile: 'office', 'exchange-mode': 'aggressive', 'send-initial-contact': 'yes' });
  c['/ip ipsec peer'] = [peer('one', '192.0.2.11', 0), peer('two', '192.0.2.22', 1, true), peer('three', '192.0.2.11', 2, true)];
  c['/ip ipsec identity'] = ['one', 'two', 'three'].map(p => ({ peer: p, 'auth-method': 'pre-shared-key', secret: `Mock-key-of-${p}`, 'generate-policy': 'no' }));
  c['/ip ipsec profile'] = [{ _flags: '*', name: 'default' }, { name: 'office', 'hash-algorithm': 'sha256', 'enc-algorithm': 'aes-256', 'dh-group': 'modp2048', 'dpd-interval': '10s', 'dpd-maximum-failures': '3' }];
  c['/ip ipsec proposal'] = [{ _flags: '*', name: 'default' }, { name: 'office', 'auth-algorithms': 'sha256', 'enc-algorithms': 'aes-256-cbc', 'pfs-group': 'modp2048' }];
  c['/ip ipsec policy'] = [{ _flags: 'T*', group: 'default', 'src-address': '::/0', 'dst-address': '::/0', protocol: 'all', proposal: 'default', template: 'yes' },
    { _flags: 'A', peer: 'one', tunnel: 'yes', 'src-address': '192.168.88.0/24', 'src-port': 'any', 'dst-address': '192.168.77.0/24', 'dst-port': 'any', protocol: 'all', action: 'encrypt', level: 'require', 'ipsec-protocols': 'esp', proposal: 'office', 'ph2-count': '1', 'ph2-state': 'established' }];
  c['/ip ipsec active-peers'] = [{ 'local-address': '198.51.100.2', 'remote-address': '192.0.2.11', state: 'established', side: 'initiator', uptime: '2h3m', 'ph2-total': '1' }];
  c['/ip ipsec installed-sa'] = []; c['/system script'] = []; c['/system script environment'] = [];
}

module.exports = { startMockRouter, startMockApi, officeRouter, wifiRouter, vpnRouter, tokenize };

if (require.main === module) {
  const port = parseInt(process.argv[2], 10) || 2222;
  startMockRouter({ port, quiet: false, logFile: process.env.MOCK_LOG || null }).catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
