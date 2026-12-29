/*
 * "Internet not working?": looks at everything between the provider and your devices, one step
 * after the other, and names the first thing that is wrong.
 *
 * Every step only reads. An answer: { id, state: 'ok' | 'warn' | 'bad', text, names?, todo?, fix?, page?, help? }
 *   text, todo  fixed sentences without names, so that they can be translated
 *   names       the names and addresses that belong to it
 *   fix         { label, path, body }: the request the button sends (one of XploBox's normal ones,
 *               with its own check, warning and Undo)
 *   page, help  where to go on: a screen, an article of the built-in help
 */
'use strict';

const STEPS = ['cable', 'address', 'internet', 'names', 'sharing', 'devices', 'you'];
const RESTART_BOX = 'Switch the box of your provider off, wait 30 seconds, switch it on again and wait 3 minutes.';

function createInternetCheck(deps) {
  const { rosPrint, rosPrintSafe, rosRun, lines, pings, internetWorks, resolveName, serverFinds, dnsSettings, pausedDevices, look, badInput, conflict, rosEscape, waitMs = 1000 } = deps;
  const ok = (id, text, names) => ({ id, state: 'ok', text, ...(names ? { names } : {}) });
  const bad = (id, text, more = {}) => ({ id, state: 'bad', text, ...more });
  const warn = (id, text, more = {}) => ({ id, state: 'warn', text, ...more });
  const list = (rows) => rows.filter(Boolean).slice(0, 4).join(', ');
  const on = (v) => v === true || v === 'true' || v === 'yes';

  // The internet lines with the real port below each (a PPPoE login runs on a network port).
  async function ports(conn) {
    const [all, ifaces, pppoe] = await Promise.all([lines(conn), rosPrint(conn, '/interface'), rosPrintSafe(conn, '/interface pppoe-client')]);
    return all.map(l => { const under = (pppoe.find(p => p.name === l.name) || {}).interface || l.name, port = ifaces.find(i => i.name === under) || {}; return { ...l, port: under, off: on(port.disabled), link: on(port.running) }; });
  }
  const offClient = async (conn) => (await rosPrintSafe(conn, '/ip dhcp-client')).filter(c => on(c.disabled));
  const clientOff = (id, c) => bad(id, 'The internet port asks for no address: its DHCP client is switched off.', { names: c.interface, fix: { label: 'Switch it on', path: '/api/internet-check/fix', body: { id: 'client-on', port: c.interface } }, help: 'no-internet' });

  const steps = {
    async cable(conn) {
      const all = await ports(conn);
      if (!all.length) {
        const [c] = await offClient(conn);
        return c ? clientOff('cable', c)
          : bad('cable', 'No port is set up for the internet yet.', { page: 'QuickSetup', help: 'first-setup' });
      }
      const good = all.filter(l => l.link), off = all.filter(l => l.off), dead = all.filter(l => !l.link && !l.off);
      if (good.length) return dead.length ? warn('cable', 'One internet line has no cable signal. The others do.', { names: list(dead.map(l => l.port)), help: 'port-dead' }) : ok('cable', 'The cable to your provider is connected', list(good.map(l => l.port)));
      if (off.length) return bad('cable', 'The internet port is switched off.', { names: off[0].port, fix: { label: 'Switch it on', path: '/api/interfaces/toggle', body: { name: off[0].port, disable: false } } });
      return bad('cable', 'There is no signal on the internet port.', { names: list(dead.map(l => l.port)), todo: ['Push the cable in firmly at both ends, or try another cable.', 'Is the box of your provider switched on?', RESTART_BOX], help: 'port-dead' });
    },
    async address(conn) {
      const all = (await ports(conn)).filter(l => l.link), up = all.filter(l => l.status === 'up' && /^\d/.test(l.ip));
      if (up.length) {
        const missing = all.filter(l => !up.includes(l)), off = missing.length ? (await offClient(conn)).find(c => missing.some(l => l.name === c.interface)) : null;
        if (off) return { ...clientOff('address', off), state: 'warn', text: 'One internet line asks for no address: its DHCP client is switched off. The others work.' };
        return missing.length ? warn('address', 'One internet line has no address. The others do.', { names: list(missing.map(l => l.name)), help: 'provider-down' }) : ok('address', 'Your provider gave the router an address', list(up.map(l => l.ip.split('/')[0])));
      }
      const l = all[0]; if (!l) return bad('address', 'There is no signal on the internet port.', { help: 'port-dead' });
      if (l.kind === 'pppoe') return bad('address', 'Your provider does not accept the login (PPPoE).', { names: l.name, todo: ['Look at the user name and the password in the letter of your provider.', RESTART_BOX], page: 'QuickSetup', help: 'pppoe-problem' });
      if (l.kind === 'dhcp') return bad('address', 'Your provider gives the router no address.', { names: l.name, todo: [RESTART_BOX, 'A new router? Some providers know only the old one: call them, they can release it.'], fix: { label: 'Ask again', path: '/api/internet-check/fix', body: { id: 'renew' } }, help: 'provider-down' });
      const c = (await offClient(conn)).find(x => x.interface === l.name); if (c) return clientOff('address', c);
      return bad('address', 'The internet port has no address.', { names: l.name, page: 'QuickSetup', help: 'provider-down' });
    },
    async internet(conn) {
      if (await internetWorks(conn)) return ok('internet', 'The router reaches the internet');
      const all = (await lines(conn)).filter(l => l.status === 'up');
      const routes = (await rosPrintSafe(conn, '/ip route', { where: { 'dst-address': '0.0.0.0/0' } })).filter(r => !on(r.disabled));
      if (!routes.length) {
        const l = all.find(x => x.kind === 'dhcp');
        return bad('internet', 'The router does not know the way to the internet: it has no default route.', l && all.length === 1 ? { names: l.name, fix: { label: 'Take it from the provider', path: '/api/internet-check/fix', body: { id: 'default-route' } } } : { page: 'QuickSetup', help: 'word-route' });
      }
      // Some providers throw pings away. A name that a server on the internet finds proves that the line works.
      // (Not the router's own servers: they can be in the box of the provider, or the answer in the router's memory.)
      const found = await Promise.all(['1.1.1.1', '8.8.8.8'].map(s => serverFinds(conn, s)));
      if (found.some(Boolean) || (found.includes(null) && await resolveName(conn, 'example.com'))) return ok('internet', 'The router reaches the internet');
      const gateways = [...new Set(all.map(l => l.gateway).filter(g => /^\d+(\.\d+){3}$/.test(g || '')))].slice(0, 3), answers = await Promise.all(gateways.map(g => pings(conn, g)));
      const box = answers.some(Boolean);
      return box ? bad('internet', 'The box of your provider answers, but the internet behind it does not. This is a problem at your provider.', { names: list(gateways), todo: [RESTART_BOX, 'Still nothing? Call your provider and say: the router has an address, but nothing behind the box answers.'], help: 'provider-down' })
        : bad('internet', 'The router has an address, but nothing on the internet answers.', { names: list(gateways), todo: [RESTART_BOX, 'Did you change something in the firewall or the routes just now? Take it back with Undo.'], help: 'provider-down' });
    },
    async names(conn) {
      const d = await dnsSettings(conn).catch(() => null), mine = d && !d.doh ? d.inUse.filter(s => /^\d+(\.\d+){3}$/.test(s)).slice(0, 3) : [];
      const found = await Promise.all(mine.map(s => serverFinds(conn, s)));
      if (found.some(Boolean)) return ok('names', 'Names of websites are found (DNS)');
      if (!found.length || found.includes(null)) for (const n of ['example.com', 'google.com']) if (await resolveName(conn, n)) return ok('names', 'Names of websites are found (DNS)');
      // The servers in use don't answer, so the button offers two others.
      const now = d ? String(d.servers) : '', use = [['1.1.1.1', '8.8.8.8'], ['9.9.9.9', '208.67.222.222']].find(p => !p.every(x => now.includes(x)));
      return bad('names', 'The internet works, but names like google.com are not found (DNS).', { names: d ? d.servers : '', fix: use && { label: `Use the DNS servers ${use[0]} and ${use[1]}`, path: '/api/dns/update', body: { servers: use, allowRemoteRequests: !d || d.allowRemote } }, help: 'dns-problem' });
    },
    async sharing(conn, who) {
      const { shares } = await look(conn, who);
      if (shares) return ok('sharing', 'The router shares the internet with your devices');
      const off = (await rosPrintSafe(conn, '/ip firewall nat', { where: { action: 'masquerade' } })).some(r => on(r.disabled));
      return off ? bad('sharing', 'Internet sharing is switched off. Only the router itself has internet.', { fix: { label: 'Switch it on', path: '/api/masquerade/toggle', body: { enabled: true } }, help: 'word-nat' })
        : bad('sharing', 'The router does not share the internet with your devices: there is no masquerade rule.', { page: 'QuickSetup', help: 'word-nat' });
    },
    async devices(conn, who) {
      const [servers, nets, dns, addrs, { blocked }] = await Promise.all([rosPrintSafe(conn, '/ip dhcp-server'), rosPrintSafe(conn, '/ip dhcp-server network'), dnsSettings(conn).catch(() => null), rosPrintSafe(conn, '/ip address'), look(conn, who)]);
      if (blocked === 'all') return bad('devices', 'A firewall rule blocks the internet for all your devices.', { page: 'Firewall', help: 'no-internet' });
      const off = servers.filter(s => on(s.disabled)), running = servers.filter(s => !on(s.disabled));
      if (off.length && !running.length) return bad('devices', 'Your devices get no address: the DHCP server is switched off.', { names: off[0].name, fix: { label: 'Switch it on', path: '/api/internet-check/fix', body: { id: 'server-on' } }, help: 'no-address' });
      const own = new Set(addrs.map(a => String(a.address).split('/')[0]));
      const asks = nets.some(n => !n.dns_server ? !on(n.dns_none) : n.dns_server.split(',').some(s => own.has(s.trim())));
      if (running.length && asks && dns && !dns.allowRemote) return bad('devices', 'Your devices ask the router for names, but it is not allowed to answer them.', { fix: { label: 'Let it answer', path: '/api/dns/update', body: { servers: dns.servers ? dns.servers.split(',') : ['1.1.1.1', '8.8.8.8'], allowRemoteRequests: true } }, help: 'dns-problem' });
      return running.length ? ok('devices', 'Your devices get addresses and names') : warn('devices', 'This router gives no addresses to devices. That is fine when another router does it.', { help: 'no-address' });
    },
    async you(conn, who) {
      const { blocked, you } = await look(conn, who), paused = await pausedDevices(conn);
      const me = you.find(p => p.mac && paused.has(p.mac));
      if (me) return bad('you', 'The internet of this device is paused.', { names: me.ip || me.mac, fix: { label: 'Give it internet again', path: '/api/devices/pause', body: { mac: me.mac, ip: me.ip || undefined, paused: false } } });
      if (blocked === 'you') return bad('you', 'A firewall rule blocks the internet for this device.', { page: 'Clients', help: 'one-device' });
      return ok('you', 'Nothing blocks this device', list(you.map(p => p.ip)));
    },
  };

  async function run(conn, id, who) {
    if (!Object.hasOwn(steps, id)) throw badInput('Unknown step');
    return { ...await steps[id](conn, who), next: STEPS[STEPS.indexOf(id) + 1] || null };
  }

  // The four repairs that no other screen has. What they act on is looked up here, not taken from the request.
  // `port` only chooses between DHCP clients that are switched off on the router.
  async function fix(conn, id, port) {
    const q = (v) => `"${rosEscape(v)}"`;
    if (id === 'client-on') {
      const off = await offClient(conn), c = port ? off.find(x => x.interface === port) : off[0]; if (!c) throw conflict('The DHCP client is on already.');
      await rosRun(conn, `/ip dhcp-client enable [find interface=${q(c.interface)}]`, 'Switch the DHCP client on');
    } else if (id === 'renew' || id === 'default-route') {
      const own = new Set((await lines(conn)).filter(l => l.kind === 'dhcp' && (id === 'renew' || l.status === 'up')).map(l => l.name)), c = (await rosPrint(conn, '/ip dhcp-client')).filter(x => !on(x.disabled) && own.has(x.interface));
      if (!c.length) throw conflict('No internet port gets its address from the provider (DHCP).');
      if (id === 'default-route' && c.length > 1) throw conflict('There is more than one internet line. Set the way to the internet in Quick Setup.');
      for (const x of c.filter(y => id === 'default-route' || y.status !== 'bound')) await rosRun(conn, id === 'renew' ? `/ip dhcp-client release [find interface=${q(x.interface)}]` : `/ip dhcp-client set [find interface=${q(x.interface)}] add-default-route=yes`, id === 'renew' ? 'Ask for a new address' : 'Default route');
      if (id === 'default-route') { // some versions add the route only with the next answer of the provider
        await new Promise(r => setTimeout(r, waitMs));
        if (!(await rosPrint(conn, '/ip route')).some(r => r.dst_address === '0.0.0.0/0' && !on(r.disabled))) { await rosRun(conn, `/ip dhcp-client release [find interface=${q(c[0].interface)}]`, 'Ask for a new address'); return { success: true, message: 'Done. XploBox looks again.', wait: 6 }; }
      }
    } else if (id === 'server-on') {
      const all = await rosPrint(conn, '/ip dhcp-server'), s = all.find(x => on(x.disabled)); if (!s || all.some(x => !on(x.disabled))) throw conflict('The DHCP server is on already.');
      await rosRun(conn, `/ip dhcp-server enable [find name=${q(s.name)}]`, 'Switch the DHCP server on');
    } else throw badInput('Unknown fix');
    return { success: true, message: 'Done. XploBox looks again.', wait: id === 'renew' || id === 'client-on' ? 6 : 2 };
  }
  return { run, fix, STEPS };
}

module.exports = { createInternetCheck, STEPS };
