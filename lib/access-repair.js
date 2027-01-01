/*
 * "Fix access": gets normal (IP) access to a router back while connected by MAC address.
 * It covers the reasons an SSH login fails: the router has no address in this computer's
 * network, SSH is off or limited to other addresses, or the firewall drops this computer.
 *
 * It only adds: an address, one allow rule for this computer's network card, one more allowed
 * address for SSH. It never removes or changes the owner's rules. Tag: "xplobox-repair".
 */
'use strict';
const net = require('net');

const TAG = 'xplobox-repair';
const on = (v) => v === true || v === 'true' || v === 'yes';

function createAccessRepair({ serviceAt, rosPrint, rosPrintSafe, rosRun, rosEscape, placeBefore, ipToInt, intToIp, parseCidr, isPrivateIp, addressListCovers, V, badInput, conflict, localLinks }) {
  const sameNet = (a, b) => a && b && ((a.ip & Math.min(a.mask, b.mask)) >>> 0) === ((b.ip & Math.min(a.mask, b.mask)) >>> 0);

  // This computer, on the network card the MAC connection uses. A card can have several
  // addresses: the one in the router's network counts.
  function computer(conn, routerNets) {
    if (!conn.link) throw badInput('Fix access works only when you are connected by MAC address. Log out and choose "MAC address" on the login page.');
    const all = localLinks().filter(l => l.mac === conn.link.mac).map(l => {
      let bits = 0;
      for (const o of l.netmask.split('.')) bits += Number(o).toString(2).replace(/0/g, '').length;
      return { address: l.address, network: parseCidr(`${l.address}/${bits}`), mac: l.mac, card: l.name, selfAssigned: l.address.startsWith('169.254.') };
    });
    if (!all.length) throw conflict('This computer has no address on the network card that reaches the router right now. Check the cable and try again.');
    return all.find(c => routerNets.some(n => sameNet(n, c.network))) || all[0];
  }

  async function read(conn) {
    computer(conn, []); // connected by MAC address at all?
    const [ifaces, addrs, ports, services, filter, raw, lists, dhcpc] = await Promise.all([
      rosPrint(conn, '/interface'), rosPrint(conn, '/ip address'), rosPrintSafe(conn, '/interface bridge port'), rosPrint(conn, '/ip service'),
      rosPrint(conn, '/ip firewall filter'), rosPrintSafe(conn, '/ip firewall raw'), rosPrintSafe(conn, '/interface list member'), rosPrintSafe(conn, '/ip dhcp-client'),
    ]);
    const outside = new Set([...lists.filter(m => m.list === 'WAN').map(m => m.interface), ...dhcpc.map(d => d.interface)]);
    const inBridge = new Map(ports.map(p => [p.interface, p.bridge]));
    const inside = ifaces.filter(i => i.name && ['ether', 'bridge', 'vlan', 'wlan', 'wifi'].includes(i.type) && !outside.has(i.name) && !inBridge.has(i.name)).map(i => i.name);
    // The port we are talking to has the address the user connected to.
    const at = ifaces.filter(i => String(i.mac_address || '').toUpperCase() === conn.config.host);
    const here = at.map(i => inBridge.get(i.name) || i.name).find(n => inside.includes(n));
    const iface = here || (ifaces.find(i => i.type === 'bridge' && inside.includes(i.name)) || {}).name || inside[0] || '';

    const active = addrs.filter(a => !on(a.disabled) && !on(a.invalid)).map(a => ({ address: a.address, interface: a.interface, net: parseCidr(a.address) })).filter(a => a.net);
    const pc = computer(conn, active.map(a => a.net));
    const shared = active.find(a => sameNet(a.net, pc.network));
    let suggested = '';
    if (!shared && pc.selfAssigned) suggested = '169.254.88.1/16';
    else if (!shared && pc.network) {
      const n = pc.network;
      let host = Math.max(n.net + 1, n.bcast - 5);
      while (host === n.ip && host > n.net + 1) host--;
      suggested = `${intToIp(host)}/${n.prefix}`;
    }
    const ssh = services.find(s => s.name === 'ssh' && !on(s.dynamic)) || {};
    const limits = String(ssh.address || '').split(',').map(s => s.trim()).filter(Boolean);
    const drops = (rows, chain) => rows.some(r => !on(r.disabled) && !on(r.dynamic) && r.chain === chain && ['drop', 'reject', 'tarpit'].includes(r.action));
    const mine = (rows) => rows.some(r => r.comment === TAG && !on(r.disabled) && String(r.src_mac_address || '').toUpperCase() === pc.mac);
    const rawDrops = drops(raw, 'prerouting');
    return {
      pc: { address: pc.address, mac: pc.mac, card: pc.card, selfAssigned: pc.selfAssigned },
      addresses: active.map(a => ({ address: a.address, interface: a.interface })), interfaces: inside, iface, suggested,
      reachAt: shared ? shared.net.ipStr : null,
      ssh: { on: !!ssh.name && !on(ssh.disabled), port: parseInt(ssh.port, 10) || 22, limits, allowsPc: !limits.length || limits.some(l => addressListCovers(l, pc.address)) },
      firewall: { drops: drops(filter, 'input') || rawDrops, rawDrops, allowed: mine(filter) && (!rawDrops || mine(raw)) },
      _active: active, _pc: pc,
    };
  }

  function plan(state, body) {
    const steps = [];
    const { _pc: pc } = state;
    if (V.bool(body.addAddress)) {
      const address = V.cidr(body.address, 'Address', { requirePrefix: true });
      const n = parseCidr(address);
      if (!n || n.prefix > 30 || n.ip === n.net || n.ip === n.bcast) throw badInput('Address must look like 192.168.88.1/24');
      if (!isPrivateIp(n.ip) && !address.startsWith('169.254.')) throw badInput('Use a private address, for example 192.168.88.1/24');
      if (n.ip === ipToInt(pc.address)) throw badInput(`${pc.address} is this computer's own address. Choose another one for the router.`);
      const iface = String(body.interface || '');
      if (!state.interfaces.includes(iface)) throw badInput('Choose one of the listed ports for the address');
      const clash = state._active.find(a => sameNet(a.net, n));
      if (clash) throw conflict(`The router already uses this network: ${clash.address} on ${clash.interface}.`);
      steps.push({ title: `Give the router the address ${address}`, menu: '/ip address', cmd: `/ip address add address=${address} interface="${rosEscape(iface)}" comment="${TAG}"` });
      state.reachAt = sameNet(n, pc.network) ? n.ipStr : state.reachAt;
    }
    if (V.bool(body.ssh) && (!state.ssh.on || !state.ssh.allowsPc)) {
      const limits = state.ssh.allowsPc ? '' : ` address=${[...state.ssh.limits, `${pc.address}/32`].join(',')}`;
      steps.push({ title: state.ssh.on ? 'Let this computer use SSH' : 'Turn on SSH', service: 'ssh', cmd: `/ip service set ssh disabled=no${limits}` });
    }
    if (V.bool(body.allow) && !state.firewall.allowed) {
      const rule = (menu, chain) => ({ title: 'Let this computer through the firewall', first: menu, cmd: `${menu} add chain=${chain} src-mac-address=${pc.mac} action=accept comment="${TAG}"` });
      steps.push(rule('/ip firewall filter', 'input'));
      if (state.firewall.rawDrops) steps.push(rule('/ip firewall raw', 'prerouting'));
    }
    return steps;
  }

  // Does SSH answer from here? The only honest proof that normal access works again.
  function answers(host, port, tries = 3) {
    return new Promise(resolve => {
      const once = (left) => {
        const s = net.connect({ host, port });
        const done = (ok) => { s.destroy(); if (ok || left <= 1) resolve(ok); else setTimeout(once, 500, left - 1); };
        s.setTimeout(1500, () => done(false)); s.once('connect', () => done(true)); s.once('error', () => done(false));
      };
      once(tries);
    });
  }

  const visible = ({ _active, _pc, ...rest }) => rest;

  return {
    async status(conn) { return visible(await read(conn)); },
    async preview(conn, body) { const s = await read(conn); return { steps: plan(s, body).map(({ title, cmd }) => ({ title, cmd })) }; },
    async apply(conn, body) {
      const state = await read(conn);
      const steps = plan(state, body);
      const done = [];
      for (const s of steps) {
        try { await rosRun(conn, (s.service ? s.cmd.replace(` ${s.service} `, ` ${await serviceAt(conn, s.service)} `) : s.cmd) + (s.first ? await placeBefore(conn, s.first) : ''), s.title); }
        catch (e) { if (done.length) e.message += ` (done before this: ${done.join(', ')})`; throw e; }
        done.push(s.title);
      }
      const now = await read(conn);
      return { done, ...visible(now), sshAnswers: now.reachAt && now.ssh.on ? await answers(now.reachAt, now.ssh.port) : false };
    },
    // Take the allow rule away again. The address and SSH stay.
    async removeRule(conn) {
      for (const menu of ['/ip firewall filter', '/ip firewall raw']) {
        if ((await rosPrintSafe(conn, menu)).some(r => r.comment === TAG)) await rosRun(conn, `${menu} remove [find comment="${TAG}"]`, 'Remove the allow rule');
      }
    },
  };
}

module.exports = { createAccessRepair, TAG };
