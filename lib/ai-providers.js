/*
 * One client for every AI provider (item 21a).
 *
 * Gemini, Groq, OpenRouter, Vercel AI Gateway and Ollama all accept the OpenAI "chat
 * completions" format, so there is a single request/stream implementation and a table of
 * base URLs. docs/AI.md says where each URL and default model comes from.
 *
 * The key goes only to the chosen provider's own address, in the Authorization header:
 * redirects are refused, and no error message ever contains the key.
 */
'use strict';

const net = require('net');
const dns = require('dns');
const ollama = require('./ollama.js');

const PROVIDERS = {
  gemini: {
    name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true, recommended: true,
    model: 'gemini-flash-lite-latest', models: ['gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.5-flash-lite'],
    keyUrl: 'https://aistudio.google.com/apikey',
    note: 'Has a free tier with daily limits. On the free tier Google may use what you send to improve its products.',
  },
  groq: {
    name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true,
    model: 'openai/gpt-oss-120b', models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
    keyUrl: 'https://console.groq.com/keys',
    note: 'Has a free plan with limits per minute and per day.',
  },
  openrouter: {
    name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true,
    model: 'openrouter/free', models: ['openrouter/free'],
    keyUrl: 'https://openrouter.ai/settings/keys',
    note: 'Models ending in ":free" cost nothing but have low daily limits. The company behind a free model may keep what you send.',
  },
  vercel: {
    name: 'Vercel AI Gateway', baseUrl: 'https://ai-gateway.vercel.sh/v1', needsKey: true,
    model: 'openai/gpt-oss-120b', models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
    keyUrl: 'https://vercel.com/docs/ai-gateway',
    note: 'Uses the credit on your Vercel account. The free credit covers only some models; after that it costs money.',
  },
  ollama: {
    name: 'Ollama (on your own computer)', baseUrl: process.env.XPLOBOX_OLLAMA_URL || ollama.DEFAULT_URL, needsKey: false, editableUrl: true, local: true,
    model: 'qwen3.5:4b', models: ['qwen3.5:4b', 'qwen3.5:9b'],
    keyUrl: 'https://ollama.com/download',
    note: 'Private and free: nothing leaves your network. Needs a computer with enough memory, and small models make more mistakes.',
  },
  custom: {
    name: 'Other (OpenAI-compatible)', baseUrl: '', needsKey: false, editableUrl: true,
    model: '', models: [], keyUrl: '',
    note: 'Any service with an OpenAI-compatible address. Check its own privacy terms and prices.',
  },
};

const MAX_REPLY = 64 * 1024;        // characters of answer text
const TIMEOUT_MS = 120 * 1000, LOCAL_TIMEOUT_MS = 10 * 60 * 1000; // a PC without a fast graphics card needs minutes

class AiError extends Error {
  // status: HTTP status XploBox answers with. Never 401: that would look like an expired router login.
  constructor(message, code, status = 502) { super(message); this.code = code; this.status = status; }
}

function addressKind(address) {
  const a = String(address || '').toLowerCase().replace(/^::ffff:/, '');
  if (net.isIPv4(a)) {
    const [x, y] = a.split('.').map(Number);
    if ((x === 169 && y === 254) || x === 0 || x >= 224) return 'blocked'; // link-local = cloud metadata services
    if (x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127)) return 'private';
    return 'public';
  }
  if (net.isIPv6(a)) {
    if (/^fe[89ab]/.test(a) || /^ff/.test(a) || a === '::') return 'blocked';
    if (a === '::1' || /^f[cd]/.test(a)) return 'private';
    return 'public';
  }
  return 'blocked';
}

// Checks a base URL typed by the user. Plain http only to this computer or the local network,
// because the key and the router data would travel unencrypted.
async function checkBaseUrl(value) {
  let u;
  try { u = new URL(String(value || '').trim()); } catch { throw new AiError('The address must look like https://example.com/v1', 'url', 400); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) throw new AiError('The address must be a plain http(s) address without a user name, "?" or "#"', 'url', 400);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (net.isIP(host)) addresses = [host];
  else {
    try { addresses = (await dns.promises.lookup(host, { all: true })).map(x => x.address); }
    catch { if (u.protocol === 'https:') return u.href.replace(/\/+$/, ''); throw new AiError(`Can't find the address "${host}"`, 'url', 400); }
  }
  const kinds = addresses.map(addressKind);
  if (kinds.includes('blocked')) throw new AiError('That address is not allowed', 'url', 400);
  if (u.protocol === 'http:' && kinds.some(k => k !== 'private')) throw new AiError('Use https:// for an address on the internet. Plain http:// is only for this computer or your own network.', 'url', 400);
  return u.href.replace(/\/+$/, '');
}

const scrub = (text, key) => { let t = String(text || ''); if (key) t = t.split(key).join('***'); return t; };

// Turn a provider's HTTP error into something a person can act on.
async function httpError(res, { name, model, key }) {
  let detail = '';
  try {
    const raw = (await res.text()).slice(0, 4000);
    let b = JSON.parse(raw); if (Array.isArray(b)) b = b[0];
    detail = (b && b.error && (b.error.message || (typeof b.error === 'string' && b.error))) || b.message || '';
  } catch { /* not JSON: don't show a web page to the user */ }
  detail = scrub(detail, key).replace(/\s+/g, ' ').trim().slice(0, 200);
  const more = detail ? ` (${name} says: ${detail})` : '';
  const s = res.status;
  if (s === 401 || s === 403 || (s === 400 && /api[ _-]?key/i.test(detail))) return new AiError(`${name} did not accept the API key. Check it in Settings → AI assistant.${more}`, 'key');
  if (s === 402) return new AiError(`${name} says there is no credit left on your account. Add credit there or choose a free model.${more}`, 'quota', 429);
  if (s === 429) {
    const wait = parseInt(res.headers.get('retry-after'), 10);
    return new AiError(`You have reached ${name}'s limit for now.${wait > 0 ? ` Try again in ${wait < 90 ? `${wait} seconds` : `${Math.ceil(wait / 60)} minutes`}.` : ' Free plans have limits per minute and per day: wait a minute, and if it still fails try tomorrow, or choose another model.'}${more}`, 'quota', 429);
  }
  if (s === 404) return new AiError(`${name} doesn't know the model "${model}". Choose another one in Settings → AI assistant.${more}`, 'model');
  if (s === 413 || (s === 400 && /context|too (long|large)|maximum.*token/i.test(detail))) return new AiError(`The question was too long for this model. Clear the conversation or choose a bigger model.${more}`, 'size');
  if (s >= 500) return new AiError(`${name} has a problem right now (HTTP ${s}). Try again in a minute.${more}`, 'provider');
  const e = new AiError(`${name} refused the request (HTTP ${s}).${more}`, 'provider'); e.detail = detail; e.http = s; return e;
}

async function request(cfg, path, init, signal) {
  const p = PROVIDERS[cfg.provider];
  const base = p.editableUrl ? await checkBaseUrl(cfg.baseUrl) : p.baseUrl;
  const headers = { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}) };
  try {
    return await fetch(base + path, { ...init, headers, signal, redirect: 'error' }); // a redirect could carry the key elsewhere
  } catch (e) { throw networkError(e, cfg, signal); }
}

function networkError(e, cfg, signal) {
  if (e instanceof AiError) return e;
  const name = PROVIDERS[cfg.provider].name;
  if (signal && signal.aborted) return signal.reason && signal.reason.name === 'TimeoutError' ? new AiError(`${name} did not finish within ${cfg.provider === 'ollama' ? '10' : '2'} minutes.`, 'timeout', 504) : new AiError('Stopped.', 'stopped', 499);
  const code = (e.cause && e.cause.code) || e.code || '';
  if (cfg.provider === 'ollama' && code === 'ECONNREFUSED') return new AiError('Ollama is not running. Start it on the computer that runs XploBox and try again.', 'offline');
  return new AiError(`Can't reach ${name}${code ? ` (${code})` : ''}. Is the internet connection up? The rest of XploBox works without it.`, 'offline');
}

/*
 * Ask the model. Calls onText(piece) while the answer arrives.
 * Returns { text, usage: { input, output } | null, truncated }.
 */
async function chat(cfg, messages, { onStart, onText, signal } = {}) {
  const own = cfg.provider === 'ollama', timeout = AbortSignal.timeout(own ? LOCAL_TIMEOUT_MS : TIMEOUT_MS);
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const info = { name: PROVIDERS[cfg.provider].name, model: cfg.model, key: cfg.key };
  const send = (extra) => request(cfg, '/chat/completions', { method: 'POST', body: JSON.stringify({ model: cfg.model, messages, stream: true, ...extra }) }, sig);
  let res, native = false;
  if (own) {
    const base = await checkBaseUrl(cfg.baseUrl);
    try { res = await ollama.chat(base, cfg.model, messages, sig); } catch (e) { throw networkError(e, cfg, signal); }
    native = !(res.status === 404 && !/not found/i.test(await res.clone().text())); // something else that only speaks the OpenAI way
  }
  if (!native) res = await send({ stream_options: { include_usage: true } });
  if (!res.ok) {
    let err = await httpError(res, info);
    // The token count is optional: some services don't know the option.
    if (err.http && err.http < 500 && /stream_options|include_usage/i.test(err.detail)) { res = await send({}); err = res.ok ? null : await httpError(res, info); }
    if (err) throw err;
  }
  if (onStart) onStart();

  let text = '', usage = null, truncated = false;
  const take = (o) => {
    if (!o || typeof o !== 'object') return;
    if (o.error) throw new AiError(`${info.name} stopped: ${scrub(o.error.message || 'unknown error', cfg.key).slice(0, 200)}`, o.error.code === 429 ? 'quota' : 'provider');
    const c = o.choices && o.choices[0];
    const piece = c && ((c.delta && c.delta.content) || (c.message && c.message.content));
    if (typeof piece === 'string' && piece) {
      const room = MAX_REPLY - text.length;
      if (piece.length > room) truncated = true;
      const p = piece.slice(0, Math.max(0, room));
      if (p) { text += p; if (onText) onText(p); }
    }
    if (c && c.finish_reason === 'length') truncated = true;
    const u = o.usage || (o.x_groq && o.x_groq.usage);
    if (u && Number.isFinite(u.prompt_tokens)) usage = { input: u.prompt_tokens, output: u.completion_tokens || 0 };
  };
  try {
    if (native) { for await (const o of ollama.lines(res)) { take(ollama.piece(o)); if (truncated && text.length >= MAX_REPLY) break; } }
    else if (/application\/json/i.test(res.headers.get('content-type') || '')) take(await res.json()); // a service that ignores "stream"
    else {
      const dec = new TextDecoder(); let buf = '';
      const line = (l) => { const m = /^data:\s?(.*)$/.exec(l.replace(/\r$/, '')); if (!m || m[1].trim() === '[DONE]') return; let o; try { o = JSON.parse(m[1]); } catch { return; } take(o); };
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        if (buf.length > 1024 * 1024) throw new AiError(`${info.name} sent something unreadable.`, 'provider');
        const lines = buf.split('\n'); buf = lines.pop(); lines.forEach(line);
        if (truncated && text.length >= MAX_REPLY) break;
      }
      if (buf) line(buf);
    }
  } catch (e) { throw networkError(e, cfg, sig); }
  if (!text.trim()) throw new AiError(`${info.name} sent an empty answer. Try again or choose another model.`, 'empty');
  return { text, usage, truncated };
}

// Names of the models the account can use (only for the suggestions list).
async function listModels(cfg) {
  const res = await request(cfg, '/models', { method: 'GET' }, AbortSignal.timeout(15000));
  if (!res.ok) throw await httpError(res, { name: PROVIDERS[cfg.provider].name, model: cfg.model, key: cfg.key });
  let b; try { b = await res.json(); } catch { throw new AiError('The list of models was unreadable.', 'provider'); }
  return (Array.isArray(b.data) ? b.data : []).map(m => String((m && m.id) || '').replace(/^models\//, '')).filter(x => x && x.length <= 120).sort().slice(0, 500);
}

module.exports = { PROVIDERS, AiError, chat, listModels, checkBaseUrl, addressKind };
