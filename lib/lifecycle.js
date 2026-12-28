/*
 * Stopping and failing in an orderly way.
 *
 * Stop (Ctrl+C, service stop, `docker stop`, XploBox --stop): new changes are refused, a change
 * that is being made on a router gets time to finish, one that did no harm is kept, the watchers save their files, logins end.
 * A half-applied Quick Setup because the computer restarted is worse than a slow stop.
 *
 * Errors nobody caught go to errors.log in the data folder, secrets removed, so that a problem in
 * the Windows program or a service can still be looked up later.
 */
'use strict';

const { createAuditLog } = require('./audit-log.js');

const CHANGE_MS = 8000; // `docker stop` kills after 10 s

function createLifecycle({ dataDir, appDir, version }) {
  const log = createAuditLog(dataDir, { name: 'errors.log', maxBytes: 512 * 1024 });
  let stopping = false, changes = 0;
  const atStop = [];

  const short = (stack) => String(stack || '').split(appDir).join('').split('\n').slice(0, 12).join('\n');
  function logError(kind, err) { log.note({ kind, version, text: String((err && err.message) || err), stack: short(err && err.stack) }); }
  // A fault in XploBox itself, not an answer of a router or a wrong input.
  const isBug = (e) => e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError || e instanceof SyntaxError;

  function middleware(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || !req.path.startsWith('/api/')) return next();
    if (stopping) return res.status(503).json({ error: 'XploBox is stopping. Nothing was changed.' });
    changes++;
    // Counted until the answer is ready, also when the browser has already gone away.
    const end = res.end; let open = true;
    res.end = function (...a) { if (open) { open = false; changes--; } return end.apply(this, a); };
    next();
  }

  async function stop(code = 0) {
    if (stopping) return process.exit(code); // asked twice: at once
    stopping = true;
    const until = Date.now() + CHANGE_MS;
    while (changes > 0 && Date.now() < until) await new Promise(r => setTimeout(r, 50));
    if (changes > 0) logError('stop', new Error(`Stopped while ${changes} change(s) were still being made`));
    // The last goodbyes, one after the other; none of them may hold up the stop for long.
    for (const f of atStop) { try { await Promise.race([f(), new Promise(r => setTimeout(r, Math.max(1200, until - Date.now())))]); } catch (e) { logError('stop', e); } }
    await new Promise(r => setTimeout(r, 100)); // let the goodbyes leave
    return process.exit(code);
  }

  // Only for the running program, not for tests that load the server as a module.
  function install() {
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) { try { process.on(s, () => stop(0)); } catch { /* not on this system */ } }
    // The window or the program that reads our text is gone. That is no reason to stop.
    for (const out of [process.stdout, process.stderr]) out.on('error', () => {});
    process.on('unhandledRejection', (e) => { logError('background', e); console.error('Error in the background:', e); });
    process.on('uncaughtException', (e) => {
      logError('crash', e); console.error('XploBox stopped because of an error:', e);
      console.error(`It was written to ${log.file}`);
      process.exit(1); // the exit handlers save; a service starts it again
    });
  }

  return { middleware, stop, atStop: (f) => atStop.push(f), install, logError, isBug, errors: () => log.list({ limit: 20 }), get stopping() { return stopping; } };
}

module.exports = { createLifecycle };
