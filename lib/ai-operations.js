/*
 * The complete list of things an AI plan may contain (item 21b). Anything else is refused.
 *
 * Each entry points to an API route the normal screens use; that route validates and escapes the
 * values. Titles, effects, risk and undo text come from here, not from the AI, so a plan card
 * cannot describe an operation as something it isn't.
 *
 * Left out on purpose, so the AI can never do them (docs/AI.md): reboot, reset, updates, users and
 * passwords, access control and router services, routes and internet/WAN setup, VPN, backups restore,
 * free-form scripts and terminal commands.
 */
'use strict';

// Control characters, and invisible or direction-changing ones that make text look like something else.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const S = (desc, extra = {}) => ({ type: 'string', desc, required: true, ...extra });

function createOperations({ services, recipes, rows, one, wanSafe }) {
  const none = async () => null;
  const mac = (v) => { const h = String(v || '').replace(/[^0-9a-f]/gi, '').toUpperCase(); return h.length === 12 ? h.match(/../g).join(':') : ''; };
  const has = (menu, test) => async (conn, a) => (await rows(conn, menu)).some(r => test(r, a));
  const not = (f) => async (conn, a) => !(await f(conn, a));
  const inLan = async (conn, a) => wanSafe(conn, a.ip); // null, or why the address can't be a device on this network

  const svcOn = has('/ip dns static', (r, a) => r.comment === `xplobox-svc-${a.service}`);
  const safeOn = has('/ip dns static', (r) => r.comment === 'xplobox-safesearch');
  const pauseOn = has('/ip firewall filter', (r, a) => r.comment === `xplobox-pause-${mac(a.mac)}`);
  const guestOn = has('/ip address', (r) => r.comment === 'xplobox-guest');
  const recipeOn = async (conn, a) => {
    const tag = recipes[a.recipe].tag;
    const lists = await Promise.all(['/system scheduler', '/tool netwatch', '/ip firewall filter'].map(m => rows(conn, m)));
    return lists.flat().some(r => r.name === tag || r.comment === tag);
  };
  const service = S('service id', { enum: Object.keys(services) });
  const device = S('MAC address of the device, exactly as in the device list');

  return {
    block_service: {
      desc: 'Block a well-known app or website group for EVERY device on the network (it cannot be limited to some devices).',
      args: { service }, risk: 'low', path: '/api/firewall/service/toggle', body: a => ({ serviceId: a.service, block: true, blockMethod: 'dns' }),
      title: a => `Block ${a.service} for the whole network`,
      affects: () => 'Every device that uses this router. Also makes the router answer DNS for your network (and not for the internet). VPN apps and private DNS can get around it.',
      undo: a => ({ op: 'unblock_service', args: a }), undoText: a => `Firewall → Quick blocks → switch ${a.service} off`, verify: svcOn, check: none,
    },
    unblock_service: {
      desc: 'Remove a block made with block_service.', args: { service }, risk: 'low', path: '/api/firewall/service/toggle', body: a => ({ serviceId: a.service, block: false }),
      title: a => `Unblock ${a.service}`, affects: () => 'Every device on the network can use it again.',
      undo: a => ({ op: 'block_service', args: a }), undoText: a => `Firewall → Quick blocks → switch ${a.service} on`, verify: not(svcOn), check: none,
    },
    block_domain: {
      desc: 'Block one website (and its subdomains) for every device.', args: { domain: S('domain like example.com, no http:// and no path') }, risk: 'low',
      path: '/api/firewall/block-domain', body: a => ({ domain: a.domain, method: 'DNS' }),
      title: a => `Block the website ${a.domain}`, affects: () => 'Every device that uses the router for DNS.',
      undo: () => null, undoText: a => `DNS → Static entries → delete ${a.domain}`,
      verify: has('/ip dns static', (r, a) => String(r.name).toLowerCase() === a.domain.toLowerCase() && String(r.type).toUpperCase() === 'NXDOMAIN'), check: none,
    },
    safe_search: {
      desc: 'Turn forced safe search (Google, Bing, YouTube restricted mode…) on or off for every device.', args: { on: { type: 'boolean', desc: 'true or false', required: true } }, risk: 'low',
      path: '/api/dns/safe-search', body: a => ({ enabled: a.on }), title: a => `Turn safe search ${a.on ? 'on' : 'off'}`, affects: () => 'Search results on every device.',
      undo: a => ({ op: 'safe_search', args: { on: !a.on } }), undoText: a => `Firewall → Safe search → ${a.on ? 'off' : 'on'}`,
      verify: async (conn, a) => (await safeOn(conn, a)) === a.on, check: none,
    },
    pause_device: {
      desc: 'Cut one device off from the internet until it is resumed.', args: { mac: device, ip: S('its current IP address', { required: false }) }, risk: 'low',
      path: '/api/devices/pause', body: a => ({ mac: a.mac, ip: a.ip, paused: true }), title: a => `Pause internet for ${a.mac}${a.ip ? ` (${a.ip})` : ''}`,
      affects: () => 'Only this device. It stays connected to your network but has no internet.',
      undo: a => ({ op: 'resume_device', args: { mac: a.mac } }), undoText: () => 'Connected devices → Resume', verify: pauseOn, check: none,
    },
    resume_device: {
      desc: 'Give a paused device internet again.', args: { mac: device }, risk: 'low', path: '/api/devices/pause', body: a => ({ mac: a.mac, paused: false }),
      title: a => `Resume internet for ${a.mac}`, affects: () => 'Only this device.', undo: a => ({ op: 'pause_device', args: { mac: a.mac } }), undoText: () => 'Connected devices → Pause', verify: not(pauseOn), check: none,
    },
    rename_device: {
      desc: 'Give a device a readable name.', args: { mac: device, name: S('new name, up to 60 characters') }, risk: 'low', path: '/api/devices/rename', body: a => ({ mac: a.mac, name: a.name }),
      title: a => `Name ${a.mac} "${a.name}"`, affects: () => 'Only the name shown in lists. The device also keeps its current address from now on.', undo: () => null, undoText: () => 'Connected devices → rename it again',
      verify: has('/ip dhcp-server lease', (r, a) => mac(r.mac_address) === mac(a.mac) && r.comment === a.name.trim()), check: none,
    },
    reserve_address: {
      desc: 'Make a device always get the same IP address. Do this before a port forward to it.', args: { mac: device, ip: S('the address to keep; leave out to keep the current one', { required: false }) }, risk: 'low',
      path: '/api/dhcp/reserve', body: a => ({ mac: a.mac, ip: a.ip }), title: a => `Always give ${a.mac} the ${a.ip ? `address ${a.ip}` : 'same address'}`,
      affects: () => 'Only this device. A new address is used after it reconnects.', undo: () => null, undoText: () => 'DHCP & Clients → Leases → delete the reservation',
      verify: has('/ip dhcp-server lease', (r, a) => mac(r.mac_address) === mac(a.mac) && !r.dynamic && (!a.ip || r.address === a.ip)), check: (c, a) => (a.ip ? inLan(c, a) : null),
    },
    port_forward: {
      desc: 'Let the internet reach one port of a device on the network.',
      args: { external_port: S('port on the internet side', { type: 'integer' }), ip: S('IP address of the device'), internal_port: S('port on the device; leave out if the same', { type: 'integer', required: false }), protocol: S('tcp or udp', { enum: ['tcp', 'udp'], required: false }), comment: S('short label', { required: false }) },
      risk: 'medium', path: '/api/nat/port-forward', body: a => ({ externalPort: a.external_port, internalIp: a.ip, internalPort: a.internal_port || a.external_port, protocol: a.protocol || 'tcp', comment: a.comment || '' }),
      title: a => `Open ${(a.protocol || 'tcp').toUpperCase()} port ${a.external_port} to ${a.ip}:${a.internal_port || a.external_port}`,
      affects: a => `Anyone on the internet can reach ${a.ip} on this port. Make sure that device has a strong password and is up to date.`,
      undo: () => null, undoText: a => `Port Forwards → delete the one for port ${a.external_port}`,
      verify: has('/ip firewall nat', (r, a) => r.chain === 'dstnat' && String(r.dst_port) === String(a.external_port) && r.to_addresses === a.ip && r.protocol === (a.protocol || 'tcp')), check: inLan,
    },
    limit_speed: {
      desc: 'Limit the internet speed of a device or network.', args: { name: S('short name for the limit: letters, digits, - and _'), target: S('IP address or network like 192.168.88.20'), download: S('like 20M or 512k'), upload: S('like 5M') }, risk: 'low',
      path: '/api/bandwidth/queue/add', body: a => ({ name: a.name, target: a.target, down: a.download, up: a.upload }),
      title: a => `Limit ${a.target} to ${a.download} down / ${a.upload} up`, affects: () => 'Only the target. It is kept out of FastTrack, so that the limit holds.', undo: () => null, undoText: a => `Bandwidth → delete "${a.name}"`,
      verify: has('/queue simple', (r, a) => r.name === a.name),
      // People may use any name. An AI has no reason for more than this.
      check: async (conn, a) => (/^[A-Za-z0-9._@-]{1,64}$/.test(a.name) ? null : 'The name of a limit may only have letters, digits, - and _'),
    },
    guest_network_on: {
      desc: 'Create a guest network on one LAN port, for a cable, access point or office switch. Guests get internet only. It does NOT create a Wi-Fi name: that is set on the access point plugged into this port.',
      args: { port: S('port name, exactly one marked usable in the guest data') }, risk: 'high', path: '/api/guest/apply', body: a => ({ port: a.port }), title: a => `Create a guest network on ${a.port}`,
      affects: a => `Everything connected to ${a.port} leaves your main network. If the computer running XploBox is connected through that port, it loses the router.`,
      undo: () => ({ op: 'guest_network_off', args: {} }), undoText: () => 'Guest Network → Turn off', verify: guestOn, check: none,
    },
    guest_network_off: {
      desc: 'Remove the guest network and give its port back to the main network.', args: {}, risk: 'medium', path: '/api/guest/disable', body: () => ({}), title: () => 'Remove the guest network',
      affects: () => 'Devices on the guest port move to your main network and can reach your other devices.', undo: () => null, undoText: () => 'Guest Network → Turn on', verify: not(guestOn), check: none,
    },
    set_dns_servers: {
      desc: 'Choose which DNS servers the router uses.', args: { servers: S('1 to 4 IP addresses, separated by commas') }, risk: 'medium', path: '/api/dns/update',
      body: a => ({ servers: a.servers.split(',').map(x => x.trim()).filter(Boolean), allowRemoteRequests: a._remote }), title: a => `Use DNS servers ${a.servers}`,
      affects: () => 'Every device. With a wrong address, websites stop opening until you change it back.', undo: () => null, undoText: a => `DNS → Servers → ${a._before ? `set back to ${a._before}` : 'set the old servers'}`,
      // Keep "answer DNS for the network" as it is now, and remember the old servers for the undo text.
      check: async (conn, a) => { const d = await one(conn, '/ip dns'); a._remote = /^(yes|true)$/.test(String(d.allow_remote_requests)); a._before = String(d.servers || '').replace(/[^0-9a-f.:,]/gi, ''); return null; },
      verify: async (conn, a) => { const d = await one(conn, '/ip dns'); return String(d.servers || '').replace(/;/g, ',') === a.servers.split(',').map(x => x.trim()).filter(Boolean).join(','); },
    },
    add_local_name: {
      desc: 'Make a name like printer.home open a device on the network.', args: { name: S('host name'), ip: S('IP address of the device') }, risk: 'low', path: '/api/dns/static/add', body: a => ({ name: a.name, address: a.ip, type: 'A' }),
      title: a => `Make ${a.name} open ${a.ip}`, affects: () => 'Devices that use the router for DNS.', undo: () => null, undoText: a => `DNS → Static entries → delete ${a.name}`,
      verify: has('/ip dns static', (r, a) => String(r.name).toLowerCase() === a.name.toLowerCase() && r.address === a.ip), check: inLan,
    },
    add_automation: {
      desc: `Add a ready-made automation: ${Object.entries(recipes).map(([k, r]) => `${k} (${r.desc})`).join('; ')}.`, args: { recipe: S('automation id', { enum: Object.keys(recipes) }) }, risk: 'medium',
      path: '/api/automation/deploy-recipe', body: a => ({ recipeId: a.recipe }), title: a => `Add the automation "${a.recipe}"`, affects: a => `${recipes[a.recipe].desc}. It keeps running on the router.`,
      undo: a => ({ op: 'remove_automation', args: a }), undoText: a => `Automation → remove "${a.recipe}"`, verify: recipeOn, check: none,
    },
    remove_automation: {
      desc: 'Remove one of the ready-made automations.', args: { recipe: S('automation id', { enum: Object.keys(recipes) }) }, risk: 'low', path: '/api/automation/remove-recipe', body: a => ({ recipeId: a.recipe }),
      title: a => `Remove the automation "${a.recipe}"`, affects: () => 'It stops running.', undo: a => ({ op: 'add_automation', args: a }), undoText: a => `Automation → add "${a.recipe}"`, verify: not(recipeOn), check: none,
    },
  };
}

// Checks one operation from the AI (or from the edit form) against the catalogue. Throws { message, notAllowed }.
function checkArgs(catalog, raw) {
  const fail = (m, notAllowed) => { const e = new Error(m); e.status = 400; e.notAllowed = !!notAllowed; throw e; };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('An operation is unreadable');
  const name = String(raw.op || '');
  if (!Object.hasOwn(catalog, name)) fail(`"${name.slice(0, 60)}" is not something the AI assistant may do`, true);
  const def = catalog[name], given = raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args) ? raw.args : {};
  const args = {};
  for (const k of Object.keys(given)) if (!Object.hasOwn(def.args, k)) fail(`${name}: unknown setting "${k.slice(0, 40)}"`);
  for (const [k, spec] of Object.entries(def.args)) {
    let v = Object.hasOwn(given, k) ? given[k] : undefined;
    if (v === undefined || v === null || v === '') { if (spec.required) fail(`${name}: "${k}" is missing`); continue; }
    if (spec.type === 'boolean') { if (v === 'true') v = true; if (v === 'false') v = false; if (typeof v !== 'boolean') fail(`${name}: "${k}" must be true or false`); }
    else if (spec.type === 'integer') { v = Number(v); if (!Number.isInteger(v)) fail(`${name}: "${k}" must be a whole number`); }
    else { if (typeof v === 'number') v = String(v); if (typeof v !== 'string' || v.length > 253 || v.search(HIDDEN) !== -1) fail(`${name}: "${k}" is not valid text`); v = v.trim(); }
    if (spec.enum && !spec.enum.includes(v)) fail(`${name}: "${k}" must be one of ${spec.enum.join(', ')}`);
    args[k] = v;
  }
  return { op: name, def, args };
}

module.exports = { createOperations, checkArgs, HIDDEN };
