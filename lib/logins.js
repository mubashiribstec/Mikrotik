/*
 * Who is logged in to XploBox right now, ending a login from elsewhere, "only look",
 * and the switch that lets phones and other computers open XploBox.
 */
'use strict';

const crypto = require('crypto');

// "Chrome on Windows": enough to recognise a device, without a list of version numbers.
function deviceName(ua) {
  const s = String(ua || ''), has = (r) => r.test(s);
  const browser = has(/\bEdgA?\/|EdgiOS/) ? 'Edge' : has(/OPR\/|Opera/) ? 'Opera' : has(/SamsungBrowser/) ? 'Samsung Internet' : has(/Firefox|FxiOS/) ? 'Firefox' : has(/Chrome|CriOS/) ? 'Chrome' : has(/Safari/) ? 'Safari' : '';
  const system = has(/iPhone/) ? 'iPhone' : has(/iPad/) ? 'iPad' : has(/Android/) ? 'Android' : has(/Windows/) ? 'Windows' : has(/Mac OS X/) ? 'Mac' : has(/Linux|X11/) ? 'Linux' : '';
  return browser && system ? `${browser} on ${system}` : browser || system || '';
}

function createLogins({ app, setupGuard, sessions, endSession, leave, rights, network, isHere, audit, badInput, forbidden }) {
  // The number behind a login opens everything, so the page gets another one for it.
  const refOf = (id) => crypto.createHash('sha256').update(`login ${id}`).digest('hex').slice(0, 16);

  // Who may see and end a login: the person at this computer all of them, somebody who manages the
  // users those of this router, everybody else their own.
  async function visible(req, conn, session) {
    const all = [...sessions.values()];
    if (isHere(req)) return all;
    const manages = (await rights.of(conn, session).catch(() => ({}))).manages;
    return all.filter(s => s.host === session.host && s.port === session.port && (manages || s.username === session.username));
  }

  app.get('/api/logins', setupGuard(async (req, res, conn, session, sessionId) => {
    const [list, me] = await Promise.all([visible(req, conn, session), rights.of(conn, session).catch(() => ({ areas: null, write: true }))]);
    res.json({
      me: { username: session.username, group: me.group || '', manages: !!me.manages, write: me.write !== false, areas: me.areas, look: !!session.look, deviceLook: network.lookOnly && !isHere(req) },
      logins: list.map(s => ({ ref: refOf(s.sessionId), mine: s.sessionId === sessionId, sameBrowser: s.browser === session.browser && !!s.browser, username: s.username, router: s.host, device: s.device || '', from: s.from || '', since: s.createdAt, lastSeen: s.lastActivity, until: s.expiresAt })).sort((a, b) => b.lastSeen - a.lastSeen),
    });
  }));

  app.post('/api/logins/end', setupGuard(async (req, res, conn, session, sessionId) => {
    const { ref, others } = req.body, list = (await visible(req, conn, session)).filter(s => s.sessionId !== sessionId);
    const gone = others === true ? list.filter(s => !s.browser || s.browser !== session.browser) : list.filter(s => refOf(s.sessionId) === ref);
    if (others !== true && !gone.length) throw badInput('This login has already ended.');
    for (const s of gone) { await leave(s.sessionId); endSession(s.sessionId, 'This login was ended from another device'); }
    audit({ source: 'login', router: session.host, user: session.username, command: `(ended ${gone.length} other login${gone.length === 1 ? '' : 's'})`, risk: 'read', result: 'done' });
    res.json({ success: true, count: gone.length });
  }));

  // A guard against a wrong click: this login can't change anything until it is switched off again.
  app.post('/api/logins/look', setupGuard(async (req, res, conn, session) => {
    if (typeof req.body.on !== 'boolean') throw badInput('on must be true or false');
    session.look = req.body.on; res.json({ success: true, look: session.look });
  }));

  app.get('/api/network-access', setupGuard(async (req, res) => { res.json({ ...network.status(), canChange: isHere(req) && !network.status().fixed, canLook: isHere(req) }); }));
  app.post('/api/network-access', setupGuard(async (req, res, conn, session) => {
    if (!isHere(req)) throw forbidden('This can only be changed on the computer XploBox runs on.');
    const { on, lookOnly } = req.body;
    if ((on !== undefined && typeof on !== 'boolean') || (lookOnly !== undefined && typeof lookOnly !== 'boolean')) throw badInput('on and lookOnly must be true or false');
    if (lookOnly !== undefined) network.set({ lookOnly });
    if (on !== undefined) { if (network.status().fixed) throw badInput('XploBox was started with --lan or HOST. Change it there.'); await network.share(on); }
    audit({ source: 'login', router: session.host, user: session.username, command: `(other devices: ${network.status().on ? network.lookOnly ? 'may look' : 'may open XploBox' : 'off'})`, risk: 'read', result: 'done' });
    res.json({ success: true, ...network.status(), canChange: !network.status().fixed, canLook: true });
  }));
}

module.exports = { createLogins, deviceName };
