import { createServer, type Server, type RequestListener } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCPServer } from '../lib/mcp';

let listener: Server | undefined;

async function configureLocalEndpoint(handler: RequestListener) {
  listener = createServer(handler);
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address() as AddressInfo;
  vi.stubEnv('MCP_API_TOKEN', 'test-only-token');
  vi.stubEnv('SUPABASE_URL', `http://127.0.0.1:${port}`);
  vi.stubEnv('SUPABASE_ANON_KEY', 'local-test-key');
  vi.stubEnv('SUPABASE_MCP_ALLOWED_TABLES', 'approved_records');
}

afterEach(async () => {
  if (listener) {
    const current = listener;
    listener = undefined;
    current.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      current.close((err) => err ? reject(err) : resolve());
    });
  }
  vi.unstubAllEnvs();
});

describe('MCPServer replay safety with real HTTP requests', () => {
  it('never replays an insert after the server accepts it but returns malformed JSON', async () => {
    let accepted = 0;
    await configureLocalEndpoint((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
      req.resume();
      req.on('end', () => {
        if (req.method === 'POST') accepted++;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end('invalid JSON');
      });
    });
    const result = await new MCPServer().handle({
      tool: 'supabase_insert',
      input: { table: 'approved_records', data: { label: 'local-only' } },
      authorization: 'test-only-token',
    });
    expect(result.success).toBe(false);
    expect(accepted).toBe(1);
  });

  it('continues retrying explicitly read-only requests after a transient malformed response', async () => {
    let calls = 0;
    await configureLocalEndpoint((_req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
      calls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(calls === 1 ? 'invalid JSON' : '[{"id":1}]');
    });
    const result = await new MCPServer().handle({
      tool: 'supabase_query',
      input: { table: 'approved_records' },
      authorization: 'test-only-token',
    });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ rows: [{ id: 1 }], count: 1, error: null });
    expect(calls).toBe(2);
  });

  it('reports an upstream HTTP rejection as a failed read and failed telemetry', async () => {
    let calls = 0;
    await configureLocalEndpoint((_req, res) => {
      calls++;
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('local fixture denied');
    });
    const server = new MCPServer();
    const result = await server.handle({
      tool: 'supabase_query',
      input: { table: 'approved_records' },
      authorization: 'test-only-token',
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Tool reported an unsuccessful result');
    expect(result.data).toEqual({ rows: [], count: 0, error: 'local fixture denied' });
    expect(server.stats().supabase_query).toMatchObject({ calls: 1, errors: 1 });
    expect(calls).toBe(1);
  });

  it('reports a rejected insert as failed without replaying it', async () => {
    let calls = 0;
    await configureLocalEndpoint((req, res) => {
      req.resume();
      req.on('end', () => {
        calls++;
        res.writeHead(409, { 'Content-Type': 'text/plain' });
        res.end('local fixture conflict');
      });
    });
    const server = new MCPServer();
    const result = await server.handle({
      tool: 'supabase_insert',
      input: { table: 'approved_records', data: { label: 'local-only' } },
      authorization: 'test-only-token',
    });
    expect(result.success).toBe(false);
    expect(result.data).toEqual({ success: false, inserted: null, error: 'local fixture conflict' });
    expect(server.stats().supabase_insert).toMatchObject({ calls: 1, errors: 1 });
    expect(calls).toBe(1);
  });

  it('preserves query controls and uses SQL null filtering on the actual request', async () => {
    let requested: URL | undefined;
    await configureLocalEndpoint((req, res) => {
      requested = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    const result = await new MCPServer().handle({
      tool: 'supabase_query',
      input: { table: 'approved_records', select: 'id', limit: 3, filter: { deleted_at: null, active: false } },
      authorization: 'test-only-token',
    });
    expect(result.success).toBe(true);
    expect(requested?.searchParams.get('select')).toBe('id');
    expect(requested?.searchParams.get('limit')).toBe('3');
    expect(requested?.searchParams.get('deleted_at')).toBe('is.null');
    expect(requested?.searchParams.get('active')).toBe('eq.false');
  });

  it('rejects reserved filter keys before sending a provider request', async () => {
    let calls = 0;
    await configureLocalEndpoint((_req, res) => {
      calls++;
      res.end('[]');
    });
    const server = new MCPServer();
    for (const key of ['select', 'limit', 'offset', 'order', 'and', 'or', 'on_conflict', 'columns']) {
      const result = await server.handle({
        tool: 'supabase_query',
        input: { table: 'approved_records', limit: 3, filter: { [key]: 'unexpected' } },
        authorization: 'test-only-token',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('Input validation failed');
    }
    expect(calls).toBe(0);
  });

});
