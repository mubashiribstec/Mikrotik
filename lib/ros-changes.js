/*
 * Reads RouterOS commands as a list of changes: which menu, what is added, changed or removed.
 *
 *   readChanges('/ip address remove [find interface=ether3]')
 *     → { changes: [{ menu: '/ip address', op: 'remove', pick(row) }], unclear: false }
 *
 * The check before a change (impact.js) uses it for typed commands and AI plans. It only has to
 * understand ordinary commands. What it can't read makes `unclear` true: "we don't know", which
 * is not the same as "nothing happens". Whether a command may run is decided by ros-safety.js.
 */
'use strict';

const { parseScript } = require('./ros-safety.js');
const { resolveWord, MENUS } = require('./ros-commands.js');

const key = (k) => k.toLowerCase().replace(/-/g, '_');
const unquote = (v) => (/^".*"$/s.test(v) ? v.slice(1, -1).replace(/\\(.)/gs, '$1') : v);
const flag = (v) => (v === 'yes' || v === 'true' ? true : v === 'no' || v === 'false' ? false : null);
const same = (have, want) => {
  const b = flag(want);
  if (b !== null && (typeof have === 'boolean' || have === undefined || flag(have) !== null)) return (have === true || flag(have) === true) === b;
  return String(have ?? '') === want;
};

// Parameter names can be shortened ("dst=" for "dst-address=") when only one fits.
function fullName(menu, k) {
  const known = ((MENUS[menu] || {}).p || '').split(' ').filter(Boolean);
  if (known.includes(k)) return k;
  const fits = known.filter(n => n.startsWith(k));
  return fits.length === 1 ? fits[0] : k;
}

// The conditions of [find …] → a question about one row: true, false, or null for "can't tell".
function finder(menu, tokens) {
  const tests = [];
  for (const t of tokens) {
    if (/^(where|and|&&)$/i.test(t.text)) continue;
    const m = /^(!?)([a-z][\w.-]*)(?:(!=|=|~)([\s\S]*))?$/i.exec(t.text);
    if (!m || t.group || /[$]/.test(m[4] || '') || /^(or|\|\|)$/i.test(m[2])) { tests.push(() => null); continue; }
    const k = key(fullName(menu, m[2])), want = unquote(m[4] || '');
    if (!m[3]) tests.push(r => (r[k] === true || flag(r[k]) === true) !== !!m[1]);
    else if (m[3] === '~') tests.push(r => { try { return new RegExp(want).test(String(r[k] ?? '')); } catch { return null; } });
    else tests.push(r => same(r[k], want) === (m[3] === '='));
  }
  return (row) => { let r = true; for (const t of tests) { const x = t(row); if (x === false) return false; if (x === null) r = null; } return r; };
}

function whichRows(menu, tokens, nested) {
  const finds = nested.filter(s => s.tokens[0] && /^(find|\[?find)$/i.test(s.tokens[0].text));
  let pick = null;
  for (const t of tokens) {
    if (t.group && t.text.startsWith('[')) { const f = finds.shift(); pick = f ? finder(menu, f.tokens.slice(1)) : () => null; continue; }
    const m = /^numbers=(.*)$/s.exec(t.text), v = m ? m[1] : /^[\w.-]+=/.test(t.text) && !t.quoted ? null : t.text;
    if (v === null) continue;
    if (m && t.group) { const f = finds.shift(); pick = f ? finder(menu, f.tokens.slice(1)) : () => null; continue; }
    const items = v.split(',').map(unquote);
    if (items.every(x => /^\*[0-9a-f]+$/i.test(x))) pick = r => (r.id ? items.includes(r.id) : null);
    else if (items.every(x => /^\d+$/.test(x))) pick = () => null; // the number of a line in a list we haven't seen
    else pick = r => items.includes(r.name);
  }
  return pick;
}

function readChanges(text) {
  const changes = []; let unclear = false;
  let parsed; try { parsed = parseScript(String(text)); } catch { return { changes, unclear: true }; }
  if (parsed.odd.length) unclear = true;

  const run = (list, cwd) => {
    for (const st of list) {
      let menu = cwd, at = null, verb = '';
      walk: for (let n = 0; n < st.tokens.length; n++) {
        const t = st.tokens[n];
        if (t.quoted || t.group || /[=$]/.test(t.text)) break;
        let w = t.text; if (/^\//.test(w)) menu = '';
        w = w.replace(/^[:/]+/, '');
        for (const p of w.split('/').filter(Boolean)) {
          if (p === '..') { menu = menu.split(' ').slice(0, -1).join(' '); continue; }
          const { matches } = resolveWord(menu, p);
          if (matches.length !== 1) break walk;
          if (matches[0].type === 'menu') { menu = menu ? `${menu} ${matches[0].name}` : matches[0].name; continue; }
          verb = matches[0].name; at = n + 1; break walk;
        }
      }
      if (!verb) {
        const word = (st.tokens[0] || { text: '' }).text.replace(/^:/, '');
        if (st.tokens.length && /^(execute|parse)$/.test(word)) unclear = true;
        // Commands inside { } may or may not run.
        const inner = st.nested.filter(s => !/^find$/i.test((s.tokens[0] || { text: '' }).text));
        if (inner.length) { const from = changes.length; run(inner, menu); for (const c of changes.slice(from)) c.maybe = true; }
        else if (at === null && st.tokens.every(t => !t.quoted && !t.group && !/[=$]/.test(t.text))) cwd = menu; // only changes the menu
        continue;
      }
      const args = st.tokens.slice(at), values = {};
      for (const t of args) {
        const m = /^([\w.-]+)=([\s\S]*)$/.exec(t.text);
        if (!m || t.quoted || m[1] === 'numbers') continue;
        values[key(fullName(menu, m[1]))] = t.group || /[$]/.test(m[2].replace(/\\\$/g, '')) ? null : unquote(m[2]);
      }
      if ('disabled' in values && values.disabled !== null) values.disabled = flag(values.disabled) === true;
      const change = { menu: `/${menu}`, values };
      if (verb === 'add') change.op = 'add';
      else if (verb === 'set' || verb === 'unset') { change.op = 'set'; change.pick = (MENUS[menu] || {}).k === 'settings' ? null : whichRows(menu, args, st.nested) || (() => null); }
      else if (verb === 'enable' || verb === 'disable') { change.op = 'set'; change.values = { disabled: verb === 'disable' }; change.pick = whichRows(menu, args, st.nested) || (() => null); }
      else if (verb === 'remove' || verb === 'release') { change.op = 'remove'; change.pick = whichRows(menu, args, st.nested) || (() => null); }
      else if (/^(print|get|find|export|monitor|monitor-traffic|ping|traceroute|torch|profile|check-for-updates)$/.test(verb)) continue;
      else { change.op = 'other'; change.verb = verb; }
      changes.push(change);
    }
  };
  run(parsed.statements, '');
  return { changes, unclear };
}

module.exports = { readChanges, finder };
