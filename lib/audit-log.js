/*
 * Record of what was run on the router through the terminal and the AI assistant (items 21b, 22d).
 *
 * One JSON object per line in <data folder>/audit.log, readable by the owner only. Commands are
 * stored with their secrets replaced by ***; the router's answers are not stored.
 * An action is written when it starts and again when it ends (same id), so a run that was cut
 * off still leaves a trace.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { redact } = require('./ros-safety.js');

const MAX_BYTES = 5 * 1024 * 1024; // then audit.log becomes audit.log.1 (one old file is kept)

function createAuditLog(dir, { name = 'audit.log', maxBytes = MAX_BYTES } = {}) {
  const file = path.join(dir, name);
  function append(entry) {
    fs.mkdirSync(dir, { recursive: true });
    try { if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  }
  // Every text field goes through redact(), whatever the caller did.
  const clean = (v) => (typeof v === 'string' ? redact(v).slice(0, 16 * 1024) : Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v);

  return {
    file,
    // Throws when the log can't be written: the caller must then not run the action.
    start(fields) {
      const id = crypto.randomBytes(8).toString('hex');
      append({ id, time: new Date().toISOString(), ...clean(fields), result: 'started' });
      return id;
    },
    end(id, fields) {
      try { append({ id, ended: new Date().toISOString(), ...clean(fields) }); }
      catch (e) { console.error(`Could not write ${file}: ${e.code || e.message}`); }
    },
    // Something that was refused, in one entry.
    note(fields) {
      try { append({ id: crypto.randomBytes(8).toString('hex'), time: new Date().toISOString(), ...clean(fields) }); }
      catch (e) { console.error(`Could not write ${file}: ${e.code || e.message}`); }
    },
    // Newest first, start and end merged.
    list({ router, limit = 100 } = {}) {
      const byId = new Map();
      for (const f of [`${file}.1`, file]) {
        let text; try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
        for (const line of text.split('\n')) {
          let e; try { e = JSON.parse(line); } catch { continue; }
          if (e && e.id) byId.set(e.id, { ...(byId.get(e.id) || {}), ...e });
        }
      }
      return [...byId.values()].filter(e => !router || e.router === router).reverse().slice(0, limit);
    },
  };
}

module.exports = { createAuditLog };
