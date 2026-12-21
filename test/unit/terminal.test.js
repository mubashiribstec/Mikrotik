// Terminal: command tree, safety check (including attempts to get around it), redaction, audit log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { complete, resolveWord, GUIDE, MENUS } = require('../../lib/ros-commands.js');
const { classify, redact } = require('../../lib/ros-safety.js');
const { createAuditLog } = require('../../lib/audit-log.js');

test('command tree: menus, commands, parameters, versions', () => {
  const names = (s, o) => complete(s, o).items.map(i => i.text);
  assert.deepEqual(names('/sys'), ['system']);
  assert.ok(names('/ip firewall ').includes('filter'));
  assert.deepEqual(names('/ip firewall filter add ch'), ['chain=']);
  assert.ok(!names('/ip firewall filter add chain=input ').includes('chain='), 'used parameters are not offered again');
  assert.ok(names('/ip/address/').includes('print'), 'slash-separated paths');
  assert.ok(names(':put [/ip add').includes('address'), 'inside [ ]');
  assert.ok(names('/interface wire', { rosMajor: 7 }).includes('wireguard'));
  assert.ok(!names('/interface wire', { rosMajor: 6 }).includes('wireguard'), 'RouterOS 7 menus are not offered on 6');
  assert.ok(names('/ip route ', { rosMajor: 6 }).includes('rule') && !names('/ip route ', { rosMajor: 7 }).includes('rule'));
  assert.deepEqual(names('/nothing here '), []);
  assert.deepEqual(names('/ip address add comment="/sys'), [], 'nothing inside a quoted text');
  assert.equal(resolveWord('system', 'reb').matches[0].name, 'reboot');
  for (const [p, m] of Object.entries(MENUS)) assert.ok(m.d, `${p} has a description`);
});

test('command tree: live names are offered and quoted', () => {
  const live = { interfaces: ['ether1', 'my "lan'], addressLists: ['blocked'], interfaceLists: ['WAN'] };
  assert.deepEqual(complete('/ip address add interface=', { live }).items.map(i => i.text), ['ether1', '"my \\"lan"']);
  assert.deepEqual(complete('/ip firewall filter add src-address-list=b', { live }).items.map(i => i.text), ['blocked']);
  assert.deepEqual(complete('/interface list member add list=', { live }).items.map(i => i.text), ['WAN']);
  assert.equal(complete('/ip address add interface=').needs, 'interfaces');
});

test('guide: every category, every example is understood', () => {
  assert.deepEqual([...new Set(GUIDE.map(g => g.category))], ['System', 'Interface', 'IP', 'Firewall', 'DHCP', 'Wireless', 'VPN', 'Queues', 'Tools']);
  for (const g of GUIDE) {
    const c = classify(g.example);
    assert.equal(c.error, null, g.example);
    assert.ok(!c.effects.some(e => /doesn't know/.test(e)), `${g.example}: ${c.effects}`);
    if (/\bprint\b/.test(g.example)) assert.equal(c.risk, 'read', g.example);
  }
});

// Each command and the class it must land in. "dangerous" holds the ways to disguise one.
const CASES = {read:[
'/system resource print','system resource print','/ip/address/print','/ip address pr','/ip address\nprint','/log print where topics~"error"','/log print follow-only','/ping 1.1.1.1 count=4','/ping ::1','/ping fe80::1%ether1',':put [/system identity get name]','/export','/export show-sensitive','/tool traceroute 1.1.1.1','/tool torch interface=bridge','/interface monitor-traffic ether1',':foreach i in=[/interface find] do={ :put [/interface get $i name] }',':local x 5; :put $x','# note\n/ip route print','/ip address print where interface="ether1" and disabled=no',':if (1=1) do={:put "a"} else={:put "b"}',':put "a $[/system identity get name]"','/file print where name~"backup"','/ip address print where comment="x;reboot"',':put "/system reboot"','/interface ethernet monitor ether1 once',':foreach i in={1;2;3} do={:put $i}','/ip firewall filter print stats','/interface wireguard peers print', '/ip firewall connection print count-only'],
change:['/ip dns set servers=1.1.1.1','/export file=x','/ip address print file=x','/ip address print fi=x','/ip address add address=1.2.3.4/24 interface=ether1','/foo bar print','bogus','/log info "x"',':global x 1','/system identity set name=a','/ip dns cache flush','/tool fetch url="http://x"','/system scheduler add name=a on-event="/system reboot"','/ip firewall filter add chain=forward action=drop','/ip firewall filter add chain=input action=accept','/system backup save name=x','/ip firewall address-list add list=a address=1.1.1.1'],
dangerous:['/system reboot','/SYSTEM REBOOT','/system   reboot','/system/reboot','/sys reb','/sys\treb','system reboot',':system reboot',':/system reboot','/system\nreboot','/ip address\n/system\nreboot','/ip address\n..\n..\nsystem reboot','/ip address print;/system reboot','/ip address print ; /system shutdown',':put [/system reboot]',':put "x $[/system reboot]"',':put "x $([/system reboot])"',':put ([/system reboot])',':if (true) do={/system reboot}',':do {/system reboot} on-error={}','{/system reboot}','{/system\nreboot}','{ /system }; reboot',':execute "/system reboot"',':exec "/sys reboot"',':local f [:parse "/system reboot"]; $f',':local f do={:put 1}; $f','$f','/system script run x','/import x.rsc','/imp x','/system re\\\nboot','/system \\\nreboot','/sys\u00a0reboot','/file remove 0','/file rem [find]','/user set admin password=x','/user add name=x group=full','/us rem 0','/ip route remove 0','/ip route rem [find dst-address=0.0.0.0/0]','/ip firewall filter remove [find]','/ip fi fi rem 0','/ip firewall filter disable 0','/ip firewall filter set 0 disabled=yes','/ip firewall filter add chain=input action=drop','/ip service set ssh disabled=yes','/ip service disable ssh','/interface disable ether1','/interface set ether1 disabled=yes','/interface set ether1 dis=yes','/interface ethernet set ether1 disabled=yes','/ip address remove 0','/ip firewall address-list remove [find list=xplobox-allowed]','/system reset-configuration no-defaults=yes','/system reset','/system rese','/system backup load name=x','/interface print where [/system reboot]','/ip address print where comment="$[/system reboot]"',':foreach i in=[/interface find] do=$f','# x ; /system reboot','/system package update install','/ip address print /system reboot','/system reboot # c',':do command=$x',':parse "x"','/system .. system reboot','/system identity ../reboot','/system identity .. reboot','/undo','/disk format-drive 0','/interface monitor-traffic ether1 do=$f','/interface monitor-traffic ether1 do={/system reboot}','/tool netwatch print\n/system\nre\\boot',':retry command={/system reboot} delay=1 max=1','/interface edit ether1 comment','/password','/system ssh 1.1.1.1']};
for (const [want, list] of Object.entries(CASES)) {
  test(`safety check: ${list.length} commands are "${want}"`, () => {
    for (const cmd of list) { const c = classify(cmd); assert.equal(c.error, null, cmd); assert.equal(c.risk, want, JSON.stringify(cmd)); }
  });
}

test('safety check: a disguised reboot is never "read" (generated variants)', () => {
  const wrap = [c => c, c => `/ip address print; ${c}`, c => `/ip address print\n${c}`, c => `:put [${c}]`, c => `:put "a $[${c}]"`, c => `:put ("a" . [${c}])`, c => `:if (true) do={ ${c} }`, c => `:do { ${c} } on-error={}`, c => `:foreach i in=[${c}] do={}`, c => `{ ${c} }`, c => `:local x [${c}]`, c => `/ip address print where comment=[${c}]`, c => `# note\n${c}`, c => `:put {1;[${c}]}`];
  for (let a = 1; a <= 6; a++) for (let b = 1; b <= 6; b++) {
    for (const sep of [' ', '/', '  ', '\t', ' \\\n ']) {
      const cmd = `/${'system'.slice(0, a)}${sep}${'reboot'.slice(0, b)}`;
      for (const w of wrap) for (const v of [w(cmd), w(cmd).toUpperCase()]) {
        const c = classify(v);
        assert.ok(c.error || c.risk !== 'read', JSON.stringify(v));
        if (a >= 2 && b >= 3) assert.ok(c.error || c.risk === 'dangerous', JSON.stringify(v)); // short enough to be ambiguous otherwise
      }
    }
  }
});

test('safety check: unreadable input is refused, not guessed', () => {
  for (const bad of ['/system "', '{', '/ip address print ]', 'a)', ':put "$[/system reboot"', '['.repeat(9000) + ']'.repeat(6000), 'x'.repeat(17000)]) assert.ok(classify(bad).error, bad.slice(0, 30));
});

test('safety check: line list, console-only commands, streaming', () => {
  assert.deepEqual(classify('/ip route print\n\n/user remove 1\n').lines, [{ text: '/ip route print', risk: 'read' }, { text: '/user remove 1', risk: 'dangerous' }]);
  assert.match(classify('/password').interactive, /interactive console/);
  assert.equal(classify('/ping 1.1.1.1').stream, true);
  assert.equal(classify('/log print follow').stream, true);
  assert.equal(classify('/log print').stream, false);
  assert.equal(classify('/system reboot').asksYes, true);
  assert.equal(classify('/system reboot; /ip address print').asksYes, false);
});

test('redaction: secrets go, the rest stays', () => {
  const S = 'S3cr3t';
  for (const c of [`/user set admin password=${S}`, `/user set admin password="a ${S} \\" b" comment=keep`, `/user set admin pas=${S}`, `/ppp secret add name=a password="${S}"`, `/interface wireguard add private-key="${S}="`, `/interface wireless security-profiles set wpa2-pre-shared-key=${S}`, `/interface wifi security set passphrase=${S}`,
    `/ip ipsec identity add secret=("${S}"."x")`, `/system script add source="/user add password=\\"x ${S}\\""`, `:do { /user add password=${S} }`, `/tool fetch url="https://u:${S}@h/x"`, `/interface l2tp-server server set ipsec-secret="${S}"`, `password = "${S}"`, `/snmp community set 0 name=x authentication-password=${S}`]) {
    assert.ok(!redact(c).includes(S), redact(c));
  }
  for (const c of ['/ip address add address=1.1.1.1/24 interface=ether1 comment="hello"', '/ip firewall nat add protocol=tcp dst-port=80 to-ports=8080', '/interface wireguard peers add public-key="abc="']) assert.equal(redact(c), c);
});

test('audit log: private file, start and end merged, secrets removed, filtered by router', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-audit-'));
  const log = createAuditLog(dir);
  const id = log.start({ source: 'terminal', router: 'r1', command: '/user set admin password=hunter2', steps: ['secret=hunter2'] });
  assert.equal(log.list()[0].result, 'started');
  log.end(id, { result: 'done' });
  log.note({ router: 'r2', command: 'x', result: 'blocked' });
  assert.equal(log.list({ router: 'r1' }).length, 1);
  assert.equal(log.list({ router: 'r1' })[0].result, 'done');
  assert.equal(log.list().length, 2);
  assert.ok(!fs.readFileSync(log.file, 'utf8').includes('hunter2'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(log.file).mode & 0o777, 0o600);
});
