/*
 * Small files that must survive a power cut or a full disk: written to a second file first and
 * put in place in one step, so the old content stays until the new one is complete.
 */
'use strict';

const fs = require('fs');
const path = require('path');

function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600); // passwords of others, device names: for this user only
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // On Windows a virus scanner can hold a new file for a moment.
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return; }
      catch (e) { if (i >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1)); }
    }
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

// The object in a JSON file, or null. A damaged file is kept beside it as "<name>.damaged".
function readJson(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') console.warn(`Could not read ${file}: ${e.code || e.message}`); return null; }
  try { const v = JSON.parse(text); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* below */ }
  try { fs.renameSync(file, `${file}.damaged`); } catch { /* read-only folder */ }
  console.warn(`${file} was damaged. It was kept as ${path.basename(file)}.damaged and a new one is started.`);
  return null;
}

module.exports = { writePrivate, readJson };
