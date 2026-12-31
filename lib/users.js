/*
 * The logins of the router and their groups: /user and /user group.
 *
 * Nothing here may lock somebody out: the login XploBox itself uses keeps its rights, stays on and
 * keeps the address XploBox comes from, and one switched-on login with full rights always stays.
 */
'use strict';

const { AREAS, areasIn, withAreas, withoutTag, policiesOn } = require('./rights.js');

const BUILT_IN = ['full', 'read', 'write']; // RouterOS needs them; it refuses to delete them

function createUsers(d) {
  const { app, setupGuard, rosPrint, rosPrintWithIds, rosPrintSafe, rosRun, rosEscape, V, badInput, conflict, covers } = d;
  const q = (v) => `"${rosEscape(v)}"`;
  const find = (name) => `[find name=${q(name)}]`;

  async function load(conn) {
    const [users, groups] = await Promise.all([rosPrint(conn, '/user'), rosPrint(conn, '/user group')]);
    const right = (group) => policiesOn((groups.find(g => g.name === group) || {}).policy);
    const manages = (group) => group === 'full' || (right(group).includes('policy') && right(group).includes('write'));
    return { users, groups, right, manages };
  }
  const addressesOf = (u) => String(u.address || '').split(',').map(a => a.trim()).filter(a => a && a !== '0.0.0.0/0');
  // Would this set of users still let somebody manage the router?
  const somebodyLeft = (users, manages) => users.some(u => !u.disabled && manages(u.group));
  // A login with the same way in that XploBox uses now.
  const wayIn = (conn, session) => (session.connectionType === 'mac' ? null : /^api/.test(session.connectionType || '') ? 'api' : 'ssh');
  const changed = (conn) => d.rightsChanged(conn);

  app.get('/api/users', setupGuard(async (req, res, conn) => {
    const [users, { manages }] = await Promise.all([rosPrintWithIds(conn, '/user'), load(conn).catch(() => ({ manages: (g) => g === 'full' }))]);
    res.json(users.map(u => ({
      id: u.id || '', name: u.name || '', group: u.group || 'read', address: addressesOf(u).join(', '), manages: manages(u.group),
      disabled: !!u.disabled, comment: withoutTag(u.comment), areas: manages(u.group) ? null : areasIn(u.comment), lastLogin: u.last_logged_in || '',
    })));
  }));

  const readAreas = (v) => {
    if (v === null) return null;
    if (!Array.isArray(v) || v.some(a => !AREAS.includes(a))) throw badInput('Unknown area');
    return AREAS.filter(a => v.includes(a));
  };
  const readAddresses = (v) => { const list = String(v ?? '').split(/[\s,]+/).filter(Boolean); if (list.length > 20) throw badInput('At most 20 addresses'); return list.map(a => V.cidr(a, 'Allowed address')); };

  app.post('/api/users/add', setupGuard(async (req, res, conn) => {
    const { name, password, group = 'read', comment, areas = null, address } = req.body;
    const n = V.name(name, 'Username'), g = V.name(group, 'Group'), only = readAreas(areas), from = readAddresses(address);
    if (only && (await load(conn)).manages(g)) throw badInput(`Logins in the group "${g}" may manage users, so XploBox can't limit them. Choose another group.`);
    if (/\[xplobox/i.test(String(comment || ''))) throw badInput('The note can\'t contain "[xplobox"');
    const note = withAreas(comment, only);
    let cmd = `/user add name="${n}" password=${V.secret(password, 'Password', { min: 8, max: 128 })} group="${g}"`;
    if (from.length) cmd += ` address=${from.join(',')}`;
    if (note) cmd += ` comment=${V.text(note, 'Comment')}`;
    await rosRun(conn, cmd, 'Add user');
    res.json({ success: true, message: `User "${n}" added` });
  }));

  // Group, on or off, allowed addresses, note, and what it may change with XploBox. Only what is sent changes.
  app.post('/api/users/set', setupGuard(async (req, res, conn, session) => {
    const b = req.body, n = V.name(b.name, 'Username'), { users, groups, right, manages } = await load(conn);
    const target = users.find(u => u.name === n); if (!target) throw conflict(`User "${n}" no longer exists. Reload the list.`);
    const me = n === session.username, next = { ...target }, set = [];
    if (b.group !== undefined && b.group !== target.group) {
      const g = V.name(b.group, 'Group'); if (!groups.some(x => x.name === g)) throw badInput(`There is no group "${g}"`);
      const need = wayIn(conn, session);
      if (me && (!manages(g) || (need && g !== 'full' && !right(g).includes(need)))) throw conflict('This is the login XploBox uses now. With this group it could no longer manage the router. Log in with another full login to change it.');
      next.group = g; set.push(`group=${q(g)}`);
    }
    if (b.disabled !== undefined) {
      if (typeof b.disabled !== 'boolean') throw badInput('disabled must be true or false');
      if (me && b.disabled) throw conflict(`"${n}" is the account XploBox is logged in with. Log in as another full user to switch it off.`);
      if (b.disabled !== !!target.disabled) { next.disabled = b.disabled; set.push(`disabled=${b.disabled ? 'yes' : 'no'}`); }
    }
    if (b.address !== undefined) {
      const from = readAddresses(b.address);
      if (me && from.length) {
        // The router knows best from where it sees XploBox: there can be another router or a container in between.
        const seen = (await rosPrintSafe(conn, '/user active')).filter(a => a.name === n && covers('0.0.0.0/0', a.address)).map(a => a.address), mine = [...new Set(seen.length ? seen : [conn.localAddress].filter(Boolean))];
        if (!mine.length) throw conflict('XploBox can\'t tell from which address it reaches the router, so it can\'t limit the login it uses.');
        const out = mine.filter(ip => !from.some(a => covers(a, ip)));
        if (out.length) throw conflict(`This is the login XploBox uses now, from ${out.join(' and ')}. Without this address you would lock yourself out. Add it to the list.`);
      }
      set.push(`address=${from.length ? from.join(',') : '""'}`);
    }
    if (b.areas !== undefined || b.comment !== undefined) {
      const only = b.areas === undefined ? areasIn(target.comment) : readAreas(b.areas), note = b.comment === undefined ? withoutTag(target.comment) : String(b.comment ?? '').trim();
      if (/\[xplobox/i.test(note)) throw badInput('The note can\'t contain "[xplobox"');
      if (only && b.areas !== undefined && manages(next.group)) throw badInput(`Logins in the group "${next.group}" may manage users, so XploBox can't limit them. Choose another group.`);
      set.push(`comment=${V.text(withAreas(note, only), 'Comment')}`);
    }
    if (!set.length) return res.json({ success: true, message: 'Nothing to change' });
    if (somebodyLeft(users, manages) && !somebodyLeft(users.map(u => (u === target ? next : u)), manages)) throw conflict(`"${n}" is the last enabled user with full rights. This would lock everyone out.`);
    await rosRun(conn, `/user set ${find(n)} ${set.join(' ')}`, 'Change user');
    changed(conn);
    return res.json({ success: true, message: `User "${n}" changed` });
  }));

  app.post('/api/users/remove', setupGuard(async (req, res, conn, session) => {
    const n = V.name(req.body.name, 'Username');
    if (session && n === session.username) throw conflict(`"${n}" is the account XploBox is logged in with. Log in as another full user to remove it.`);
    const { users, manages } = await load(conn), target = users.find(u => u.name === n);
    if (!target) throw conflict(`User "${n}" no longer exists. Reload the list.`);
    if (somebodyLeft(users, manages) && !somebodyLeft(users.filter(u => u !== target), manages)) throw conflict(`"${n}" is the last enabled user with full rights. Removing it would lock everyone out.`);
    await rosRun(conn, `/user remove ${find(n)}`, 'Remove user');
    changed(conn);
    res.json({ success: true, message: `User "${n}" removed` });
  }));

  app.post('/api/users/set-password', setupGuard(async (req, res, conn) => {
    const { name, password } = req.body;
    const n = V.name(name, 'Username');
    const pw = V.secret(password, 'Password', { min: 8, max: 128 });
    const count = await conn.execute(`:put [:len [/user find name="${n}"]]`);
    if (!(parseInt(count, 10) > 0)) throw badInput(`No user named "${n}"`);
    await rosRun(conn, `/user set [find name="${n}"] password=${pw}`, 'Set password');
    d.passwordChanged(conn, n, String(password), req.headers['x-session-id']); // so that XploBox can reconnect
    res.json({ success: true, message: `Password updated for ${n}` });
  }));

  // ---------- groups ----------
  app.get('/api/users/groups', setupGuard(async (req, res, conn) => {
    const { users, groups, manages } = await load(conn);
    // The router knows which rights this version has: it prints the ones that are off with "!".
    const all = [...new Set(groups.flatMap(g => String(g.policy || '').split(',').map(x => x.trim().replace(/^!/, '')).filter(Boolean)))];
    res.json({ all, groups: groups.map(g => ({ name: g.name, builtIn: BUILT_IN.includes(g.name), rights: policiesOn(g.policy), manages: manages(g.name), users: users.filter(u => u.group === g.name).map(u => u.name), comment: g.comment || '' })) });
  }));

  app.post('/api/users/groups/save', setupGuard(async (req, res, conn, session) => {
    const { name, rights } = req.body, n = V.name(name, 'Group'), { users, groups } = await load(conn), old = groups.find(g => g.name === n);
    if (BUILT_IN.includes(n)) throw conflict(`"${n}" is a group of RouterOS itself and stays as it is. Make a new one.`);
    const all = new Set(groups.flatMap(g => String(g.policy || '').split(',').map(x => x.trim().replace(/^!/, ''))));
    if (!Array.isArray(rights) || rights.some(r => typeof r !== 'string' || !all.has(r))) throw badInput('Unknown right');
    if (!rights.length) throw badInput('Choose at least one right');
    const policy = [...all].filter(r => r && rights.includes(r)), managing = policy.includes('policy') && policy.includes('write');
    if (old) {
      const me = users.find(u => u.name === session.username), need = wayIn(conn, session);
      if (me && me.group === n && (!managing || (need && !policy.includes(need)))) throw conflict('The login XploBox uses now is in this group. Without these rights it could no longer manage the router.');
      const can = (g) => (g === n ? managing : g === 'full' || (policiesOn((groups.find(x => x.name === g) || {}).policy).includes('policy') && policiesOn((groups.find(x => x.name === g) || {}).policy).includes('write')));
      if (!somebodyLeft(users, can)) throw conflict('Then nobody could manage the router any more.');
    }
    // Every right by name, also the ones that are off: RouterOS 6 keeps a right that is only left out.
    const named = [...all].filter(Boolean).map(r => (policy.includes(r) ? r : `!${r}`)).join(',');
    await rosRun(conn, old ? `/user group set ${find(n)} policy=${named}` : `/user group add name=${q(n)} policy=${named}`, old ? 'Change group' : 'Add group');
    changed(conn);
    const now = policiesOn(((await rosPrint(conn, '/user group')).find(g => g.name === n) || {}).policy), wrong = [...all].filter(r => r && now.includes(r) !== policy.includes(r));
    if (wrong.length) throw new Error(`The router did not take these rights as asked: ${wrong.join(', ')}. Look at the group in WinBox.`);
    res.json({ success: true, message: old ? `Group "${n}" changed` : `Group "${n}" added` });
  }));

  app.post('/api/users/groups/remove', setupGuard(async (req, res, conn) => {
    const n = V.name(req.body.name, 'Group'), { users, groups } = await load(conn);
    if (BUILT_IN.includes(n)) throw conflict(`"${n}" is a group of RouterOS itself and stays as it is.`);
    if (!groups.some(g => g.name === n)) throw conflict(`Group "${n}" no longer exists. Reload the list.`);
    const inIt = users.filter(u => u.group === n).map(u => u.name);
    if (inIt.length) throw conflict(`These logins are still in the group: ${inIt.join(', ')}. Give them another group first.`);
    await rosRun(conn, `/user group remove ${find(n)}`, 'Remove group');
    res.json({ success: true, message: `Group "${n}" removed` });
  }));
}

module.exports = { createUsers };
