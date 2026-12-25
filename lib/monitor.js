/*
 * Watches the connected routers in the background: internet lines (failure, switch, recovery,
 * quality), restarts and load of the router, new devices, data use and limits, and one copy of
 * the settings a day. Reads only; the one thing it changes is pausing a device that passed a
 * limit you set with "pause".
 *
 * It uses the connection of a logged-in session. The password stays in memory and is never
 * stored, so watching ends when the last session ends, unless "Keep watching" is on: then
 * XploBox keeps one connection of its own until it is closed.
 */
'use strict';

const { pingCmd, pingTotals } = require('./ros-text.js');
const { readConnections, countSample } = require('./usage.js');

const DEFAULT_MS = Math.max(50, parseInt(process.env.XPLOBOX_MONITOR_MS, 10) || 20000);
const USAGE_MS = Math.min(10000, DEFAULT_MS);
const OUTBOX_MAX_AGE = 24 * 3600 * 1000;
const GB = 1024 ** 3;
const HOUR = 3600 * 1000;
const COPY_AFTER = 6 * DEFAULT_MS; // not in the first moments after a login, when every page loads

function createMonitor(deps) {
  const { store, rosPrint, rosPrintSafe, fetchWanStatus, fetchLanDevices, choicesInUse, officeVpns, limitDevice, routerSerial, systemStats, canCopySettings, copySettings, isLocalIp, identity, isOpen, reopen, notify, notifySettings, normMac, now = Date.now } = deps;
  const watchers = new Map();  // router id → W
  const bySession = new Map(); // session id → { w, conn }
  const pad = (n) => String(n).padStart(2, '0');
  const dayOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const timeOf = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const span = (ms) => { const m = Math.max(1, Math.round(ms / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
  const data = (w) => store.load(w.id);

  // ---------- Events: kept in the list, sent to Telegram or the webhook ----------
  function event(w, kind, tone, text) {
    const d = data(w), e = { id: ++d.seq, at: now(), kind, tone, text };
    d.events.push(e); store.changed(w.id);
    const cfg = notifySettings();
    if (cfg.type !== 'none' && kind !== 'settings' && (cfg.events || {})[kind] !== false) w.outbox.push({ at: e.at, text: `${d.name || 'MikroTik'}: ${text}` });
    if (w.outbox.length > 50) w.outbox.shift();
  }
  // When the internet is down, the message about it can't leave either: it is sent later, with its time.
  async function flush(w) {
    if (w.sending || !w.outbox.length || now() < (w.sendAfter || 0)) return;
    w.sending = true;
    try {
      while (w.outbox.length) {
        const m = w.outbox[0];
        if (now() - m.at > OUTBOX_MAX_AGE || notifySettings().type === 'none') { w.outbox.shift(); continue; }
        await notify(now() - m.at > 90000 ? `${m.text} (at ${dayOf(m.at) === dayOf(now()) ? '' : dayOf(m.at) + ' '}${timeOf(m.at)}, sent late)` : m.text);
        w.outbox.shift();
        w.sendError = ''; w.sendWait = 0;
      }
    } catch (e) { w.sendError = e.message; w.sendWait = Math.min(300000, (w.sendWait || 10000) * 2); w.sendAfter = now() + w.sendWait; }
    w.sending = false;
  }

  // Two equal answers in a row before something counts as changed: one lost ping is not a failure.
  function steady(box, value, times = 2) {
    if (value === box.value) { box.next = undefined; return false; }
    box.count = box.next === value ? box.count + 1 : 1; box.next = value;
    if (box.count < times) return false;
    box.before = box.value; box.value = value; box.next = undefined;
    return true;
  }

  // ---------- The router itself ----------
  const HIGH = [['cpuHigh', 'cpu', 'The processor of the router is very busy', 'The processor of the router is calm again', 90], ['memHigh', 'memory', 'The memory of the router is almost full', 'The memory of the router is fine again', 95]];
  async function systemTick(w, conn) {
    const s = await systemStats(conn), d = data(w), t = now();
    // It started after we last saw it running: a power cut, a crash or somebody restarted it.
    const started = s.uptimeSec > 0 ? t - s.uptimeSec * 1000 : 0;
    if (d.seenAt && started > d.seenAt) event(w, 'restart', 'warn', `The router restarted at ${dayOf(started) === dayOf(t) ? '' : dayOf(started) + ' '}${timeOf(started)}`);
    d.seenAt = t; store.changed(w.id);
    const limits = notifySettings().thresholds || {};
    for (const [kind, key, bad, good, usual] of HIGH) {
      const box = (w.high[kind] ||= { value: false }), limit = limits[key] || usual, value = s[key];
      // Three checks in a row, and clearly below the limit before it counts as normal again.
      if (steady(box, box.value ? value > limit - 10 : value >= limit, 3)) event(w, kind, box.value ? 'warn' : 'good', `${box.value ? bad : good} (${value}%)`);
    }
  }
  // One copy of the settings a day on this computer, so that "what changed?" has an answer.
  async function copyTick(w, conn) {
    const d = data(w), day = dayOf(now());
    if (d.settings.history === false || d.copyDay === day || w.copying || now() < w.copyAt || !canCopySettings(conn)) return;
    w.copying = true;
    try {
      const r = await copySettings(conn, w.id); if (w.stopped) return;
      d.copyDay = day; store.changed(w.id);
      if (r.diff && !r.same) event(w, 'settings', 'info', `The settings of the router changed since the last copy: ${r.diff.added.length} added, ${r.diff.removed.length} removed`);
    } catch { w.copyAt = now() + HOUR; } finally { w.copying = false; }
  }

  // ---------- Internet lines ----------
  async function lineTick(w, conn) {
    const [lines, probes] = await Promise.all([fetchWanStatus(conn), rosPrintSafe(conn, '/ip route', { match: { comment: '^xplobox-line:probe:' } })]);
    const d = data(w), t = now(), active = lines.filter(l => l.routeActive);
    const seen = {};
    await Promise.all(lines.map(async (l) => {
      const probe = probes.find(p => String(p.comment).split(/\s/)[0] === `xplobox-line:probe:${l.name}`);
      const onlyWay = active.length === 1 && active[0] === l;
      const target = probe ? String(probe.dst_address).replace('/32', '') : onlyWay ? '1.1.1.1' : /^\d+(\.\d+){3}$/.test(l.gateway) ? l.gateway : '';
      const checks = probe || onlyWay ? 'internet' : target ? 'provider' : 'cable';
      let r = null;
      if (l.status === 'up' && target) { try { r = pingTotals(await conn.execute(pingCmd(target, 3))); } catch { return; } } // our own connection had a problem, not the line
      const box = w.lines.get(l.name) || { value: null, answered: false };
      if (r && r.received) box.answered = true;
      // Some providers never answer pings. That is "unknown", not "down".
      const ok = l.status !== 'up' ? false : !r || (!r.received && !box.answered) ? null : r.received > 0;
      Object.assign(box, { checks, target, rtt: r ? r.avg : null, loss: r && box.answered ? r.loss : null, status: l.status, name: l.name, label: l.comment || l.name, isDefault: !!l.routeActive, lastAt: t });
      w.lines.set(l.name, box); seen[l.name] = true;
      if (ok !== null || l.status === 'up') quality(d, l.name, t, ok, r && box.answered ? r : null);
      if (ok === null) return;
      if (box.value === null) { box.value = ok; box.since = t; return; }
      if (!steady(box, ok)) return;
      const lasted = box.since ? t - box.since : 0; box.since = t;
      if (!ok) event(w, 'wanDown', 'bad', `Internet line ${box.label} stopped working${l.status === 'up' ? '' : ' (not connected)'}`);
      else event(w, 'wanDown', 'good', `Internet line ${box.label} works again${lasted ? ` after ${span(lasted)}` : ''}`);
    }));
    for (const name of [...w.lines.keys()]) if (!seen[name] && !lines.some(l => l.name === name)) w.lines.delete(name);
    store.changed(w.id);
    if (active.length === 1) {
      if (w.route.value === undefined) w.route.value = active[0].name;
      else if (steady(w.route, active[0].name)) {
        const label = (n) => (lines.find(l => l.name === n) || {}).comment || n;
        event(w, 'wanDown', 'warn', `Internet moved from ${label(w.route.before)} to ${label(w.route.value)}`);
      }
    }
    // Devices and VPNs with their own line (Internet per PC)
    for (const c of probes.length ? await choicesInUse(conn) : []) {
      if (c.using === null) continue;
      const box = w.choices.get(c.tag);
      if (!box) { w.choices.set(c.tag, { value: c.using }); continue; }
      if (!steady(box, c.using)) continue;
      const who = c.name || (c.mac && w.names && w.names.get(c.mac)) || c.address || 'A device', line = (lines.find(l => l.name === c.using) || {}).comment || c.using;
      if (c.using === 'none') event(w, 'wanDown', 'bad', `${who} has no internet: none of its chosen lines works`);
      else event(w, 'wanDown', c.using === c.primary ? 'good' : 'warn', c.using === c.primary ? `${who} is back on ${line}` : `${who} now uses its backup line ${line}`);
    }
  }
  // ---------- Office VPNs with a backup tunnel (the router switches them itself) ----------
  async function vpnTick(w, conn) {
    const list = await officeVpns(conn), line = (n) => (w.lines.get(n) || {}).label || n;
    for (const v of list) {
      const box = w.vpns.get(v.id);
      if (!box) { w.vpns.set(v.id, { value: v.ok, peer: { value: v.peer }, since: now() }); continue; }
      if (box.peer.value !== v.peer) { // one answer is enough: this is a setting, not a ping
        box.peer.value = v.peer;
        event(w, 'vpn', v.first ? 'good' : 'warn', `VPN "${v.name}" now uses ${v.peer}${v.line ? ` (${line(v.line)})` : ''}`);
      }
      if (!steady(box, v.ok)) continue;
      const lasted = now() - box.since; box.since = now();
      if (v.ok) event(w, 'vpn', 'good', `VPN "${v.name}" works again after ${span(lasted)}, through ${v.peer}`);
      else event(w, 'vpn', 'bad', `VPN "${v.name}": the other office does not answer`);
    }
    for (const id of [...w.vpns.keys()]) if (!list.some(v => v.id === id)) w.vpns.delete(id);
  }

  // Per hour: [checks, good checks, pings sent, pings answered, sum of avg ms, answers with ms, worst ms]
  function quality(d, name, t, ok, r) {
    const h = String(Math.floor(t / HOUR)), q = (d.quality[name] ||= {}), b = (q[h] ||= [0, 0, 0, 0, 0, 0, 0]);
    if (ok !== null) { b[0]++; if (ok) b[1]++; }
    if (r) { b[2] += r.sent; b[3] += r.received; if (r.avg !== null) { b[4] = Math.round((b[4] + r.avg) * 10) / 10; b[5]++; b[6] = Math.max(b[6], Math.round((r.max ?? r.avg) * 10) / 10); } }
  }

  // ---------- Devices ----------
  async function deviceTick(w, conn) {
    const list = await fetchLanDevices(conn, new Set(w.lines.keys())), d = data(w), t = now(), first = d.known === null;
    if (first) d.known = {};
    w.ipToMac = new Map(); w.names = new Map();
    const fresh = [];
    for (const x of list) {
      const mac = normMac(x.mac); if (!mac) continue;
      w.ipToMac.set(x.ip, mac); w.names.set(mac, x.name || '');
      const k = Object.hasOwn(d.known, mac) ? d.known[mac] : null;
      if (!k) { d.known[mac] = { first: first ? 0 : t, last: t, name: x.name || '', ip: x.ip }; if (!first) fresh.push({ mac, ...x }); }
      else { k.last = t; k.ip = x.ip; if (x.name) k.name = x.name; }
    }
    store.changed(w.id);
    for (const x of fresh.slice(0, 5)) event(w, 'newDevice', 'info', `New device on your network: ${x.name || 'unnamed'} (${x.ip}, ${x.mac})`);
    if (fresh.length > 5) event(w, 'newDevice', 'info', `${fresh.length - 5} more new devices joined`);
  }

  // ---------- Data use ----------
  const blank = () => Object.create(null);
  async function usageTick(w, conn) {
    const d = data(w); if (!d.settings.usage || !w.ipToMac) return;
    const began = now(), rows = await readConnections(conn, rosPrint);
    const prev = w.usage && began - w.usageAt < 5 * 60000 ? w.usage : null;
    const { next, add } = countSample(rows, prev, { macOf: ip => w.ipToMac.get(ip), isLocal: isLocalIp });
    // Two slow answers in a row mean a long list; a single one only a router that was busy.
    const took = now() - began; w.usageTook = Math.min(took, w.usageLast ?? 0); w.usageLast = took;
    w.usage = next; w.usageAt = began;
    const day = dayOf(began), month = day.slice(0, 7);
    for (const [bucket, key] of [[d.days, day], [d.months, month]]) {
      const b = Object.assign(blank(), bucket[key]);
      for (const [mac, [up, down]] of add) { const s = b[mac] || [0, 0]; b[mac] = [s[0] + up, s[1] + down]; }
      bucket[key] = b;
    }
    if (add.size) store.changed(w.id);
    await limits(w, conn, month);
  }
  // A login that may only read can't pause a device. That is not "the router can't be reached":
  // it is shown on the page and tried again.
  async function limits(w, conn, month) {
    let problem = '';
    for (const [mac, l] of Object.entries(data(w).limits)) {
      try { await limit(w, conn, month, mac, l); }
      catch (e) { if (!conn.isConnected) throw e; problem = `The internet of ${w.names.get(mac) || mac} could not be switched (data limit): ${e.message}`; }
    }
    w.limitError = problem;
  }
  async function limit(w, conn, month, mac, l) {
    const d = data(w);
    const used = ((d.months[month] || {})[mac] || [0, 0]).reduce((a, b) => a + b, 0), who = w.names.get(mac) || mac;
    if (l.paused && (l.month !== month || used < l.gb * GB || l.action !== 'pause' || l.allowed === month)) {
      await limitDevice(conn, mac, '', false); l.paused = false; store.changed(w.id);
      event(w, 'dataLimit', 'good', `${who} has internet again (data limit)`);
    }
    if (used < l.gb * GB) return;
    let problem = null;
    if (l.action === 'pause' && l.allowed !== month && !l.paused) {
      const ip = [...w.ipToMac].find(([, m]) => m === mac);
      try { await limitDevice(conn, mac, ip ? ip[0] : '', true); l.paused = true; l.month = month; store.changed(w.id); } catch (e) { problem = e; }
    }
    if (l.told !== month) {
      l.told = month; store.changed(w.id);
      event(w, 'dataLimit', 'warn', `${who} used its ${l.gb} GB for this month${l.paused ? '. Its internet is paused until next month' : ''}`);
    }
    if (problem) throw problem;
  }

  // ---------- The loop ----------
  const closeOwn = (w) => { const o = w.own; w.own = null; if (!o) return; try { o.close(); } catch { /* already closed */ } if (o.config) o.config.password = null; };
  function pick(w) {
    for (const s of w.sessions.values()) return s;
    return w.own;
  }
  // The router refuses the login (password changed, user removed): asking again and again would
  // look like an attack and could get this computer blocked.
  function refused(w, conn) {
    if (conn === w.own) closeOwn(w);
    for (const [id, c] of w.sessions) if (c === conn) w.sessions.delete(id);
    event(w, 'wanDown', 'bad', 'XploBox stopped watching: the router no longer accepts this login. Log in again.');
    if (!w.sessions.size && !w.own) stop(w);
  }
  async function tick(w, usageOnly) {
    if (w.busy || w.stopped) return;
    w.busy = true;
    let conn = null;
    try {
      conn = pick(w); if (!conn) return;
      if (!conn.isConnected) await conn.connect();
      if (!usageOnly) {
        await systemTick(w, conn);
        await lineTick(w, conn);
        await vpnTick(w, conn);
        await deviceTick(w, conn);
      }
      await usageTick(w, conn);
      if (!usageOnly) copyTick(w, conn); // may take a while on a small router: the checks go on
      if (w.failed >= 3) event(w, 'wanDown', 'good', 'XploBox can reach the router again');
      w.failed = 0; w.lastOk = now();
    } catch (e) {
      if (!w.stopped) {
        if (conn && !conn.isConnected && /authentication|invalid user|cannot log in|password/i.test(String(e.message))) { refused(w, conn); return; }
        w.failed++; w.lastError = String(e.message || e).slice(0, 200);
        if (w.failed === 3) event(w, 'wanDown', 'bad', 'XploBox cannot reach the router');
      }
    } finally {
      w.busy = false;
      try { store.save(w.id); w.saveError = ''; } catch (e) { w.saveError = `Could not save: ${e.code || e.message}`; }
      if (!usageOnly) flush(w);
    }
  }
  function begin(w) {
    const loop = async () => {
      if (w.stopped) return;
      const t = now(), full = t - w.fullAt >= DEFAULT_MS - 5;
      if (full) w.fullAt = t;
      if (full || data(w).settings.usage) await tick(w, !full);
      // A router with a very long list needs more time per sample: ask it less often.
      if (!w.stopped) { w.timer = setTimeout(loop, Math.max(USAGE_MS, Math.min(60000, (w.usageTook || 0) * 8))); w.timer.unref?.(); }
    };
    w.timer = setTimeout(loop, 10); w.timer.unref?.();
  }
  function stop(w) {
    w.stopped = true; clearTimeout(w.timer); watchers.delete(w.id);
    closeOwn(w);
    try { store.save(w.id, { force: true }); } catch { /* nothing to do about it any more */ }
  }

  async function attach(sessionId, conn, username) {
    const id = store.idFor(await routerSerial(conn)), name = await identity(conn);
    if (!isOpen(sessionId)) return null; // logged out meanwhile
    let w = watchers.get(id);
    if (!w) { w = { id, sessions: new Map(), own: null, lines: new Map(), choices: new Map(), vpns: new Map(), route: {}, high: {}, outbox: [], failed: 0, fullAt: 0, copyAt: now() + COPY_AFTER }; watchers.set(id, w); begin(w); }
    w.sessions.set(sessionId, conn); bySession.set(sessionId, { w, conn, username });
    const d = data(w);
    if (name && d.name !== name) { d.name = name; store.changed(id); }
    return w;
  }
  // Called before the session's connection is closed and its password forgotten.
  function detach(sessionId) {
    const s = bySession.get(sessionId); if (!s) return;
    bySession.delete(sessionId); s.w.sessions.delete(sessionId);
    // Only the login that asked for it is kept, never somebody else's.
    const set = data(s.w).settings;
    if (set.keepWatching && set.keepUser === s.username && !s.w.own && ![...bySession.values()].some(x => x.w === s.w && x.username === s.username)) {
      try { s.w.own = reopen(s.conn); } catch { s.w.own = null; }
    }
    if (!s.w.sessions.size && !s.w.own) stop(s.w);
  }
  const of = (sessionId) => { const s = bySession.get(sessionId); return s ? s.w : null; };
  function setSettings(w, next, username) {
    const d = data(w); Object.assign(d.settings, next);
    if (next.keepWatching !== undefined) d.settings.keepUser = next.keepWatching ? username : ''; store.changed(w.id); store.save(w.id, { force: true });
    if (next.keepWatching === false) closeOwn(w);
    if (next.usage === false) w.usage = null;
  }
  // ---------- What the pages show ----------
  function view(w) {
    const d = data(w), cfg = notifySettings();
    return {
      name: d.name, settings: { usage: d.settings.usage, keepWatching: d.settings.keepWatching, keepUser: d.settings.keepUser || '', history: d.settings.history }, everySeconds: Math.round(DEFAULT_MS / 1000),
      lines: [...w.lines.values()].map(b => ({ name: b.name, label: b.label, status: b.status, ok: b.value, since: b.since || null, checks: b.checks, target: b.target, rtt: b.rtt, loss: b.loss, answers: b.answered, isDefault: b.isDefault })),
      events: d.events.slice(-100).reverse(), lastOk: w.lastOk || null, notifications: cfg.type, waiting: w.outbox.length,
      problem: [w.saveError, w.failed >= 3 && `The router does not answer: ${w.lastError}`, w.limitError, w.sendError && `Message not sent yet: ${w.sendError}`].filter(Boolean).join('. '),
    };
  }
  function qualityOf(w, hours) {
    const d = data(w), last = Math.floor(now() / HOUR), from = last - hours + 1, lines = {};
    for (const [name, q] of Object.entries(d.quality)) {
      const points = [];
      for (const [h, b] of Object.entries(q)) if (Number(h) >= from) points.push({ at: Number(h) * HOUR, checks: b[0], good: b[1], loss: b[2] ? Math.round((1 - b[3] / b[2]) * 1000) / 10 : null, avg: b[5] ? Math.round((b[4] / b[5]) * 10) / 10 : null, max: b[5] ? b[6] : null });
      if (points.length) lines[name] = points.sort((a, b) => a.at - b.at);
    }
    return { from: from * HOUR, to: (last + 1) * HOUR, lines, labels: Object.fromEntries([...w.lines.values()].map(b => [b.name, b.label])), speeds: d.speeds.filter(s => s.at >= from * HOUR) };
  }
  function usageOf(w, period) {
    const d = data(w), today = dayOf(now()), month = today.slice(0, 7), key = period || month;
    const bucket = (key.length === 7 ? d.months : d.days)[key] || {}, thisMonth = d.months[month] || {};
    const macs = new Set([...Object.keys(bucket), ...Object.keys(d.limits)]), total = [0, 0];
    const devices = [...macs].map(mac => {
      const [up, down] = bucket[mac] || [0, 0], k = (d.known || {})[mac] || {}, l = d.limits[mac];
      total[0] += up; total[1] += down;
      return { mac, name: (w.names && w.names.get(mac)) || k.name || '', ip: k.ip || '', up, down, limit: l ? { gb: l.gb, action: l.action, paused: !!l.paused, used: (thisMonth[mac] || [0, 0]).reduce((a, b) => a + b, 0) } : null };
    }).sort((a, b) => b.up + b.down - a.up - a.down);
    const sum = (o) => Object.values(o).reduce((a, [u, v]) => [a[0] + u, a[1] + v], [0, 0]);
    return {
      counting: d.settings.usage, period: key, today, month, up: total[0], down: total[1], devices,
      days: Object.entries(d.days).sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, o]) => { const [up, down] = sum(o); return { day, up, down }; }), months: Object.keys(d.months).sort().reverse(),
    };
  }
  // Waits until the check that is running now is done, so that it can't undo what a handler does next.
  async function idle(w) { for (let i = 0; w.busy && i < 400; i++) await new Promise(r => setTimeout(r, 50)); }
  // Does somebody want a router watched although no page is open?
  const keeps = () => [...watchers.values()].some(w => { const set = data(w).settings; return !!set.keepWatching && (!!w.own || [...bySession.values()].some(s => s.w === w && s.username === set.keepUser)); });
  const stopAll = () => { for (const w of [...watchers.values()]) stop(w); store.saveAll(); };

  return { attach, detach, of, data, idle, view, qualityOf, usageOf, event, setSettings, keeps, stopAll, tick, dayOf, watchers, save: (w) => { store.changed(w.id); store.save(w.id, { force: true }); }, GB };
}

module.exports = { createMonitor };
