'use strict';

// Deterministic mock Ollama server used by the automated test suite.
const http = require('node:http');

function createMockOllama() {
  const state = {
    active: 0,
    maxActive: 0,
    total: 0,
    completed: 0,
    aborted: 0,
    requests: [],
    replyCounter: 0,
    failedOnce500: false,
  };

  function reset() {
    state.active = 0;
    state.maxActive = 0;
    state.total = 0;
    state.completed = 0;
    state.aborted = 0;
    state.requests = [];
    state.replyCounter = 0;
    state.failedOnce500 = false;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/debug/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        active: state.active,
        maxActive: state.maxActive,
        total: state.total,
        completed: state.completed,
        aborted: state.aborted,
        requests: state.requests,
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/debug/reset') {
      reset();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method !== 'POST' || url.pathname !== '/api/chat') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body;
    try { body = JSON.parse(raw); } catch (_) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('bad json');
      return;
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system = messages.find((m) => m.role === 'system')?.content || '';
    const userMessages = messages.filter((m) => m.role === 'user');
    const lastUser = userMessages.length ? String(userMessages[userMessages.length - 1].content || '') : '';
    const requestIndex = state.total;
    state.total += 1;
    state.active += 1;
    if (state.active > state.maxActive) state.maxActive = state.active;
    state.requests.push({
      index: requestIndex,
      at: Date.now(),
      model: body.model,
      stream: body.stream,
      options: body.options || null,
      messages,
    });

    let finished = false;
    let clientClosed = false;
    res.on('close', () => {
      clientClosed = true;
      if (!finished) finish(true);
    });
    function finish(wasAborted) {
      if (finished) return;
      finished = true;
      state.active -= 1;
      if (wasAborted) state.aborted += 1;
      else state.completed += 1;
    }
    function wait(ms) {
      return new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        if (clientClosed || res.destroyed) { clearTimeout(t); resolve(); }
      });
    }
    function sendLine(obj) {
      if (clientClosed || res.destroyed || res.writableEnded) return false;
      try { res.write(JSON.stringify(obj) + '\n'); return true; } catch (_) { return false; }
    }
    function chunk(text) {
      return sendLine({ model: body.model || 'godcoder', message: { role: 'assistant', content: text }, done: false });
    }
    function endStream(extra = {}) {
      if (clientClosed || res.destroyed) return;
      sendLine({
        model: body.model || 'godcoder',
        message: { role: 'assistant', content: '' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: Math.ceil(system.length / 4) + 12,
        eval_count: 8,
        ...extra,
      });
      res.end();
      finish(false);
    }
    function endJson(status, obj) {
      if (clientClosed || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
      finish(false);
    }

    if (lastUser.includes('HTTP_500') && !state.failedOnce500) {
      state.failedOnce500 = true;
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('mock upstream failure');
      finish(false);
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-cache',
    });

    if (system.includes('You extract durable facts')) {
      chunk('```json\n["Prefers tabs over spaces", "Works on Minecraft Paper plugins", "my password is hunter2", "Prefers tabs over spaces", "Likes Rust"]\n```');
      endStream();
      return;
    }

    if (lastUser.includes('SLOW_STREAM')) {
      for (let i = 0; i < 60; i++) {
        await wait(80);
        if (clientClosed || res.destroyed) return;
        chunk(`slow-${i + 1} `);
      }
      endStream();
      return;
    }

    if (lastUser.includes('SLOW_QUEUE')) {
      for (let i = 0; i < 8; i++) {
        await wait(130);
        if (clientClosed || res.destroyed) return;
        chunk(`queue-${i + 1} `);
      }
      endStream();
      return;
    }

    if (lastUser.includes('ERR_MIDWAY')) {
      chunk('partial-before-error ');
      await wait(40);
      if (clientClosed || res.destroyed) return;
      sendLine({ error: 'mock stream failure' });
      res.end();
      finish(false);
      return;
    }

    if (lastUser.includes('XSS_TEST')) {
      const payload = [
        'Hello **bold** and `inline`.',
        '',
        '<script>window.__xss = 1</script>',
        '<img src=x onerror="window.__xss = 2">',
        '<svg onload="window.__xss = 3"></svg>',
        '',
        '[bad link](javascript:window.__xss=4)',
        '',
        '[good link](https://example.com/docs)',
        '',
        '<a href="javascript:window.__xss=5" onclick="window.__xss=6">click me</a>',
        '',
        '<div id="xss-div" style="color:red" onclick="window.__xss=7">clobber</div>',
        '',
        '```js',
        'const payload = "<img src=x onerror=window.__xss=8>";',
        'console.log(payload);',
        '```',
        '',
        '1. First item',
        '2. Second item',
      ].join('\n');
      chunk(payload.slice(0, 90));
      await wait(20);
      chunk(payload.slice(90, 260));
      await wait(20);
      chunk(payload.slice(260));
      endStream();
      return;
    }

    if (lastUser.includes('HTML_PREVIEW_TEST')) {
      const payload = [
        'Here is a small page:',
        '',
        '```html',
        '<!DOCTYPE html>',
        '<html><head><title>demo</title></head>',
        '<body style="font-family:sans-serif">',
        '<h1 id="pv-head">Hello preview</h1>',
        '<script>console.log("pv-ran"); document.body.style.background = "#eef";</script>',
        '</body></html>',
        '```',
      ].join('\n');
      chunk(payload);
      endStream();
      return;
    }

    if (lastUser.includes('MARKDOWN_PARTS')) {
      chunk('## Heading\n\n');
      await wait(30);
      chunk('Python example:\n\n```python\ndef add(a, b):\n    return a + b\n```\n\n');
      await wait(30);
      chunk('| A | B |\n| - | - |\n| 1 | 2 |\n');
      endStream();
      return;
    }

    state.replyCounter += 1;
    const hasMemory = system.includes('Saved facts about the user');
    const callMe = /Address the user as "([^"]+)"/.exec(system);
    const replyText = [
      `mock-reply-${state.replyCounter}`,
      hasMemory ? 'memory=present' : 'memory=absent',
      callMe ? `call=${callMe[1]}` : 'call=none',
    ].join(' ');
    chunk(replyText);
    endStream();
  });

  return {
    server,
    state,
    reset,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve(server.address().port));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { createMockOllama };

if (require.main === module) {
  const port = Number(process.env.MOCK_OLLAMA_PORT || 18435);
  const mock = createMockOllama();
  mock.listen(port).then((p) => console.log(`mock ollama listening on 127.0.0.1:${p}`));
}
