/*
 * Safe undo: the ROUTER takes a risky change back by itself unless you press "Keep".
 *
 * Before a risky change XploBox puts a timer (scheduler "xplobox-undo") on the router. If you
 * keep the change, XploBox removes the timer. If you don't, or if the change cut XploBox off,
 * the timer runs and the old settings come back without anybody having to reach the router.
 *
 * Two kinds:
 *   script   small changes with an exact opposite (an address, a route, a port on or off).
 *            Taken back at once, nothing restarts.
 *   backup   everything else. A full backup is saved on the router first and loaded again;
 *            the router restarts for that (about a minute).
 *
 * A second change while one is waiting joins it: undo then goes back to before the first one.
 * Timer, script and restore are tested on MikroTik's virtual router (test/chr/).
 */
'use strict';

const NAME = 'xplobox-undo';
const MINUTES = 5;
const KEEP_RESULT_MS = 3 * 60 * 1000;

function createSafeUndo(deps) {
  const { rosPrint, rosPrintSafe, rosPrintWithIds, rosRun, rosEscape, dnsSettings, vpnWayBack, conflict, badInput } = deps;
  const q = (v) => `"${rosEscape(v)}"`;
  const states = new Map(); // router → { kind, label, cmds, file, endsAt }
  const results = new Map(); // router → { result, label, at } for a short while
  const queues = new WeakMap();
  const swept = new Set();
  const one = (conn, fn) => { const p = (queues.get(conn) || Promise.resolve()).then(fn, fn); queues.set(conn, p.catch(() => {})); return p; };
  const keyOf = (conn) => { const c = conn.config || {}; return `${c.host}|${c.port || c.apiPort || 'mac'}`; };

  // A printed row → the command that adds it again.
  const SKIP = new Set(['id', 'numbers', '_flags', 'disabled', 'running', 'dynamic', 'invalid', 'active', 'slave', 'hw_offload', 'blocked', 'bytes', 'packets', 'network', 'actual_interface', 'immediate_gw', 'local_address', 'vrf_interface', 'gateway_status', 'vrf', 'connect', 'static', 'creation_time']);
  const addAgain = (menu, row, only) => `${menu} add ${Object.entries(row).filter(([k, v]) => (only ? only.includes(k) : !SKIP.has(k)) && v !== '' && typeof v === 'string').map(([k, v]) => `${k.replace(/_/g, '-')}=${q(v)}`).join(' ')}${row.disabled ? ' disabled=yes' : ''}`;
  const rowById = async (conn, menu, id) => (await rosPrintWithIds(conn, menu)).find(r => r.id === id) || null;

  // Which routes are risky, and the exact opposite when there is one. null → use a backup.
  const RULES = {
    '/api/interfaces/toggle': { label: b => `Switch port ${b.name} on or off`, script: async (conn, b) => {
      const row = (await rosPrint(conn, '/interface', { where: { name: b.name } }))[0];
      return row && [`/interface ${row.disabled ? 'disable' : 'enable'} [find name=${q(b.name)}]`];
    } },
    '/api/interfaces/rename': { label: b => `Rename port ${b.name}`, script: async (conn, b) => [`/interface set [find name=${q(b.newName)}] name=${q(b.name)}`] },
    '/api/ip-addresses/add': { label: b => `Add address ${b.address}`, script: async (conn, b) => [`/ip address remove [find address=${q(b.address)} interface=${q(b.interface)}]`] },
    '/api/ip-addresses/remove': { label: b => `Remove address ${b.address || ''}`, script: async (conn, b) => { const r = await rowById(conn, '/ip address', b.id); return r && [addAgain('/ip address', r, ['address', 'interface', 'comment'])]; } },
    '/api/routes/add': { label: b => `Add route ${b.destination}`, script: async (conn, b) => [`/ip route remove [find dst-address=${q(b.destination)} gateway=${q(b.gateway)} dynamic=no]`] },
    '/api/routes/remove': { label: b => `Remove route ${b.destination || ''}`, script: async (conn, b) => {
      const r = await rowById(conn, '/ip route', b.id);
      return r && r.gateway && [addAgain('/ip route', r, ['dst_address', 'gateway', 'distance', 'scope', 'target_scope', 'check_gateway', 'routing_table', 'routing_mark', 'pref_src', 'comment'])];
    } },
    '/api/dns/update': { label: () => 'Change the DNS servers', script: async (conn) => {
      const d = await dnsSettings(conn);
      return d && [`/ip dns set servers=${q(d.servers)} allow-remote-requests=${d.allowRemote ? 'yes' : 'no'}`];
    } },
    '/api/masquerade/toggle': { label: b => `Switch internet sharing (NAT) ${b.enabled ? 'on' : 'off'}`, script: async (conn) => {
      const rows = (await rosPrintWithIds(conn, '/ip firewall nat')).filter(r => r.action === 'masquerade' && !r.dynamic);
      return rows.every(r => r.id) ? rows.map(r => `/ip firewall nat set ${r.id} disabled=${r.disabled ? 'yes' : 'no'}`) : null;
    } },
    '/api/nat/remove': { label: () => 'Remove a NAT rule', script: async (conn, b) => {
      const rows = await rosPrintWithIds(conn, '/ip firewall nat'), i = rows.findIndex(r => r.id === b.id);
      if (i < 0) return null;
      const next = rows.slice(i + 1).find(r => !r.dynamic && r.id);
      return [addAgain('/ip firewall nat', rows[i]) + (next ? ` place-before=${next.id}` : '')];
    } },
    '/api/vlans/remove': { label: b => `Remove VLAN ${b.name || ''}` },
    '/api/wan/apply-lb': { label: () => 'Load balancing on' },
    '/api/wan/remove-lb': { label: () => 'Load balancing off' },
    '/api/setup/apply': { label: () => 'Quick Setup' },
    '/api/vpn-backup/apply': { label: () => 'Office VPN backup on', script: (conn, b) => vpnWayBack(conn, b) },
    '/api/vpn-backup/remove': { label: () => 'Office VPN backup off' },
    '/api/guest/apply': { label: () => 'Guest network on' },
    '/api/guest/disable': { label: () => 'Guest network off' },
    '/api/health-check/fix': { label: () => 'Fix a health problem', when: b => b.id === 'firewall' || b.id === 'services' },
  };

  // The timer never runs twice. After a small change it goes away as the last step, so "timer gone" means "done".
  const TIMER = `[find name="${NAME}"]`;
  const onEvent = (s) => (s.kind === 'backup'
    ? [`/system scheduler remove ${TIMER}`, `/system backup load name="${s.file}.backup" password=""`]
    : [`/system scheduler set ${TIMER} interval=0s`, ...s.cmds.map(c => `:do {${c}} on-error={:log warning "XploBox safe undo: one step failed"}`), `/system scheduler remove ${TIMER}`]).join('; ');

  async function putTimer(conn, s) {
    await rosRun(conn, `/system scheduler remove [find name="${NAME}"]`, 'Safe undo');
    s.endsAt = Date.now() + s.minutes * 60000;
    await rosRun(conn, `/system scheduler add name="${NAME}" interval=${s.minutes}m on-event=${q(onEvent(s))} comment=${q(`XploBox safe undo: ${s.label}`)}`, 'Safe undo');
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
  async function arm(conn, { label, cmds, minutes = MINUTES }) {
    const key = keyOf(conn), cur = await current(conn);
    results.delete(key);
    if (cur && cur.kind === 'script' && !cmds) throw conflict(`First keep or undo the last change (${cur.label}). This next one is bigger and needs its own way back.`);
    if (cur && cur.unknown) throw conflict(`Another change is still waiting on this router (${cur.label}). Keep or undo it first.`);
    const next = cur && cur.kind === 'backup' ? { ...cur, label: `${cur.label} + ${label}`.slice(0, 160), minutes: Math.max(minutes, cur.minutes) }
      : cur ? { ...cur, cmds: [...cmds, ...cur.cmds], label: `${cur.label} + ${label}`.slice(0, 160) }
        : { kind: cmds ? 'script' : 'backup', cmds: cmds || [], label: String(label).slice(0, 160), minutes };
    if (next.kind === 'backup' && !next.file) next.file = await saveBackup(conn);
    try { await putTimer(conn, next); }
    catch (e) {
      if (cur) await putTimer(conn, cur).catch(() => {}); else { states.delete(key); if (next.file) await removeFile(conn).catch(() => {}); }
      throw e;
    }
    states.set(key, next);
    return async () => { // the change was refused: back to how it was before arming
      if (cur) { await putTimer(conn, cur); states.set(key, cur); }
      else await clear(conn);
    };
  }
  async function clear(conn) {
    await rosRun(conn, `/system scheduler remove [find name="${NAME}"]`, 'Cancel the undo timer');
    const left = (await rosPrint(conn, '/system scheduler', { where: { name: NAME } })).length;
    if (left) throw new Error('The undo timer is still on the router. Try again.');
    states.delete(keyOf(conn));
    await removeFile(conn);
  }

  // What is waiting on this router. The router's own timer decides: it may have run already, or
  // XploBox may have been restarted since.
  async function current(conn) {
    const key = keyOf(conn), s = states.get(key);
    const row = (await rosPrint(conn, '/system scheduler', { where: { name: NAME } }))[0];
    if (s) {
      if (row) { s.check = false; return s; }
      states.delete(key);
      results.set(key, { result: 'undone', label: s.label, kind: s.kind, at: Date.now() });
      await removeFile(conn).catch(() => {});
      return null;
    }
    if (!row) {
      // XploBox was restarted while a change was waiting: the backup (it has no password) must not stay.
      if (!swept.has(key)) { await removeFile(conn).catch(() => {}); swept.add(key); }
      return null;
    }
    return { unknown: true, kind: /backup load/.test(row.on_event || '') ? 'backup' : 'script', label: String(row.comment || '').replace(/^XploBox safe undo: /, '') || 'an earlier change', cmds: [], minutes: MINUTES, endsAt: 0 };
  }

  const view = (s) => s && { label: s.label, restarts: s.kind === 'backup', endsAt: s.endsAt || null, secondsLeft: s.endsAt ? Math.max(0, Math.round((s.endsAt - Date.now()) / 1000)) : null };
  async function status(conn) {
    const key = keyOf(conn), mem = states.get(key);
    // While the clock runs there is no need to ask a router that may be out of reach.
    const s = mem && !mem.check && Date.now() < mem.endsAt ? mem : await current(conn);
    const r = results.get(key);
    if (r && Date.now() - r.at > KEEP_RESULT_MS) results.delete(key);
    return { pending: view(s), last: results.get(key) || null, minutes: MINUTES };
  }
  // After a new login the router is asked again: it may have restarted, or somebody pressed undo elsewhere.
  const recheck = (conn) => { const s = states.get(keyOf(conn)); if (s) s.check = true; };
  const keep = (conn) => one(conn, async () => {
    const s = await current(conn); if (!s) throw conflict('Nothing is waiting. The router may already have put the old settings back.');
    await clear(conn); results.set(keyOf(conn), { result: 'kept', label: s.label, kind: s.kind, at: Date.now() });
    return { success: true, message: 'The change is kept' };
  });
  const undoNow = (conn) => one(conn, async () => {
    const key = keyOf(conn), s = await current(conn); if (!s) throw conflict('Nothing is waiting. The router may already have put the old settings back.');
    // The router does it: that also works when the undo cuts this connection.
    await rosRun(conn, `/system scheduler set [find name="${NAME}"] interval=3s`, 'Undo now');
    states.delete(key); results.set(key, { result: 'undone', label: s.label, kind: s.kind, at: Date.now() });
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
    await arm(conn, { label: 'Everything since you pressed Start', minutes: Number(minutes) });
    return { success: true, ...(await status(conn)) };
  });

  // Express middleware. Only when the browser asks for it (Settings → Safety), so scripts and
  // the AI plans, which have their own undo, are not surprised by a timer.
  function middleware({ connectionOf }) {
    return async (req, res, next) => {
      const rule = req.method === 'POST' && req.headers['x-safe-undo'] === '1' && Object.hasOwn(RULES, req.path) && RULES[req.path];
      if (!rule || (rule.when && !rule.when(req.body || {}))) return next();
      let conn = null; try { conn = connectionOf(req); } catch { /* the route answers 401 */ }
      if (!conn) return next();
      const body = req.body || {};
      let back;
      try {
        back = await one(conn, async () => {
          const cmds = rule.script ? await rule.script(conn, body) : null;
          // The item does not exist (any more): let the route say so.
          if (rule.script && !cmds && !['/api/masquerade/toggle', '/api/routes/remove', '/api/dns/update'].includes(req.path)) return null;
          return arm(conn, { label: rule.label(body), cmds: cmds && cmds.length ? cmds : null });
        });
      } catch (e) {
        return res.status(e.status || 500).json({ error: e.status ? e.message : `Nothing was changed, because safe undo could not be prepared: ${e.message}. You can switch safe undo off in Settings → General.` });
      }
      if (!back) return next();
      const json = res.json.bind(res);
      res.json = (data) => {
        const failed = res.statusCode >= 400;
        // A big change that broke off halfway keeps its way back; a refused one needs none.
        const partly = failed && res.statusCode >= 500 && states.get(keyOf(conn))?.kind === 'backup';
        if (failed && !partly) {
          one(conn, back).catch(() => {}).then(() => json(data));
          return res;
        }
        const s = states.get(keyOf(conn));
        res.setHeader('X-Undo', '1');
        return json(data && typeof data === 'object' && !Array.isArray(data) ? { ...data, undo: view(s) } : data);
      };
      next();
    };
  }

  return { middleware, status, keep, undoNow, start, recheck };
}

module.exports = { createSafeUndo };
