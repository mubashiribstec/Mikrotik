/*
 * Download speed of ONE internet line, measured by the router itself.
 *
 * The router downloads a test file from Cloudflare's public speed test. For the test only, the
 * address of that server gets a route through the chosen line and a fixed name on the router;
 * both are removed afterwards, whatever happens.
 */
'use strict';

const HOST = 'speed.cloudflare.com';
const TAG = 'xplobox-speedtest';
const FIRST = 1000000, MAX = 50000000, GOAL_MS = 7000;

function createSpeedTest({ rosRun, rosError, rosErrorLine, rosToken, resolveName, fetchWanStatus, badInput, conflict }) {
  const running = new WeakSet();
  const tidy = async (conn) => {
    let first = null;
    for (const menu of ['/ip route', '/ip dns static']) { try { await rosRun(conn, `${menu} remove [find comment="${TAG}"]`, 'Tidy up'); } catch (e) { first = first || e; } }
    if (first) throw first;
  };
  async function download(conn, bytes, again = true) {
    const t = Date.now();
    const out = await conn.execute(`/tool fetch url="https://${HOST}/__down\\?bytes=${bytes}" output=none`);
    const ms = Date.now() - t;
    const bad = rosError(out) || /status:\s*failed|\bfailure\b/i.test(out);
    // The test server sometimes hangs up, also while the encryption is agreed: that says nothing about the line.
    if (bad && again && /reset by peer|closed by|ssl:/i.test(out)) return download(conn, bytes, false);
    if (bad) throw new Error(`The test download failed: ${rosErrorLine(out) || String(out).trim().split('\n').pop()}`);
    return ms;
  }
  async function run(conn, name) {
    if (!rosToken(name, 32)) throw badInput('Choose an internet line');
    if (running.has(conn)) throw conflict('A speed test is already running');
    running.add(conn);
    try {
      const line = (await fetchWanStatus(conn)).find(l => l.name === name);
      if (!line) throw badInput(`${name} is not an internet line of this router`);
      if (line.status !== 'up' || !rosToken(line.gateway)) throw conflict(`${name} is not connected`);
      await tidy(conn);
      const ip = await resolveName(conn, HOST);
      if (!ip) throw new Error(`The router could not find ${HOST}. Is there internet?`);
      try {
        await rosRun(conn, `/ip route add dst-address=${ip}/32 gateway=${line.gateway} distance=1 comment="${TAG}"`, 'Test route');
        await rosRun(conn, `/ip dns static add name="${HOST}" address=${ip} ttl=1m comment="${TAG}"`, 'Test name');
        // The connection setup is in the first, small download; the second one leaves it out.
        const small = await download(conn, FIRST);
        // A slow line has shown enough; a bigger file would take too long.
        if (small > GOAL_MS) return { line: name, mbps: Math.round(FIRST * 8 / small / 100) / 10, bytes: FIRST, ms: small };
        const bytes = Math.round(Math.min(MAX, Math.max(FIRST * 2, FIRST * (GOAL_MS / Math.max(150, small)))) / 1e6) * 1e6;
        const big = await download(conn, bytes);
        const mbps = big > small + 200 ? ((bytes - FIRST) * 8) / (big - small) / 1000 : (bytes * 8) / Math.max(1, big) / 1000;
        return { line: name, mbps: Math.round(mbps * 10) / 10, bytes: bytes + FIRST, ms: small + big };
      } finally { await tidy(conn); }
    } finally { running.delete(conn); }
  }
  return { run };
}

module.exports = { createSpeedTest };
