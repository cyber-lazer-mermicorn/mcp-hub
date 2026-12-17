import { once } from 'node:events';
import { MCPServer } from './mcp';

const MAX_FRAME_BYTES = 1024 * 1024;
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MODERN_VERSION = '2026-07-28';
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const INFO_KEY = 'io.modelcontextprotocol/clientInfo';
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO = { name: 'mermicorn-mcp-hub', version: '1.0.0' };
type Id = string | number;
type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

// Local child process only. The launching host supplies the existing token;
// never accept credentials through an RPC message or expose a network listener.
async function run(): Promise<void> {
  const token = process.env.MCP_API_TOKEN;
  if (!token) throw new Error('MCP_API_TOKEN must be configured');
  const server = new MCPServer();
  let phase: 'new' | 'initializing' | 'ready' = 'new';
  const send = async (payload: Obj) => {
    if (!process.stdout.write(JSON.stringify(payload) + '\n')) await once(process.stdout, 'drain');
  };
  const error = (id: Id | null, code: number, message: string) =>
    send({ jsonrpc: '2.0', id, error: { code, message } });

  async function dispatch(line: Buffer): Promise<void> {
    let message: unknown;
    try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); }
    catch { return error(null, -32700, 'Parse error'); }
    if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return error(null, -32600, 'Invalid Request');
    }
    const id = message.id;
    const params = message.params;
    if (id === undefined) {
      if (message.method === 'notifications/initialized' && phase === 'initializing') phase = 'ready';
      return; // notifications must not elicit replies or execute tools
    }
    if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isFinite(id))) {
      return error(null, -32600, 'Invalid Request');
    }
    if (params !== undefined && !object(params)) return error(id, -32602, 'Invalid params');
    const meta = object(params) ? params._meta : undefined;
    const modern = message.method === 'server/discover' || (object(meta) && VERSION_KEY in meta);
    if (modern) {
      if (!object(meta) || typeof meta[VERSION_KEY] !== 'string') {
        return error(id, -32602, 'Missing protocol version');
      }
      if (meta[VERSION_KEY] !== MODERN_VERSION) {
        return send({ jsonrpc: '2.0', id, error: {
          code: -32022, message: 'Unsupported protocol version',
          data: { supported: [MODERN_VERSION], requested: meta[VERSION_KEY] },
        } });
      }
      const info = meta[INFO_KEY];
      if ((info !== undefined && (!object(info) || typeof info.name !== 'string' || typeof info.version !== 'string')) ||
          !object(meta[CAPABILITIES_KEY])) {
        return error(id, -32602, 'Invalid client metadata');
      }
    }
    const result = (value: Obj) => send({ jsonrpc: '2.0', id,
      result: modern ? { ...value, resultType: 'complete',
        _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } } : value });
    if (message.method === 'server/discover') {
      return result({ supportedVersions: [MODERN_VERSION], capabilities: { tools: {} },
        ttlMs: 0, cacheScope: 'private' });
    }
    if (message.method === 'initialize') {
      if (modern || phase !== 'new' || !object(params) || typeof params.protocolVersion !== 'string' ||
          !object(params.capabilities) || !object(params.clientInfo)) {
        return error(id, -32602, 'Invalid initialization');
      }
      const version = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0];
      phase = 'initializing';
      return result({ protocolVersion: version, capabilities: { tools: {} },
        serverInfo: SERVER_INFO });
    }
    if (!modern && message.method === 'ping') return result({});
    if (!modern && phase !== 'ready') return error(id, -32002, 'Server not initialized');
    try {
      if (message.method === 'tools/list') return result({ tools: server.describeTools(),
        ...(modern ? { ttlMs: 0, cacheScope: 'private' } : {}) });
      if (message.method === 'tools/call') {
        if (!object(params) || typeof params.name !== 'string' ||
            (params.arguments !== undefined && !object(params.arguments))) {
          return error(id, -32602, 'Invalid tool parameters');
        }
        if (!server.tools().some(t => t.name === params.name)) return error(id, -32602, 'Unknown tool');
        const response = await server.handle({ tool: params.name, input: params.arguments ?? {}, authorization: token });
        // Preserve the failure status, but do not forward raw provider errors
        // or error bodies across the transport (they may contain sensitive data).
        // Only connector-authored, schema-validated codes map to fixed public messages.
        // Never expose an arbitrary provider response or exception.
        const failureCode = object(response.data) ? response.data.failureCode : undefined;
        const text = response.success ? JSON.stringify(response.data) :
          params.name === 'supabase_query' && failureCode === 'response_too_large' ?
            'Supabase response exceeds 1 MiB' :
          params.name === 'supabase_insert' && failureCode === 'insert_ack_too_large' ?
            'Supabase insert acknowledgment exceeds 1 MiB; write may have committed; do not retry blindly' :
          params.name === 'supabase_query' && failureCode === 'redirect_blocked' ?
            'Supabase provider redirect refused' :
          params.name === 'supabase_insert' && failureCode === 'insert_redirect_blocked' ?
            'Supabase insert redirect refused; write may have committed; do not retry blindly' :
            (params.name === 'supabase_query' || params.name === 'supabase_insert') && failureCode === 'invalid_provider_url' ?
            'SUPABASE_URL must use HTTPS or literal loopback HTTP and must not contain user credentials' :
          (params.name === 'supabase_query' || params.name === 'supabase_insert') && failureCode === 'invalid_timeout_config' ?
            'SUPABASE_MCP_TIMEOUT_MS must be an integer from 100 to 60000' :
          params.name === 'supabase_query' && failureCode === 'query_timeout' ?
            'Supabase query deadline exceeded' :
          params.name === 'supabase_insert' && failureCode === 'insert_timeout' ?
            'Supabase insert deadline exceeded; write may have committed; do not retry blindly' :
            'Tool execution failed';
        return result({ content: [{ type: 'text', text }], isError: !response.success });
      }
      return error(id, -32601, 'Method not found');
    } catch { return error(id, -32603, 'Internal error'); }
  }

  // Allocate once: fragmented frames must not recopy the accumulated prefix.
  // A complete frame is awaited before reusing this buffer.
  const pending = Buffer.alloc(MAX_FRAME_BYTES);
  let pendingLength = 0;
  // Serial processing gives backpressure and avoids overlapping mutations.
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const end = bytes.indexOf(10, start);
      const part = bytes.subarray(start, end < 0 ? bytes.length : end);
      if (pendingLength + part.length > MAX_FRAME_BYTES) throw new Error('MCP frame exceeds 1 MiB');
      part.copy(pending, pendingLength);
      pendingLength += part.length;
      if (end < 0) break;
      if (pendingLength) await dispatch(pending.subarray(0, pendingLength));
      pendingLength = 0;
      start = end + 1;
    }
  }
  if (pendingLength) throw new Error('Unterminated MCP frame');
}

run().catch(() => {
  process.stderr.write('MCP stdio session terminated\n');
  process.exitCode = 1;
  process.stdin.destroy();
});
