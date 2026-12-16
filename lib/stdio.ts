import { once } from 'node:events';
import { MCPServer } from './mcp';

const MAX_FRAME_BYTES = 1024 * 1024;
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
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
    const result = (value: Obj) => send({ jsonrpc: '2.0', id, result: value });
    if (params !== undefined && !object(params)) return error(id, -32602, 'Invalid params');
    if (message.method === 'initialize') {
      if (phase !== 'new' || !object(params) || typeof params.protocolVersion !== 'string' ||
          !object(params.capabilities) || !object(params.clientInfo)) {
        return error(id, -32602, 'Invalid initialization');
      }
      const version = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0];
      phase = 'initializing';
      return result({ protocolVersion: version, capabilities: { tools: {} },
        serverInfo: { name: 'mermicorn-mcp-hub', version: '1.0.0' } });
    }
    // Explicit legacy signal for modern SDK auto-negotiation probes.
    if (message.method === 'server/discover') return error(id, -32601, 'Method not found');
    if (message.method === 'ping') return result({});
    if (phase !== 'ready') return error(id, -32002, 'Server not initialized');
    try {
      if (message.method === 'tools/list') return result({ tools: server.describeTools() });
      if (message.method === 'tools/call') {
        if (!object(params) || typeof params.name !== 'string' ||
            (params.arguments !== undefined && !object(params.arguments))) {
          return error(id, -32602, 'Invalid tool parameters');
        }
        if (!server.tools().some(t => t.name === params.name)) return error(id, -32602, 'Unknown tool');
        const response = await server.handle({ tool: params.name, input: params.arguments ?? {}, authorization: token });
        // Preserve the failure status, but do not forward raw provider errors
        // or error bodies across the transport (they may contain sensitive data).
        const text = response.success ? JSON.stringify(response.data) : 'Tool execution failed';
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
