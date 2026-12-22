/*
 * Data use per device, from the router's list of open connections.
 *
 * Every sample adds how much each connection grew since the previous one, to the device it
 * belongs to. The counters include FastTracked traffic (checked on RouterOS 7.16). Traffic
 * between devices at home is not counted. A connection that opens and closes between two
 * samples is missed, so small amounts are a little too low.
 */
'use strict';

const { rosNumber, hostOf } = require('./ros-text.js');

const FULL = 'protocol,src-address,src-port,dst-address,dst-port,reply-src-address,orig-bytes,repl-bytes';
const SHORT = 'protocol,src-address,dst-address,reply-src-address,orig-bytes,repl-bytes'; // before 7.2x the port is in the address

async function readConnections(conn, rosPrint) {
  const tries = [FULL, SHORT, null];
  for (let i = conn._usageProps ?? 0; i < tries.length; i++) {
    try { const rows = await rosPrint(conn, '/ip firewall connection', { props: tries[i] }); conn._usageProps = i; return rows; }
    catch (e) { if (!e.fromRouter || i === tries.length - 1) throw e; }
  }
  return [];
}

// prev: Map key → [orig, repl] of the last sample, or null for the first one (only a start point).
// → { next, add: Map mac → [up, down] }
function countSample(rows, prev, { macOf, isLocal }) {
  const next = new Map(), add = new Map();
  for (const r of rows) {
    const src = hostOf(r.src_address), dst = hostOf(r.dst_address), back = hostOf(r.reply_src_address);
    let mac = macOf(src), out = true;
    if (mac) { if (isLocal(dst)) continue; }
    else { mac = !isLocal(src) && macOf(back); out = false; } // a port forward: somebody outside came in
    if (!mac) continue;
    const key = `${r.protocol}|${r.src_address}|${r.src_port || ''}|${r.dst_address}|${r.dst_port || ''}`;
    const now = [rosNumber(r.orig_bytes), rosNumber(r.repl_bytes)];
    const had = next.get(key); // ICMP and the like can share a key: add them up
    next.set(key, had ? [had[0] + now[0], had[1] + now[1]] : now);
    next.get(key).who = { mac, out };
  }
  if (prev) for (const [key, now] of next) {
    const old = prev.get(key), grew = (i) => (old && now[i] >= old[i] ? now[i] - old[i] : now[i]); // smaller = a new connection on the same ports
    const a = grew(0), b = grew(1); if (!a && !b) continue;
    const { mac, out } = now.who, sum = add.get(mac) || [0, 0];
    sum[0] += out ? a : b; sum[1] += out ? b : a;
    add.set(mac, sum);
  }
  return { next, add };
}

module.exports = { readConnections, countSample };
