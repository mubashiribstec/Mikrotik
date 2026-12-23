/*
 * Bedtime: no internet for one device between two times, on the days you choose.
 *
 * The router does the work, with its own clock: firewall rules with a time, so it also works
 * when XploBox is closed. Midnight needs two rules (Monday 21:00–24:00 and Tuesday 0:00–7:00).
 * FastTrack lets running connections skip the firewall, so at the start time a small scheduler
 * on the router also ends the device's open connections.
 */
'use strict';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TAG = 'xplobox-bed:';
const clock = (min) => (min === 0 ? '0s' : `${Math.floor(min / 60) ? `${Math.floor(min / 60)}h` : ''}${min % 60 ? `${min % 60}m` : ''}`);
const minutes = (s) => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

// → the `time=` values: [{ time: '21h-23h59m59s', days: ['mon'] }, …]
function timeRules(from, to, days) {
  const f = minutes(from), t = minutes(to), sorted = DAYS.filter(d => days.includes(d));
  if (f < t) return [{ time: `${clock(f)}-${clock(t)}`, days: sorted }];
  const next = DAYS.filter((d, i) => sorted.includes(DAYS[(i + 6) % 7]));
  return [{ time: `${clock(f)}-23h59m59s`, days: sorted }, ...(t > 0 ? [{ time: `0s-${clock(t)}`, days: next }] : [])];
}

// Is it bedtime at this moment, by the router's own clock ({ date: '2026-12-31', time: '21:05:00' })?
function isActive({ from, to, days }, { date, time }) {
  const now = minutes(String(time).slice(0, 5)), f = minutes(from), t = minutes(to), day = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (now === null || Number.isNaN(day)) return false;
  if (f < t) return now >= f && now < t && days.includes(DAYS[day]);
  return (now >= f && days.includes(DAYS[day])) || (now < t && days.includes(DAYS[(day + 6) % 7]));
}

function createBedtime({ rosPrint, rosPrintSafe, rosRun, rosEscape, normMac, placeBefore, hasIpv6, routerClock, badInput, endConnections }) {
  const nameOf = (mac) => `xplobox-bed-${mac.replace(/:/g, '')}`;
  const find = (mac) => `[find comment~"^${TAG}${mac}"]`;

  async function list(conn) {
    const [rules, time] = await Promise.all([rosPrint(conn, '/ip firewall filter', { match: { comment: `^${TAG}` } }), routerClock(conn)]);
    const out = new Map();
    for (const r of rules) {
      const m = /^xplobox-bed:([0-9A-F:]{17}) (\d\d:\d\d)-(\d\d:\d\d) ([a-z,]+)/.exec(r.comment || ''); if (!m) continue;
      const cur = out.get(m[1]) || { mac: m[1], from: m[2], to: m[3], days: m[4].split(','), activeNow: false };
      // RouterOS marks a rule outside its hours as inactive ("I"), but some moments late: its clock says more.
      if (!r.disabled) cur.activeNow = time.known ? isActive(cur, time) : cur.activeNow || !r.invalid;
      out.set(m[1], cur);
    }
    return { schedules: [...out.values()], clock: time };
  }

  async function removeOnly(conn, mac) {
    await rosRun(conn, `/ip firewall filter remove ${find(mac)}`, 'Remove the old bedtime');
    if ((await rosPrintSafe(conn, '/ipv6 firewall filter', { match: { comment: `^${TAG}${mac}` } })).length) await rosRun(conn, `/ipv6 firewall filter remove ${find(mac)}`, 'Remove the old bedtime (IPv6)');
    await rosRun(conn, `/system scheduler remove [find name="${nameOf(mac)}"]`, 'Remove the old bedtime timer');
  }

  async function set(conn, body) {
    const mac = normMac(body.mac); if (!mac) throw badInput('A valid MAC address is required');
    if (body.remove === true) { await removeOnly(conn, mac); return { success: true, message: 'Bedtime removed' }; }
    const from = String(body.from || ''), to = String(body.to || '');
    if (minutes(from) === null || minutes(to) === null) throw badInput('Give the times as HH:MM, for example 21:00');
    if (from === to) throw badInput('Start and end are the same. To stop internet all day, use Pause.');
    const days = Array.isArray(body.days) ? DAYS.filter(d => body.days.includes(d)) : [];
    if (!days.length) throw badInput('Choose at least one day');
    const comment = `${TAG}${mac} ${from}-${to} ${days.join(',')}`, parts = timeRules(from, to, days);
    await removeOnly(conn, mac);
    try {
      const v6 = await hasIpv6(conn);
      for (const menu of ['/ip firewall filter', ...(v6 ? ['/ipv6 firewall filter'] : [])]) {
        for (const p of parts) await rosRun(conn, `${menu} add chain=forward src-mac-address=${mac} action=drop time=${p.time},${p.days.join(',')} comment="${comment}"${await placeBefore(conn, menu)}`, 'Bedtime rule');
      }
      // Only when a bedtime rule of this device is active now (not marked "invalid"), so other days are left alone.
      const cut = `:if ([:len [/ip firewall filter find comment~"^${TAG}${mac}" invalid=no]] > 0) do={:foreach a in=[/ip arp find mac-address="${mac}"] do={:local ip [/ip arp get $a address]; /ip firewall connection remove [find src-address~("^" . $ip . "(:|\\$)")]}}`;
      await rosRun(conn, `/system scheduler add name="${nameOf(mac)}" start-time=${from}:05 interval=1d on-event="${rosEscape(cut)}" comment="XploBox bedtime: ends open connections"`, 'Bedtime timer');
    } catch (e) {
      try { await removeOnly(conn, mac); e.message += ' (nothing was left behind)'; } catch { e.message += ' (some parts could not be removed)'; }
      throw e;
    }
    // Set during its own hours: a video that is playing now has to stop too.
    const time = await routerClock(conn);
    if (time.known && isActive({ from, to, days }, time)) {
      for (const a of await rosPrintSafe(conn, '/ip arp')) if (normMac(a.mac_address) === mac) await endConnections(conn, a.address);
    }
    return { success: true, message: `No internet from ${from} to ${to}` };
  }
  return { list, set, removeOnly };
}

module.exports = { createBedtime, timeRules, isActive, DAYS };
