// A fake OpenAI-compatible AI service. Replies come from a queue; every request is captured.
//   queue.push('text')                              streamed answer
//   queue.push({ status, headers, body })           HTTP error
'use strict';
const http = require('http');

function startMockAi() {
  const calls = [], queue = [];
  const s = http.createServer((req, res) => {
    let body = ''; req.on('data', d => { body += d; }); req.on('end', () => {
      calls.push({ url: req.url, auth: req.headers.authorization, body });
      if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end('{"data":[{"id":"mock-b"},{"id":"mock-a"}]}'); }
      const next = queue.shift() ?? 'OK';
      if (typeof next === 'object') { res.writeHead(next.status, { 'content-type': 'application/json', ...(next.headers || {}) }); return res.end(JSON.stringify(next.body || {})); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // small uneven pieces, so markers and characters are split between chunks
      const raw = Buffer.from([...next].reduce((a, c, i) => { if (i % 5 === 0) a.push(''); a[a.length - 1] += c; return a; }, []).map(p => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`).join('') + 'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\ndata: [DONE]\n\n');
      for (let i = 0; i < raw.length; i += 997) res.write(raw.subarray(i, i + 997));
      res.end();
    });
  });
  return new Promise(r => s.listen(0, '127.0.0.1', () => r({ calls, queue, url: `http://127.0.0.1:${s.address().port}/v1`, close: () => { s.closeAllConnections(); s.close(); } })));
}

// An answer with the machine-readable block XploBox expects at the end.
const block = (o, say = 'Here is the plan.') => `${say}\n\`\`\`xplobox\n${JSON.stringify(o)}\n\`\`\``;

module.exports = { startMockAi, block };
