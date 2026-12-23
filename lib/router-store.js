/*
 * What XploBox remembers about each router, one small file per router in the data folder:
 * known devices, data use, line quality, speed tests, recent events. Never passwords.
 * Files hold device names and MAC addresses, so only this user can read them (0600).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEEP = { days: 62, months: 24, hours: 31 * 24, events: 300, speeds: 200, known: 5000 };
const EMPTY = () => ({ v: 1, name: '', settings: { usage: false, keepWatching: false, keepUser: '' }, known: null, limits: {}, days: {}, months: {}, quality: {}, vpn: {}, speeds: [], events: [], seq: 0 });

function createRouterStore(dataDir) {
  const dir = path.join(dataDir, 'routers');
  const open = new Map(); // id → { data, dirty, savedAt }
  const fileOf = (id) => path.join(dir, `${id}.json`);
  const idFor = (serial) => crypto.createHash('sha256').update(String(serial)).digest('hex').slice(0, 20);
  const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

  function load(id) {
    if (open.has(id)) return open.get(id).data;
    const data = EMPTY();
    try {
      const saved = JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
      for (const k of Object.keys(data)) {
        if (k === 'settings' ? isObj(saved[k]) : Array.isArray(data[k]) ? Array.isArray(saved[k]) : k === 'known' ? isObj(saved[k]) : isObj(data[k]) ? isObj(saved[k]) : typeof saved[k] === typeof data[k]) data[k] = saved[k];
      }
      data.settings = { ...EMPTY().settings, ...data.settings };
    } catch (e) {
      // A damaged file is kept beside the new one, not overwritten.
      if (e.code !== 'ENOENT') { try { fs.renameSync(fileOf(id), `${fileOf(id)}.damaged`); } catch { /* read-only folder: save() reports it */ } }
    }
    open.set(id, { data, dirty: false, savedAt: 0 });
    return data;
  }
  function trim(d) {
    const cut = (o, n) => { const k = Object.keys(o).sort(); for (const x of k.slice(0, Math.max(0, k.length - n))) delete o[x]; };
    cut(d.days, KEEP.days); cut(d.months, KEEP.months);
    for (const q of Object.values(d.quality)) cut(q, KEEP.hours);
    if (d.events.length > KEEP.events) d.events.splice(0, d.events.length - KEEP.events);
    if (d.speeds.length > KEEP.speeds) d.speeds.splice(0, d.speeds.length - KEEP.speeds);
    // Phones change their MAC address: forget the devices seen longest ago.
    if (d.known) { const k = Object.entries(d.known); if (k.length > KEEP.known) for (const [mac] of k.sort((a, b) => (a[1].last || 0) - (b[1].last || 0)).slice(0, k.length - KEEP.known)) delete d.known[mac]; }
  }
  const changed = (id) => { const o = open.get(id); if (o) o.dirty = true; };
  // Throws when the file can't be written: settings must not look saved when they are not.
  function save(id, { force = false } = {}) {
    const o = open.get(id); if (!o || !o.dirty || (!force && Date.now() - o.savedAt < 60000)) return;
    trim(o.data);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${fileOf(id)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(o.data), { mode: 0o600 });
    fs.renameSync(tmp, fileOf(id));
    o.dirty = false; o.savedAt = Date.now();
  }
  const saveAll = () => { for (const id of open.keys()) { try { save(id, { force: true }); } catch { /* shutting down */ } } };
  return { idFor, load, save, changed, saveAll };
}

module.exports = { createRouterStore };
