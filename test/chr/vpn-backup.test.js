'use strict';
// "Office VPN with automatic backup" on two real RouterOS: the lines are really cut, and the
// router itself has to bring the VPN back.      node test/chr/vpn-backup.test.js     (after vpn-lab.sh)
const fs = require('fs'), path = require('path');
const { lab, GOOD, assert, reaches, until, sleep } = require('./vpn-harness.js');

const SETUP = { tunnels: [{ peer: 'one', line: 'ether2' }, { peer: 'two', line: 'ether3' }, { peer: 'three', line: 'ether4' }], checks: ['192.168.77.10'], every: 10, fails: 2, name: 'Head office' };

lab(async ({ office, other, call, ok, login, session, online, fromOther, tunnel, step }) => {
  const vpn = async () => (await ok('/api/vpn-backup')).groups[0];
  const active = async (id = 1) => (await office.raw(`:put [/ip ipsec policy get [find comment="xplobox-vpn:${id}"] peer]`)).trim();
  // When it takes long, show what the other office thinks: its old tunnel may still be in the way.
  const usedBy = async (peer, ms = 150000) => {
    const t = Date.now(); let shown = 0, emptied = false;
    return until(`the VPN through ${peer}`, async () => {
      if ((await active()) === peer && reaches()) return true;
      const s = (Date.now() - t) / 1000;
      // Only its log: printing installed-sa at this moment hung the IPsec service of 7.16.2.
      if (s > 40 + shown * 30 && shown < 3) { shown++; console.log(`      after ${s.toFixed(0)} s the other office says:\n${(await other.raw('/log print where topics~"ipsec"')).trim().split('\n').slice(-12).map(l => `        ${l.trim()}`).join('\n')}`); }
      // Stuck: does it still hold the policy of the old tunnel, and does it help to drop its connections? The step fails all the same: it took too long.
      if (s > 100 && !emptied) { emptied = true; console.log(`      its policies: ${(await other.raw('/ip ipsec policy print terse')).trim()}\n      its peers: ${(await other.raw('/ip ipsec active-peers print terse')).trim()}`); await fresh(); console.log('      its connections were dropped by hand now'); }
      return false;
    }, ms);
  };
  const fresh = () => other.raw('/ip ipsec active-peers kill-connections; /ip ipsec installed-sa flush');
  const line = (port, on) => other.run(`/interface ${on ? 'enable' : 'disable'} ${port}`);
  const told = async () => (await ok('/api/monitor')).events.filter(x => x.kind === 'vpn').map(x => x.text);
  const events = async () => (await office.raw('/log print where message~"^XploBox office VPN [0-9]+: [a-z]"')).replace(/^.*XploBox office VPN \d+: /gm, '').trim().split('\n').filter(Boolean);
  // Everything the feature touches, without counters and states that change by themselves.
  const MENUS = ['/ip ipsec peer', '/ip ipsec identity', '/ip ipsec policy', '/ip route', '/ip firewall nat', '/ip firewall filter', '/system script', '/system scheduler'];
  const picture = async () => {
    let out = '';
    for (const m of MENUS) out += `${m}\n${(await office.raw(`${m} print terse where dynamic=no`)).split('\n').filter(l => /=/.test(l)).map(l => l.replace(/^\s*\d*\s*/, '').replace(/ (ph2-count|ph2-state|run-count|next-run|last-started|gateway-status|immediate-gw|invalid|sa-src-address|start-time|start-date)=\S*( \S+ reachable\S*( via +\S+)?)?/g, '').replace(/^((?:[A-Za-z*]+\s+)+)(?=\S+=)/, (f) => (/X/.test(f) ? 'X ' : '')).trim()).join('\n')}\n`;
    return out;
  };
  const was = await picture();

  await step('the plan changes nothing', async () => {
    const o = await ok('/api/vpn-backup'); console.log('     ', JSON.stringify({ t: o.tunnels.map(t => [t.name, t.remote, t.line, t.on, t.state, t.since, t.problem]), s: o.suggestion, f: o.fasttrack, c: o.closed }));
    assert.deepEqual(o.suggestion, { tunnels: SETUP.tunnels, checks: ['192.168.77.10'], src: '192.168.88.1' }); assert.deepEqual(o.tunnels.map(t => t.problem), ['', '', '']); assert.deepEqual(o.tunnels.filter(t => t.state).map(t => [t.name, t.state]), [['one', 'established']]);
    const p = await ok('/api/vpn-backup/preview', SETUP); console.log('     ', JSON.stringify(p.steps.map(s => `${s.title} (${s.cmds.length})`))); assert.equal(await picture(), was);
  });

  await step('set up: the tunnel keeps working, and the checks run without a false alarm', async () => {
    const r = await ok('/api/vpn-backup/apply', { ...SETUP, auto: true }); console.log('     ', r.message);
    await sleep(35000); const v = await vpn(); console.log('     ', JSON.stringify({ ...v, networks: undefined }), (await office.raw('/system script environment print')).trim().replace(/\s+/g, ' '));
    assert.deepEqual([v.active, v.auto, v.working, v.problem], ['one', true, true, '']); assert.deepEqual(await events(), []);
    assert.match(await office.raw('/system script environment print'), /xbv1F/, 'the counters are kept between two runs');
    assert.deepEqual([await tunnel(), online(), await fromOther()], [GOOD, true, true]);
  });

  await step('a line is cut: the router moves the VPN by itself', async () => {
    await line('ether2', false); const s = await usedBy('two'); console.log(`      back after ${s} s`); assert.ok(s < 75, `${s} s`); assert.deepEqual(await tunnel(), GOOD);
  });

  await step('the line works but the other office can not be reached: the next tunnel', async () => {
    await line('ether2', true); await sleep(3000); await other.run('/ip firewall filter add chain=input dst-address=192.0.2.22 action=drop comment=dead place-before=0'); await fresh();
    const s = await usedBy('three', 200000); console.log(`      back after ${s} s`); assert.ok(s < 120, `${s} s`); assert.deepEqual([await tunnel(), await fromOther()], [GOOD, true]);
    // XploBox looks every 10 to 20 seconds: it can not know a tunnel that was used for less.
    await until('the watcher in XploBox tells it', async () => (await told()).some(x => /now uses three \(Radio\)/.test(x)), 90000);
  }, () => other.run('/ip firewall filter remove [find comment=dead]'));

  await step('a tunnel chosen by hand', async () => {
    for (const peer of ['one', 'two', 'one']) { const r = await ok('/api/vpn-backup/switch', { id: 1, peer }); console.log('     ', r.message); assert.equal(r.ok, true); assert.deepEqual(await tunnel(), GOOD); }
    const v = await vpn(); assert.equal(v.active, 'one'); console.log('     ', JSON.stringify(v.history.slice(0, 4))); assert.deepEqual(v.history.slice(0, 3).map(h => h.text), ['now through one on ether2', 'now through two on ether3', 'now through one on ether2']);
  });

  await step('somebody switches in WinBox: XploBox gives it time and follows', async () => {
    await office.run('/ip ipsec peer disable one'); await office.run('/ip route set [find comment="xplobox-vpn:1:rt:192.0.2.22"] gateway=203.0.113.1'); await office.run('/ip ipsec policy set [find comment="xplobox-vpn:1"] peer=two'); await office.run('/ip ipsec peer enable two');
    await sleep(25000); assert.equal((await vpn()).active, 'two'); assert.deepEqual(await tunnel(), GOOD);
  });

  await step('back to the first tunnel at night', async () => {
    const t = (await office.raw(':put [/system clock get time]')).trim().split(':').map(Number), m = Math.max(0, Math.min(23 * 60 + 40, t[0] * 60 + t[1] - 1)), back = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    await ok('/api/vpn-backup/settings', { id: 1, back }); console.log(`      time ${t.join(':')}, back at ${back}`); const s = await usedBy('one', 60000); console.log(`      after ${s} s`); assert.deepEqual(await tunnel(), GOOD);
    await ok('/api/vpn-backup/settings', { id: 1, back: '' });
  });

  await step('testing every tunnel', async () => {
    await other.run('/ip firewall filter add chain=input dst-address=192.0.2.22 action=drop comment=dead place-before=0');
    await ok('/api/vpn-backup/test', { id: 1 }); const t = await until('the test', async () => { const x = (await vpn()).test; return x && !x.running; }, 200000); const v = await vpn(); console.log(`      ${t} s`, JSON.stringify(v.test));
    assert.deepEqual(v.test.results.map(r => [r.peer, r.state]), [['one', 'ok'], ['two', 'failed'], ['three', 'ok']]); assert.equal(v.active, 'one'); assert.deepEqual(await tunnel(), GOOD);
    assert.doesNotMatch(await office.raw('/system scheduler print terse'), /-(back|now) /);
  }, () => other.run('/ip firewall filter remove [find comment=dead]'));

  await step('every line is cut, and one comes back', async () => {
    for (const p of ['ether2', 'ether3', 'ether4']) await line(p, false); await until('the router notices', async () => /no internet line answers/.test((await events()).join()), 120000);
    await line('ether4', true); const s = await usedBy('three', 200000); console.log(`      back after ${s} s`); assert.deepEqual(await tunnel(), GOOD);
  }, async () => { await line('ether2', true); await line('ether3', true); await sleep(2000); await ok('/api/vpn-backup/switch', { id: 1, peer: 'one' }); });

  // XploBox waits 25 s for the other office and then says honestly that it can take a minute. More than that is a failure.
  const moveTo = async (peer) => { const r = await ok('/api/vpn-backup/switch', { id: 1, peer }); if (!r.ok) { console.log('      not in 25 s:', r.message); await until(`the tunnel ${peer}`, async () => (await active()) === peer && JSON.stringify(await tunnel()) === JSON.stringify(GOOD), 60000); } };
  await step('together with load balancing and FastTrack', async () => {
    await office.run('/ip firewall filter add chain=forward action=fasttrack-connection connection-state=established,related comment=ft'); await office.run('/ip firewall filter add chain=forward action=accept connection-state=established,related,untracked comment=ft');
    await ok('/api/wan/apply-lb', { method: 'pcc', wans: [{ name: 'ether2' }, { name: 'ether3' }, { name: 'ether4' }], healthCheck: false }); await office.raw('/ip firewall connection remove [find]'); await sleep(1500);
    assert.deepEqual([await tunnel(), online()], [GOOD, true]); await moveTo('two'); assert.deepEqual([await tunnel(), online(), await fromOther()], [GOOD, true, true]);
  }, async () => { await ok('/api/wan/remove-lb', {}); await office.run('/ip firewall filter remove [find comment=ft]'); await ok('/api/vpn-backup/switch', { id: 1, peer: 'one' }); });

  await step('automatic off: nothing switches', async () => {
    await ok('/api/vpn-backup/auto', { id: 1, on: false }); await line('ether2', false); await sleep(40000); assert.equal(await active(), 'one'); assert.equal((await vpn()).working, false);
  }, () => line('ether2', true));

  await step('the watcher in XploBox saw it all', async () => { const e = await told(); console.log('     ', JSON.stringify(e)); for (const re of [/does not answer/, /now uses two \(Cable\)/, /now uses three \(Radio\)/, /works again/]) assert.match(e.join('\n'), re); });

  await step('removed: everything as before', async () => { await ok('/api/vpn-backup/remove', { id: 1 }); await sleep(1500); assert.equal(await picture(), was); await until('the old tunnel', () => reaches(), 60000); assert.deepEqual(await tunnel(), GOOD); });

  await step('safe undo takes the set-up back', async () => {
    const r = await ok('/api/vpn-backup/apply', { ...SETUP, auto: true }, { 'x-safe-undo': '1' }); assert.equal(r.undo.restarts, false); await ok('/api/undo/now', {}); assert.equal(await picture(), was); await until('the old tunnel', () => reaches(), 60000);
  });

  await step('over the API: set up, switch, remove', async () => {
    const before = await login({ port: undefined, apiPort: 8728, connectionType: 'api' }); assert.ok(before);
    await ok('/api/vpn-backup/apply', SETUP); let v = await vpn(); assert.deepEqual([v.active, v.auto, v.working, v.problem], ['one', false, true, '']);
    await moveTo('two'); await ok('/api/vpn-backup/auto', { id: 1, on: true }); await sleep(12000); v = await vpn(); assert.deepEqual([v.active, v.auto, v.working, v.history[0].text], ['two', true, true, 'now through two on ether3']); assert.deepEqual(await tunnel(), GOOD);
    await ok('/api/vpn-backup/remove', { id: 1 }); await sleep(1500); assert.equal(await picture(), was);
  }, async () => { await login(); if (await vpn()) await ok('/api/vpn-backup/remove', { id: 1 }); });

  await step('one more tunnel', async () => {
    const r = await ok('/api/vpn-backup/add-tunnel', { like: 'one', name: 'four', remote: '192.0.2.22', line: 'ether4', secret: 'Lab-key-"number" $4' }); console.log('     ', r.message);
    assert.match(await office.raw('/ip ipsec peer print terse where name=four'), /^\s*\d+\s+X.*192\.0\.2\.22\/32.*local-address=198\.51\.100\.66/m); assert.match(await office.raw(':put [/ip ipsec identity get [find peer=four] secret]'), /^Lab-key-"number" \$4/);
  }, async () => { await office.run('/ip ipsec identity remove [find peer=four]'); await office.run('/ip ipsec peer remove four'); });

  await step('takes over from a hand-made failover script, and gives it back', async () => {
    await office.upload('older-failover.rsc', fs.readFileSync(path.join(__dirname, 'older-failover.rsc'), 'utf8')); await office.run('/import file-name=older-failover.rsc'); await office.run('/system scheduler enable vpn-failover'); await until('its tunnel', () => reaches(), 60000);
    const old = await picture(), o = await ok('/api/vpn-backup'); console.log('     ', JSON.stringify(o.others), JSON.stringify(o.suggestion));
    assert.deepEqual(o.others, { scripts: ['vpn-failover', 'vpn-next'], sched: [{ name: 'vpn-failover', on: true, forgets: true }], watch: [] });
    const r = await ok('/api/vpn-backup/apply', { ...o.suggestion, every: 10, auto: true }); console.log('     ', r.message, JSON.stringify(r.warnings));
    // The tunnel was made anew twice in the last seconds. RouterOS 7.16.2 once kept a rest of that in the other office, and refused every tunnel for minutes.
    await fresh(); await until('the tunnel, made anew', () => reaches(), 60000);
    await line('ether2', false); const s = await usedBy('VPN2-Line2'); console.log(`      back after ${s} s`); assert.ok(s < 75, `${s} s`); assert.deepEqual(await tunnel(), GOOD);
    await line('ether2', true); await ok('/api/vpn-backup/remove', { id: 1 }); await sleep(1500); assert.equal(await picture(), old); await until('its tunnel again', () => reaches(), 60000);
  });
  session(null); assert.equal((await call('/api/vpn-backup')).status, 401);
});
