/*
 * Ollama: an AI on the person's own computer. Free, private, works without internet.
 *
 * Ollama also has an OpenAI-compatible address, but there the size of the question can't be set, and
 * its standard (about 4000 tokens on a normal PC) silently cuts off the start of what XploBox sends.
 * So XploBox uses Ollama's own address: /api/chat with options.num_ctx.
 */
'use strict';

const os = require('os');

const DEFAULT_URL = 'http://127.0.0.1:11434/v1';
const GB = 1024 ** 3;
// Small models that follow instructions well. gb: the download, about.
const MODELS = [
  { name: 'qwen3.5:9b', needs: 15, gb: '7', note: 'Better answers. For a computer with 16 GB of memory or more.' },
  { name: 'qwen3.5:4b', needs: 7, gb: '3.5', note: 'For a computer with 8 GB of memory.' },
];
const memoryGb = () => Math.round(Number(process.env.XPLOBOX_TEST_MEMORY_GB) || os.totalmem() / GB);
const suggestion = (mem = memoryGb()) => MODELS.find(m => mem >= m.needs) || null;

// How much one question may hold. More needs more memory, and time on a computer without graphics card.
const windowFor = (mem = memoryGb()) => (mem >= 15 ? 16384 : 8192);
const ANSWER = 1500; // tokens kept free for the answer
const dataRoom = () => (windowFor() - ANSWER - 3000) * 3; // characters of router data and help; 3000: instructions

const rootOf = (baseUrl) => String(baseUrl || process.env.XPLOBOX_OLLAMA_URL || DEFAULT_URL).replace(/\/+$/, '').replace(/\/v1$/, '');

async function ask(root, path, body, signal) {
  const res = await fetch(root + path, { method: body ? 'POST' : 'GET', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}), signal, redirect: 'error' });
  return res;
}

// Is it there, and what can it do? Never throws: "not running" is an answer.
async function look(baseUrl) {
  const root = rootOf(baseUrl), mem = memoryGb(), best = suggestion(mem);
  const base = { address: root, memoryGb: mem, suggestion: best, models: [], running: false, version: '' };
  try {
    const [v, t] = await Promise.all(['/api/version', '/api/tags'].map(p => ask(root, p, null, AbortSignal.timeout(2500)).then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))));
    const models = (Array.isArray(t.models) ? t.models : []).filter(m => m && typeof m.name === 'string' && m.name.length <= 120).map(m => ({ name: m.name, gb: Math.round((Number(m.size) || 0) / GB * 10) / 10 })).slice(0, 100);
    return { ...base, running: true, version: String(v.version || '').slice(0, 20), models };
  } catch { return base; }
}

// One JSON object per line.
async function* lines(res) {
  const dec = new TextDecoder(); let buf = '';
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    if (buf.length > 1024 * 1024) throw new Error('Ollama sent something unreadable.');
    const all = buf.split('\n'); buf = all.pop();
    for (const l of all) { let o; try { o = JSON.parse(l); } catch { continue; } if (o && typeof o === 'object') yield o; }
  }
  if (buf.trim()) { let o; try { o = JSON.parse(buf); } catch { return; } if (o && typeof o === 'object') yield o; }
}

/*
 * Downloads a model. onProgress({ status, done, total }) in bytes, at most a few times per second.
 * Stopping keeps what is there: Ollama goes on from there the next time.
 */
async function pull(baseUrl, model, { onProgress, signal }) {
  const res = await ask(rootOf(baseUrl), '/api/pull', { model, stream: true }, signal);
  if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error(String(b.error || `Ollama answered HTTP ${res.status}`).slice(0, 200)); }
  const parts = new Map(); let told = 0, ok = false;
  for await (const o of lines(res)) {
    if (o.error) throw new Error(String(o.error).slice(0, 200));
    if (o.digest && Number(o.total)) parts.set(o.digest, { total: Number(o.total), done: Math.max(Number(o.completed) || 0, parts.has(o.digest) ? parts.get(o.digest).done : 0) });
    if (o.status === 'success') ok = true;
    if (Date.now() - told < 300 && !ok) continue;
    told = Date.now(); let done = 0, total = 0; for (const p of parts.values()) { done += p.done; total += p.total; }
    onProgress({ status: String(o.status || '').slice(0, 80), done, total });
  }
  if (!ok) throw new Error('The download stopped before it was complete. Press the button again: it goes on where it stopped.');
}

const thinks = new Map(); // model → does it "think" first? That takes minutes on a normal PC, so it is switched off.
async function canThink(root, model, signal) {
  if (!thinks.has(`${root} ${model}`)) {
    let yes = false; try { const r = await ask(root, '/api/show', { model }, signal); yes = r.ok && ((await r.json()).capabilities || []).includes('thinking'); } catch { return false; }
    thinks.set(`${root} ${model}`, yes);
  }
  return thinks.get(`${root} ${model}`);
}

// The request for one answer. The caller reads it with `piece`.
async function chat(baseUrl, model, messages, signal) {
  const root = rootOf(baseUrl);
  return ask(root, '/api/chat', { model, messages, stream: true, keep_alive: '15m', options: { num_ctx: windowFor(), temperature: 0.2 }, ...(await canThink(root, model, signal) ? { think: false } : {}) }, signal);
}
// A line of the answer in the form ai-providers.js knows.
const piece = (o) => ({
  ...(o.error ? { error: { message: String(o.error) } } : {}),
  choices: [{ delta: { content: o.message && o.message.content }, finish_reason: o.done ? o.done_reason : null }],
  ...(o.done && Number.isFinite(o.prompt_eval_count) ? { usage: { prompt_tokens: o.prompt_eval_count, completion_tokens: o.eval_count } } : {}),
});

module.exports = { DEFAULT_URL, MODELS, look, pull, chat, lines, piece, suggestion, windowFor, dataRoom };
