/*
 * Hotspot: a login page for visitors, with packages and vouchers.
 *
 * XploBox puts it on the guest network only. That network is separate from the devices at home and
 * from the login of the router, so a login page there can never lock out the person who sets it up.
 * Hotspots made in WinBox are shown and their users can be managed, but they are not rebuilt.
 *
 *   package   /ip hotspot user profile   speed, number of devices
 *   user      /ip hotspot user           name, password, package, time, data
 *   voucher   a user whose name and password are the same code
 */
'use strict';

const crypto = require('crypto');
const MENU = '/ip hotspot', PROFILE = `${MENU} profile`, PACK = `${MENU} user profile`, USER = `${MENU} user`, ACTIVE = `${MENU} active`;
const TAG = 'xplobox-hotspot', VOUCHER = 'xplobox-voucher', BRIDGE = 'guest';
const yes = (v) => v === true || v === 'true' || v === 'yes';
const pair = (v) => { const [up = '', down = ''] = String(v || '').split(' ')[0].split('/'); return { up, down: down || up }; };
const LETTERS = '23456789abcdefghjkmnpqrstuvwxyz'; // nothing that looks like something else on paper
const newCode = (n = 8) => Array.from({ length: n }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');

// "1w2d3h4m5s" or "01:30:00" → seconds
function seconds(v) {
  const s = String(v || ''); if (!s) return 0;
  const m = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(s); if (m) return [604800, 86400, 3600, 60, 1].reduce((a, k, i) => a + k * (Number(m[i + 1]) || 0), 0);
  const t = /^(?:(\d+)w)?(?:(\d+)d)?(\d+):(\d+):(\d+)$/.exec(s); return t ? (Number(t[1]) || 0) * 604800 + (Number(t[2]) || 0) * 86400 + Number(t[3]) * 3600 + Number(t[4]) * 60 + Number(t[5]) : 0;
}

function createHotspot({ rosPrint, rosPrintSafe, rosPrintWithIds, rosRun, rosGet, rosEscape, parseCidr, V, badInput, conflict, toCount, queues }) {
  const q = (v) => `"${rosEscape(v)}"`, packsOf = async (conn) => (await rosPrintWithIds(conn, PACK)).filter(p => p.name);
  const usedUp = (u) => { const t = seconds(u.limit_uptime), b = toCount(u.limit_bytes_total); return (t > 0 && seconds(u.uptime) >= t) || (b > 0 && toCount(u.bytes_in) + toCount(u.bytes_out) >= b); };
  const isVoucher = (u) => String(u.comment || '').startsWith(VOUCHER);

  // Networks with a hotspot, for the exceptions from FastTrack (lib/queues.js).
  async function nets(conn) {
    const spots = (await rosPrintSafe(conn, MENU)).filter(h => !yes(h.disabled)); if (!spots.length) return [];
    return (await rosPrintSafe(conn, '/ip address')).filter(a => !yes(a.disabled) && spots.some(h => h.interface === a.interface)).map(a => parseCidr(a.address)).filter(Boolean).map(c => c.netCidr);
  }

  async function view(conn) {
    const [spots, packs, users, active, addrs, bridges] = await Promise.all([rosPrintWithIds(conn, MENU).catch(() => null), packsOf(conn).catch(() => []), rosPrintWithIds(conn, USER).catch(() => []), rosPrintWithIds(conn, ACTIVE).catch(() => []), rosPrint(conn, '/ip address'), rosPrintSafe(conn, '/interface bridge')]);
    const at = addrs.find(a => a.interface === BRIDGE);
    return {
      possible: !!spots, guest: bridges.some(b => b.name === BRIDGE) && !!at, login: at ? `http://${String(at.address).split('/')[0]}/login` : '',
      spots: (spots || []).map(h => ({ id: h.id || '', name: h.name || '', interface: h.interface || '', on: !yes(h.disabled), own: h.name === TAG })),
      packages: packs.map(p => ({ id: p.id || '', name: p.name, ...pair(p.rate_limit), devices: /^\d+$/.test(p.shared_users || '') ? Number(p.shared_users) : /unlimited/.test(p.shared_users || '') ? 0 : 1, users: users.filter(u => (u.profile || 'default') === p.name).length, standard: p.name === 'default' })),
      users: users.filter(u => u.name && u.name !== 'default-trial').map(u => {
        const on = active.filter(a => a.user === u.name);
        return { id: u.id || '', name: u.name, package: u.profile || 'default', note: isVoucher(u) ? '' : u.comment || '', voucher: isVoucher(u), batch: isVoucher(u) ? u.comment.slice(VOUCHER.length).trim() : '', disabled: yes(u.disabled), time: seconds(u.limit_uptime), used: seconds(u.uptime), data: toCount(u.limit_bytes_total), usedData: toCount(u.bytes_in) + toCount(u.bytes_out), over: usedUp(u),
          online: on.map(a => ({ id: a.id || '', address: a.address || '', mac: a.mac_address || '', uptime: a.uptime || '' })) };
      }),
    };
  }

  // ---------- on and off ----------
  const parts = [`${MENU} remove [find name="${TAG}"]`, `${PROFILE} remove [find name="${TAG}"]`];
  async function setup(conn) {
    const v = await view(conn); if (!v.possible) throw badInput('This router has no hotspot. It can be missing in its software.');
    if (v.spots.some(s => s.own)) throw conflict('The login page is set up already');
    if (!v.guest) throw conflict('Switch on the guest network first. The login page runs there, apart from your own devices.');
    if (v.spots.some(s => s.interface === BRIDGE)) throw conflict('The guest network has a hotspot already');
    const pool = (await rosPrintSafe(conn, '/ip dhcp-server')).find(d => d.interface === BRIDGE), addr = String((await rosPrint(conn, '/ip address')).find(a => a.interface === BRIDGE).address).split('/')[0];
    try {
      await rosRun(conn, `${PROFILE} add name=${TAG} hotspot-address=${addr} login-by=cookie,http-chap,http-pap http-cookie-lifetime=1d`, 'Login page');
      await rosRun(conn, `${MENU} add name=${TAG} interface=${BRIDGE} profile=${TAG}${pool && pool.address_pool ? ` address-pool=${q(pool.address_pool)}` : ''} disabled=no`, 'Hotspot');
      await queues.sync(conn, { only: { nets: new Set(await nets(conn)), ifaces: new Set() } });
    } catch (e) {
      let gone = true; try { for (const c of parts) await rosRun(conn, c); } catch { gone = false; }
      throw Object.assign(new Error(`${e.message} ${gone ? 'Nothing was left behind.' : `Some parts are still there, with the name "${TAG}".`}`), { status: 500 });
    }
    return { success: true, message: 'The login page is on. Visitors need a voucher or a login now.', login: v.login };
  }
  async function off(conn) { for (const c of parts) await rosRun(conn, c, 'Remove the login page'); await queues.sync(conn, { only: null }); return { success: true, message: 'The login page is off. Visitors need no login any more.' }; }

  // ---------- packages ----------
  const speed = (v, label) => { const s = V.rate(v, label); if (s.includes('/') || !parseInt(s, 10)) throw badInput(`${label} must look like 10M`); return s; };
  async function savePackage(conn, { id, name, down, up, devices }) {
    const set = `rate-limit=${speed(up, 'Upload')}/${speed(down, 'Download')} shared-users=${V.int(devices, 'Devices', 1, 100)}`, all = await packsOf(conn);
    if (id) {
      if (!all.some(p => p.id === id && p.name === name)) throw conflict('This package changed on the router. Reload the page.');
      await rosRun(conn, `${PACK} set ${id} ${set}`, 'Change the package');
      return { success: true, message: 'Package changed. It counts from the next login.' };
    }
    const n = V.name(name, 'Package name'); if (all.some(p => p.name === n)) throw conflict('There is a package with this name already');
    await rosRun(conn, `${PACK} add name=${q(n)} ${set}`, 'Add the package'); return { success: true, message: `Package "${n}" added` };
  }
  async function removePackage(conn, { id, name }) {
    const p = (await packsOf(conn)).find(x => x.id === id && x.name === name); if (!p) throw conflict('This package changed on the router. Reload the page.');
    if (name === 'default') throw badInput('The router needs its standard package');
    const n = (await rosPrint(conn, USER)).filter(u => u.profile === name).length; if (n) throw conflict(`${n} logins use this package. Remove them first.`);
    await rosRun(conn, `${PACK} remove ${id}`, 'Remove the package'); return { success: true, message: 'Package removed' };
  }

  // ---------- users ----------
  const known = async (conn, name) => { const n = String(name || 'default'); if (!(await packsOf(conn)).some(p => p.name === n)) throw badInput('Choose one of the packages'); return q(n); };
  const limits = ({ hours, gb }) => `${hours ? ` limit-uptime=${V.int(Math.round(Number(hours) * 60), 'Time', 1, 525600)}m` : ''}${gb ? ` limit-bytes-total=${V.int(Math.round(Number(gb) * 1e9), 'Data', 1e6, 1e13)}` : ''}`;
  async function user(conn, { id, name }) { const u = (await rosPrintWithIds(conn, USER)).find(x => x.id === id && x.name === name); if (!u) throw conflict('This login changed on the router. Reload the page.'); return u; }
  async function hangUp(conn, name) {
    const rows = (await rosPrintWithIds(conn, ACTIVE).catch(() => [])).filter(a => a.user === name);
    for (const r of rows) if (r.id) await rosRun(conn, `${ACTIVE} remove ${r.id}`, 'Disconnect').catch(e => { if (!/no such item/i.test(e.message)) throw e; });
    // The browser of the visitor would log in again by itself.
    for (const c of (await rosPrintWithIds(conn, `${MENU} cookie`).catch(() => [])).filter(x => x.user === name && x.id)) await rosRun(conn, `${MENU} cookie remove ${c.id}`, 'Forget the browser');
    return rows.length;
  }
  async function setUser(conn, { id, name, password, package: pack, note, disabled }) {
    const u = await user(conn, { id, name }), set = [];
    if (password) set.push(`password=${V.secret(password, 'Password', { min: 1, max: 64 })}`);
    if (pack !== undefined && pack !== (u.profile || 'default')) set.push(`profile=${await known(conn, pack)}`);
    if (note !== undefined && !isVoucher(u) && note !== (u.comment || '')) set.push(`comment=${V.text(note, 'Note', 200)}`);
    if (disabled !== undefined && V.bool(disabled) !== yes(u.disabled)) set.push(`disabled=${V.bool(disabled) ? 'yes' : 'no'}`);
    if (!set.length) throw badInput('Nothing was changed');
    await rosRun(conn, `${USER} set ${u.id} ${set.join(' ')}`, 'Change the login'); if (V.bool(disabled)) await hangUp(conn, name);
    return { success: true, message: disabled === undefined ? 'Login changed' : V.bool(disabled) ? 'Login paused' : 'Login on again' };
  }
  async function disconnect(conn, { name }) { if (!await hangUp(conn, String(name || ''))) throw conflict('This visitor is not connected any more'); return { success: true, message: 'Disconnected' }; }

  // ---------- vouchers ----------
  async function vouchers(conn, { count, package: pack, hours, gb }) {
    const n = Number(V.int(count, 'Number of vouchers', 1, 100)), profile = await known(conn, pack), limit = limits({ hours, gb }), have = new Set((await rosPrint(conn, USER)).map(u => u.name)), codes = [];
    if (!limit) throw badInput('Give the vouchers a time or an amount of data');
    while (codes.length < n) { const c = newCode(); if (!have.has(c)) { have.add(c); codes.push(c); } }
    const batch = `${new Date().toISOString().slice(0, 16).replace('T', ' ')} ${newCode(3)}`, made = [];
    try { for (const c of codes) { await rosRun(conn, `${USER} add name=${c} password=${c} profile=${profile}${limit} comment="${VOUCHER} ${batch}"`, 'Voucher'); made.push(c); } } catch (e) {
      if (!made.length) throw e;
      return { success: true, partly: true, message: `Only ${made.length} of ${n} vouchers were made: ${e.message}`, codes: made, batch };
    }
    return { success: true, message: n === 1 ? '1 voucher made' : `${n} vouchers made`, codes: made, batch };
  }
  // Used-up vouchers, or all of one batch.
  async function clean(conn, { batch }) {
    const rows = (await rosPrintWithIds(conn, USER)).filter(u => isVoucher(u) && (batch ? u.comment === `${VOUCHER} ${batch}` : usedUp(u))); if (!rows.length) throw conflict('There are no used-up vouchers');
    for (const r of rows) { if (!r.id) throw conflict('The list changed on the router. Try again.'); await rosRun(conn, `${USER} remove ${r.id}`, 'Remove the voucher'); }
    return { success: true, message: `${rows.length} vouchers removed` };
  }

  // ---------- Undo ----------
  const undo = {
    setup: async () => parts,
    package: async (conn, b) => { if (!b.id) return typeof b.name === 'string' ? [`${PACK} remove [find name=${q(b.name)}]`] : null; const p = (await packsOf(conn)).find(x => x.id === b.id && x.name === b.name); return p && [`${PACK} set [find name=${q(p.name)}] rate-limit=${p.rate_limit ? q(p.rate_limit) : '""'} shared-users=${p.shared_users || '1'}`]; },
    user: async (conn, b) => {
      const u = (await rosPrintWithIds(conn, USER)).find(x => x.id === b.id && x.name === b.name); if (!u) return null;
      const pass = b.password ? await rosGet(conn, USER, { name: u.name }, 'password') : ''; if (b.password && (!pass || /^\*+$/.test(pass))) return null;
      return [`${USER} set ${u.id} profile=${q(u.profile || 'default')} comment=${q(u.comment || '')} disabled=${yes(u.disabled) ? 'yes' : 'no'}${pass ? ` password=${q(pass)}` : ''}`];
    },
  };
  return { view, setup, off, nets, savePackage, removePackage, setUser, disconnect, vouchers, clean, undo };
}

module.exports = { createHotspot, seconds, newCode, TAG };
