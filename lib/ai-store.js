/*
 * What the AI assistant keeps on disk, all inside the data folder and readable by the owner only:
 *   ai-config.json   provider, model, address, and the API key ENCRYPTED
 *   ai-secret.key    random key used for that encryption (not on Windows with DPAPI)
 *   snapshots/       configuration exports taken before a plan runs
 *
 * What the encryption is worth (also in docs/AI.md):
 *   Windows  DPAPI through PowerShell: only this Windows user on this computer can decrypt.
 *   Others   AES-256-GCM. The key is made from ai-secret.key plus the machine id. Copying
 *            ai-config.json alone, or the folder to another machine, does not reveal the API key.
 *   Neither protects against a program running as the same user, or against an administrator.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file); // never a half-written file
}

function machineId() {
  for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) { try { return fs.readFileSync(f, 'utf8').trim(); } catch { /* next */ } }
  return '';
}

// The secret goes through stdin, never through the command line (other users can read those).
// Only .NET calls, no cmdlets from modules: started from PowerShell 7, Windows PowerShell
// inherits a module path that breaks ConvertTo-SecureString.
function dpapi(action, input) {
  const script = `$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::LoadWithPartialName('System.Security'); ` +
    `$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ` +
    `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${action === 'protect' ? 'Protect' : 'Unprotect'}($b,$null,'CurrentUser')))`;
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stdin = action === 'protect' ? Buffer.from(input, 'utf8').toString('base64') : input;
  const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], { input: stdin, encoding: 'utf8', timeout: 20000, windowsHide: true });
  const out = String(r.stdout || '').trim();
  if (r.status !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(out)) throw new Error('Windows could not protect the key');
  return action === 'protect' ? out : Buffer.from(out, 'base64').toString('utf8');
}

function createAiStore(dir, { platform = process.platform } = {}) {
  const configFile = path.join(dir, 'ai-config.json');
  const keyFile = path.join(dir, 'ai-secret.key');
  const snapDir = path.join(dir, 'snapshots');
  let cache = null; // decrypted settings, so Windows doesn't start PowerShell for every question

  function aesKey(create) {
    let secret;
    try { secret = fs.readFileSync(keyFile); } catch (e) {
      if (e.code !== 'ENOENT' || !create) throw e;
      secret = crypto.randomBytes(32); writePrivate(keyFile, secret);
    }
    return Buffer.from(crypto.hkdfSync('sha256', secret, machineId(), 'xplobox-ai-key', 32));
  }
  function protect(value) {
    if (platform === 'win32') { try { return { method: 'dpapi', data: dpapi('protect', value) }; } catch { /* PowerShell blocked by policy: use AES and say so */ } }
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', aesKey(true), iv);
    const data = Buffer.concat([c.update(value, 'utf8'), c.final()]);
    return { method: 'aes', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
  }
  function unprotect(box) {
    if (box.method === 'dpapi') return dpapi('unprotect', box.data);
    const d = crypto.createDecipheriv('aes-256-gcm', aesKey(false), Buffer.from(box.iv, 'base64'), { authTagLength: 16 });
    d.setAuthTag(Buffer.from(box.tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8');
  }

  // { provider, model, baseUrl, key, keyMethod, keyError } or null when nothing is set up.
  function load() {
    if (cache) return cache;
    let raw; try { raw = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return null; }
    const out = { provider: raw.provider, model: raw.model, baseUrl: raw.baseUrl || '', key: '', keyMethod: raw.key ? raw.key.method : null };
    if (raw.key) {
      try { out.key = unprotect(raw.key); }
      catch { out.keyError = 'The saved API key can\'t be read on this computer. Enter it again.'; }
    }
    return (cache = out);
  }
  function save({ provider, model, baseUrl, key }) {
    const box = key ? protect(key) : null;
    writePrivate(configFile, JSON.stringify({ provider, model, baseUrl: baseUrl || '', key: box }, null, 2));
    cache = { provider, model, baseUrl: baseUrl || '', key: key || '', keyMethod: box ? box.method : null };
    return cache;
  }
  function clear() {
    for (const f of [configFile, keyFile]) { try { fs.unlinkSync(f); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
    cache = null;
  }

  // ---- snapshots ----
  const prefix = (router) => `${String(router).replace(/[^A-Za-z0-9.-]/g, '_')}_`;
  const NAME = /^[A-Za-z0-9._-]{1,120}\.rsc$/;
  function listSnapshots(router) {
    let names; try { names = fs.readdirSync(snapDir); } catch { return []; }
    const p = prefix(router);
    return names.filter(n => NAME.test(n) && n.startsWith(p) && /^\d{8}-\d{6}-[0-9a-f]{4}\.rsc$/.test(n.slice(p.length))).map(name => {
      const st = fs.statSync(path.join(snapDir, name));
      return { name, size: st.size, time: st.mtime.toISOString() };
    }).sort((a, b) => b.name.localeCompare(a.name));
  }
  function saveSnapshot(router, text) {
    const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
    const name = `${prefix(router)}${stamp}-${crypto.randomBytes(2).toString('hex')}.rsc`;
    writePrivate(path.join(snapDir, name), text);
    for (const old of listSnapshots(router).slice(30)) { try { fs.unlinkSync(path.join(snapDir, old.name)); } catch { /* keep it */ } }
    return name;
  }
  function readSnapshot(router, name) {
    if (!listSnapshots(router).some(s => s.name === name)) return null; // also stops path tricks and other routers' files
    return fs.readFileSync(path.join(snapDir, name), 'utf8');
  }

  return { configFile, keyFile, snapDir, load, save, clear, listSnapshots, saveSnapshot, readSnapshot };
}

module.exports = { createAiStore };
