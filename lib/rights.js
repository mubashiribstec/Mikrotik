/*
 * What a login may change with XploBox.
 *
 * The router's own user group decides first: a login without "write" can't change anything, here
 * or in WinBox. On top of that, somebody who manages the users can keep a login to some areas of
 * XploBox: only devices, only blocking, only looking. That choice is kept on the router, in the
 * comment of the login:  Front desk [xplobox devices,blocking]
 * So it counts in every copy of XploBox, and only a login with the "policy" right can change it.
 *
 * It guards XploBox, not the router: a login with "write" can still change everything in WinBox.
 * A login that may manage users is never limited: it could lift the limit itself, and nobody can
 * be locked out this way.
 */
'use strict';

const AREAS = ['devices', 'blocking', 'internet', 'vpn', 'security', 'network', 'router', 'terminal'];

// Every address that changes something belongs to one area (test/unit/contract.test.js looks after that).
// `null`: changes nothing on the router, or has a stricter check of its own.
const PATHS = [
  ['network', /^\/api\/(pppoe|hotspot)\/(setup|server|off|remove)$/], // who may set it up; the customers are in "devices"
  ['devices', /^\/api\/(devices|dhcp|bandwidth|usage|hotspot|pppoe|guest)\//],
  ['blocking', /^\/api\/(firewall|address-lists|dns\/safe-search)(\/|$)/],
  ['internet', /^\/api\/(internet-lines|wan|monitor|internet-check|netwatch)\//],
  ['vpn', /^\/api\/(vpn|vpn-backup)\//],
  ['security', /^\/api\/(nat|masquerade|access|access-repair|health-check)\//],
  ['network', /^\/api\/(wifi|interfaces|ip-addresses|routes|dns|vlans|setup)\//],
  ['router', /^\/api\/(backup|system|scheduler|automation|scripts|users|undo\/start|config\/snapshot\/delete)(\/|$)/],
  ['terminal', /^\/api\/(terminal\/exec$|ai\/plan\/[^/]+\/approve$)/],
];
const UNDO = /^\/api\/undo\/(keep|last|now)$/; // belongs to the area of the change it takes back
const FREE = [
  /^\/api\/(login|logout|stop|window|qr)$/, /^\/api\/app\/stop$/, /^\/api\/logins\//, /^\/api\/network-access$/,
  /^\/api\/[a-z-]+\/preview(-lb)?$/, /^\/api\/network\/(ping|traceroute)$/, /^\/api\/vpn\/wireguard\/generate-keys$/, /^\/api\/vpn-backup\/test$/, /^\/api\/monitor\/speed-test$/,
  /^\/api\/config\/snapshot$/, /^\/api\/notifications\//, /^\/api\/terminal\/(complete|mode)$/,
  /^\/api\/ai\/(ask|explain-risk|test|settings|ollama\/pull|plan)$/, /^\/api\/ai\/plan\/[^/]+\/cancel$/, // the settings ask for full rights themselves
];
// Reading that gives away more than a screen shows: a full copy of the settings.
const COPIES = /^\/api\/(backup\/download|config\/(export|snapshot\/[^/]+|compare)|ai\/snapshots\/.+)$/;

function areaOf(path) {
  if (FREE.some(r => r.test(path))) return null;
  if (UNDO.test(path)) return 'undo';
  const hit = PATHS.find(([, r]) => r.test(path));
  return hit ? hit[0] : 'unknown'; // only for logins without a limit
}

const TAG = /\s*\[xplobox ([a-z, ]*)\]/i;
// → null (no limit) or the list of areas; an empty list means: only look
function areasIn(comment) {
  const m = TAG.exec(String(comment || '')); if (!m) return null;
  return AREAS.filter(a => m[1].toLowerCase().split(/[ ,]+/).includes(a));
}
const withoutTag = (comment) => String(comment || '').replace(TAG, '').trim();
const withAreas = (comment, areas) => { const text = withoutTag(comment); return areas ? `${text} [xplobox ${areas.length ? areas.join(',') : 'look'}]`.trim() : text; };
// "read,!write,test" → the names that are on
const policiesOn = (policy) => String(policy || '').split(',').map(x => x.trim()).filter(x => x && !x.startsWith('!'));

function createRights({ rosPrint, sessionOf, connectionOf, isHere, network, undoes, freshMs = 60000 }) {
  // Asked again after a minute: somebody may have changed it, here or in WinBox.
  async function of(conn, session) {
    const r = session.rights; if (r && Date.now() - r.at < freshMs) return r;
    let next;
    try {
      const [users, groups] = await Promise.all([rosPrint(conn, '/user'), rosPrint(conn, '/user group')]);
      const me = users.find(u => u.name === session.username), g = me && groups.find(x => x.name === me.group), on = policiesOn(g && g.policy);
      const manages = !!me && (me.group === 'full' || (on.includes('policy') && on.includes('write')));
      next = me ? { group: me.group || '', policies: on, manages, write: manages || on.includes('write') || !g, areas: manages ? null : areasIn(me.comment) } : { group: '', policies: [], manages: false, write: true, areas: null, unseen: true };
    } catch (e) {
      if (!e || e.name !== 'RouterError') { if (r) return r; throw e; }
      next = { group: '', policies: [], manages: false, write: true, areas: null, unseen: true }; // this login may not see the users: the router decides alone
    }
    session.rights = { ...next, at: Date.now() };
    return session.rights;
  }
  const forget = (sessions) => { for (const s of sessions) if (s) s.rights = undefined; };

  // → '' or why not
  async function refusal(conn, session, area, req) {
    if (session.look) return { error: 'Only looking is switched on, so nothing was changed. You can switch it off in Settings → Security.', why: 'look' };
    if (network().lookOnly && !isHere(req)) return { error: 'Other devices may only look. That is set on the computer XploBox runs on, in Settings → Phones and other devices.', why: 'device' };
    const r = await of(conn, session);
    if (!r.areas || r.areas.includes(area)) return null;
    return { error: r.areas.length ? 'Your login may not change this. Somebody with full rights can allow it in Users.' : 'Your login may only look. Somebody with full rights can change that in Users.', why: 'login' };
  }
  async function middleware(req, res, next) {
    if (!req.path.startsWith('/api/')) return next();
    const read = req.method === 'GET' || req.method === 'HEAD', area = read ? (COPIES.test(req.path) ? 'router' : null) : areaOf(req.path);
    if (!area) return next();
    const session = sessionOf(req); if (!session) return next(); // the route answers 401
    let no;
    try {
      if (read) { const r = await of(connectionOf(req), session); no = r.areas && !r.areas.includes(area) ? { error: 'Your login may not take a copy of the settings. Somebody with full rights can allow it in Users.', why: 'login' } : null; }
      else {
        const conn = connectionOf(req), areas = area === 'undo' ? ((await undoes(conn, /last$/.test(req.path) ? String((req.body || {}).id ?? '') : undefined)) || []).map(p => areaOf(p) || 'router') : [area];
        for (const a of areas) no = no || await refusal(conn, session, a, req);
      }
    } catch (e) { return res.status(503).json({ error: `Nothing was changed: XploBox could not ask the router what your login may do (${e.message}). Try again.` }); }
    return no ? res.status(403).json(no) : next();
  }
  return { of, forget, refusal, middleware };
}

module.exports = { createRights, AREAS, areaOf, areasIn, withAreas, withoutTag, policiesOn };
