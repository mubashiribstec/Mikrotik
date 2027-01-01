/*
 * What each button did: the RouterOS commands behind every change made on a screen.
 *
 * A request that changes something gets a box (AsyncLocalStorage); every command sent to the router
 * while it is handled is put in that box. Commands that only read are counted, not kept. When the
 * answer has been sent, the action goes to <data folder>/changes.log, with secrets replaced by ***.
 * The terminal and the AI assistant have their own record (audit.log).
 */
'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const { createAuditLog } = require('./audit-log.js');
const { classify, isSecretKey } = require('./ros-safety.js');

const MAX_COMMANDS = 150;
const OWN_RECORD = /^\/api\/(login|logout|terminal|ai)(\/|$)/;

// The values of password fields in a request, longest first, so they can be hidden wherever they turn up.
function secretsIn(value, key = '', out = new Set(), depth = 0) {
  if (value && typeof value === 'object' && depth < 6) for (const [k, v] of Object.entries(value)) secretsIn(v, Array.isArray(value) ? key : k, out, depth + 1);
  else if (typeof value === 'string' && value.length >= 4 && isSecretKey(key.replace(/([a-z])([A-Z])/g, '$1-$2'))) out.add(value);
  return out;
}

function createChangeLog(dir, { rosError, rosErrorLine, rosEscape }) {
  const log = createAuditLog(dir, { name: 'changes.log', maxBytes: 1024 * 1024 });
  const boxes = new AsyncLocalStorage();
  const hide = (text, secrets) => { let s = String(text); for (const x of secrets) for (const form of new Set([rosEscape(rosEscape(x)), rosEscape(x), x])) s = s.split(form).join('***'); return s; };

  // Runs `send` and keeps the command when it is part of an action that changes something.
  async function watch(cmd, send) {
    const box = boxes.getStore();
    if (!box || box.closed) return send();
    if (classify(String(cmd)).risk === 'read') { box.reads++; return send(); }
    const entry = { cmd: hide(cmd, box.secrets) };
    if (box.commands.length < MAX_COMMANDS) box.commands.push(entry); else box.more++;
    try {
      const out = await send();
      if (rosError(out)) entry.error = hide(rosErrorLine(out), box.secrets);
      return out;
    } catch (e) { entry.error = hide(e.message, box.secrets).slice(0, 200); throw e; }
  }
  const box = (body) => ({ began: Date.now(), commands: [], reads: 0, more: 0, closed: false, secrets: [...secretsIn(body)].sort((a, b) => b.length - a.length) });
  function close(b, fields) {
    if (b.closed) return;
    b.closed = true; // work that goes on later (or a loop started by this request) is not this action
    if (b.commands.length) log.note({ ...fields, ...(fields.text ? { text: hide(fields.text, b.secrets).slice(0, 300) } : {}), commands: b.commands, reads: b.reads, ...(b.more ? { more: b.more } : {}), ms: Date.now() - b.began });
  }

  function middleware({ sessionOf }) {
    return (req, res, next) => {
      if (req.method === 'GET' || !req.path.startsWith('/api/') || OWN_RECORD.test(req.path)) return next();
      const session = sessionOf(req); if (!session) return next();
      const b = box(req.body), json = res.json.bind(res), screen = String(req.headers['x-screen'] || '');
      const done = (data) => close(b, {
        router: session.host, user: session.username, path: req.path, screen: /^[\w &/-]{1,40}$/.test(screen) ? screen : '',
        result: res.statusCode < 400 ? 'done' : 'failed', text: data && typeof data === 'object' ? String((res.statusCode < 400 ? data.message : data.error) || '') : '',
      });
      res.json = (data) => { if (b.commands.length && !res.headersSent) res.setHeader('X-Commands', String(b.commands.length)); done(data); return json(data); };
      res.on('close', () => done(null)); // a file, or a browser that went away
      boxes.run(b, next);
    };
  }
  // Something XploBox does by itself.
  async function run(fields, fn) {
    const b = box({});
    return boxes.run(b, async () => {
      try { const r = await fn(); close(b, { result: 'done', ...fields }); return r; } catch (e) { close(b, { result: 'failed', ...fields }); throw e; }
    });
  }
  return { watch, middleware, run, list: log.list };
}

module.exports = { createChangeLog };
