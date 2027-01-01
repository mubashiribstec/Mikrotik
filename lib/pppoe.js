/*
 * PPPoE server: customers log in with a name and password and get the speed of their package.
 *
 *   server    /interface pppoe-server server   the port where customers are
 *   package   /ppp profile                     speed, addresses
 *   customer  /ppp secret service=pppoe        name, password, package
 *
 * Customers get internet and the DNS of the router, and nothing else: not the devices at home and not
 * the login of the router. Their speed holds although FastTrack is on (lib/queues.js).
 * A port of the home network leaves its bridge first (switched off there, not removed, so that it can go
 * back as it was): on a shared bridge a customer could simply take an address at home.
 */
'use strict';

const SERVER = '/interface pppoe-server server', PROFILE = '/ppp profile', SECRET = '/ppp secret', ACTIVE = '/ppp active', FILTER = '/ip firewall filter';
const TAG = 'xplobox-pppoe', PORTS = '/interface bridge port', NETS = ['10.20.0.0/22', '10.60.0.0/22', '172.20.0.0/22', '10.120.0.0/22'];
const yes = (v) => v === true || v === 'true' || v === 'yes';
const pair = (v) => { const [up = '', down = ''] = String(v || '').split(' ')[0].split('/'); return { up, down: down || up }; }; // upload/download, then bursts
const rank = (p) => (p.type === 'bridge' ? 2 : p.from ? 1 : 0);
const forPppoe = (s) => !s.service || s.service === 'any' || s.service === 'pppoe';

function createPppoe({ rosPrint, rosPrintSafe, rosPrintWithIds, rosRun, rosGet, rosEscape, placeBefore, parseCidr, intToIp, V, badInput, conflict, queues, lineNames }) {
  const q = (v) => `"${rosEscape(v)}"`;

  async function view(conn) {
    const [servers, profiles, secrets, active, ifaces, ports, addrs, nat, lines] = await Promise.all([
      rosPrintWithIds(conn, SERVER).catch(() => null), rosPrintWithIds(conn, PROFILE), rosPrintWithIds(conn, SECRET), rosPrintSafe(conn, ACTIVE), rosPrint(conn, '/interface'),
      rosPrintSafe(conn, '/interface bridge port'), rosPrint(conn, '/ip address'), rosPrintSafe(conn, '/ip firewall nat'), lineNames(conn),
    ]);
    const bridgeOf = new Map(ports.filter(p => !yes(p.disabled)).map(p => [p.interface, p])), used = addrs.map(a => parseCidr(a.address)).filter(Boolean);
    const online = active.filter(a => !a.service || a.service === 'pppoe');
    return {
      possible: !!servers,
      servers: (servers || []).map(s => ({ id: s.id || '', name: s.service_name || s.service || '', interface: s.interface || '', on: !yes(s.disabled), package: s.default_profile || 'default', own: (s.service_name || s.service) === TAG })),
      // A port inside a bridge can't have its own server, so it leaves the bridge. Ports of their own come first, whole networks last.
      places: ifaces.filter(i => {
        const b = bridgeOf.get(i.name); if (lines.includes(i.name) || i.name === 'guest') return false;
        return b ? i.type === 'ether' && !yes(b.dynamic) && b.bridge !== 'guest' && !lines.includes(b.bridge) : ['ether', 'bridge', 'vlan', 'wlan', 'wifi', 'bond'].includes(i.type);
      }).map(i => ({ name: i.name, type: i.type, up: yes(i.running), from: (bridgeOf.get(i.name) || {}).bridge || '' })).sort((a, b) => rank(a) - rank(b)),
      packages: profiles.filter(p => p.name && !/^(default-encryption|l2tp-profile|pptp-profile)$/.test(p.name)).map(p => ({ id: p.id || '', name: p.name, ...pair(p.rate_limit), own: p.comment === TAG, customers: secrets.filter(s => forPppoe(s) && (s.profile || 'default') === p.name).length })),
      customers: secrets.filter(forPppoe).map(s => {
        const on = online.find(a => a.name === s.name);
        return { id: s.id || '', name: s.name || '', package: s.profile || 'default', note: s.comment || '', address: s.remote_address || '', disabled: yes(s.disabled), lastSeen: s.last_logged_out || '', any: !s.service || s.service === 'any', online: on ? { address: on.address || '', uptime: on.uptime || '', mac: on.caller_id || '' } : null };
      }),
      shares: nat.some(r => r.action === 'masquerade' && !yes(r.disabled)),
      net: NETS.find(n => { const c = parseCidr(n); return !used.some(u => u.net <= c.bcast && c.net <= u.bcast); }) || '',
    };
  }

  // ---------- the server ----------
  const rules = (net, wan) => {
    const from = `src-address=${net}${wan ? ' in-interface-list=!WAN' : ''} comment="${TAG}"`;
    return [`chain=input protocol=udp dst-port=53 action=accept ${from}`, `chain=input protocol=tcp dst-port=53 action=accept ${from}`, `chain=input protocol=icmp action=accept ${from}`, `chain=input action=drop ${from}`, ...(wan ? [`chain=forward src-address=${net} out-interface-list=!WAN action=drop comment="${TAG}"`] : [])];
  };
  const leave = (port) => `${PORTS} set [find interface=${q(port.interface)}] disabled=yes comment=${q(`${TAG} ${port.comment || ''}`.trim())}`;
  const giveBack = (name, comment) => `${PORTS} set [find interface=${q(name)}] disabled=no comment=${q(comment)}`;
  const parts = [`${SERVER} remove [find service-name="${TAG}"]`, `${FILTER} remove [find comment="${TAG}"]`];
  async function clear(conn) {
    await rosRun(conn, parts[0], 'Remove the server'); await rosRun(conn, parts[1], 'Remove the rules of the server');
    for (const p of (await rosPrintSafe(conn, PORTS)).filter(x => yes(x.disabled) && `${x.comment || ''} `.startsWith(`${TAG} `))) await rosRun(conn, giveBack(p.interface, p.comment.slice(TAG.length).trim()), 'Give the port back to the home network');
    const [profiles, secrets] = await Promise.all([rosPrint(conn, PROFILE), rosPrint(conn, SECRET)]), mine = profiles.filter(p => p.comment === TAG && p.remote_address === TAG);
    // Packages and addresses stay as long as a customer uses them.
    if (mine.some(p => secrets.some(s => s.profile === p.name))) return false;
    for (const p of mine) await rosRun(conn, `${PROFILE} remove [find name=${q(p.name)}]`, 'Remove the package');
    await rosRun(conn, `/ip pool remove [find name="${TAG}"]`, 'Remove the addresses');
    return true;
  }
  async function setup(conn, { place }) {
    const v = await view(conn); if (!v.possible) throw badInput('This router has no PPPoE server');
    if (v.servers.some(s => s.own)) throw conflict('The PPPoE server is set up already');
    if (!v.places.some(p => p.name === place)) throw badInput('Choose one of the listed ports');
    if (v.servers.some(s => s.interface === place)) throw conflict(`There is a PPPoE server on ${place} already`);
    const pools = await rosPrintSafe(conn, '/ip pool'), old = pools.find(p => p.name === TAG), range = old && /^(\d+\.\d+\.\d+\.\d+)-/.exec(old.ranges || '');
    const net = range ? parseCidr(`${range[1]}/22`).netCidr : v.net; if (!net) throw conflict('No free addresses were found for the customers');
    const c = parseCidr(net), gw = intToIp(c.net + 1), wan = (await rosPrintSafe(conn, '/interface list member')).some(m => m.list === 'WAN' && !yes(m.disabled));
    const port = v.places.find(p => p.name === place).from && (await rosPrint(conn, PORTS)).find(p => p.interface === place);
    try {
      if (port) await rosRun(conn, leave(port), 'Take the port out of the home network');
      if (!old) await rosRun(conn, `/ip pool add name=${TAG} ranges=${intToIp(c.net + 10)}-${intToIp(c.bcast - 1)}`, 'Addresses for customers');
      if (!(await rosPrint(conn, PROFILE)).some(p => p.name === TAG)) await rosRun(conn, `${PROFILE} add name=${TAG} local-address=${gw} remote-address=${TAG} dns-server=${gw} only-one=yes comment="${TAG}"`, 'Package without a limit');
      const at = await placeBefore(conn, FILTER); for (const r of rules(net, wan)) await rosRun(conn, `${FILTER} add ${r}${at}`, 'Internet only');
      await rosRun(conn, `${SERVER} add service-name=${TAG} interface=${q(place)} default-profile=${TAG} one-session-per-host=yes authentication=mschap2,mschap1,chap disabled=no`, 'PPPoE server');
    } catch (e) {
      let gone = true; try { await clear(conn); } catch { gone = false; }
      throw Object.assign(new Error(`${e.message} ${gone ? 'Nothing was left behind.' : `Some parts are still there: they are marked "${TAG}".`}`), { status: 500 });
    }
    return { success: true, message: 'The PPPoE server is on', net, warning: v.shares ? '' : 'This router does not share its internet yet, so customers have no internet. Run Quick Setup first.' };
  }
  async function server(conn, { id, on }) {
    const s = (await rosPrintWithIds(conn, SERVER)).find(x => x.id === id); if (!s) throw conflict('This server is not on the router any more. Reload the page.');
    await rosRun(conn, `${SERVER} ${on ? 'enable' : 'disable'} ${id}`, 'Switch the PPPoE server');
    // Without this, people who are connected stay connected.
    if (!on) await hangUp(conn, (a) => a.service === 'pppoe');
    return { success: true, message: on ? 'The PPPoE server is on' : 'The PPPoE server is off' };
  }
  async function remove(conn) { const all = await clear(conn); await queues.sync(conn, { only: null }); return { success: true, message: all ? 'The PPPoE server is removed' : 'The PPPoE server is removed. Customers and packages are kept.' }; }
  async function hangUp(conn, test) {
    const rows = (await rosPrintWithIds(conn, ACTIVE)).filter(test);
    for (const r of rows) if (r.id) await rosRun(conn, `${ACTIVE} remove ${r.id}`, 'Disconnect').catch(e => { if (!/no such item/i.test(e.message)) throw e; });
    return rows.length;
  }

  // ---------- packages ----------
  const speed = (v, label) => { const s = V.rate(v, label); if (s.includes('/') || !parseInt(s, 10)) throw badInput(`${label} must look like 10M`); return s; };
  async function savePackage(conn, { id, name, down, up }) {
    const profiles = await rosPrintWithIds(conn, PROFILE), limit = `${speed(up, 'Upload')}/${speed(down, 'Download')}`;
    const only = async () => require('./queues.js').wanted({ queues: [], extra: require('./queues.js').packageNets({ profiles: [{ ...profiles.find(p => p.id === id || p.name === name), rate_limit: limit, remote_address: (profiles.find(p => p.id === id) || {}).remote_address || TAG }], pools: await rosPrintSafe(conn, '/ip pool') }) });
    if (id) {
      const p = profiles.find(x => x.id === id && x.name === name); if (!p) throw conflict('This package changed on the router. Reload the page.');
      if (/^default/.test(p.name)) throw badInput('This is the standard profile of the router. Make your own package instead.');
      await rosRun(conn, `${PROFILE} set ${id} rate-limit=${limit}`, 'Change the package'); await queues.sync(conn, { only: await only() });
      return { success: true, message: 'Package changed. Customers get the new speed when they connect again.' };
    }
    const n = V.name(name, 'Package name'); if (profiles.some(p => p.name === n)) throw conflict('There is a package with this name already');
    const base = profiles.find(p => p.name === TAG); if (!base) throw conflict('Set up the PPPoE server first');
    await rosRun(conn, `${PROFILE} add name=${q(n)} local-address=${base.local_address} remote-address=${base.remote_address} dns-server=${base.dns_server || base.local_address} only-one=yes rate-limit=${limit} comment="${TAG}"`, 'Add the package');
    try { await queues.sync(conn, { only: await only() }); } catch (e) { await rosRun(conn, `${PROFILE} remove [find name=${q(n)}]`).catch(() => {}); throw e; }
    return { success: true, message: `Package "${n}" added` };
  }
  async function removePackage(conn, { id, name }) {
    const p = (await rosPrintWithIds(conn, PROFILE)).find(x => x.id === id && x.name === name); if (!p) throw conflict('This package changed on the router. Reload the page.');
    if (p.comment !== TAG || p.name === TAG) throw badInput('Only packages made here can be removed here');
    const n = (await rosPrint(conn, SECRET)).filter(s => s.profile === name).length; if (n) throw conflict(`${n} customers use this package. Give them another one first.`);
    await rosRun(conn, `${PROFILE} remove ${id}`, 'Remove the package'); await queues.sync(conn, { only: null });
    return { success: true, message: 'Package removed' };
  }

  // ---------- customers ----------
  async function customer(conn, { id, name }) {
    const s = (await rosPrintWithIds(conn, SECRET)).find(x => x.id === id && x.name === name && forPppoe(x)); if (!s) throw conflict('This customer changed on the router. Reload the page.');
    return s;
  }
  const known = async (conn, name) => { const n = String(name || ''); if (!(await rosPrint(conn, PROFILE)).some(p => p.name === n)) throw badInput('Choose one of the packages'); return q(n); };
  async function addCustomer(conn, { name, password, package: pack, note }) {
    const n = V.text(name, 'Name', 64); if (!String(name || '').trim()) throw badInput('Give the customer a name');
    if ((await rosPrint(conn, SECRET)).some(s => s.name === name)) throw conflict('There is a customer with this name already');
    await rosRun(conn, `${SECRET} add name=${n} password=${V.secret(password, 'Password', { min: 6, max: 64 })} service=pppoe profile=${await known(conn, pack)}${note ? ` comment=${V.text(note, 'Note', 200)}` : ''}`, 'Add the customer');
    return { success: true, message: 'Customer added' };
  }
  async function setCustomer(conn, { id, name, password, package: pack, note }) {
    const s = await customer(conn, { id, name }), set = [];
    if (password) set.push(`password=${V.secret(password, 'Password', { min: 6, max: 64 })}`);
    const moved = pack !== undefined && pack !== (s.profile || 'default'); if (moved) set.push(`profile=${await known(conn, pack)}`);
    if (note !== undefined && note !== (s.comment || '')) set.push(`comment=${V.text(note, 'Note', 200)}`);
    if (!set.length) throw badInput('Nothing was changed');
    await rosRun(conn, `${SECRET} set ${s.id} ${set.join(' ')}`, 'Change the customer');
    // The speed is set when the customer logs in. Their modem does that again by itself in some seconds.
    const again = moved ? await hangUp(conn, a => a.name === name && a.service !== 'l2tp' && a.service !== 'pptp') : 0;
    return { success: true, message: again ? 'Saved. The customer connects again now and gets the new speed.' : 'Customer changed' };
  }
  async function pause(conn, { id, name, disabled }) {
    const s = await customer(conn, { id, name }); await rosRun(conn, `${SECRET} ${disabled ? 'disable' : 'enable'} ${s.id}`, 'Switch the customer');
    if (disabled) await hangUp(conn, a => a.name === name);
    return { success: true, message: disabled ? 'Customer paused' : 'Customer on again' };
  }
  async function removeCustomer(conn, { id, name }) {
    const s = await customer(conn, { id, name }); await rosRun(conn, `${SECRET} remove ${s.id}`, 'Remove the customer'); await hangUp(conn, a => a.name === name);
    return { success: true, message: 'Customer removed' };
  }
  async function disconnect(conn, { name }) {
    if (!await hangUp(conn, a => a.name === name && a.service === 'pppoe')) throw conflict('This customer is not connected any more');
    return { success: true, message: 'Disconnected. The modem of the customer may connect again by itself.' };
  }

  // ---------- Undo ----------
  const old = async (conn, menu, b) => (typeof b.id === 'string' ? (await rosPrintWithIds(conn, menu)).find(r => r.id === b.id && r.name === b.name) : null) || null;
  const undo = {
    setup: async (conn, b) => { const p = (await rosPrintSafe(conn, PORTS)).find(x => x.interface === b.place && !yes(x.disabled)); return [...parts, ...(p ? [giveBack(p.interface, p.comment || '')] : [])]; },
    server: async (conn, b) => (/^\*[0-9A-F]+$/i.test(b.id || '') ? [`${SERVER} ${b.on ? 'disable' : 'enable'} ${b.id}`] : null),
    addPackage: async (conn, b) => { const p = await old(conn, PROFILE, b); return b.id ? p && [`${PROFILE} set [find name=${q(p.name)}] rate-limit=${p.rate_limit ? q(p.rate_limit) : '""'}`] : typeof b.name === 'string' ? [`${PROFILE} remove [find name=${q(b.name)}]`] : null; },
    addCustomer: async (conn, b) => (typeof b.name === 'string' && !(await rosPrint(conn, SECRET)).some(s => s.name === b.name) ? [`${SECRET} remove [find name=${q(b.name)}]`] : null),
    setCustomer: async (conn, b) => {
      const s = await old(conn, SECRET, b); if (!s) return null;
      const pass = b.password ? await rosGet(conn, SECRET, { name: s.name }, 'password') : ''; if (b.password && (!pass || /^\*+$/.test(pass))) return null;
      return [`${SECRET} set [find name=${q(s.name)}] profile=${q(s.profile || 'default')} comment=${q(s.comment || '')}${pass ? ` password=${q(pass)}` : ''}`];
    },
    pause: async (conn, b) => { const s = await old(conn, SECRET, b); return s && [`${SECRET} ${yes(s.disabled) ? 'disable' : 'enable'} [find name=${q(s.name)}]`]; },
  };
  return { view, setup, server, remove, savePackage, removePackage, addCustomer, setCustomer, pause, removeCustomer, disconnect, undo };
}

module.exports = { createPppoe, TAG };
