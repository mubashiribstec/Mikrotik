// A fake Ollama (the AI on one's own computer): version, models, download, chat.
'use strict';
const http = require('http');

function startMockOllama() {
  const calls = [], state = { models: ['llama3.2:latest'], thinking: ['qwen3.5:4b'], reply: 'OK', pull: null, slow: 0 };
  const s = http.createServer((req, res) => {
    let raw = ''; req.on('data', d => { raw += d; }); req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : null; calls.push({ url: req.url, body, auth: req.headers.authorization });
      const json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/api/version') return json({ version: '0.12.3' });
      if (req.url === '/api/tags') return json({ models: state.models.map(name => ({ name, model: name, size: 3.4 * 1024 ** 3, details: {} })) });
      if (req.url === '/api/show') return state.models.includes(body.model) ? json({ capabilities: ['completion', ...(state.thinking.includes(body.model) ? ['thinking'] : [])] }) : json({ error: 'model not found' }, 404);
      if (req.url === '/v1/models') return json({ data: state.models.map(id => ({ id })) });
      if (req.url === '/api/pull') {
        if (state.pull) return json({ error: state.pull }, 500);
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        const total = 1000;
        for (const l of [{ status: 'pulling manifest' }, ...[100, 500, 1000].map(completed => ({ status: 'pulling aa', digest: 'sha256:aa', total, completed })), { status: 'verifying sha256 digest' }, { status: 'success' }]) { if (res.destroyed) return; res.write(`${JSON.stringify(l)}\n`); await new Promise(r => setTimeout(r, state.slow)); }
        state.models.push(body.model); return res.end();
      }
      if (req.url === '/api/chat') {
        if (!state.models.includes(body.model)) return json({ error: `model "${body.model}" not found, try pulling it first` }, 404);
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        for (const p of state.reply.match(/[\s\S]{1,7}/g) || []) res.write(`${JSON.stringify({ model: body.model, message: { role: 'assistant', content: p }, done: false })}\n`);
        return res.end(`${JSON.stringify({ model: body.model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 900, eval_count: 20 })}\n`);
      }
      json({ error: 'not found' }, 404);
    });
  });
  return new Promise(r => s.listen(0, '127.0.0.1', () => r({ calls, state, url: `http://127.0.0.1:${s.address().port}/v1`, close: () => { s.closeAllConnections(); s.close(); } })));
}
module.exports = { startMockOllama };
