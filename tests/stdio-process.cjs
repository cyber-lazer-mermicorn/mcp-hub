const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const entry = 'dist/stdio/stdio.js';
test('stdio client discovers real schemas and executes confined file tool', { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-stdio-'));
  writeFileSync(join(root, 'sample.txt'), 'hello from real MCP');
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token', MCP_READ_ROOT: root },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => { child.kill(); rmSync(root, { recursive: true, force: true }); });
  let id = 0;
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const rpc = async (method, params) => {
    const expected = ++id;
    send({ id: expected, method, params });
    const line = await lines.next();
    assert.equal(line.done, false, 'server exited before replying');
    const value = JSON.parse(line.value);
    assert.equal(value.id, expected);
    assert.equal(value.jsonrpc, '2.0');
    return value;
  };
  assert.equal((await rpc('tools/list')).error.code, -32002);
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'integration-test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.deepEqual(init.result.capabilities.tools, {});
  send({ method: 'notifications/initialized' });
  const listed = (await rpc('tools/list')).result.tools;
  assert.equal(listed.length, 9);
  const read = listed.find(tool => tool.name === 'read_file');
  assert.equal(read.inputSchema.type, 'object');
  assert.ok(read.inputSchema.required.includes('path'));
  assert.equal(read.inputSchema.properties.path.type, 'string');
  const success = (await rpc('tools/call', { name: 'read_file', arguments: { path: 'sample.txt' } })).result;
  assert.equal(success.isError, false);
  assert.equal(JSON.parse(success.content[0].text).content, 'hello from real MCP');
  const rejected = (await rpc('tools/call', { name: 'read_file', arguments: { path: '../outside' } })).result;
  assert.equal(rejected.isError, true);
  assert.equal((await rpc('tools/call', { name: 'missing' })).error.code, -32602);
  assert.equal((await rpc('unknown')).error.code, -32601);
  assert.deepEqual((await rpc('ping')).result, {});
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});

test('stdio rejects missing launch authorization and oversized frames', { timeout: 15000 }, () => {
  const missing = spawnSync(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: '' }, input: '', encoding: 'utf8', timeout: 5000,
  });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  const oversized = spawnSync(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token' }, input: 'x'.repeat(1024 * 1024 + 1) + '\n',
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(oversized.status, 1);
  assert.equal(oversized.stdout, '');
});

test('stdio preserves frame boundaries at the exact byte limit and after reuse', { timeout: 15000 }, () => {
  const prefix = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"padding":"';
  const suffix = '"}}';
  const frame = prefix + 'x'.repeat(1024 * 1024 - Buffer.byteLength(prefix + suffix)) + suffix;
  const next = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
  const result = spawnSync(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token' },
    input: frame + '\n' + next + '\n', encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').map(JSON.parse), [
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: 2, result: {} },
  ]);
});

test('stdio assembles fragmented UTF-8 and rejects a truncated final frame', { timeout: 15000 }, async t => {
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => child.kill());
  const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: '🌈', method: 'ping' }) + '\n');
  for (const byte of payload) {
    await new Promise((resolve, reject) => child.stdin.write(Buffer.from([byte]), error => error ? reject(error) : resolve()));
  }
  const response = await lines.next();
  assert.equal(response.done, false);
  assert.deepEqual(JSON.parse(response.value), { jsonrpc: '2.0', id: '🌈', result: {} });
  child.stdin.end('{"jsonrpc":');
  assert.deepEqual(await exit, [1, null]);
});

test('modern stateless requests require valid metadata on each call', { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-modern-'));
  writeFileSync(join(root, 'sample.txt'), 'modern direct call');
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token', MCP_READ_ROOT: root },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => { child.kill(); rmSync(root, { recursive: true, force: true }); });
  let id = 0;
  const rpc = async (method, params) => {
    const expected = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: expected, method, params }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false);
    const value = JSON.parse(line.value);
    assert.equal(value.id, expected);
    return value;
  };
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'raw-modern-test', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const good = await rpc('tools/call', { _meta: meta, name: 'read_file', arguments: { path: 'sample.txt' } });
  assert.equal(good.result.resultType, 'complete');
  assert.equal(JSON.parse(good.result.content[0].text).content, 'modern direct call');
  assert.equal((await rpc('tools/list')).error.code, -32002);
  assert.equal((await rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } })).error.code, -32602);
  const unsupported = await rpc('tools/list', { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
  assert.equal(unsupported.error.code, -32022);
  assert.deepEqual(unsupported.error.data.supported, ['2026-07-28']);
  const discovery = (await rpc('server/discover', { _meta: meta })).result;
  assert.equal(discovery.resultType, 'complete');
  assert.deepEqual(discovery.supportedVersions, ['2026-07-28']);
  assert.equal(discovery._meta['io.modelcontextprotocol/serverInfo'].name, 'mermicorn-mcp-hub');
  const listed = (await rpc('tools/list', { _meta: meta })).result;
  assert.equal(listed.resultType, 'complete');
  assert.equal(listed.tools.length, 9);
  assert.equal(listed._meta['io.modelcontextprotocol/serverInfo'].name, 'mermicorn-mcp-hub');
  const anonymous = await rpc('tools/list', { _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  } });
  assert.equal(anonymous.result.tools.length, 9);
  const denied = (await rpc('tools/call', { _meta: meta, name: 'read_file', arguments: { path: '../outside' } })).result;
  assert.equal(denied.isError, true);
  assert.equal(denied.resultType, 'complete');
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});

test('Supabase insert requires one returned row and never replays uncertain writes', { timeout: 15000 }, async t => {
  const { createServer } = require('node:http');
  const replies = [[], {}, [null], [{ id: 1 }, { id: 2 }], [{ id: 42, name: 'fixture' }]];
  const requests = [];
  const http = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    requests.push({ method: req.method, url: req.url, prefer: req.headers.prefer,
      body: JSON.parse(Buffer.concat(parts).toString()) });
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(replies[requests.length - 1] ?? []));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token',
      SUPABASE_URL: 'http://127.0.0.1:' + http.address().port,
      SUPABASE_ANON_KEY: 'test-only-key', SUPABASE_MCP_ALLOWED_TABLES: 'items' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => { child.kill(); http.closeAllConnections(); http.close(); });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const results = [];
  for (let id = 1; id <= replies.length; id++) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { _meta: meta, name: 'supabase_insert', arguments: { table: 'items', data: { name: 'fixture' } } } }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    results.push(response.result);
  }
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  assert.equal(requests.length, replies.length);
  for (const request of requests) {
    assert.deepEqual(request, { method: 'POST', url: '/rest/v1/items',
      prefer: 'return=representation', body: { name: 'fixture' } });
  }
  assert.deepEqual(results.map(result => result.isError), [true, true, true, true, false]);
  for (const result of results.slice(0, -1)) {
    assert.equal(result.content[0].text, 'Tool execution failed');
  }
  assert.deepEqual(JSON.parse(results.at(-1).content[0].text), {
    success: true, inserted: { id: 42, name: 'fixture' }, error: null,
  });
});

test('Supabase SELECT accepts only bounded arrays of rows', { timeout: 15000 }, async t => {
  const { createServer } = require('node:http');
  const replies = [[null], [7], [[1]], [{ id: 1 }, { id: 2 }, { id: 3 }], [], [{ id: 42 }, { id: 43 }]];
  const requests = [];
  const http = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(replies[requests.length - 1] ?? []));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token',
      SUPABASE_URL: 'http://127.0.0.1:' + http.address().port,
      SUPABASE_ANON_KEY: 'test-only-key', SUPABASE_MCP_ALLOWED_TABLES: 'items' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => { child.kill(); http.closeAllConnections(); http.close(); });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const results = [];
  for (let id = 1; id <= replies.length; id++) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { _meta: meta, name: 'supabase_query', arguments: { table: 'items', limit: 2 } } }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    results.push(response.result);
  }
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  assert.equal(requests.length, replies.length);
  for (const request of requests) {
    assert.equal(request.method, 'GET');
    const url = new URL(request.url, 'http://localhost');
    assert.equal(url.pathname, '/rest/v1/items');
    assert.equal(url.searchParams.get('limit'), '2');
  }
  assert.deepEqual(results.map(result => result.isError), [true, true, true, true, false, false]);
  assert.deepEqual(JSON.parse(results[4].content[0].text), { rows: [], count: 0, error: null });
  assert.deepEqual(JSON.parse(results[5].content[0].text), {
    rows: [{ id: 42 }, { id: 43 }], count: 2, error: null,
  });
});

test('Supabase response byte cap applies before parsing to both success and error bodies', { timeout: 20000 }, async t => {
  const { createServer } = require('node:http');
  const { gzipSync } = require('node:zlib');
  const cap = 1024 * 1024;
  const exact = '[{"id":42,"padding":"' + 'x'.repeat(cap - Buffer.byteLength('[{"id":42,"padding":""}]')) + '"}]';
  assert.equal(Buffer.byteLength(exact), cap);
  const over = exact + ' ';
  const replies = [
    { status: 200, body: over },
    { status: 201, body: over, gzip: true },
    { status: 400, body: over },
    { status: 200, body: exact },
    { status: 201, body: '[{"id":42}]' },
    { status: 200, body: exact, gzip: true },
    { status: 400, body: 'private-provider-body' },
  ];
  const requests = [];
  const http = createServer(async (req, res) => {
    for await (const _ of req) { /* consume request */ }
    requests.push(req.method);
    const reply = replies[requests.length - 1];
    if (!reply) { res.writeHead(500); res.end(); return; }
    res.writeHead(reply.status, { 'Content-Type': 'application/json',
      ...(reply.gzip ? { 'Content-Encoding': 'gzip' } : {}) });
    // No Content-Length: the decoded stream must enforce its own bound.
    if (reply.gzip) res.end(gzipSync(reply.body));
    else { res.write(reply.body.slice(0, 65536)); res.end(reply.body.slice(65536)); }
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token',
      SUPABASE_URL: 'http://127.0.0.1:' + http.address().port,
      SUPABASE_ANON_KEY: 'test-only-key', SUPABASE_MCP_ALLOWED_TABLES: 'items' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => { child.kill(); http.closeAllConnections(); http.close(); });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const results = [];
  for (let id = 1; id <= replies.length; id++) {
    const insert = id === 2 || id === 5;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { _meta: meta, name: insert ? 'supabase_insert' : 'supabase_query',
        arguments: insert ? { table: 'items', data: { id: 42 } } : { table: 'items', limit: 1 } } }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    results.push(response.result);
  }
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(requests, ['GET', 'POST', 'GET', 'GET', 'POST', 'GET', 'GET']);
  assert.deepEqual(results.map(result => result.isError), [true, true, true, false, false, false, true]);
  assert.equal(results[0].content[0].text, 'Supabase response exceeds 1 MiB');
  assert.equal(results[1].content[0].text, 'Supabase insert acknowledgment exceeds 1 MiB; write may have committed; do not retry blindly');
  assert.equal(results[2].content[0].text, 'Supabase response exceeds 1 MiB');
  assert.equal(results[6].content[0].text, 'Tool execution failed');
  assert.deepEqual(JSON.parse(results[5].content[0].text), JSON.parse(results[3].content[0].text));
  assert.equal(JSON.parse(results[3].content[0].text).rows[0].padding.length,
    cap - Buffer.byteLength('[{"id":42,"padding":""}]'));
  assert.deepEqual(JSON.parse(results[4].content[0].text), { success: true, inserted: { id: 42 }, error: null });
});


test('Supabase never follows provider redirects or forwards requests outside the approved endpoint', { timeout: 15000 }, async t => {
  const { createServer } = require('node:http');
  const redirected = [];
  const sink = createServer(async (req, res) => {
    for await (const _ of req) { /* synthetic fixture only */ }
    redirected.push(req.method);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[{"id":42}]');
  });
  sink.listen(0, '127.0.0.1');
  await once(sink, 'listening');
  const requests = [];
  const http = createServer(async (req, res) => {
    for await (const _ of req) { /* consume request */ }
    requests.push({ method: req.method, url: req.url, apikey: req.headers.apikey,
      authorization: req.headers.authorization, prefer: req.headers.prefer });
    if (requests.length <= 4) {
      res.writeHead([302, 307, 301, 308][requests.length - 1], {
        Location: 'http://127.0.0.1:' + sink.address().port + '/unapproved?token=synthetic-location-token',
      });
      res.end('private-provider-body');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[{"id":42}]');
    }
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token',
      SUPABASE_URL: 'http://127.0.0.1:' + http.address().port,
      SUPABASE_ANON_KEY: 'test-only-key', SUPABASE_MCP_ALLOWED_TABLES: 'items' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => {
    child.kill();
    http.closeAllConnections(); http.close();
    sink.closeAllConnections(); sink.close();
  });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const results = [];
  for (let id = 1; id <= 6; id++) {
    const insert = id % 2 === 0;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { _meta: meta, name: insert ? 'supabase_insert' : 'supabase_query',
        arguments: insert ? { table: 'items', data: { id: 42 } } : { table: 'items', limit: 1 } } }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    results.push(response.result);
  }
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(requests, Array.from({ length: 6 }, (_, i) => ({
    method: i % 2 === 0 ? 'GET' : 'POST',
    url: i % 2 === 0 ? '/rest/v1/items?select=*&limit=1' : '/rest/v1/items',
    apikey: 'test-only-key', authorization: 'Bearer test-only-key',
    prefer: i % 2 === 0 ? undefined : 'return=representation',
  })));
  for (const status of [302, 307, 301, 308]) {
    assert.ok(diagnostics.includes('status=' + status + ' location_origin=different'));
  }
  assert.ok(!diagnostics.includes('synthetic-location-token'));
  assert.ok(!diagnostics.includes('test-only-key'));
  assert.deepEqual(redirected, []);
  assert.deepEqual(results.map(result => result.isError), [true, true, true, true, false, false]);
  assert.equal(results[0].content[0].text, 'Supabase provider redirect refused');
  assert.equal(results[1].content[0].text, 'Supabase insert redirect refused; write may have committed; do not retry blindly');
  assert.equal(results[2].content[0].text, 'Supabase provider redirect refused');
  assert.equal(results[3].content[0].text, 'Supabase insert redirect refused; write may have committed; do not retry blindly');
  assert.deepEqual(JSON.parse(results[4].content[0].text), { rows: [{ id: 42 }], count: 1, error: null });
  assert.deepEqual(JSON.parse(results[5].content[0].text), { success: true, inserted: { id: 42 }, error: null });
});


test('Supabase deadline bounds header and body waits without replaying writes', { timeout: 15000 }, async t => {
  const { createServer } = require('node:http');
  const requests = [];
  const timers = new Set();
  const http = createServer(async (req, res) => {
    for await (const _ of req) { /* synthetic fixture */ }
    requests.push(req.method);
    const n = requests.length;
    if (n <= 2) {
      // First delay headers, then delay a partial response body. Without the
      // configured deadline both calls finish successfully, failing the test.
      if (n === 2) {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.write('[{"id":');
      }
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!res.destroyed) res.end(n === 2 ? '42}]' : '[{"id":42}]');
      }, 1500);
      timers.add(timer);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[{"id":42}]');
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, MCP_API_TOKEN: 'test-only-token',
      SUPABASE_URL: 'http://127.0.0.1:' + http.address().port,
      SUPABASE_ANON_KEY: 'test-only-key', SUPABASE_MCP_ALLOWED_TABLES: 'items',
      SUPABASE_MCP_TIMEOUT_MS: '500' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => {
    child.kill(); for (const timer of timers) clearTimeout(timer);
    http.closeAllConnections(); http.close();
  });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const results = [];
  for (let id = 1; id <= 4; id++) {
    const insert = id % 2 === 0;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { _meta: meta, name: insert ? 'supabase_insert' : 'supabase_query',
        arguments: insert ? { table: 'items', data: { id: 42 } } : { table: 'items', limit: 1 } } }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    results.push(response.result);
  }
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(requests, ['GET', 'POST', 'GET', 'POST']);
  assert.deepEqual(results.map(result => result.isError), [true, true, false, false]);
  assert.equal(results[0].content[0].text, 'Supabase query deadline exceeded');
  assert.equal(results[1].content[0].text, 'Supabase insert deadline exceeded; write may have committed; do not retry blindly');
  assert.deepEqual(JSON.parse(results[2].content[0].text), { rows: [{ id: 42 }], count: 1, error: null });
  assert.deepEqual(JSON.parse(results[3].content[0].text), { success: true, inserted: { id: 42 }, error: null });
});


test('Invalid Supabase deadline configuration fails explicitly without contacting provider', { timeout: 20000 }, async t => {
  const { createServer } = require('node:http');
  let requests = 0;
  const http = createServer((req, res) => {
    requests++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[{"id":42}]');
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => { http.closeAllConnections(); http.close(); });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  for (const timeout of ['99', '60001', '1.5', 'NaN', '', '0x100', '1e3']) {
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, MCP_API_TOKEN: 'test-only-token',
        SUPABASE_URL: 'http://127.0.0.1:' + http.address().port,
        SUPABASE_ANON_KEY: 'test-only-key', SUPABASE_MCP_ALLOWED_TABLES: 'items',
        SUPABASE_MCP_TIMEOUT_MS: timeout },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exit = once(child, 'exit');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    t.after(() => child.kill());
    for (const [id, name, args] of [
      [1, 'supabase_query', { table: 'items', limit: 1 }],
      [2, 'supabase_insert', { table: 'items', data: { id: 42 } }],
    ]) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
        params: { _meta: meta, name, arguments: args } }) + '\n');
      const line = await lines.next();
      assert.equal(line.done, false);
      const response = JSON.parse(line.value);
      assert.equal(response.id, id);
      assert.equal(response.result?.isError, true);
      assert.equal(response.result.content[0].text,
        'SUPABASE_MCP_TIMEOUT_MS must be an integer from 100 to 60000');
    }
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
  }
  assert.equal(requests, 0);
});


test('Unsafe Supabase provider URLs fail before any provider request', { timeout: 20000 }, async t => {
  const { createServer } = require('node:http');
  let requests = 0;
  const http = createServer((req, res) => {
    requests++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[{"id":42}]');
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => { http.closeAllConnections(); http.close(); });
  const port = http.address().port;
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  for (const url of ['http://0.0.0.0:' + port, 'http://user:synthetic-password@127.0.0.1:' + port,
    'ftp://127.0.0.1:' + port, 'not a URL']) {
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, MCP_API_TOKEN: 'test-only-token',
        SUPABASE_URL: url, SUPABASE_ANON_KEY: 'test-only-key',
        SUPABASE_MCP_ALLOWED_TABLES: 'items', SUPABASE_MCP_TIMEOUT_MS: '500' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exit = once(child, 'exit');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    t.after(() => child.kill());
    for (const [id, name, args] of [
      [1, 'supabase_query', { table: 'items', limit: 1 }],
      [2, 'supabase_insert', { table: 'items', data: { id: 42 } }],
    ]) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
        params: { _meta: meta, name, arguments: args } }) + '\n');
      const line = await lines.next();
      assert.equal(line.done, false);
      const response = JSON.parse(line.value);
      assert.equal(response.id, id);
      assert.equal(response.result?.isError, true);
      assert.equal(response.result.content[0].text,
        'SUPABASE_URL must use HTTPS or literal loopback HTTP and must not contain user credentials');
    }
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
  }
  assert.equal(requests, 0);
});


test('Supabase literal IPv6 loopback supports query and insert through compiled MCP', { timeout: 15000 }, async t => {
  const { createServer } = require('node:http');
  const requests = [];
  const http = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, apikey: req.headers.apikey,
      authorization: req.headers.authorization, prefer: req.headers.prefer, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[{"id":42}]');
  });
  t.after(() => { http.closeAllConnections(); http.close(); });
  http.listen(0, '::1');
  await once(http, 'listening');
  const port = http.address().port;
  for (const host of ['[::1]', '[0:0:0:0:0:0:0:1]']) {
    const url = 'http://' + host + ':' + port;
    assert.equal(new URL(url).hostname, '[::1]');
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, MCP_API_TOKEN: 'test-only-token',
        SUPABASE_URL: url, SUPABASE_ANON_KEY: 'test-only-key',
        SUPABASE_MCP_ALLOWED_TABLES: 'items', SUPABASE_MCP_TIMEOUT_MS: '2000' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exit = once(child, 'exit');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    t.after(() => child.kill());
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    for (const [id, name, args, expected] of [
      [1, 'supabase_query', { table: 'items', limit: 1 }, { rows: [{ id: 42 }], count: 1, error: null }],
      [2, 'supabase_insert', { table: 'items', data: { id: 42 } }, { success: true, inserted: { id: 42 }, error: null }],
    ]) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
        params: { _meta: meta, name, arguments: args } }) + '\n');
      const line = await lines.next();
      assert.equal(line.done, false);
      const response = JSON.parse(line.value);
      assert.equal(response.id, id);
      assert.equal(response.result?.isError, false);
      assert.deepEqual(JSON.parse(response.result.content[0].text), expected);
    }
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
  }
  assert.deepEqual(requests, Array.from({ length: 4 }, (_, i) => ({
    method: i % 2 === 0 ? 'GET' : 'POST',
    url: i % 2 === 0 ? '/rest/v1/items?select=*&limit=1' : '/rest/v1/items',
    apikey: 'test-only-key', authorization: 'Bearer test-only-key',
    prefer: i % 2 === 0 ? undefined : 'return=representation',
    body: i % 2 === 0 ? '' : '{"id":42}',
  })));
});
