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

test('buildGuestPlan: refuses the internet port; rules go first in reverse', () => {
  const gdet = {
    enabled: false, wanReady: true, freeNet: '10.10.10.0/24', filterCount: 5, lanBridge: 'bridge', ports: [],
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
  assert.ok(fw.every(c => c.endsWith('place-before=0')));
  assert.match(fw[0], /chain=forward/); // added first → ends up last of the four
  assert.match(fw[3], /dst-port=53,67 action=accept/);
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
