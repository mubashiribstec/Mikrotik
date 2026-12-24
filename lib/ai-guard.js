/*
 * Makes "nothing runs before you approve it, and only what you approved runs" a property of the
 * code instead of a promise (item 21b).
 *
 * An AI plan is a list of existing XploBox operations. Each one is an ordinary API route, the same
 * one the screens use. The route is given a stand-in for the router connection:
 *
 *   preview    reads go to the router; a command that would change something is only written down.
 *              The list that results is what the plan card shows.
 *              The route is then run again with each change failing in turn, to find the
 *              clean-up and fallback commands it would use.
 *   execution  reads go to the router; a changing command is sent only if it is the next one (or a
 *              later one) on the approved list, or an approved clean-up command after a failure.
 *              Anything else is refused and the plan stops.
 */
'use strict';

const { classify, redact } = require('./ros-safety.js');

// The only menus an AI plan may change, whatever an operation tries. Users, passwords, services,
// routes, files, packages, reboot and reset are deliberately not here.
const WRITABLE = [
  /^\/ip dns (static (add|remove|set)|set|cache flush)\b/,
  /^\/ip firewall (filter|nat|raw|mangle|address-list|layer7-protocol) (add|remove|set)\b/,
  /^\/ip firewall connection remove\b/,
  /^\/ip dhcp-server lease (make-static|set)\b/,
  /^\/ip dhcp-server (network )?(add|remove) /,
  /^\/ip pool (add|remove)\b/,
  /^\/ip address (add|remove)\b[^\n]*(xplobox-guest)/,
  /^\/interface bridge (add|remove)\b[^\n]*\b(name=guest)\b/,
  /^\/interface bridge port (add|remove)\b/,
  /^\/queue simple (add|remove|set)\b/,
  /^\/system (script|scheduler) (add|remove)\b/,
  /^\/tool netwatch (add|remove)\b/,
  /^\/system backup save\b/,
];
const MAX_COMMANDS = 120;

const isRead = (cmd) => classify(cmd).risk === 'read';
// One command only: no line break, and no ";" outside a quoted text.
const isWritable = (cmd) => !/[\r\n]/.test(cmd) && !/;/.test(cmd.replace(/"(?:[^"\\]|\\.)*"/g, '')) && WRITABLE.some(re => re.test(cmd.trim()));
// Where a rule lands ("before rule *1A") and a backup's file name are only known at that moment.
const normal = (cmd) => cmd.trim().replace(/ place-before=(\*[0-9A-Fa-f]+|\d+)(?=\s|$)/, ' place-before=<top>')
  .replace(/^(\/system backup save) name=\S+ .*$/, '$1 name=<backup>').replace(/^(\/system backup save) name=\S+$/, '$1 name=<backup>');
const shown = (cmd) => redact(cmd.trim());

class PlanViolation extends Error { constructor(m) { super(m); this.status = 409; } }

// A connection object that behaves like `conn` for reading and calls onWrite(cmd) for the rest.
function standIn(conn, { onWrite, onRead }) {
  const run = async (cmd) => (isRead(cmd) ? onRead(cmd, () => conn.execute(cmd)) : onWrite(String(cmd)));
  const refuse = async () => { throw new PlanViolation('This action is not available to the AI assistant.'); };
  const client = conn.client && new Proxy(conn.client, {
    get(t, k) {
      if (k === 'sendCommand') return async (words) => { if (!/\/print$/.test(String(words && words[0]))) return refuse(); return t.sendCommand(words); };
      const v = t[k]; return typeof v === 'function' ? refuse : v;
    },
  });
  return new Proxy(conn, {
    get(t, k) {
      if (k === 'execute' || k === '_executeRaw') return run;
      if (k === 'executeConfirmed' || k === 'startStream') return refuse;
      if (k === 'isStandIn') return true;
      if (k === 'close') return () => {}; // the real connection belongs to the session
      if (k === 'client') return client;
      const v = t[k]; return typeof v === 'function' ? v.bind(t) : v;
    },
    set() { return false; },
  });
}

/*
 * call(conn) runs one operation's route and resolves to { status, body }.
 * Returns { main, spare }: the commands it will send, and those it may send if one fails.
 */
async function previewOperation(conn, call) {
  const reads = new Map(); // each read goes to the router once; the "what if it fails" runs reuse it
  const attempt = async (failAt) => {
    const cmds = []; let refused = null;
    const c = standIn(conn, {
      onRead: (cmd, go) => { if (!reads.has(cmd)) reads.set(cmd, go()); return reads.get(cmd); },
      onWrite: async (cmd) => {
        if (!isWritable(cmd) || cmds.length >= MAX_COMMANDS) { refused = refused || cmd; throw new PlanViolation('This action is not available to the AI assistant.'); }
        cmds.push(cmd);
        return cmds.length - 1 === failAt ? 'failure: preview\n' : '';
      },
    });
    const r = await call(c);
    return { cmds, refused, r };
  };
  const base = await attempt(-1);
  if (base.refused) return { error: `It would change something the AI assistant may not touch: ${shown(base.refused).slice(0, 120)}` };
  if (base.r.status >= 400) return { error: (base.r.body && base.r.body.error) || `failed (HTTP ${base.r.status})` };
  const seen = new Set(base.cmds.map(normal));
  const spare = [];
  for (let i = 0; i < base.cmds.length; i++) {
    const a = await attempt(i);
    if (a.refused) return { error: 'Its clean-up would touch something the AI assistant may not change.' };
    for (const c of a.cmds) if (!seen.has(normal(c))) { seen.add(normal(c)); spare.push(c); }
  }
  return { main: base.cmds, spare };
}

// Runs one approved operation. Returns what was really sent, and whether anything was refused.
async function runOperation(conn, call, { main, spare }, failed) {
  const approved = main.map(normal), extra = new Set([...approved, ...spare.map(normal)]);
  const sent = []; let next = 0, trouble = false, violation = null;
  const c = standIn(conn, {
    onRead: (cmd, go) => go(),
    onWrite: async (cmd) => {
      const n = normal(cmd);
      const at = approved.indexOf(n, next);
      if (violation || !isWritable(cmd) || (at === -1 && !(trouble && extra.has(n)))) {
        violation = violation || `Not on the approved list, so it was not sent: ${shown(cmd).slice(0, 200)}. The router's settings probably changed after the plan was made. Ask for a new plan.`;
        throw new PlanViolation(violation);
      }
      const entry = { command: shown(cmd), ok: false }; sent.push(entry);
      if (at === -1) entry.cleanup = true; else next = at + 1;
      let out;
      try { out = await conn.execute(cmd); } catch (e) { trouble = true; entry.output = 'connection lost: XploBox can\'t tell whether this was applied'; entry.unknown = true; throw e; }
      if (failed(out)) { trouble = true; entry.output = redact(String(out).trim().split('\n')[0]).slice(0, 200); } else entry.ok = true;
      return out;
    },
  });
  const r = await call(c);
  return { sent, violation, status: r.status, body: r.body };
}

module.exports = { previewOperation, runOperation, standIn, shown, isWritable, normal };
