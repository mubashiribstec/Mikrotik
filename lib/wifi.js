/*
 * The Wi-Fi of the router: its name and password, in one place for all its radios.
 *
 * RouterOS has two drivers with different menus: "wifi" (newer models, RouterOS 7.13+) and
 * "wireless" (older ones). A name or password can stand at the radio itself or in a profile that
 * several radios use, also radios of other access points (CAPsMAN). So for every network this looks
 * for the places where its name and its password really are, and changes exactly those.
 *
 *   network  { name, places: [{ menu, item, prop }], keys: [{ menu, item, … }], radios: [...] }
 */
'use strict';

const NEW = '/interface wifi', OLD = '/interface wireless', CONF = `${NEW} configuration`, SEC = `${NEW} security`, PROFILES = `${OLD} security-profiles`;
const list = (v) => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
const yes = (v) => v === true || v === 'true' || v === 'yes';
const unique = (rows, key) => [...new Map(rows.map(r => [key(r), r])).values()];
const idOf = (x) => `${x.menu}|${x.item}|${x.prop || ''}`;

// What a password place says about the protection: 'open', 'password' or 'company' (every person has an own login).
const typeOf = (auth) => (auth.some(a => /eap/.test(a)) ? 'company' : auth.some(a => /psk/.test(a)) ? 'password' : 'open');

// ---------- where is it kept? (pure: rows in, networks out) ----------
function newNetworks({ radios, configs, securities, seen }) {
  const conf = (n) => configs.find(c => c.name === n), sec = (n) => securities.find(s => s.name === n), out = new Map();
  const at = (ssid) => { if (!out.has(ssid)) out.set(ssid, { name: ssid, places: [], keys: [], radios: [], managed: false }); return out.get(ssid); };
  // The password that counts: at the radio, in its security profile, in the configuration, in that one's security profile.
  const keyOf = (row, menu) => {
    const auth = list(row['security.authentication_types']);
    if (auth.length || row['security.passphrase']) return { menu, item: row.name, prefix: 'security.', auth };
    const s = sec(row.security); return s ? { menu: SEC, item: s.name, prefix: '', auth: list(s.authentication_types) } : null;
  };
  const withConfig = (r, c) => keyOf(r, NEW) || (c && keyOf(c, CONF)) || (c ? { menu: CONF, item: c.name, prefix: 'security.', auth: [] } : { menu: NEW, item: r.name, prefix: 'security.', auth: [] });
  for (const r of radios) {
    const c = conf(r.configuration), own = r['configuration.ssid'], ssid = own || (c && c.ssid) || ''; if (!ssid) continue;
    if (r.dynamic && own && !c) continue; // made by a manager elsewhere: it can't be changed here
    const n = at(ssid), band = r['channel.band'] || (c && c['channel.band']) || '', frequency = r['channel.frequency'] || (c && c['channel.frequency']) || '';
    n.places.push(own && !r.dynamic ? { menu: NEW, item: r.name, prop: 'configuration.ssid' } : { menu: CONF, item: c ? c.name : '', prop: 'ssid' });
    n.keys.push(r.dynamic && c ? keyOf(c, CONF) || { menu: CONF, item: c.name, prefix: 'security.', auth: [] } : withConfig(r, c));
    n.radios.push({ name: r.name, band, channel: frequency, on: !yes(r.disabled), works: yes(r.running), devices: seen.filter(s => s.interface === r.name).length, mac: r.mac_address || r.radio_mac || '' });
    if (r.dynamic) n.managed = true;
  }
  // Profiles for access points that are not connected now.
  for (const c of configs) if (c.ssid && !radios.some(r => r.configuration === c.name)) { const n = at(c.ssid); n.places.push({ menu: CONF, item: c.name, prop: 'ssid' }); n.keys.push(keyOf(c, CONF) || { menu: CONF, item: c.name, prefix: 'security.', auth: [] }); n.managed = true; }
  return [...out.values()];
}
function oldNetworks({ radios, profiles, seen }) {
  const out = new Map();
  for (const r of radios) {
    if (!r.ssid || /station/.test(r.mode || '')) continue; // a station uses somebody else's Wi-Fi
    if (!out.has(r.ssid)) out.set(r.ssid, { name: r.ssid, places: [], keys: [], radios: [], managed: false });
    const n = out.get(r.ssid), p = profiles.find(x => x.name === (r.security_profile || 'default'));
    n.places.push({ menu: OLD, item: r.name, prop: 'ssid' });
    if (p) n.keys.push({ menu: PROFILES, item: p.name, prefix: 'old', auth: /^(none|)$/.test(p.mode || '') ? [] : /^static/.test(p.mode) ? ['wep-psk'] : list(p.authentication_types) });
    n.radios.push({ name: r.name, band: r.band || '', channel: r.frequency || '', on: !yes(r.disabled), works: yes(r.running), devices: seen.filter(s => s.interface === r.name).length, mac: r.mac_address || '' });
  }
  return [...out.values()];
}
const tidy = (networks) => networks.map(n => ({ ...n, places: unique(n.places.filter(p => p.item), idOf), keys: unique(n.keys, idOf) }));

// Runs on the router by itself: it goes on when the connection (over this Wi-Fi) is gone.
const script = (cmds) => `:delay 1s; ${cmds.join('; ')}`;
const inBackground = (cmds, rosEscape) => `:execute script="${rosEscape(script(cmds))}"`;

function createWifi({ rosPrintSafe, rosPrint, rosRun, rosGet, rosEscape, rosError, apiRun, badInput, conflict }) {
  const q = (v) => `"${rosEscape(v)}"`;

  async function read(conn) {
    const [radios, configs, securities] = await Promise.all([NEW, CONF, SEC].map(m => rosPrintSafe(conn, m)));
    if (radios.length || configs.some(c => c.ssid)) return { driver: 'wifi', networks: tidy(newNetworks({ radios, configs, securities, seen: await rosPrintSafe(conn, `${NEW} registration-table`) })), radios };
    const old = await rosPrintSafe(conn, OLD); if (!old.length) return { driver: '', networks: [], radios: [] };
    const [profiles, seen] = await Promise.all([rosPrintSafe(conn, PROFILES), rosPrintSafe(conn, `${OLD} registration-table`)]);
    return { driver: 'wireless', networks: tidy(oldNetworks({ radios: old, profiles, seen })), radios: old };
  }
  const protection = (n) => { const t = n.keys.map(k => typeOf(k.auth)); return t.includes('company') ? 'company' : t.every(x => x === 'password') && t.length ? 'password' : t.includes('password') ? 'mixed' : 'open'; };
  // Other names that use the same password, so they change with it.
  const shares = (n, all) => all.filter(o => o !== n && o.keys.some(k => n.keys.some(x => idOf(x) === idOf(k)))).map(o => o.name);

  async function view(conn) {
    const { driver, networks, radios } = await read(conn);
    const [seen, leases] = networks.length ? await Promise.all([rosPrintSafe(conn, `${driver === 'wifi' ? NEW : OLD} registration-table`), rosPrintSafe(conn, '/ip dhcp-server lease')]) : [[], []];
    const nameOf = (mac) => { const l = leases.find(x => String(x.mac_address || '').toUpperCase() === mac); return (l && (l.comment || l.host_name)) || ''; };
    const clients = (n) => seen.filter(s => n.radios.some(r => r.name === s.interface)).map(s => {
      const mac = String(s.mac_address || '').toUpperCase(), dbm = parseInt(s.signal ?? s.signal_strength, 10);
      return { mac, name: nameOf(mac), signal: Number.isFinite(dbm) ? dbm : null, band: n.radios.find(r => r.name === s.interface).band };
    });
    return {
      driver, radios: radios.length,
      networks: networks.map(n => ({ name: n.name, protection: protection(n), managed: n.managed, radios: n.radios, devices: n.radios.reduce((a, r) => a + r.devices, 0), clients: clients(n), shares: shares(n, networks) })),
    };
  }
  async function find(conn, name) {
    const all = (await read(conn)).networks, n = all.find(x => x.name === name);
    if (!n) throw conflict('This Wi-Fi is not on the router any more. Reload the page.');
    return n;
  }

  // ---------- reading the password ----------
  const PROPS = (k) => (k.prefix === 'old' ? [k.auth.includes('wpa2-psk') || !k.auth.length ? 'wpa2-pre-shared-key' : 'wpa-pre-shared-key'] : [`${k.prefix}passphrase`]);
  async function passwordOf(conn, k) {
    const v = await rosGet(conn, k.menu, { name: k.item }, PROPS(k)[0]);
    return !v || /^\*+$/.test(v) ? null : v; // null: this login may not see passwords
  }
  async function password(conn, name) {
    const n = await find(conn, name), p = protection(n);
    if (p === 'company') throw badInput('Everybody has an own login on this Wi-Fi, so there is no common password.');
    if (p === 'open') return { name, open: true, password: '', qr: qrText(name, '') };
    const all = await Promise.all(n.keys.filter(k => typeOf(k.auth) === 'password').map(k => passwordOf(conn, k)));
    if (all.some(x => x === null)) throw Object.assign(new Error('Your login may not see passwords. It needs the right "sensitive" on the router.'), { status: 403 });
    return { name, open: false, password: all[0], different: new Set(all).size > 1, qr: qrText(name, all[0]) };
  }
  const safe = (s) => s.replace(/([\\;,:"])/g, '\\$1');
  const qrText = (name, pass) => `WIFI:T:${pass ? 'WPA' : 'nopass'};S:${safe(name)};${pass ? `P:${safe(pass)};` : ''};`;

  // ---------- changing ----------
  function wanted({ name, password: pass }, old) {
    const next = typeof name === 'string' && name.trim() && name.trim() !== old ? name.trim() : null, key = typeof pass === 'string' && pass ? pass : null;
    if (!next && !key) throw badInput('Type a new name or a new password');
    if (next && (Buffer.byteLength(next) > 32 || /[\x00-\x1f\x7f]/.test(next))) throw badInput('The name of a Wi-Fi can have at most 32 characters');
    if (key && !/^[\x20-\x7e]{8,63}$/.test(key)) throw badInput('The password needs 8 to 63 letters, digits or signs (no letters such as é or ش)');
    return { next, key };
  }
  function keyValues(k, pass) {
    if (k.prefix !== 'old') return [`${k.prefix}passphrase=${q(pass)}`, ...(typeOf(k.auth) === 'open' ? [`${k.prefix}authentication-types=wpa2-psk,wpa3-psk`] : [])];
    const auth = k.auth.length && !k.auth.includes('wep-psk') ? k.auth : ['wpa2-psk'];
    return [...(auth === k.auth ? [] : ['mode=dynamic-keys', `authentication-types=${auth.join(',')}`]), ...(auth.includes('wpa-psk') ? [`wpa-pre-shared-key=${q(pass)}`] : []), ...(auth.includes('wpa2-psk') ? [`wpa2-pre-shared-key=${q(pass)}`] : [])];
  }
  // One command per item, so that a radio restarts only once.
  function commands(n, { next, key }, first = []) {
    const per = new Map(), put = (menu, item, values) => { const id = `${menu}|${item}`; per.set(id, [menu, item, [...((per.get(id) || [])[2] || []), ...values]]); };
    if (key) for (const k of n.keys) put(k.menu, k.item, keyValues(k, key));
    if (next) for (const p of n.places) put(p.menu, p.item, [`${p.prop}=${q(next)}`]);
    const all = [...per.values()], mine = (x) => first.includes(x[1]);
    return [...all.filter(x => !mine(x)), ...all.filter(mine)].map(([menu, item, values]) => `${menu} set [find name=${q(item)}] ${values.join(' ')}`);
  }
  // The commands that bring name and password back, or null when this login can't see the old password.
  async function back(conn, body) {
    const n = (await read(conn)).networks.find(x => x.name === body.network); if (!n) return null;
    let want; try { want = wanted(body, n.name); } catch { return null; }
    const out = want.next ? n.places.map(p => `${p.menu} set [find name=${q(p.item)}] ${p.prop}=${q(n.name)}`) : [];
    if (want.key) for (const k of n.keys) {
      if (typeOf(k.auth) === 'open') { out.push(k.prefix === 'old' ? `${k.menu} set [find name=${q(k.item)}] mode=none` : `${k.menu} set [find name=${q(k.item)}] ${k.prefix}authentication-types=${k.auth.join(',') || '""'}`); continue; }
      const old = await passwordOf(conn, k); if (!old) return null;
      out.push(`${k.menu} set [find name=${q(k.item)}] ${keyValues(k, old).join(' ')}`);
    }
    return out;
  }

  async function change(conn, body, { mine = false } = {}) {
    const n = await find(conn, String(body.network ?? '')), want = wanted(body, n.name), all = (await read(conn)).networks;
    if (protection(n) === 'company' && want.key) throw badInput('Everybody has an own login on this Wi-Fi, so there is no common password.');
    // One name for 2.4 and 5 GHz is fine, but then the password must be the same too.
    if (want.next && all.some(x => x.name === want.next)) {
      const [other, own] = await Promise.all([password(conn, want.next), want.key ? { password: want.key } : password(conn, n.name)]);
      if (other.password !== own.password) throw conflict('There is a Wi-Fi with this name already, and it has another password. Give both the same password first.');
    }
    const cmds = commands(n, want, mine ? n.radios.filter(r => r.devices).map(r => r.name) : []), message = want.next && want.key ? 'The Wi-Fi has a new name and password' : want.next ? 'The Wi-Fi has a new name' : 'The Wi-Fi has a new password';
    if (mine) {
      const out = await apiRun(conn, inBackground(cmds, rosEscape), ['/execute', `=script=${script(cmds)}`]);
      if (rosError(out)) throw new Error('The router did not accept the change');
      return { success: true, again: true, message };
    }
    const undo = await back(conn, body), done = [];
    for (const c of cmds) {
      try { await rosRun(conn, c, 'Change the Wi-Fi'); done.push(c); } catch (e) {
        if (!done.length || !e.fromRouter && e.name !== 'RouterError') throw e;
        let restored = !!undo; if (undo) for (const b of undo) await rosRun(conn, b).catch(() => { restored = false; });
        throw Object.assign(new Error(restored ? `${e.message} Nothing was changed.` : `${e.message} Only a part was changed. Look at the Wi-Fi before you try again.`), { status: 500 });
      }
    }
    if (!(await read(conn)).networks.some(x => x.name === (want.next || n.name))) throw new Error('The router did not take the new name');
    return { success: true, again: false, message };
  }

  // Is one of these MAC addresses on this Wi-Fi now?
  async function uses(conn, name, macs) {
    const { driver, networks } = await read(conn), n = networks.find(x => x.name === name); if (!n || !driver) return false;
    const on = new Set(n.radios.map(r => r.name)), rows = await rosPrint(conn, `${driver === 'wifi' ? NEW : OLD} registration-table`).catch(() => []);
    return rows.some(r => on.has(r.interface) && macs.includes(String(r.mac_address || '').toUpperCase()));
  }
  const has = async (conn) => (await read(conn)).networks.length > 0;

  return { view, password, change, back, uses, has };
}

module.exports = { createWifi, newNetworks, oldNetworks, typeOf, inBackground };
