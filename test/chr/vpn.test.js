'use strict';
// XploBox on a router with an office VPN: two real RouterOS, three lines, a real IPsec tunnel
// and a real PC behind the first one.      node test/chr/vpn.test.js     (after vpn-lab.sh)
const { lab, GOOD, assert, pc, reaches, until, sleep } = require('./vpn-harness.js');

lab(async ({ office, call, ok, online, fromOther, tunnel, step }) => {
  const masq = (on) => office.run(`/ip firewall nat ${on ? 'enable' : 'disable'} [find action=masquerade ipsec-policy="out,none"]`);

  await step('before any change: tunnel, internet, and the other office reaches us', async () => { assert.deepEqual([await tunnel(), online(), await fromOther()], [GOOD, true, true]); });

  await step('the lines are read right', async () => {
    const w = await ok('/api/wan-status'); console.log('     ', JSON.stringify(w).slice(0, 700));
    assert.deepEqual((Array.isArray(w) ? w : w.wans || w.wan).filter(x => x.gateway).map(x => [x.name, x.gateway]).sort(), [['ether2', '198.51.100.1'], ['ether3', '203.0.113.1'], ['ether4', '198.51.100.65']]);
  });

  await step('a PC on another line keeps the tunnel', async () => {
    await masq(false); // the lines are not shared yet: XploBox adds that itself
    const r = await ok('/api/internet-lines/assign', { target: { type: 'device', id: '02:00:00:00:00:50' }, primary: 'ether3', backup: 'ether2' }); console.log('     ', JSON.stringify(r));
    assert.equal(online(), true); assert.deepEqual(await tunnel(), GOOD);
  }, async () => { await ok('/api/internet-lines/remove-all', {}); await masq(true); });

  await step('a tunnel with a route of its own gets another line, and goes back', async () => {
    const used = async () => ((await office.raw('/ip route print terse where dst-address="192.0.2.11/32" active')).match(/(?:%|via +(?:[\d.]+ +)?)(ether\d)/g) || []).map(x => x.slice(-6));
    const no = await call('/api/internet-lines/assign', { target: { type: 'tunnel', id: 'ipsec:one' }, primary: 'ether3' }); assert.equal(no.status, 400); console.log('     ', no.body.error);
    await office.run('/ip ipsec peer set one local-address=0.0.0.0');
    const r = await ok('/api/internet-lines/assign', { target: { type: 'tunnel', id: 'ipsec:one' }, primary: 'ether3', backup: 'ether4' }); console.log('     ', JSON.stringify(r));
    await sleep(2000); assert.deepEqual(await used(), ['ether3'], await office.raw('/ip route print terse where dst-address="192.0.2.11/32"'));
    await ok('/api/internet-lines/assign', { target: { type: 'tunnel', id: 'ipsec:one' }, primary: null }); await sleep(1000); assert.deepEqual(await used(), ['ether2']);
    assert.match(await office.raw('/ip route print terse where dst-address="192.0.2.11/32"'), /comment=old route A dst-address/);
  }, async () => { await ok('/api/internet-lines/remove-all', {}); await office.run('/ip ipsec peer set one local-address=198.51.100.2'); });

  for (const method of ['pcc', 'nth', 'failover']) await step(`load balancing ${method} keeps the tunnel`, async () => {
    await masq(false);
    const r = await ok('/api/wan/apply-lb', { method, wans: [{ name: 'ether3' }, { name: 'ether2' }, { name: 'ether4' }], healthCheck: false }); console.log('     ', r.message);
    await office.raw('/ip firewall connection remove [find]'); await sleep(1500); const net = [online(), online(), online()];
    assert.deepEqual([await tunnel(), net, await fromOther()], [GOOD, [true, true, true], true]);
  }, async () => { await ok('/api/wan/remove-lb', {}); await masq(true); });

  await step('FastTrack', async () => {
    await office.run('/ip firewall filter add chain=forward action=fasttrack-connection connection-state=established,related comment=ft'); await office.run('/ip firewall filter add chain=forward action=accept connection-state=established,related,untracked comment=ft');
    await office.raw('/ip firewall connection remove [find]'); await sleep(1000);
    const got = await tunnel(), net = online();
    assert.deepEqual([got, net], [GOOD, true]);
  }, () => office.run('/ip firewall filter remove [find comment=ft]'));

  await step('recommended protection', async () => {
    const r = await ok('/api/health-check/fix', { id: 'firewall' }); console.log('     ', JSON.stringify(r).slice(0, 300));
    await sleep(1000); assert.deepEqual([await tunnel(), online()], [GOOD, true]); assert.equal(await fromOther(), true, 'the other office reaches a PC here');
  }, () => office.raw('/ip firewall filter remove [find comment~"^xplobox"]'));

  await step('the health check finds and repairs a sharing rule that breaks the tunnel', async () => {
    const item = async () => (await ok('/api/health-check')).checks.find(c => c.id === 'vpn-nat'); assert.equal((await item()).status, 'ok');
    await masq(false); await office.run('/ip firewall nat add chain=srcnat out-interface-list=WAN action=masquerade comment=old'); await office.raw('/ip firewall connection remove [find]'); await sleep(1500);
    assert.equal(reaches(), false, 'this rule breaks the tunnel'); assert.equal((await item()).status, 'warn');
    await ok('/api/health-check/fix', { id: 'vpn-nat' }); assert.equal((await item()).status, 'ok'); await office.raw('/ip firewall connection remove [find]'); await sleep(1500); assert.deepEqual([await tunnel(), online()], [GOOD, true]);
  }, async () => { await office.run('/ip firewall nat remove [find comment=old]'); await masq(true); });

  await step('internet sharing off and on', async () => {
    await sleep(1500); const before = await office.raw('/ip firewall nat print terse'); await ok('/api/masquerade/toggle', { enabled: false }); await ok('/api/masquerade/toggle', { enabled: true }); await sleep(1500);
    assert.equal(await office.raw('/ip firewall nat print terse'), before); assert.deepEqual([await tunnel(), online()], [GOOD, true]);
  });

  await step('Quick Setup', async () => {
    await office.run('/ip firewall nat remove [find]');
    const r = await ok('/api/setup/apply', { wan: { iface: 'ether2', type: 'static', staticAddress: '198.51.100.2/29', staticGateway: '198.51.100.1' }, lan: { ports: ['ether5'], address: '192.168.88.1/24', dhcpStart: '192.168.88.100', dhcpEnd: '192.168.88.200' }, dns: 'google', protect: false });
    console.log('     ', JSON.stringify(r.steps.filter(s => !s.ok))); console.log((await office.raw('/ip address print terse; /ip route print terse')).trim());
    await sleep(5000); console.log((await office.raw('/ip address print terse where address~"192.168.88"')).trim()); // the last step runs after the answer
    await until('ping', () => reaches(), 30000);
    assert.deepEqual([await tunnel(), online()], [GOOD, true]);
  });

  await step('Quick Setup: another home address, and back', async () => {
    const set = async (address) => {
      const r = await ok('/api/setup/apply', { wan: { iface: 'ether2', type: 'static', staticAddress: '198.51.100.2/29', staticGateway: '198.51.100.1' }, lan: { ports: ['ether5'], address: `${address}/24`, dhcpStart: '192.168.88.100', dhcpEnd: '192.168.88.200' }, dns: 'google', protect: false });
      assert.deepEqual(r.steps.filter(s => !s.ok), []); await sleep(5000); console.log((await office.raw('/ip address print terse where address~"192.168.88"')).trim());
    };
    const answers = (ip) => / 0% packet loss/.test(pc('ping', '-c', '2', '-W', '1', ip));
    await set('192.168.88.2'); await until('the new address', () => answers('192.168.88.2'), 20000); assert.equal(answers('192.168.88.1'), false, 'the old address is gone');
    await set('192.168.88.1'); await until('the first address', () => answers('192.168.88.1'), 20000); await until('ping', () => reaches(), 30000);
    assert.deepEqual([await tunnel(), online()], [GOOD, true]);
  });
});
