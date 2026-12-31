/*
 * Who can open XploBox: only this computer, or also phones and other computers on the network.
 *
 * The password of the router travels from the browser to XploBox. On this computer that is nobody's
 * business; over the network it has to be encrypted. So a listener for the network takes both kinds
 * on one port: the first byte tells them apart. Encrypted ones go to the HTTPS server, plain ones
 * get a redirect to it (see `redirect`).
 *
 *   HOST=0.0.0.0, --lan    listens on every address from the start
 *   the switch in Settings  opens and closes a listener on each address of this computer while it
 *                           runs; remembered in network.json
 */
'use strict';

const net = require('net');
const https = require('https');
const os = require('os');
const path = require('path');
const { loadCertificate } = require('./self-cert.js');
const { writePrivate, readJson } = require('./safe-file.js');

const isLoopback = (a) => /^(::ffff:)?127\.|^::1$/.test(String(a || ''));
const isHere = (name) => name === 'localhost' || name.endsWith('.localhost') || isLoopback(name);

function lanAddresses(list = os.networkInterfaces()) {
  return Object.values(list).flat().filter(a => a && a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')).map(a => a.address);
}

// main: the HTTP server, or an HTTPS server with the owner's own certificate.
function createNetworkAccess({ app, main, attach, dataDir, hostnameOf, encrypt = true, addresses = lanAddresses, lookEveryMs = 30000 }) {
  const own = main instanceof https.Server;
  const file = path.join(dataDir, 'network.json');
  let settings = readJson(file) || {}, secure = null, certificate = null, port = 0, fixed = false, timer = null, problem = '';
  const open = new Map(); // address → listener

  function secureServer() {
    if (own) return main;
    if (secure) return secure;
    const me = os.hostname().toLowerCase().replace(/[^a-z0-9.-]/g, '');
    certificate = loadCertificate(dataDir, { names: ['localhost', ...(me ? [me, `${me}.local`] : [])], ips: ['127.0.0.1', ...addresses()] });
    secure = https.createServer({ cert: certificate.cert, key: certificate.key }, app);
    secure.on('tlsClientError', (e, s) => s.destroy()); // a browser that does not trust it yet hangs up
    wake(secure); attach(secure);
    return secure;
  }
  // Node looks after requests that never end only while a server listens itself. These two may get
  // all their connections from the listeners below.
  function wake(srv) { if (!srv.listening) srv.emit('listening'); }

  // One port for both kinds.
  function createListener() {
    const listener = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.xbNetwork = !isLoopback(sock.remoteAddress);
      const late = setTimeout(() => sock.destroy(), 10000);
      sock.once('close', () => clearTimeout(late));
      sock.once('data', (first) => {
        clearTimeout(late); sock.pause(); sock.unshift(first);
        (first[0] === 22 && (own || encrypt) ? secureServer() : main).emit('connection', sock); // 22: a TLS handshake
        if (first[0] !== 22) process.nextTick(() => sock.resume()); // TLS takes what was already read by itself
      });
    });
    const sockets = new Set();
    listener.on('connection', (s) => { sockets.add(s); s.once('close', () => sockets.delete(s)); });
    listener.closeAllConnections = () => { for (const s of sockets) s.destroy(); };
    return listener;
  }

  // A proxy in front of XploBox (nginx, Caddy) that did the encryption says so.
  const mayStayPlain = (req) => !encrypt || !req.socket.xbNetwork || !!req.socket.encrypted || isHere(hostnameOf(req.headers.host)) || /^https\b/i.test(String(req.headers['x-forwarded-proto'] || ''));

  // Plain requests from the network: sent on to the encrypted address before anything is typed there.
  // A page opened as "localhost" (Docker, an SSH tunnel) has left this computer in some other way.
  function redirect(req, res, next) {
    if (mayStayPlain(req) || req.path === '/api/health') return next();
    if (req.method !== 'GET' || req.path.startsWith('/api/')) return res.status(426).json({ error: 'XploBox can only be reached encrypted over the network. Open its address with https:// in front.' });
    return res.redirect(308, `https://${req.headers.host}${req.originalUrl}`);
  }
  const closeAt = (a) => { const l = open.get(a); open.delete(a); if (l) { l.close(); l.closeAllConnections(); } };
  async function look() {
    const now = settings.share && !fixed ? addresses() : [];
    for (const a of open.keys()) if (!now.includes(a)) closeAt(a);
    for (const a of now) {
      if (open.has(a)) continue;
      const l = createListener();
      try {
        await new Promise((yes, no) => { l.once('error', no); l.listen(port, a, () => { l.off('error', no); l.on('error', () => closeAt(a)); yes(); }); });
        open.set(a, l); problem = '';
      } catch (e) { problem = e.code === 'EADDRINUSE' ? `Port ${port} is used by another program on this computer.` : e.message; }
    }
  }
  function watch() { // another Wi-Fi, a cable: other addresses
    clearInterval(timer); timer = null;
    if (settings.share && !fixed) { timer = setInterval(() => look().catch(() => {}), lookEveryMs); timer.unref(); }
  }

  return {
    redirect, mayStayPlain, createListener,
    // Called when the server listens. onNetwork: it already listens on every address.
    async started(onPort, onNetwork) {
      port = onPort; fixed = onNetwork;
      wake(main);
      if (encrypt && (fixed || settings.share)) secureServer();
      await look(); watch();
    },
    async share(on) { settings = { ...settings, share: !!on }; writePrivate(file, JSON.stringify(settings, null, 2)); if (on) secureServer(); await look(); watch(); },
    set(more) { settings = { ...settings, ...more }; writePrivate(file, JSON.stringify(settings, null, 2)); },
    get lookOnly() { return settings.lookOnly === true; },
    status() {
      const on = fixed || !!settings.share, list = fixed ? addresses() : [...open.keys()];
      return {
        on, fixed, encrypted: encrypt || own, problem: on && !list.length ? problem || 'This computer has no network address right now.' : problem, lookOnly: settings.lookOnly === true,
        urls: on ? list.map(a => `${encrypt || own ? 'https' : 'http'}://${a}:${port}`) : [], fingerprint: on && certificate ? certificate.fingerprint : '', until: on && certificate ? certificate.until : 0,
      };
    },
    stop() { clearInterval(timer); for (const a of [...open.keys()]) closeAt(a); },
  };
}

module.exports = { createNetworkAccess, lanAddresses, isLoopback };
