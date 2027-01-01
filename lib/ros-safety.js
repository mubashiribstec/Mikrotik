/*
 * What would this RouterOS command do? (item 22d)
 *
 * classify(text) reads a console command or script the way RouterOS does (menus, ".." and "/"
 * separators, abbreviations, ";" and new lines, [ ] and { } blocks, "$[ ]" inside strings) and
 * sorts it into:
 *   read       shows information only
 *   change     changes something, or XploBox doesn't recognise it
 *   dangerous  can lock you out, cut the network, lose data, or run code XploBox can't inspect
 *
 * It is an allow-list: only commands positively known to be harmless are "read". It protects
 * against mistakes. It is not a security boundary: the router's own user permissions are.
 */
'use strict';

const { resolveWord, isMenu } = require('./ros-commands.js');

const RISK = ['read', 'change', 'dangerous'];
const MAX_LENGTH = 16 * 1024;

class SyntaxProblem extends Error {}

// ---------- Reading ----------

/*
 * Statements are { tokens, nested, pos }. A token is { text, pos, quoted, group }: `group` means
 * a [ ], { } or ( ) block is part of it. The blocks' own statements are in `nested`.
 * Anything that doesn't read cleanly is refused, so the router can't read it differently.
 */
function parseScript(src) {
  let i = 0;
  const odd = []; // positions of things that could be read in more than one way

  function string(nested) {
    const from = i++;
    while (i < src.length) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '"') { i++; return; }
      if (c === '$' && src[i + 1] === '[') { i += 2; nested.push(...script(']')); continue; }
      if (c === '$' && src[i + 1] === '(') { i += 2; expression(nested); continue; }
      i++;
    }
    i = from;
    throw new SyntaxProblem('A quote (") is not closed.');
  }
  function expression(nested) {
    while (i < src.length) {
      const c = src[i];
      if (c === ')') { i++; return; }
      if (c === '"') { string(nested); continue; }
      if (c === '(') { i++; expression(nested); continue; }
      if (c === '[') { i++; nested.push(...script(']')); continue; }
      if (c === '{') { i++; nested.push(...script('}')); continue; }
      if (c === ']' || c === '}') break;
      if (c === '\\' && !/^\\\r?\n/.test(src.slice(i, i + 3))) odd.push(i);
      i++;
    }
    throw new SyntaxProblem('A bracket "(" is not closed.');
  }
  function script(closer) {
    const statements = [];
    let st = null, tok = null;
    const endToken = () => { if (tok) { tok.text = tok.text.trim(); st.tokens.push(tok); tok = null; } };
    const endStatement = () => { endToken(); if (st && (st.tokens.length || st.nested.length)) statements.push(st); st = null; };
    const open = () => { if (!st) st = { tokens: [], nested: [], pos: i }; if (!tok) tok = { text: '', pos: i, quoted: false, group: false }; };
    while (i < src.length) {
      const c = src[i];
      if (c === closer) { i++; endStatement(); return statements; }
      if (c === ']' || c === '}' || c === ')') throw new SyntaxProblem(`There is a "${c}" too many.`);
      if (c === ';' || c === '\n' || c === '\r') { i++; endStatement(); continue; }
      if (c === ' ' || c === '\t') { i++; endToken(); continue; }
      // A comment runs to the end of the line. What follows a ";" is still checked, in case
      // the router disagrees about where the comment ends.
      if (c === '#' && !st) { while (i < src.length && !/[;\n\r]/.test(src[i])) i++; continue; }
      if (c === '\\') {
        const m = /^\\\r?\n[ \t]*/.exec(src.slice(i));
        // Joining lines in the middle of a word ("re\⏎boot") could hide a command.
        if (!m || tok) { open(); odd.push(i); }
        i += m ? m[0].length : 1;
        if (m) endToken();
        continue;
      }
      open();
      if (c === '"') { const a = i; if (!tok.text) tok.quoted = true; string(st.nested); tok.text += src.slice(a, i); continue; }
      if (c === '[' || c === '{' || c === '(') {
        i++; tok.group = true; tok.text += c;
        if (c === '(') expression(st.nested); else st.nested.push(...script(c === '[' ? ']' : '}'));
        continue;
      }
      if (c.charCodeAt(0) < 32 || c.charCodeAt(0) > 126) odd.push(i);
      tok.text += c; i++;
    }
    if (closer) throw new SyntaxProblem(`A bracket "${closer === ']' ? '[' : '{'}" is not closed.`);
    endStatement();
    return statements;
  }
  return { statements: script(null), odd };
}

// ---------- Judging ----------

// Script keywords (":put", ":if"…). They also work without the colon at the top level.
const KEYWORDS_READ = ['put', 'delay', 'if', 'do', 'while', 'for', 'foreach', 'local', 'resolve', 'len', 'typeof', 'tostr', 'toarray', 'tonum', 'toip', 'toip6', 'tobool', 'toid', 'totime', 'pick', 'find', 'time', 'environment', 'error', 'return', 'nothing', 'rndnum', 'rndstr', 'timestamp', 'convert', 'serialize', 'deserialize', 'retry', 'onerror', 'range'];
const KEYWORDS_CHANGE = ['global', 'set', 'led'];
const KEYWORDS_CODE = ['execute', 'parse'];
const KEYWORDS = [...KEYWORDS_READ, ...KEYWORDS_CHANGE, ...KEYWORDS_CODE];

const READ_VERBS = new Set(['print', 'get', 'find', 'export', 'getall', 'monitor', 'monitor-traffic']);
const READ_COMMANDS = new Set(['ping', 'tool ping', 'tool traceroute', 'tool torch', 'tool profile', 'tool ip-scan', 'tool mac-scan', 'tool ping-speed', 'tool sniffer quick', 'ip route check', 'system package update check-for-updates', 'system check-installation', 'ip dhcp-server lease check-status', 'interface lte info']);
const INTERACTIVE = {
  password: 'Change passwords on the Users screen.', setup: '', quit: 'Use the Log out button to end the session.',
  'system ssh': '', 'system telnet': '', 'system serial-terminal': '', 'tool mac-telnet': '', 'tool romon ssh': '', 'container shell': '', 'ip dhcp-server setup': 'Use Quick Setup.', 'ip hotspot setup': 'Use the Hotspot screen.',
};
const STREAM_RE = /^(ping|tool (ping|traceroute|torch|profile|ip-scan|mac-scan|ping-speed|flood-ping|bandwidth-test|speed-test|sniffer quick)|system package update (check-for-updates|download|install)|.* (monitor|monitor-traffic|cable-test|scan)|interface monitor-traffic)$/;
// Commands that ask "[y/N]" on the console; the user has already answered in XploBox.
const ASKS_YES_RE = /^system (reboot|shutdown|reset-configuration|backup load|package (downgrade|uninstall|apply-changes)|routerboard upgrade)$|^disk format/;

const CODE_EFFECT = 'Runs code that XploBox cannot check beforehand. It can do anything your login is allowed to do.';
const LOCKOUT = 'If XploBox reaches the router this way, you lose the connection and may need to be next to the router to repair it.';
const DANGERS = [
  [/^system reboot$/, 'Restarts the router. Everyone loses the internet for one to three minutes.'],
  [/^system shutdown$/, 'Turns the router off. The network stays down until someone unplugs the power and plugs it in again.'],
  [/^system reset-configuration$/, 'Erases the whole configuration: internet, Wi-Fi, firewall and passwords. It cannot be undone without a backup, and XploBox loses the connection.'],
  [/^system backup load$/, 'Replaces the whole configuration with the backup and restarts the router.'],
  [/^system package (downgrade|uninstall|disable|remove|apply-changes)$/, 'Changes the installed RouterOS packages and restarts the router, now or at the next restart. Features can disappear.'],
  [/^system package update install$/, 'Installs a RouterOS update and restarts the router. Everyone loses the internet for a few minutes.'],
  [/^system routerboard (upgrade|settings set)$/, 'Changes the firmware or boot settings. A failure can stop the router from starting.'],
  [/^system device-mode update$/, 'Changes what RouterOS may do. It must be confirmed with a button press or power cycle at the router.'],
  [/^(system script run|system ssh-exec|import)$/, CODE_EFFECT],
  [/^(undo|redo)$/, 'Reverts or repeats the last change, whatever it was, including changes made by others.'],
  [/^file remove$/, 'Deletes files from the router for good, possibly your backups.'],
  [/^disk (format|format-drive|remove)$/, 'Erases everything on the drive.'],
  [/^user( |$)/, 'Changes who can log in to the router, or with which password or rights. A mistake locks you out.'],
  [/^ip(v6)? route (remove|disable|set|unset)$/, 'Changes or removes a route. If it is the default route (0.0.0.0/0), everyone loses the internet. ' + LOCKOUT],
  [/^ip(v6)? (address|dhcp-client) (remove|disable|set|unset|release)$/, 'Changes an address of the router. This can cut the internet. ' + LOCKOUT],
  [/^ip(v6)? firewall (filter|raw) (remove|disable|set|unset|move)$/, 'Changes or removes firewall protection. This can open the router to the internet or lock you out.'],
  [/^ip firewall nat (remove|disable|set|unset)$/, 'Changes internet sharing or port forwarding. Without its masquerade rule, everyone loses the internet.'],
  [/^ip(v6)? firewall address-list (remove|disable|set|unset)$/, "Changes who a firewall rule applies to. If it is the list of addresses allowed to manage the router, you can lock yourself out."],
  [/^ip service /, 'Changes how the router can be managed (SSH, API, Winbox, web). ' + LOCKOUT],
  [/^ip ssh /, 'Changes the SSH server or its keys. ' + LOCKOUT],
  [/^interface( .*)? (remove|disable)$/, 'Turns off or deletes a network interface or its membership. ' + LOCKOUT],
  [/^interface bridge set$/, 'Changes the bridge. Turning on VLAN filtering without the right VLANs cuts the whole LAN off. ' + LOCKOUT],
];

const isIp = (t) => /^[0-9a-f:.]+(%[\w.-]+)?(\/\d+)?$/i.test(t) && (t.match(/:/g) || []).length >= 2;
const abbreviates = (key, name) => key.length > 0 && name.startsWith(key.toLowerCase());
const keyOf = (t) => (t.quoted ? null : (/^([\w.-]+)=/.exec(t.text) || [])[1] || null);

function judge(statements) {
  const findings = []; // { pos, risk: 0..2, effect, command, interactive, stream }
  const add = (pos, risk, effect, extra = {}) => findings.push({ pos, risk, effect, ...extra });

  function verdict(pos, path, name, args, unsure) {
    const cmd = path ? `${path} ${name}` : name;
    if (name === 'edit' || cmd in INTERACTIVE) {
      return add(pos, 2, 'Needs an interactive console.', unsure ? {} : { interactive: `"${name}" needs an interactive console, which this terminal doesn't have. ${INTERACTIVE[cmd] || 'Use Winbox or an SSH program.'}` });
    }
    const whereAt = args.findIndex(t => t.text.toLowerCase() === 'where' && !t.quoted);
    const own = whereAt >= 0 ? args.slice(0, whereAt) : args;
    const keys = own.map(keyOf).filter(Boolean);
    const follows = name === 'print' && own.some(t => /^(follow|interval)/i.test(t.text));
    const stream = STREAM_RE.test(cmd) || follows;
    const extra = { command: cmd, stream, asksYes: ASKS_YES_RE.test(cmd) };

    if (READ_VERBS.has(name) || READ_COMMANDS.has(cmd)) {
      // "print file=x", also abbreviated, writes a file.
      if ((name === 'print' || name === 'export') && own.some(t => !t.quoted && abbreviates((keyOf(t) || t.text), 'file'))) return add(pos, 1, 'Writes a file on the router.', extra);
      if (keys.some(k => ['do', 'command', 'on-error'].some(n => abbreviates(k, n))) && own.some(t => keyOf(t) && ['do', 'command', 'on-error'].some(n => abbreviates(keyOf(t), n)) && !t.group)) return add(pos, 2, CODE_EFFECT, extra);
      return add(pos, 0, '', extra);
    }
    const tries = [cmd];
    // "set disabled=yes" is "disable" by another name.
    if (/^(set|unset)$/.test(name) && keys.some(k => abbreviates(k, 'disabled'))) tries.push(path ? `${path} disable` : 'disable');
    for (const t of tries) for (const [re, effect] of DANGERS) if (re.test(t)) return add(pos, 2, effect, extra);
    if (/^ip(v6)? firewall (filter|raw)$/.test(path) && name === 'add') {
      const val = (n) => { const t = own.find(x => keyOf(x) === n); return t ? t.text.slice(n.length + 1).replace(/"/g, '').toLowerCase() : null; };
      if (!['forward', 'output'].includes(val('chain')) && !['accept', 'log', 'passthrough', null].includes(val('action'))) {
        return add(pos, 2, 'Blocks traffic to the router itself. A rule that is too broad locks you out. ' + LOCKOUT, extra);
      }
    }
    return add(pos, 1, '', extra);
  }

  function keyword(pos, name, args) {
    if (KEYWORDS_CODE.includes(name)) return add(pos, 2, CODE_EFFECT);
    // do=, else=… must be a { block } we have read; do=$something isn't.
    if (/^(if|do|while|for|foreach|retry|onerror)$/.test(name) && args.some(t => keyOf(t) && ['do', 'else', 'command', 'on-error'].some(n => abbreviates(keyOf(t), n)) && !/=\{/.test(t.text))) return add(pos, 2, CODE_EFFECT);
    return add(pos, KEYWORDS_CHANGE.includes(name) ? 1 : 0, KEYWORDS_CHANGE.includes(name) ? 'Changes a script variable.' : '');
  }

  // Judge the words from token `k` on, starting in menu `path`. Returns the menu it ends in.
  function words(st, k, path, unsure = false, leakOnly = false) {
    const toks = st.tokens;
    const unknown = (pos, w) => { if (!leakOnly) add(pos, 1, `XploBox doesn't know "${w.slice(0, 40)}", so it assumes this changes the router.`); };
    for (let n = k; n < toks.length; n++) {
      const t = toks[n];
      if (t.quoted || t.group || t.text.includes('$') || t.text.includes('=')) {
        if (t.text.startsWith('$')) add(t.pos, 2, CODE_EFFECT);           // $function
        else if (n === k && (t.quoted || t.group) && toks.length === 1) { /* a bare value or a block judged on its own */ }
        else unknown(t.pos, t.text);
        return path;
      }
      let w = t.text;
      let root = false;
      while (/^[:/]/.test(w)) { w = w.slice(1); root = true; }
      if (root) path = '';
      const parts = w.split('/').filter(p => p && p !== '.');
      for (let q = 0; q < parts.length; q++) {
        const p = parts[q].toLowerCase();
        if (p === '..') { path = path.split(' ').slice(0, -1).join(' '); continue; }
        let { matches, exact } = resolveWord(path, p);
        if (path === '') {
          const kw = KEYWORDS.filter(x => (exact ? false : x.startsWith(p))).map(name => ({ name, type: 'keyword' }));
          if (KEYWORDS.includes(p)) { matches = [{ name: p, type: 'keyword' }]; exact = true; } else matches = [...matches, ...kw];
        }
        if (!matches.length) {
          if (n === k && toks.length === 1 && /^[\d.*:]+/.test(p)) return path; // a lone number or address: data
          unknown(t.pos, parts[q]);
          return path;
        }
        const args = toks.slice(n + 1);
        const last = q === parts.length - 1;
        if (matches.length > 1) {
          // Ambiguous: the router refuses it, or knows a command we don't. Assume the worst of them.
          for (const m of matches) {
            if (m.type === 'keyword') keyword(t.pos, m.name, args);
            else if (m.type === 'command') verdict(t.pos, path, m.name, args, true);
            else words(st, n + 1, path ? `${path} ${m.name}` : m.name, true, true);
          }
          unknown(t.pos, parts[q]);
          return path;
        }
        const m = matches[0];
        if (m.type === 'menu') { path = path ? `${path} ${m.name}` : m.name; continue; }
        if (!last) { unknown(t.pos, t.text); return path; }
        if (m.type === 'keyword') keyword(t.pos, m.name, args); else verdict(t.pos, path, m.name, args, unsure);
        // A path among the arguments could be read as the start of another command.
        for (let a = n + 1; a < toks.length; a++) {
          const x = toks[a];
          if (!x.quoted && !x.group && /^[:/]/.test(x.text) && !isIp(x.text)) { unknown(x.pos, x.text); words(st, a, '', false, true); break; }
        }
        return null; // a command ran; the current menu doesn't change
      }
    }
    return path;
  }

  function run(list, cwd, seen) {
    for (const st of list) {
      if (st.tokens.length) {
        const relative = !/^[:/]/.test(st.tokens[0].text);
        const after = words(st, 0, cwd);
        // Blocks and earlier commands may have left the console in another menu.
        if (relative) for (const other of seen) if (other !== cwd) words(st, 0, other, true, true);
        if (after !== null) { cwd = after; }
        for (const m of menusIn(st)) seen.add(m);
      }
      run(st.nested, cwd, seen);
    }
  }
  function menusIn(st) {
    const out = []; let path = '';
    for (const t of st.tokens) {
      if (t.quoted || t.group || t.text.includes('=')) break;
      for (const p of t.text.replace(/^:/, '').split('/').filter(Boolean)) {
        const { matches } = resolveWord(path, p);
        const menu = matches.filter(m => m.type === 'menu');
        if (menu.length !== 1) return out;
        path = path ? `${path} ${menu[0].name}` : menu[0].name;
        if (isMenu(path)) out.push(path);
      }
    }
    return out;
  }
  run(statements, '', new Set());
  return findings;
}

/*
 * Returns { risk, stream, asksYes, effects, lines: [{text, risk}], interactive, error }.
 * `error` is set when the text can't be read reliably; such a command must not be run.
 */
function classify(text) {
  const src = String(text);
  const out = { risk: 'read', stream: false, asksYes: false, effects: [], lines: [], interactive: null, error: null };
  if (src.length > MAX_LENGTH) return { ...out, risk: 'dangerous', error: 'The command is too long (16 KB at most).' };
  let parsed;
  try { parsed = parseScript(src); }
  catch (e) {
    if (!(e instanceof SyntaxProblem) && !(e instanceof RangeError)) throw e;
    return { ...out, risk: 'dangerous', error: e instanceof SyntaxProblem ? `${e.message} Nothing was sent.` : 'The command is nested too deeply. Nothing was sent.' };
  }
  const findings = judge(parsed.statements);
  for (const pos of parsed.odd) findings.push({ pos, risk: 2, effect: 'Contains characters that can hide a command, so XploBox cannot check it reliably.' });

  const worst = findings.reduce((m, f) => Math.max(m, f.risk), 0);
  let offset = 0;
  for (const raw of src.split('\n')) {
    const here = findings.filter(f => f.pos >= offset && f.pos <= offset + raw.length);
    if (raw.trim()) out.lines.push({ text: raw.trim(), risk: RISK[here.reduce((m, f) => Math.max(m, f.risk), 0)] });
    offset += raw.length + 1;
  }
  const lone = parsed.statements.length === 1;
  return {
    ...out, risk: RISK[worst],
    effects: [...new Set(findings.filter(f => f.effect && f.risk === worst).map(f => f.effect))],
    interactive: (findings.find(f => f.interactive) || {}).interactive || null,
    stream: findings.some(f => f.stream), asksYes: lone && findings.some(f => f.asksYes),
  };
}

// ---------- Hiding secrets ----------

const SECRET_NAMES = ['password', 'passphrase', 'secret', 'secrets', 'ipsec-secret', 'private-key', 'preshared-key', 'pre-shared-key', 'wpa-pre-shared-key', 'wpa2-pre-shared-key', 'authentication-password', 'encryption-password', 'authentication-key', 'supplicant-identity', 'community', 'trap-community', 'http-header-field', 'http-data', 'api-key', 'token', 'sim-pin', 'user-password', 'export-passphrase'];
function isSecretKey(key) {
  const k = String(key).toLowerCase().replace(/^.*\./, '').replace(/_/g, '-');
  if (/^(public-key|key-usage|key-size|key-type|show-sensitive|use-ipsec|address|port|user|time|authentication-types)$/.test(k)) return false;
  // Parameters can be abbreviated: "pas=" is "password=".
  return /passw|passphrase|secret|private-?key|shared-?key|psk|token|api-?key|wep.*key|(^|-)key$|-pin$/.test(k) || (k.length >= 2 && SECRET_NAMES.some(n => n.startsWith(k)));
}
// Replaces the values of secret parameters, also inside quoted scripts (source="… password=\"x\"").
// Used before anything is logged or sent out.
// The same value is hidden in the rest of the command too: the name of a voucher is also its password.
function redact(text) {
  const found = new Set(), plain = (v) => v.replace(/^\\*"|\\*"$/g, '');
  const out = String(text)
    .replace(/([\w.-]+)(\s*=\s*)((?:(\\+")[\s\S]*?\4|"(?:\\[\s\S]|[^"\\])*"|\[[^\]]*\]|\{[^}]*\}|\([^)]*\)|[^\s;"\]})])+)/g, (m, k, eq, value) => {
      if (isSecretKey(k)) { if (/^[\w.-]{6,}$/.test(plain(value))) found.add(plain(value)); return `${k}${eq}***`; }
      return /["[{(]/.test(value) ? `${k}${eq}${value[0]}${redact(value.slice(1))}` : m;
    })
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"]+@/gi, '$1***@');
  return [...found].reduce((t, v) => t.replace(new RegExp(`(=\\\\*"?)${v.replace(/[.-]/g, '\\$&')}(?![\\w.-])`, 'g'), '$1***'), out);
}

module.exports = { classify, parseScript, redact, isSecretKey, RISK, MAX_LENGTH };
