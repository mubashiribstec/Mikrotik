/*
 * Safe undo: a change that breaks something is taken back, by the ROUTER if need be.
 *
 * Before a risky change XploBox puts a timer (scheduler "xplobox-undo") on the router. Then the
 * change is made and tested: can XploBox still log in, does the internet still work, is the page
 * still there? If so, the timer goes away and the change stays: nobody has to press anything.
 * If not, the timer runs and the old settings come back without anybody having to reach the router.
 *
 * Two kinds:
 *   script   changes with an exact opposite (opposites.js): an address, a route, a port on or off.
 *            Taken back at once, nothing restarts.
 *   backup   everything else. A full backup is saved on the router first and loaded again;
 *            the router restarts for that (about a minute). These wait until shortly before the end,
 *            because after that there is no way back.
 *
 * A second change while one is waiting joins it: undo then goes back to before the first one.
 * Changes with an exact opposite also get an "Undo" button (`recent`), with or without a timer.
 * Timer, script and restore are tested on MikroTik's virtual router (test/chr/).
 */
'use strict';

const NAME = 'xplobox-undo';
const MINUTES = 5;
// X-Safe-Undo: 1 (the usual time) or a number of minutes from Settings → General. 0: no timer wanted.
const CHOICES = [5, 10, 15];
const minutesOf = (v) => (v === true || v === '1' ? MINUTES : CHOICES.includes(Number(v)) ? Number(v) : 0);
const minutesWanted = (req) => minutesOf(req.headers['x-safe-undo']);
const KEEP_RESULT_MS = 3 * 60 * 1000;
const RECENT_MS = 60 * 60 * 1000;
// probeGapMs: many routers block an address that opens a few new logins within a minute.
const TIMING = { everyMs: 5000, bigEveryMs: 15000, keepAfterMs: 20000, bigKeepBeforeEndMs: 60000, probeGapMs: 65000, answerMs: 5000 };

function createSafeUndo(deps) {
  const { rosPrint, rosPrintSafe, rosRun, rosEscape, opposites, vpnWayBack, canConnect, internetWorks, cutsOff, stopsInternet, conflict, badInput } = deps;
  const t = { ...TIMING, ...deps.timing };
  const q = (v) => `"${rosEscape(v)}"`;
  const states = new Map(); // router → { kind, steps: [{ id, label, name, cmds }], file, endsAt, … }
  const results = new Map(); // router → { result, label, name, at } for a short while
  const recents = new Map(); // router → what can be undone with one click, newest first
  const queues = new WeakMap();
  const swept = new Set();
  let ids = 0;
  const one = (conn, fn) => { const p = (queues.get(conn) || Promise.resolve()).then(fn, fn); queues.set(conn, p.catch(() => {})); return p; };
  const keyOf = (conn) => { const c = conn.config || {}; return `${c.host}|${c.port || c.apiPort || 'mac'}`; };
  const title = (x) => (x.name ? `${x.label}: ${x.name}` : x.label);

  // Changes without an exact opposite: the way back is a full backup.
  const BIG = {
    '/api/vlans/remove': { label: () => 'VLAN removed', name: b => b.name },
    '/api/wan/apply-lb': { label: () => 'Load balancing switched on' },
    '/api/wan/remove-lb': { label: () => 'Load balancing switched off' },
    '/api/setup/apply': { label: () => 'Quick Setup' },
    '/api/vpn-backup/apply': { label: () => 'Office VPN backup switched on', back: (conn, b) => vpnWayBack(conn, b) },
    '/api/vpn-backup/remove': { label: () => 'Office VPN backup removed' },
    '/api/guest/apply': { label: () => 'Guest network switched on' },
    '/api/guest/disable': { label: () => 'Guest network switched off' },
    '/api/health-check/fix': { label: () => 'Health problem fixed', when: b => b.id === 'firewall' || b.id === 'services' },
    '/api/scripts/execute': { label: () => 'Script run', name: b => b.scriptName, onlyIfRisky: true },
  };
  // Small changes that can break the network. The others get a timer only when the check says so.
  const TIMED = new Set(['/api/interfaces/toggle', '/api/interfaces/rename', '/api/ip-addresses/add', '/api/ip-addresses/remove', '/api/routes/add', '/api/routes/remove', '/api/dns/update', '/api/masquerade/toggle', '/api/nat/remove']);
  const ruleFor = (path) => (Object.hasOwn(BIG, path) ? BIG[path] : Object.hasOwn(opposites, path) ? opposites[path] : null);

  // The timer never runs twice. After a small change it goes away as the last step, so "timer gone" means "done".
  const TIMER = `[find name="${NAME}"]`;
  const onEvent = (s) => (s.kind === 'backup'
    ? [`/system scheduler remove ${TIMER}`, `/system backup load name="${s.file}.backup" password=""`]
    : [`/system scheduler set ${TIMER} interval=0s`, ...s.steps.flatMap(x => x.cmds).map(c => `:do {${c}} on-error={:log warning "XploBox safe undo: one step failed"}`), `/system scheduler remove ${TIMER}`]).join('; ');

  async function putTimer(conn, s) {
    await rosRun(conn, `/system scheduler remove [find name="${NAME}"]`, 'Safe undo');
    s.endsAt = Date.now() + s.minutes * 60000;
    await rosRun(conn, `/system scheduler add name="${NAME}" interval=${s.minutes}m on-event=${q(onEvent(s))} comment=${q(`XploBox safe undo: ${s.steps.map(title).reverse().join(' + ').slice(0, 160)}`)}`, 'Safe undo');
  }
  async function removeFile(conn) {
    const files = (await rosPrintSafe(conn, '/file')).filter(f => /^(flash\/)?xplobox-undo\.backup$/.test(f.name || ''));
    for (const f of files) await conn.execute(`/file remove [find name=${q(f.name)}]`).catch(() => {});
  }
  async function saveBackup(conn) {
    const files = await rosPrintSafe(conn, '/file');
    const file = files.some(f => f.name === 'flash') ? `flash/${NAME}` : NAME; // elsewhere it would be gone after a power cut
    await rosRun(conn, `/system backup save name="${file}" dont-encrypt=yes`, 'Safe undo: save the current settings');
    for (let i = 0; i < 12; i++) { // the file can take a moment to appear
      if ((await rosPrint(conn, '/file')).some(f => f.name === `${file}.backup`)) return file;
      await new Promise(r => setTimeout(r, 250));
    }
    throw new Error('the router did not save its current settings');
  }

  // Puts the timer in place. Returns a function that takes this step back again.
  async function arm(conn, { step, minutes = MINUTES, manual = false, net = false, page = '', probe = false }) {
    const key = keyOf(conn); let cur = await current(conn);
    results.delete(key);
    // A bigger change needs its own way back. The small one before it is kept if it did no harm.
    if (cur && cur.kind === 'script' && !step.cmds && !cur.unknown && await settle(conn)) cur = null;
    if (cur && cur.kind === 'script' && !step.cmds) throw conflict(`First keep or undo the last change (${title(cur.steps[0])}). This next one is bigger and needs its own way back.`);
    if (cur && cur.unknown) throw conflict(`Another change is still waiting on this router (${title(cur.steps[0])}). Keep or undo it first.`);
    const next = cur ? { ...cur, steps: [cur.kind === 'script' ? step : { ...step, cmds: [] }, ...cur.steps], minutes: Math.max(minutes, cur.minutes) }
      : { kind: step.cmds ? 'script' : 'backup', steps: [{ ...step, cmds: step.cmds || [] }], minutes, manual, net: false, problem: null, seenAt: 0 };
    if (next.kind === 'backup' && !next.file) next.file = await saveBackup(conn);
    try { await putTimer(conn, next); }
    catch (e) {
      if (cur) await putTimer(conn, cur).catch(() => {}); else { states.delete(key); if (next.file) await removeFile(conn).catch(() => {}); }
      throw e;
    }
    // Did the internet work before the first change? Only then can a change have broken it.
    if (!cur) next.net = await net; else if (net === false) next.net = false;
    Object.assign(next, { conn, page: page || next.page, probe: probe || next.kind === 'backup' || !!next.probe, changedAt: Date.now() });
    states.set(key, next); watch(key);
    return async () => { // the change was refused: back to how it was before arming
      if (cur) { await putTimer(conn, cur); states.set(key, cur); watch(key); }
      else await clear(conn);
    };
  }
  async function clear(conn) {
    await rosRun(conn, `/system scheduler remove [find name="${NAME}"]`, 'Cancel the undo timer');
    const left = (await rosPrint(conn, '/system scheduler', { where: { name: NAME } })).length;
    if (left) throw new Error('The undo timer is still on the router. Try again.');
    const s = states.get(keyOf(conn)); if (s) clearTimeout(s.timer);
    states.delete(keyOf(conn));
    if (!s || s.kind === 'backup') await removeFile(conn);
  }

  // What is waiting on this router. The router's own timer decides: it may have run already, or
  // XploBox may have been restarted since.
  async function current(conn) {
    const key = keyOf(conn), s = states.get(key);
    const row = (await rosPrint(conn, '/system scheduler', { where: { name: NAME } }))[0];
    if (s) {
      if (row) { s.check = false; return s; }
      states.delete(key); forget(key, s);
      results.set(key, { result: 'undone', label: s.steps[0].label, name: s.steps[0].name, kind: s.kind, at: Date.now() });
      await removeFile(conn).catch(() => {});
      return null;
    }
    if (!row) {
      // XploBox was restarted while a change was waiting: the backup (it has no password) must not stay.
      if (!swept.has(key)) { await removeFile(conn).catch(() => {}); swept.add(key); }
      return null;
    }
    return { unknown: true, kind: /backup load/.test(row.on_event || '') ? 'backup' : 'script', manual: true, steps: [{ label: 'An earlier change', name: String(row.comment || '').replace(/^XploBox safe undo: /, ''), cmds: [] }], minutes: MINUTES, endsAt: 0 };
  }

  // ---------- does everything still work? ----------
  const inTime = (p, ms) => { let x; return Promise.race([p, new Promise((_, no) => { x = setTimeout(() => no(new Error('no answer')), ms); })]).finally(() => clearTimeout(x)); };
  const probes = new Map(); // router → { at, ok }: the last new login, or a test of one
  // Can XploBox still get in? The open connection tells for ports, addresses and routes. A firewall
  // lets an open connection live on, so after such a change a new one is tried as well.
  async function reaches(conn, s) {
    // (a list, not a menu with settings: `print terse` is refused there)
    try { await inTime(rosPrint(conn, '/system scheduler', { where: { name: NAME } }), t.answerMs); } catch { return false; }
    if (!s.probe) return true;
    const key = keyOf(conn), last = probes.get(key);
    if (last && last.at > s.changedAt && last.ok) return true;
    if (last && Date.now() - last.at < t.probeGapMs) return last.at > s.changedAt ? false : null; // too early for a new one
    const at = Date.now(), ok = await canConnect(conn).catch(() => false);
    probes.set(key, { at, ok });
    return ok;
  }
  // null when everything works, else what does not: 'router', 'internet', 'wait' (can't tell yet)
  // or 'page' (nobody was heard of since the change).
  async function broken(conn, s, { leaving = false } = {}) {
    const [login, net] = await Promise.all([reaches(conn, s), s.net ? inTime(internetWorks(conn), 3 * t.answerMs).catch(() => false) : true]);
    return login === false ? 'router' : !net ? 'internet' : login === null ? 'wait' : !leaving && s.page && s.seenAt <= s.changedAt ? 'page' : null;
  }
  // Keeps the change if it did no harm. Returns true when nothing is waiting any more.
  async function settle(conn) {
    const key = keyOf(conn), s = states.get(key); if (!s) return true;
    if (s.manual || await broken(conn, s, { leaving: true })) return false;
    if (states.get(key) === s) { await clear(conn); results.set(key, { result: 'kept', auto: true, label: s.steps[0].label, name: s.steps[0].name, kind: s.kind, at: Date.now() }); }
    return true;
  }
  function watch(key) {
    const s = states.get(key); if (!s) return;
    clearTimeout(s.timer);
    if (s.manual || Date.now() >= s.endsAt) return;
    s.timer = setTimeout(async () => {
      const changedAt = s.changedAt, why = await broken(s.conn, s).catch(() => 'router');
      if (states.get(key) !== s || s.changedAt !== changedAt) return; // there was another change meanwhile
      s.problem = why === 'router' || why === 'internet' ? why : null;
      const due = s.kind === 'backup' ? Math.max(s.changedAt, s.endsAt - t.bigKeepBeforeEndMs) : s.changedAt + t.keepAfterMs;
      if (!why && Date.now() >= due) {
        const done = await one(s.conn, async () => {
          if (states.get(key) !== s || s.changedAt !== changedAt) return true;
          await clear(s.conn); results.set(key, { result: 'kept', auto: true, label: s.steps[0].label, name: s.steps[0].name, kind: s.kind, at: Date.now() }); return true;
        }).catch(() => false);
        if (done) return;
      }
      watch(key);
    }, s.kind === 'backup' ? t.bigEveryMs : t.everyMs);
    s.timer.unref?.();
  }
  // Any request of the page after the change shows that the person can still reach XploBox.
  const seen = (conn, sessionId) => { const s = states.get(keyOf(conn)); if (s && s.page === sessionId) s.seenAt = Date.now(); };

  // ---------- one click undo ----------
  const forget = (key, s) => { const gone = new Set(s.steps.map(x => x.id)); recents.set(key, (recents.get(key) || []).filter(r => !gone.has(r.id))); };
  const recentOf = (conn) => { const key = keyOf(conn), list = (recents.get(key) || []).filter(r => Date.now() - r.at < RECENT_MS).slice(0, 20); recents.set(key, list); return list; };
  const findRecent = (conn, id) => {
    const list = recentOf(conn), i = list.findIndex(r => r.id === id);
    if (i < 0) throw conflict('This can no longer be undone here.');
    const later = list[i].about && list.slice(0, i).find(r => r.about === list[i].about);
    if (later) throw conflict(`First undo the later change of the same setting (${title(later)}).`);
    return list[i];
  };
  // Which changes would this undo? Without an id: everything in the timer. null: nothing there.
  const pathsOf = async (conn, id) => { const steps = id === undefined ? ((await current(conn)) || {}).steps : recentOf(conn).filter(r => r.id === id); return steps && steps.length ? steps.map(s => s.path || '') : null; };
  // "remove [find …]" says nothing when it finds nothing. Then nothing is undone, and the person must know.
  const missing = async (conn, cmd) => { const m = /^(\/[a-z0-9 /-]+?) remove (\[find .*\])$/s.exec(cmd); return !!m && String(await conn.execute(`:put [:len [${m[1]} ${m[2].slice(1)}]`)).trim() === '0'; };
  const undoRecent = (conn, id, sessionId) => one(conn, async () => {
    const key = keyOf(conn), r = findRecent(conn, id), failed = [];
    if (typeof r.back === 'function') await r.back(conn, sessionId);
    else if (r.back.length === 1 && await missing(conn, r.back[0])) throw conflict('Nothing was undone: it is not on the router any more.');
    else for (const c of r.back) { try { await rosRun(conn, c, 'Undo'); } catch (e) { failed.push(e); } }
    if (failed.length) { failed[0].message = `${failed.length < r.back.length ? 'Only a part was undone' : 'It could not be undone'}: ${failed[0].message}`; throw failed[0]; }
    recents.set(key, recentOf(conn).filter(x => x.id !== id));
    // Still in the timer? Then not a second time.
    const s = states.get(key);
    if (s && s.kind === 'script' && s.steps.some(x => x.id === id)) {
      const steps = s.steps.filter(x => x.id !== id);
      if (!steps.length) await clear(conn); else { const ends = s.endsAt; s.steps = steps; await putTimer(conn, s); s.endsAt = Math.max(ends, s.endsAt); }
    }
    return { success: true, message: 'Undone. The old setting is back.' };
  });

  const view = (s) => s && { label: s.steps[0].label, name: s.steps[0].name || '', more: s.steps.length - 1, restarts: s.kind === 'backup', manual: !!s.manual, problem: s.problem || null, halfway: !!s.halfway, endsAt: s.endsAt || null, secondsLeft: s.endsAt ? Math.max(0, Math.round((s.endsAt - Date.now()) / 1000)) : null };
  async function status(conn) {
    const key = keyOf(conn), mem = states.get(key);
    // While the clock runs there is no need to ask a router that may be out of reach.
    const s = mem && !mem.check && Date.now() < mem.endsAt ? mem : await current(conn);
    const r = results.get(key);
    if (r && Date.now() - r.at > KEEP_RESULT_MS) results.delete(key);
    return { pending: view(s), last: results.get(key) || null, minutes: MINUTES, recent: recentOf(conn).map(({ id, label, name, at }) => ({ id, label, name: name || '', at })) };
  }
  // After a new login the router is asked again: it may have restarted, or somebody pressed undo elsewhere.
  const recheck = (conn) => { const key = keyOf(conn), s = states.get(key); probes.set(key, { at: Date.now(), ok: true }); if (s) { s.check = true; s.conn = conn; watch(key); } };
  const keep = (conn) => one(conn, async () => {
    const s = await current(conn); if (!s) throw conflict('Nothing is waiting. The router may already have put the old settings back.');
    await clear(conn); results.set(keyOf(conn), { result: 'kept', label: s.steps[0].label, name: s.steps[0].name, kind: s.kind, at: Date.now() });
    return { success: true, message: 'The change is kept' };
  });
  const undoNow = (conn) => one(conn, async () => {
    const key = keyOf(conn), s = await current(conn); if (!s) throw conflict('Nothing is waiting. The router may already have put the old settings back.');
    // The router does it: that also works when the undo cuts this connection.
    await rosRun(conn, `/system scheduler set [find name="${NAME}"] interval=3s`, 'Undo now');
    clearTimeout(s.timer); states.delete(key); forget(key, s); results.set(key, { result: 'undone', label: s.steps[0].label, name: s.steps[0].name, kind: s.kind, at: Date.now() });
    if (s.kind === 'backup') return { success: true, restarts: true, message: 'The router puts its old settings back and restarts. Log in again in about 2 minutes.' };
    for (let i = 0; i < 24; i++) {
      await new Promise(r => setTimeout(r, 500));
      let rows = null; try { rows = await rosPrint(conn, '/system scheduler', { where: { name: NAME } }); } catch { /* the undo may cut us off for a moment */ }
      if (rows && !rows.length) return { success: true, restarts: false, message: 'The old settings are back' };
    }
    throw new Error('The router did not confirm the undo. Check the setting by hand.');
  });
  const start = (conn, minutes) => one(conn, async () => {
    if (![5, 10, 30].includes(Number(minutes))) throw badInput('Choose 5, 10 or 30 minutes');
    if (await current(conn)) throw conflict('Something is already waiting. Keep or undo it first.');
    await arm(conn, { step: { label: 'Everything since you pressed Start' }, minutes: Number(minutes), manual: true });
    return { success: true, ...(await status(conn)) };
  });

  // For changes that don't come from a button (AI plans, typed commands): the timer with a full backup.
  // Returns { changed(ok) }: call it when the change has been made. ok = false: it stopped halfway, so the user decides.
  const protect = (conn, label, { risks = [], page = '', minutes = MINUTES } = {}) => one(conn, async () => {
    // Both belong to the right "terminal" (lib/rights.js): who may do it may also keep it or take it back.
    await arm(conn, { step: { label, path: '/api/terminal/exec' }, minutes: minutes || MINUTES, net: stopsInternet(risks) ? false : internetWorks(conn).catch(() => false), page });
    const key = keyOf(conn);
    return { changed(ok = true) { const s = states.get(key); if (!s) return; s.changedAt = Date.now(); if (!ok) s.halfway = s.manual = true; watch(key); } };
  });

  // Express middleware. Only when the browser asks for it, so scripts are not surprised by a timer.
  function middleware({ connectionOf, pageOf }) {
    return async (req, res, next) => {
      const person = req.headers['x-check'] === '1', safe = minutesWanted(req), body = req.body || {};
      const rule = req.method === 'POST' && (person || safe) ? ruleFor(req.path) : null, risks = req.risks || [];
      if (!rule || (rule.when && !rule.when(body))) return next();
      const cuts = cutsOff(risks), big = Object.hasOwn(BIG, req.path), timer = cuts || (safe && !rule.onlyIfRisky && (big || TIMED.has(req.path)));
      if (!timer && (big || !person)) return next();
      let conn = null; try { conn = connectionOf(req); } catch { /* the route answers 401 */ }
      if (!conn) return next();
      const step = { id: `u${Date.now().toString(36)}${++ids}`, path: req.path, label: rule.label(body), name: rule.name ? String(rule.name(body) ?? '').slice(0, 80) : '', about: rule.about ? rule.about(body) : '' };
      let back = null, way = null;
      try {
        way = rule.back ? await rule.back(conn, body) : null;
        if (Array.isArray(way) && !way.length) way = null;
        // The item does not exist (any more): let the route say so.
        const gone = !big && !way && /\/(remove|toggle|rename)$/.test(req.path) && !cuts && !['/api/masquerade/toggle', '/api/routes/remove'].includes(req.path);
        if (timer && !gone) {
          const net = stopsInternet(risks) ? false : internetWorks(conn).catch(() => false);
          back = await one(conn, () => arm(conn, { step: { ...step, cmds: Array.isArray(way) ? way : (way && way.cmds) || null }, net, page: pageOf(req), probe: cuts, minutes: safe || MINUTES }));
        }
      } catch (e) {
        if (!timer) return next(); // only the Undo button is missing then
        return res.status(e.status || 500).json({ error: e.status ? e.message : `Nothing was changed, because safe undo could not be prepared: ${e.message}. You can switch safe undo off in Settings → General.` });
      }
      const key = keyOf(conn), json = res.json.bind(res);
      res.json = (data) => {
        const s = back && states.get(key), failed = res.statusCode >= 400;
        // A big change that broke off halfway keeps its way back; a refused one needs none.
        const halfway = failed && res.statusCode >= 500 && s && s.kind === 'backup';
        if (failed && !halfway) {
          if (!back) return json(data);
          one(conn, back).catch(() => {}).then(() => json(data));
          return res;
        }
        if (s) { if (halfway) s.halfway = s.manual = true; s.changedAt = Date.now(); watch(key); res.setHeader('X-Undo', '1'); }
        if (way && !failed && person && !big) {
          recents.set(key, [{ ...step, back: way.click || way, at: Date.now() }, ...recentOf(conn)]);
          res.setHeader('X-Undo-Id', step.id);
        }
        return json(data && typeof data === 'object' && !Array.isArray(data) ? { ...data, ...(s ? { undo: view(s) } : {}), ...(way && !failed && person && !big ? { canUndo: { id: step.id, label: step.label, name: step.name } } : {}) } : data);
      };
      next();
    };
  }

  // What a person can count on: 'router' (takes it back by itself), 'undo' (a button) or 'none'.
  const wayBack = (path, body, { safe, cuts }) => {
    const rule = ruleFor(path); if (!rule || (rule.when && !rule.when(body || {}))) return 'none';
    if (cuts || (safe && Object.hasOwn(BIG, path) && !rule.onlyIfRisky)) return 'router';
    return Object.hasOwn(BIG, path) ? 'none' : 'undo';
  };

  // Leaving (log out, XploBox stops): what works is kept now, the rest is left to the router.
  const leave = (conn) => one(conn, () => settle(conn)).catch(() => false);
  const leaveAll = () => Promise.all([...states.values()].filter(s => s.conn && !s.manual).map(s => leave(s.conn)));

  return { middleware, status, keep, undoNow, start, recheck, seen, protect, undoRecent, findRecent, pathsOf, leave, leaveAll, wayBack };
}

module.exports = { createSafeUndo, minutesWanted, minutesOf };
