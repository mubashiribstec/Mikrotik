/*
 * The live connection of an open page (WebSocket): pushes what the page is showing when it
 * changes, and carries the terminal. Only questions somebody is looking at are sent to the router.
 */
'use strict';

const WebSocket = require('ws');

const EVERY_MS = 5000, FASTEST_MS = 2000, SLOWEST_MS = 60000, AUTH_MS = 5000, HEARTBEAT_MS = 30000;

// topics: endpoint → (conn, sessionId) => data
function createLive({ topics, getConnection, isAllowedHostHeader, isSameOrigin, isPlainAllowed = () => true, onTerminal, everyMs = EVERY_MS }) {
  const bySession = new Map(); // session id → Set of sockets
  const busy = new Set();
  const wss = new WebSocket.Server({ noServer: true, path: '/ws', maxPayload: 256 * 1024 });
  // One for every server that brings pages: this computer (HTTP) and the network (HTTPS).
  const attach = (server) => server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)));
  const send = (ws, msg) => { if (ws.readyState === WebSocket.OPEN) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg), () => {}); };

  async function push(sessionId, sockets) {
    if (busy.has(sessionId)) return; // a slow router: don't ask again before it answered
    // Every page says how often it wants to know (Settings → General).
    const now = Date.now(), due = [...sockets].filter(ws => ws.topics.size && now - ws.askedAt >= ws.everyMs - 20);
    const wanted = new Set(due.flatMap(ws => [...ws.topics.keys()])); if (!wanted.size) return;
    let conn; try { conn = getConnection(sessionId); } catch { return; }
    if (!conn || !conn.isConnected) return;
    busy.add(sessionId); for (const ws of due) ws.askedAt = now;
    try {
      for (const topic of wanted) {
        let data; try { data = await topics[topic](conn, sessionId); } catch { continue; } // the page's own request reports the problem
        const text = JSON.stringify(data);
        for (const ws of sockets) {
          if (!ws.topics.has(topic) || ws.topics.get(topic) === text) continue;
          ws.topics.set(topic, text);
          send(ws, `{"type":${JSON.stringify(topic)},"timestamp":${Date.now()},"data":${text}}`);
        }
      }
    } finally { busy.delete(sessionId); }
  }
  setInterval(() => { for (const [id, sockets] of bySession) push(id, sockets); }, Math.min(everyMs, 1000)).unref();
  setInterval(() => { // drop dead connections
    for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(() => {}); }
  }, HEARTBEAT_MS).unref();

  // The session id comes in the FIRST message ({action:'auth', sessionId}), never in the URL,
  // where it would end up in logs, history and Referer headers.
  wss.on('connection', (ws, req) => {
    // Same Host/Origin rules as HTTP (DNS rebinding, other websites open in the browser).
    if (!isAllowedHostHeader(req.headers.host)) return ws.close(4003, 'Host not allowed');
    const origin = req.headers.origin;
    if (origin && !isSameOrigin(origin, req.headers.host)) return ws.close(4003, 'Origin not allowed');
    if (!isPlainAllowed(req)) return ws.close(4003, 'Only encrypted over the network');
    if (/[?&]sessionId=/i.test(req.url)) return ws.close(4001, 'Session id in URL not allowed; send it in the first message');

    let sessionId = null;
    ws.isAlive = true; ws.topics = new Map(); // topic → last text sent
    ws.everyMs = everyMs; ws.askedAt = Date.now();
    ws.xbReq = req;
    ws.xbFrom = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const authTimer = setTimeout(() => { if (!sessionId) ws.close(4001, 'Authentication timeout'); }, AUTH_MS); authTimer.unref();
    ws.on('message', (msg) => {
      let data; try { data = JSON.parse(msg); } catch { return; }
      if (!data || typeof data !== 'object') return;
      if (!sessionId) {
        try { if (data.action !== 'auth' || typeof data.sessionId !== 'string') throw new Error(); getConnection(data.sessionId); }
        catch { ws.close(4001, 'Invalid session'); return; }
        sessionId = ws.sessionId = data.sessionId; clearTimeout(authTimer);
        if (!bySession.has(sessionId)) bySession.set(sessionId, new Set());
        bySession.get(sessionId).add(ws);
        send(ws, { type: 'auth-ok' });
      } else if (data.action === 'subscribe' && Object.hasOwn(topics, data.endpoint)) {
        ws.topics.set(data.endpoint, ''); send(ws, { type: 'subscribed', endpoint: data.endpoint });
      } else if (data.action === 'unsubscribe') ws.topics.delete(data.endpoint);
      else if (data.action === 'pace') ws.everyMs = Math.min(SLOWEST_MS, Math.max(FASTEST_MS, Number(data.ms) || everyMs));
      else if (data.action === 'terminal-run' || data.action === 'terminal-stop') onTerminal(ws, sessionId, data);
    });
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('close', () => {
      clearTimeout(authTimer);
      if (ws.terminalRun) ws.terminalRun.run.stop('stopped'); // nobody is watching any more
      const all = bySession.get(sessionId); if (!all) return;
      all.delete(ws); if (!all.size) bySession.delete(sessionId);
    });
    ws.on('error', () => {}); // "close" follows
    return undefined;
  });

  // The session ended: its pages are told why.
  function end(sessionId, reason) {
    for (const ws of bySession.get(sessionId) || []) { try { ws.close(4001, reason); } catch { /* already closed */ } }
    bySession.delete(sessionId);
  }
  return { attach, end, wss };
}

module.exports = { createLive };
