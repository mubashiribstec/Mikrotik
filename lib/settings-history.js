/*
 * Copies of the router's settings as text, kept on this computer: one a day while XploBox is
 * watching, one before every bigger change, and whenever the user asks. Two copies can be
 * compared, so "it worked yesterday" has an answer. XploBox never puts one back by itself.
 *
 * The text comes from /export without passwords and keys. It still shows how the network is
 * built, so the files are for this user only: <data folder>/history/<router>/<time>.rsc
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writePrivate } = require('./safe-file.js');

const KEEP = 60, MAX_LINES = 1000;
const ID = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)(\d{3})-[0-9a-f]{4}$/;
const LABEL = '# XploBox: ';

// Settings lines as "section + line", so that two exports can be compared.
function exportLines(text) {
  const out = new Map(); let section = '';
  for (const l of String(text).replace(/\\\r?\n\s*/g, '').split(/\r?\n/)) {
    if (!l.trim() || l.startsWith('#')) continue;
    if (l.startsWith('/')) { section = l.trim(); continue; }
    const k = `${section}\n${l.trim()}`; out.set(k, (out.get(k) || 0) + 1);
  }
  return out;
}
// What was added and removed, per menu, in the order of the file.
function compare(before, now) {
  const a = exportLines(before), b = exportLines(now);
  const less = (x, y) => [...x].flatMap(([k, n]) => Array(Math.max(0, n - (y.get(k) || 0))).fill(k)).map(k => { const [section, line] = k.split('\n'); return { section, line }; });
  const added = less(b, a), removed = less(a, b);
  return { added: added.slice(0, MAX_LINES), removed: removed.slice(0, MAX_LINES), more: Math.max(0, added.length - MAX_LINES) + Math.max(0, removed.length - MAX_LINES) };
}

function createSettingsHistory(dataDir) {
  const root = path.join(dataDir, 'history');
  const memory = new Map(); // router → copies that could not be written (read-only folder, full disk)
  const dirOf = (router) => path.join(root, router);
  const labelOf = (text) => (text.startsWith(LABEL) ? text.slice(LABEL.length, text.indexOf('\n')).trim() : '');
  const read = (router, id) => {
    if (!ID.test(id)) return null; // also stops path tricks
    const m = (memory.get(router) || []).find(x => x.id === id); if (m) return m.text;
    try { return fs.readFileSync(path.join(dirOf(router), `${id}.rsc`), 'utf8'); } catch { return null; }
  };
  function list(router) {
    let names = []; try { names = fs.readdirSync(dirOf(router)); } catch { /* none yet */ }
    const onDisk = names.map(n => n.replace(/\.rsc$/, '')).filter(id => ID.test(id) && names.includes(`${id}.rsc`)).map(id => {
      const file = path.join(dirOf(router), `${id}.rsc`), fd = fs.openSync(file, 'r'), head = Buffer.alloc(200);
      try { fs.readSync(fd, head, 0, 200, 0); return { id, size: fs.fstatSync(fd).size, label: labelOf(head.toString('utf8')) }; } finally { fs.closeSync(fd); }
    });
    return [...onDisk, ...(memory.get(router) || []).map(m => ({ id: m.id, size: m.text.length, label: labelOf(m.text), notSaved: true }))]
      .map(x => ({ ...x, ts: x.id.replace(ID, '$1-$2-$3T$4:$5:$6.$7Z') })).sort((a, b) => (a.id < b.id ? 1 : -1));
  }
  // `unlessSame`: no second copy when nothing changed since the last one.
  function save(router, text, label = '', { unlessSame = false } = {}) {
    const last = list(router)[0], diff = last ? compare(read(router, last.id), text) : null;
    const same = !!diff && !diff.added.length && !diff.removed.length;
    if (same && unlessSame) return { ...last, same, diff };
    const id = `${new Date().toISOString().replace(/[-:.Z]/g, '').replace('T', '-')}-${crypto.randomBytes(2).toString('hex')}`;
    const full = `${LABEL}${String(label).replace(/\s+/g, ' ').slice(0, 80)}\n${text}`;
    let problem = '';
    try { writePrivate(path.join(dirOf(router), `${id}.rsc`), full); }
    catch (e) { problem = e.code || e.message; const m = memory.get(router) || []; m.unshift({ id, text: full }); m.length = Math.min(m.length, 10); memory.set(router, m); }
    for (const old of list(router).filter(x => !x.notSaved).slice(KEEP)) remove(router, old.id);
    return { ...list(router).find(x => x.id === id), same, diff, problem };
  }
  function remove(router, id) {
    if (!ID.test(id)) return false;
    memory.set(router, (memory.get(router) || []).filter(x => x.id !== id));
    try { fs.unlinkSync(path.join(dirOf(router), `${id}.rsc`)); return true; } catch { return false; }
  }
  return { root, list, read, save, remove };
}

module.exports = { createSettingsHistory, compare, exportLines, KEEP };
