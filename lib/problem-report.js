/*
 * "Report a problem": one text with what a developer needs to know, and nothing about the network
 * it comes from. People paste it in public places, so names, addresses and logins are taken out.
 * XploBox only shows it. Sending it is up to the user.
 */
'use strict';

const os = require('os');

// known: words of this login that must not appear (router address, user name, router name).
// hosts: also names like vpn.example.com. Not for texts with code in them (conn.execute looks the same).
function anonymous(text, known = [], hosts = false) {
  let t = String(text ?? '');
  for (const k of [os.homedir(), ...known]) if (typeof k === 'string' && k.length > 2) t = t.split(k).join('…');
  return t
    .replace(/"[^"\n]*"/g, '"…"')
    .replace(/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/g, '(e-mail)')
    .replace(/\b(ENOTFOUND|EAI_AGAIN) [\w.-]+/g, '$1 (name)')
    .replace(hosts ? /\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi : /(?!)/, '(name)')
    .replace(/\b[0-9a-f]{2}([:-][0-9a-f]{2}){5}\b/gi, '(MAC)')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?\b/g, '(address)')
    .replace(/(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(\/\d{1,3})?(?![\w:])/gi, (m) => (/^\d{1,2}:\d\d:\d\d$/.test(m) ? m : '(address)'));
}
// "/ip firewall filter add chain=…" → "/ip firewall filter add"
const menuOf = (cmd) => (/^:?\/?[a-z0-9-]+(?: [a-z0-9-]+)*?(?= [\w.-]+=| \[| "| \{|$)/i.exec(String(cmd).trim()) || ['(script)'])[0].slice(0, 60);

function problemReport({ version, packaged, uptimeSeconds, router, errors, changes, known }) {
  const clean = (t) => anonymous(t, known), answer = (t) => anonymous(t, known, true);
  const failed = changes.filter(c => c.result === 'failed').slice(0, 10);
  const lines = [
    'XploBox problem report',
    '======================',
    'What went wrong: (write here what you did and what happened)',
    '',
    `XploBox ${version}${packaged ? ' (Windows program)' : ''}, Node.js ${process.version}, ${os.type()} ${os.release()} ${process.arch}`,
    `Running for ${Math.round(uptimeSeconds / 60)} min, using ${Math.round(process.memoryUsage().rss / 1048576)} MB`,
    `Router: ${router.model || 'unknown model'}, RouterOS ${router.version || 'unknown'}, ${router.architecture || 'unknown processor'}, connected by ${router.connection}`,
    '',
    `Errors inside XploBox: ${errors.length || 'none'}`,
    ...errors.flatMap(e => [`- ${e.time} ${e.kind} (${e.version}): ${clean(e.text)}`, ...clean(e.stack).split('\n').slice(1, 7).map(l => `    ${l.trim()}`)]),
    '',
    `Changes that failed: ${failed.length || 'none'}`,
    ...failed.flatMap(c => [`- ${c.time} ${c.path}: ${answer(c.text)}`, ...(c.commands || []).filter(x => x.error).slice(0, 5).map(x => `    ${menuOf(x.cmd)}: ${answer(x.error)}`)]),
  ];
  return lines.join('\n') + '\n';
}

module.exports = { problemReport, anonymous, menuOf };
