// Pure functions: parsers, command building, plans. No router needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const X = require('../../server-enhanced.js')._internals;

test('parseTerse: flags, quoted values, escapes', () => {
  const out = [
    ' 0 R  name=ether1 type=ether comment="my \\"uplink\\" port" mtu=1500',
    ' 1 X  name=ether2 type=ether mtu=1500',
    ' 2 DAd dst-address=0.0.0.0/0 gateway=100.64.10.1 immediate-gw=100.64.10.1%ether1',
    'garbage line',
  ].join('\n');
  const rows = X.parseTerse(out);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].name, 'ether1');
  assert.equal(rows[0].comment, 'my "uplink" port');
  assert.equal(rows[0].running, true);
  assert.equal(rows[1].disabled, true);
  assert.equal(rows[2].dynamic, true);
  assert.equal(rows[2].active, true);
  assert.equal(rows[2].immediate_gw, '100.64.10.1%ether1');
});

test('parseTerse: bare value containing spaces runs until the next key', () => {
  const [r] = X.parseTerse(' 0   name=a comment=two words here mtu=1500');
  assert.equal(r.comment, 'two words here');
  assert.equal(r.mtu, '1500');
});

test('parseRouterOSKeyValue: a list with every value on its own line (RouterOS 7.25)', () => {
  const [r] = X.parseRouterOSKeyValue('                      servers: 1.1.1.1\r\n                               8.8.8.8\r\n                               fd00::1\r\n              dynamic-servers: 10.0.3.3\r\n                               10.0.2.3\r\n               use-doh-server: \r\n        allow-remote-requests: yes\r\n');
  assert.deepEqual(r, { servers: '1.1.1.1,8.8.8.8,fd00::1', dynamic_servers: '10.0.3.3,10.0.2.3', use_doh_server: '', allow_remote_requests: 'yes' });
});

test('parseRouterOSKeyValue keeps the first line (uptime)', () => {
  const [r] = X.parseRouterOSKeyValue('                   uptime: 1d2h3m\n                  version: 7.16.1 (stable)\n        free-memory: 845.6MiB\n');
  assert.equal(r.uptime, '1d2h3m');
  assert.equal(r.free_memory, '845.6MiB');
});

test('parseSize understands RouterOS units', () => {
  assert.equal(X.parseSize('1KiB'), 1024);
  assert.equal(X.parseSize('1.5MiB'), 1.5 * 1024 * 1024);
  assert.equal(X.parseSize('1GiB'), 1024 ** 3);
  assert.equal(X.parseSize('2048'), 2048);
});

test('rosEscape / rosToken / normMac reject injection', () => {
  assert.equal(X.rosEscape('a"b\\c'), 'a\\"b\\\\c');
  assert.equal(X.rosEscape('pa$$word?'), 'pa\\$\\$word\\?');
  assert.equal(X.rosEscape('a\nb\r\x00c'), 'a\\nb\\rc');
  // round trip through the API-mode tokenizer gives back the original value
  for (const v of ['a"b', 'c\\d', '$x', 'q?', 'line1\nline2', 'sp ace', '"]; /system reboot']) {
    assert.deepEqual(X._cliTokenize(`/ppp secret add password="${X.rosEscape(v)}"`), ['/ppp', 'secret', 'add', `password=${v}`], JSON.stringify(v));
  }
  assert.equal(X.rosToken('ether1'), 'ether1');
  assert.equal(X.rosToken('x; /system reboot'), null);
  assert.equal(X.rosToken('a]b'), null);
  assert.equal(X.normMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
  assert.equal(X.normMac('AA:BB:CC:DD:EE:FF"]'), null);
});

test('IP helpers', () => {
  const c = X.parseCidr('192.168.88.1/24');
  assert.equal(X.intToIp(c.net), '192.168.88.0');
  assert.equal(X.intToIp(c.bcast), '192.168.88.255');
  assert.equal(c.netCidr, '192.168.88.0/24');
  assert.equal(X.parseCidr('300.1.1.1/24'), null);
  assert.equal(X.isPrivateIp(X.ipToInt('10.1.2.3')), true);
  assert.equal(X.isPrivateIp(X.ipToInt('172.20.0.1')), true);
  assert.equal(X.isPrivateIp(X.ipToInt('8.8.8.8')), false);
});

test('version comparison', () => {
  assert.equal(X.versionNewer('7.16.2', '7.16.1'), true);
  assert.equal(X.versionNewer('7.16', '7.16.1'), false);
  assert.equal(X.versionNewer('7.10', '7.9.2'), true);
  assert.equal(X.versionNewer('garbage', '7.1'), false);
});

test('legacy NetForge tags read as XploBox and keep table columns aligned', () => {
  const table = ' #   COMMENT              ACTION\n 0   netforge-svc-yt      drop\n';
  const out = X.legacyRenameText(table);
  assert.match(out, /xplobox-svc-yt/);
  assert.equal(out.split('\n')[1].indexOf('drop'), table.split('\n')[1].indexOf('drop'));
  assert.equal(X.legacyRenameText('comment=netforge-pause-x'), 'comment=xplobox-pause-x');
});

const det = {
  ports: ['ether1', 'ether2', 'ether3'].map(name => ({ name })),
  lan: { existing: ['192.168.88.1/24'] }, wgPorts: [13231], connectedVia: 'lan', sessionHost: '192.168.88.1', username: 'admin',
};
const good = { wan: { iface: 'ether1', type: 'dhcp' }, lan: { ports: ['ether2', 'ether3'], address: '192.168.88.1/24', dhcpStart: '192.168.88.10', dhcpEnd: '192.168.88.254' } };

test('buildSetupPlan: valid input gives ordered steps, keeps WireGuard open', () => {
  const plan = X.buildSetupPlan(good, det);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.steps.map(s => s.id), ['backup', 'lists', 'lan', 'wan', 'nat', 'dns', 'protect']);
  const protect = plan.steps.find(s => s.id === 'protect').cmds.map(c => c.cmd).join('\n');
  assert.match(protect, /dst-port=13231 action=accept/);
  assert.ok(protect.indexOf('13231') < protect.indexOf('in-interface-list=WAN action=drop'));
});

test('buildSetupPlan: rejects bad input and escapes secrets', () => {
  const bad = X.buildSetupPlan({ ...good, wan: { iface: 'ether9', type: 'nope' }, lan: { ...good.lan, address: '192.168.88.0/24' } }, det);
  assert.ok(bad.errors.length >= 3);
  const pppoe = X.buildSetupPlan({ ...good, wan: { iface: 'ether1', type: 'pppoe', pppoeUser: 'u"x', pppoePass: 'p"]; /system reboot' } }, det);
  assert.deepEqual(pppoe.errors, []);
  const cmd = pppoe.steps.find(s => s.id === 'wan').cmds.find(c => /pppoe-client add/.test(c.cmd));
  assert.match(cmd.cmd, /password="p\\"\]; \/system reboot"/);
  assert.doesNotMatch(cmd.show, /system reboot/); // the preview never shows the password
});

test('buildGuestPlan: refuses the internet port; rules go first, in order', () => {
  const gdet = {
    enabled: false, wanReady: true, freeNet: '10.10.10.0/24', filterTop: ' place-before=*5', lanBridge: 'bridge', ports: [],
    candidates: [
      { name: 'ether1', usable: false, why: 'This is your internet port', devices: [] },
      { name: 'ether4', usable: true, why: '', devices: ['Laptop'] },
    ],
  };
  assert.match(X.buildGuestPlan({ port: 'ether1' }, gdet).errors[0], /internet port/);
  const plan = X.buildGuestPlan({ port: 'ether4' }, gdet);
  assert.deepEqual(plan.errors, []);
  assert.match(plan.warnings[0], /Laptop/);
  const fw = plan.steps.find(s => s.id === 'firewall').cmds.map(c => c.cmd);
  assert.ok(fw.every(c => c.endsWith(' place-before=*5')));
  assert.match(fw[0], /dst-port=53,67 action=accept/); // all go before the same rule, so the order stays
  assert.match(fw[3], /chain=forward/);
});

test('item 1: router address validation', () => {
  const { isValidRouterHost } = X;
  for (const ok of ['192.168.88.1', 'fe80::1', 'router.lan', 'my-router', 'a.b.c.d.example.com']) assert.equal(isValidRouterHost(ok), true, ok);
  for (const bad of ['', ' 1.2.3.4', '1.2.3.4 ', 'a;b', 'http://x', '-oProxy', 'a..b', 'x'.repeat(254), 'a b', '$(id)']) assert.equal(isValidRouterHost(bad), false, bad);
});

test('item 3: Layer-7 patterns match full domains only', () => {
  const re = new RegExp(X.buildL7Regexp(['youtube.com', 'ytimg.com', 'youtu.be', 't.co']), 'i');
  const sni = (h) => `\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03\x00\x00\x0e\x00\x00${String.fromCharCode(h.length)}${h}\x00\x17\x00\x00`;
  for (const ok of ['youtube.com', 'www.youtube.com', 'i.ytimg.com', 'youtu.be', 't.co', 'm.youtube.com:443']) {
    assert.ok(re.test(sni(ok)), 'SNI ' + ok);
    assert.ok(re.test(`GET / HTTP/1.1\r\nHost: ${ok}\r\n`), 'Host ' + ok);
  }
  for (const bad of ['notyoutube.com', 'youtube.com.evil.net', 'fbi.gov', 'tiny.co', 'abt.co', 't.com', 'twitter.com', 'snapdragon.com', 'myytimg.com', 'example.org']) {
    assert.ok(!re.test(sni(bad)), 'SNI must not match ' + bad);
    assert.ok(!re.test(`Host: ${bad}\r\n`), 'Host must not match ' + bad);
  }
  assert.equal(X.buildL7Regexp(['youtube']), null, 'bare labels are refused');
  assert.equal(X.buildL7Regexp([]), null);
  assert.ok(!/\(youtube\|/.test(X.buildL7Regexp(['youtube.com', 'x.org'])), 'no bare labels in the pattern');
});

const lbDet = (rosMajor) => ({
  rosMajor, version: rosMajor === 7 ? '7.16.1' : '6.49.10',
  wans: [
    { name: 'ether1', gateway: '100.64.10.1', kind: 'dhcp' },
    { name: 'pppoe-out1', gateway: 'pppoe-out1', kind: 'pppoe' },
    { name: 'ether3', gateway: '203.0.113.1', kind: 'static' },
  ],
  connected: ['192.168.88.0/24', '100.64.10.0/24'],
  wanList: new Set(['ether1', 'pppoe-out1']), masqLists: new Set(['WAN']), masqIfaces: new Set(),
  dhcpDistance: { ether1: '1' }, pppoeDistance: { 'pppoe-out1': '1' }, userDefaults: [],
});

test('item 5: multi-WAN plan for RouterOS 7 (PCC)', () => {
  const p = X.buildMultiWanPlan({ method: 'pcc', wans: [{ name: 'ether1', weight: 2 }, { name: 'ether3' }], healthCheck: true }, lbDet(7));
  const c = p.commands.map(x => x.cmd);
  assert.ok(c.includes('/routing table add name=xplobox-lb-ether1 fib comment="xplobox-lb"'));
  assert.ok(c.includes('/ip route add dst-address=0.0.0.0/0 gateway=100.64.10.1 routing-table=xplobox-lb-ether1 distance=1 check-gateway=ping comment="xplobox-lb-ether1-default"'));
  assert.ok(c.includes('/ip route add dst-address=0.0.0.0/0 gateway=203.0.113.1 routing-table=xplobox-lb-ether1 distance=2 check-gateway=ping comment="xplobox-lb-ether3-default"'), 'fallback inside the marked table');
  assert.ok(!c.some(x => / routing-mark=/.test(x)), 'no ROS6 routing-mark on ROS7');
  // local destinations excluded before classification
  const iLocal = c.indexOf('/ip firewall mangle add chain=prerouting dst-address-list=xplobox-lb-local action=accept comment="xplobox-lb"');
  const iPcc = c.findIndex(x => /per-connection-classifier/.test(x));
  assert.ok(iLocal >= 0 && iLocal < iPcc);
  assert.ok(c.includes('/ip firewall address-list add list=xplobox-lb-local address=192.168.88.0/24 comment="xplobox-lb"'));
  // weights: 3 buckets, ether1 gets 2
  assert.equal(c.filter(x => /both-addresses:3\/[01] .*new-connection-mark=xplobox-lb-ether1 /.test(x)).length, 2);
  assert.equal(c.filter(x => /both-addresses:3\/2 .*new-connection-mark=xplobox-lb-ether3 /.test(x)).length, 1);
  // DHCP default route handled by distance, static WAN gets its own route; ether3 not in WAN list → masquerade
  assert.ok(c.includes('/ip dhcp-client set [find interface="ether1"] default-route-distance=1'));
  assert.ok(c.includes('/ip route add dst-address=0.0.0.0/0 gateway=203.0.113.1 distance=2 check-gateway=ping comment="xplobox-lb-ether3-default"'));
  assert.ok(c.includes('/ip firewall nat add chain=srcnat out-interface=ether3 action=masquerade ipsec-policy=out,none comment="xplobox-lb-ether3-nat"'));
  assert.ok(!c.some(x => /out-interface=ether1 action=masquerade/.test(x)), 'ether1 already covered by WAN-list masquerade');
  // netwatch has real actions
  const nw = c.find(x => x.startsWith('/tool netwatch add host=1.1.1.1'));
  assert.match(nw, /down-script=":delay 13s; :if \(\[\/tool netwatch get \[find comment=\\"xplobox-lb-ether1-watch\\"\] status\] = \\"down\\"\) do=\{ \/ip route disable \[find comment=\\"xplobox-lb-ether1-default\\"\]; \/ip dhcp-client set \[find interface=\\"ether1\\"\] default-route-distance=250 \}"/);
  assert.match(nw, /up-script="\/ip route enable /);
  // RouterOS 7 would wait 5 minutes after a restart before it looks at the lines
  for (const w of ['ether1', 'ether3']) assert.ok(c.includes(`/tool netwatch set [find comment="xplobox-lb-${w}-watch"] startup-delay=30s`), w);
  assert.ok(!X.buildMultiWanPlan({ method: 'failover', wans: [{ name: 'ether1' }, { name: 'ether3' }], healthCheck: true }, lbDet(6)).commands.some(x => /startup-delay/.test(x.cmd)), 'RouterOS 6 does not know it');
  assert.ok(c.includes('/ip route add dst-address=1.1.1.1/32 gateway=100.64.10.1 scope=10 comment="xplobox-lb-ether1-probe"'));
});

test('item 5: NTH uses passthrough=no and equal shares; RouterOS 6 uses routing-mark', () => {
  const p = X.buildMultiWanPlan({ method: 'nth', wans: [{ name: 'ether1' }, { name: 'pppoe-out1' }, { name: 'ether3' }] }, lbDet(6));
  const c = p.commands.map(x => x.cmd);
  const nth = c.filter(x => / nth=/.test(x));
  assert.deepEqual(nth.map(x => x.match(/nth=(\d+,\d+)/)[1]), ['3,1', '2,1', '1,1']);
  assert.ok(nth.every(x => /passthrough=no/.test(x)));
  assert.ok(!c.some(x => x.startsWith('/routing table')), 'no routing tables on ROS6');
  assert.ok(c.some(x => /gateway=pppoe-out1 routing-mark=xplobox-lb-pppoe-out1 /.test(x)));
  assert.ok(c.includes('/interface pppoe-client set [find name="pppoe-out1"] default-route-distance=2'));
  assert.ok(!c.some(x => /netwatch add/.test(x)), 'no health check unless asked');
  assert.match(p.notes.join(' '), /RouterOS 6/);
});

test('item 5: multi-WAN input is validated; gateway never comes from the browser', () => {
  const d = lbDet(7);
  const bad = [
    { method: 'pcc', wans: [{ name: 'ether1' }] },
    { method: 'balance', wans: [{ name: 'ether1' }, { name: 'ether3' }] },
    { method: 'pcc', wans: [{ name: 'ether1' }, { name: 'ether1' }] },
    { method: 'pcc', wans: [{ name: 'ether1' }, { name: 'ether9' }] },
    { method: 'pcc', wans: [{ name: 'ether1' }, { name: 'ether3"; /system reboot' }] },
    { method: 'pcc', wans: [{ name: 'ether1', weight: 0 }, { name: 'ether3' }] },
    { method: 'pcc', wans: [{ name: 'ether1', weight: 99 }, { name: 'ether3' }] },
    { method: 'pcc', wans: [{ name: 'ether1', weight: '2;x' }, { name: 'ether3' }] },
  ];
  for (const b of bad) assert.throws(() => X.buildMultiWanPlan(b, d), (e) => e.status === 400, JSON.stringify(b));
  const p = X.buildMultiWanPlan({ method: 'failover', wans: [{ name: 'ether1', gateway: '6.6.6.6' }, { name: 'ether3', gateway: '6.6.6.6' }] }, d);
  assert.ok(!p.commands.some(x => /6\.6\.6\.6/.test(x.cmd)));
  // failover: no mangle at all
  assert.ok(!p.commands.some(x => /mangle add/.test(x.cmd)));
  const noGw = { ...d, wans: [...d.wans, { name: 'lte1', gateway: '', kind: 'unknown' }] };
  assert.throws(() => X.buildMultiWanPlan({ method: 'pcc', wans: [{ name: 'ether1' }, { name: 'lte1' }] }, noGw), /No gateway detected/);
});

test('print terse: ".ssid=" shorthand, and text inside a value never replaces a property', () => {
  const [w] = X.parseTerse(' 0 R  name=wifi1 configuration.mode=ap .ssid=Home Net channel.band=5ghz-ax .width=20/40/80mhz\n');
  assert.equal(w['configuration.ssid'], 'Home Net'); assert.equal(w['channel.width'], '20/40/80mhz'); assert.equal(w['configuration.mode'], 'ap');
  const [s] = X.parseTerse(' 0   name=job owner=admin on-event=:local name="x"; /ip address add address=1.2.3.4/24 owner=evil\n');
  assert.equal(s.name, 'job'); assert.equal(s.owner, 'admin');
});

test('log: table, plain lines, dates, wrapped lines', () => {
  assert.deepEqual(X.parseLog('10:15:02 system,info,account user admin logged in from 192.168.88.5 via ssh\n2026-12-22 10:16:00 dhcp,info defconf assigned 192.168.88.20\n                 for AA:BB:CC:00:00:01\n'), [
    { time: '10:15:02', topics: 'system,info,account', message: 'user admin logged in from 192.168.88.5 via ssh' },
    { time: '2026-12-22 10:16:00', topics: 'dhcp,info', message: 'defconf assigned 192.168.88.20 for AA:BB:CC:00:00:01' },
  ]);
  assert.deepEqual(X.parseLog(' #  TIME      TOPICS       MESSAGE\n 0  10:00:01  system,info  router rebooted\n'), [{ time: '10:00:01', topics: 'system,info', message: 'router rebooted' }]);
});

test('a DHCP client with a script keeps its own gateway', () => {
  const line = ` 0   name=client1 interface=ether1 add-default-route=yes default-route-distance=1 dhcp-options=hostname,clientid script=:if ($bound=1) do={/ip route set [find comment="xplobox-line:probe:ether1"] gateway=$"gateway-address"; /ip route set [find comment="xplobox-line:in:ether1"] gateway=$"gateway-address"} status=bound address=10.0.2.15/24 gateway=10.0.2.2 dhcp-server=10.0.2.2 expires-after=23h`;
  const [r] = X.parseTerse(line);
  assert.deepEqual([r.interface, r.status, r.gateway, r.address, r.comment], ['ether1', 'bound', '10.0.2.2', '10.0.2.15/24', undefined]);
  assert.match(r.script, /^:if .*gateway-address"\}$/);
});

test('bedtime: is it now, also over midnight', () => {
  const { isActive } = require('../../lib/bedtime.js'), at = (date, time, b) => isActive({ from: '21:00', to: '07:00', days: ['mon'], ...b }, { date, time });
  assert.deepEqual([at('2026-12-21', '20:59:59'), at('2026-12-21', '21:00:00'), at('2026-12-22', '06:59:00'), at('2026-12-22', '07:00:00'), at('2026-12-21', '06:00:00'), at('2026-12-22', '22:00:00')], [false, true, true, false, false, false]);
  assert.deepEqual([at('2026-12-21', '13:00:00', { from: '12:00', to: '14:00' }), at('2026-12-22', '13:00:00', { from: '12:00', to: '14:00' }), at('', '13:00:00')], [true, false, false]);
});

test('parseTerse: a comment that looks like properties', () => {
  const rows = X.parseTerse([
    ' 0 R  comment=old name=pppoe gateway=1.2.3.4 line name=ether1 interface=ether5 gateway=10.0.0.1',
    ' 1 R  comment=Mum\'s PC name=ether2 type=ether',
    ' 2    comment=ping name=n1 host=1.1.1.1 up-script=:log info name=x down-script=',
    ' 3    comment=only text',
  ].join('\n'));
  assert.deepEqual(rows.map(r => [r.comment, r.name]), [['old name=pppoe gateway=1.2.3.4 line', 'ether1'], ["Mum's PC", 'ether2'], ['ping', 'n1'], ['only text', undefined]]);
  assert.equal(rows[0].gateway, '10.0.0.1'); assert.equal(rows[2].up_script, ':log info name=x');
});

test('office VPN: which sharing rules would change tunnel traffic', () => {
  const { officePolicies, officeNets, natProblems, covers } = require('../../lib/ipsec.js');
  const I = require('../../server-enhanced.js')._internals;
  // exactly as RouterOS 6.49, 7.16 and 7.25 print them
  const v6 = ' 0 T  * group=default src-address=::/0 dst-address=::/0 protocol=all proposal=default template=yes \n 1   A  peer=one tunnel=yes src-address=192.168.88.0/24 src-port=any dst-address=192.168.77.0/24 dst-port=any protocol=all action=encrypt level=require ipsec-protocols=esp sa-src-address=198.51.100.2 sa-dst-address=192.0.2.11 proposal=LAB-VPN ph2-count=1 \n';
  const v7 = '0 T * group=default src-address=::/0 dst-address=::/0 protocol=all proposal=default template=yes\n1  A  peer=one tunnel=yes group=default src-address=192.168.88.0/24 src-port=any dst-address=192.168.77.0/24 dst-port=any protocol=all action=encrypt level=require ipsec-protocols=esp sa-src-address=198.51.100.2 sa-dst-address=192.0.2.11 proposal=LAB-VPN ph2-count=1 ph2-state=established\n2  D  peer=phone tunnel=yes src-address=0.0.0.0/0 dst-address=10.9.0.7/32 ph2-count=1 ph2-state=established\n';
  for (const out of [v6, v7]) assert.deepEqual(officeNets(I.parseTerse(out)), ['192.168.77.0/24']);
  const p = officePolicies(I.parseTerse(v7)), wan = new Set(['ether2']);
  const bad = (...rules) => natProblems(rules.map((r, id) => ({ id, chain: 'srcnat', ...r })), p, wan).map(r => r.id);
  const masq = { action: 'masquerade', out_interface_list: 'WAN' };
  assert.deepEqual(bad(masq), [0]); assert.deepEqual(bad({ ...masq, ipsec_policy: 'out,none' }), []);
  assert.deepEqual(bad({ action: 'accept', src_address: '192.168.88.0/24', dst_address: '192.168.0.0/16' }, masq), []); // an exception in front of it
  assert.deepEqual(bad(masq, { action: 'accept', dst_address: '192.168.77.0/24' }), [0]); // behind it: too late
  assert.deepEqual(bad({ action: 'accept', dst_address: '192.168.77.128/25' }, masq), [1]); // only half of the network
  assert.deepEqual(bad({ action: 'masquerade', out_interface: 'bridge' }), []); assert.deepEqual(bad({ action: 'masquerade', out_interface: 'ether2', src_address: '10.0.0.0/8' }), []);
  assert.deepEqual(bad({ ...masq, disabled: true }, { action: 'src-nat', out_interface: 'ether2' }), [1]);
  assert.equal(covers('0.0.0.0/0', '1.1.1.1'), false); assert.equal(covers('192.168.0.0/16', '192.168.77.9'), true); assert.equal(covers('999.1.1.1', '1.1.1.1'), false);
});
