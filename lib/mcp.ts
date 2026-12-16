import { z } from 'zod';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'fs';
import { timingSafeEqual } from 'crypto';
import { isAbsolute, relative, resolve } from 'path';
import {
  supabaseQueryTool,
  supabaseInsertTool,
  vercelListDeploymentsTool,
  vercelGetProjectTool,
  hfTextGenerationTool,
  hfImageGenerationTool,
  linearListIssuesTool,
  linearCreateIssueTool,
} from './connectors';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: z.ZodSchema;
  outputSchema: z.ZodSchema;
  // Opt in only when replay cannot create additional external side effects.
  retrySafe?: boolean;
  // Local caller/path failures must not open a shared provider circuit.
  circuitBreaker?: boolean;
  // MCPServer validates inputSchema before invoking the handler.
  handler: (input: z.infer<z.ZodTypeAny>) => Promise<unknown>;
}

export interface MCPRequest {
  tool: string;
  input: unknown;
  requestId?: string;
  authorization?: string;
}

export interface MCPResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  requestId?: string;
  durationMs: number;
  tool: string;
}

interface CircuitState {
  failures: number;
  lastFailure: number;
  open: boolean;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_RESET_MS = 60_000;
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 200;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

// ─── Tool Registry ────────────────────────────────────────────────────────────

export class ToolRegistry {
  private readonly tools = new Map<string, MCPTool>();

  register(tool: MCPTool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool '${tool.name}' is already registered — use replace() to override.`);
    }
    this.tools.set(tool.name, tool);
  }

  replace(tool: MCPTool): void {
    this.tools.set(tool.name, tool);
  }

  get(name: string): MCPTool {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Tool not found: '${name}'. Available: ${this.names().join(', ')}`);
    return tool;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): MCPTool[] {
    return Array.from(this.tools.values());
  }

  names(): string[] {
    return Array.from(this.tools.keys());
  }

  search(query: string): MCPTool[] {
    const q = query.toLowerCase();
    return this.list().filter(
      (t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)
    );
  }

  size(): number {
    return this.tools.size;
  }
}

// ─── Read File Tool (real fs implementation) ─────────────────────────────────

const readFileTool: MCPTool = {
  name: 'read_file',
  circuitBreaker: false,
  description: 'Read a local file relative to MCP_READ_ROOT, up to 8 MiB.',
  inputSchema: z.object({
    path: z.string().min(1),
    encoding: z.enum(['utf-8', 'base64']).optional().default('utf-8'),
  }),
  outputSchema: z.object({
    content: z.string(),
    sizeBytes: z.number(),
    encoding: z.string(),
  }),
  handler: async (input) => {
    const { path, encoding } = input as { path: string; encoding: 'utf-8' | 'base64' };
    const configuredRoot = process.env.MCP_READ_ROOT;
    if (!configuredRoot) {
      throw new Error('MCP_READ_ROOT must be configured before the read_file tool can be used');
    }

    const root = realpathSync(configuredRoot);
    if (isAbsolute(path)) {
      throw new Error('read_file accepts paths relative to MCP_READ_ROOT only');
    }
    const candidate = resolve(root, path);
    const candidateRelative = relative(root, candidate);
    if (candidateRelative === '' || candidateRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || candidateRelative === '..') {
      throw new Error('Requested file is outside MCP_READ_ROOT');
    }

    const target = realpathSync(candidate);
    if (relative(root, target).startsWith('..')) {
      throw new Error('Requested file resolves outside MCP_READ_ROOT');
    }

    // Refuse devices, directories and pipes before opening. Nonblocking open
    // and descriptor validation also cover replacement with a FIFO after stat.
    if (!statSync(target).isFile()) {
      throw new Error('Requested path is not a regular file');
    }
    const fd = openSync(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    let raw: Buffer;
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) {
        throw new Error('Requested path is not a regular file');
      }
      if (info.size > MAX_READ_BYTES) {
        throw new Error('Requested file exceeds 8 MiB read limit');
      }
      const chunks: Buffer[] = [];
      let total = 0;
      // Bound actual bytes, not only the initial stat: a file can grow while read.
      while (total <= MAX_READ_BYTES) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, MAX_READ_BYTES + 1 - total));
        const count = readSync(fd, chunk, 0, chunk.length, null);
        if (count === 0) break;
        total += count;
        if (total > MAX_READ_BYTES) {
          throw new Error('Requested file exceeds 8 MiB read limit');
        }
        chunks.push(chunk.subarray(0, count));
      }
      raw = Buffer.concat(chunks, total);
    } finally {
      closeSync(fd);
    }
    const content = encoding === 'base64' ? raw.toString('base64') : raw.toString('utf-8');
    return { content, sizeBytes: raw.byteLength, encoding };
  },
};

// ─── MCP Server ───────────────────────────────────────────────────────────────

export class MCPServer {
  private readonly registry: ToolRegistry;
  private readonly circuits = new Map<string, CircuitState>();
  private readonly telemetry: Array<{
    requestId: string;
    tool: string;
    success: boolean;
    durationMs: number;
    ts: number;
  }> = [];

  constructor() {
    this.registry = new ToolRegistry();
    this.bootstrap();
  }

  private bootstrap(): void {
    const tools: MCPTool[] = [
      readFileTool,
      supabaseQueryTool,
      supabaseInsertTool,
      vercelListDeploymentsTool,
      vercelGetProjectTool,
      hfTextGenerationTool,
      hfImageGenerationTool,
      linearListIssuesTool,
      linearCreateIssueTool,
    ];
    for (const tool of tools) this.registry.register(tool);
  }

  // ─── Circuit Breaker ──────────────────────────────────────────────────────

  private getCircuit(name: string): CircuitState {
    if (!this.circuits.has(name)) {
      this.circuits.set(name, { failures: 0, lastFailure: 0, open: false });
    }
    return this.circuits.get(name)!;
  }

  private checkCircuit(name: string): void {
    const c = this.getCircuit(name);
    if (!c.open) return;
    const elapsed = Date.now() - c.lastFailure;
    if (elapsed >= CIRCUIT_RESET_MS) {
      c.open = false;
      c.failures = 0;
    } else {
      throw new Error(
        `Circuit open for '${name}' — cooling down (${Math.round((CIRCUIT_RESET_MS - elapsed) / 1000)}s remaining).`
      );
    }
  }

  private recordCircuit(name: string, failed: boolean): void {
    const c = this.getCircuit(name);
    if (failed) {
      c.failures += 1;
      c.lastFailure = Date.now();
      if (c.failures >= CIRCUIT_FAILURE_THRESHOLD) c.open = true;
    } else {
      c.failures = 0;
      c.open = false;
    }
  }

  // ─── Retry with Exponential Backoff ──────────────────────────────────────

  private async withRetry<T>(
    fn: () => Promise<T>,
    toolName: string,
    retrySafe: boolean,
    circuitBreaker: boolean,
    attempt = 0
  ): Promise<T> {
    try {
      const result = await fn();
      if (circuitBreaker) this.recordCircuit(toolName, false);
      return result;
    } catch (err: unknown) {
      if (circuitBreaker) this.recordCircuit(toolName, true);
      if (!retrySafe || attempt >= MAX_RETRIES - 1) throw err;
      const delay = RETRY_BASE_DELAY_MS * 2 ** attempt;
      await new Promise((r) => setTimeout(r, delay));
      return this.withRetry(fn, toolName, retrySafe, circuitBreaker, attempt + 1);
    }
  }

  // ─── Request Handler ──────────────────────────────────────────────────────

  private requireAuthentication(provided?: string): void {
    const expected = process.env.MCP_API_TOKEN;
    if (!expected) {
      throw new Error('MCP_API_TOKEN must be configured before MCP tools can be used');
    }
    if (!provided) {
      throw new Error('MCP authorization token is required');
    }

    const supplied = Buffer.from(provided);
    const configured = Buffer.from(expected);
    if (supplied.length !== configured.length || !timingSafeEqual(supplied, configured)) {
      throw new Error('MCP authorization token is invalid');
    }
  }

  async handle<T = unknown>(request: MCPRequest): Promise<MCPResponse<T>> {
    const start = Date.now();
    const requestId = request.requestId ?? crypto.randomUUID();

    try {
      this.requireAuthentication(request.authorization);
      const tool = this.registry.get(request.tool);
      const circuitBreaker = tool.circuitBreaker !== false;
      if (circuitBreaker) this.checkCircuit(tool.name);

      const parsed = tool.inputSchema.safeParse(request.input);
      if (!parsed.success) {
        throw new Error(`Input validation failed: ${parsed.error.message}`);
      }

      const raw = await this.withRetry(
        () => tool.handler(parsed.data), tool.name, tool.retrySafe === true, circuitBreaker,
      );

      const validated = tool.outputSchema.safeParse(raw);
      if (!validated.success) {
        throw new Error(`Output validation failed: ${validated.error.message}`);
      }

      // Provider handlers can return a schema-valid failure envelope without
      // throwing. Do not report that as a successful operation or telemetry sample.
      // Keep this outside retry handling: a returned failure is not permission
      // to replay a potentially accepted mutation.
      const outcome = validated.data;
      if (typeof outcome === 'object' && outcome !== null &&
          (('error' in outcome && typeof outcome.error === 'string') ||
           ('success' in outcome && outcome.success === false))) {
        const durationMs = Date.now() - start;
        this.record(requestId, request.tool, false, durationMs);
        return { success: false, error: 'Tool reported an unsuccessful result',
          data: outcome as T, requestId, durationMs, tool: request.tool };
      }

      const durationMs = Date.now() - start;
      this.record(requestId, request.tool, true, durationMs);
      return { success: true, data: validated.data as T, requestId, durationMs, tool: request.tool };
    } catch (err: unknown) {
      const durationMs = Date.now() - start;
      const error = err instanceof Error ? err.message : String(err);
      this.record(requestId, request.tool, false, durationMs);
      return { success: false, error, requestId, durationMs, tool: request.tool };
    }
  }

  // ─── Telemetry ────────────────────────────────────────────────────────────

  private record(requestId: string, tool: string, success: boolean, durationMs: number): void {
    this.telemetry.push({ requestId, tool, success, durationMs, ts: Date.now() });
    if (this.telemetry.length > 1000) this.telemetry.splice(0, 100);
  }

  stats(): Record<string, { calls: number; errors: number; avgMs: number }> {
    const acc = new Map<string, { calls: number; errors: number; totalMs: number }>();
    for (const entry of this.telemetry) {
      const totals = acc.get(entry.tool) ?? { calls: 0, errors: 0, totalMs: 0 };
      totals.calls++;
      if (!entry.success) totals.errors++;
      totals.totalMs += entry.durationMs;
      acc.set(entry.tool, totals);
    }
    return Object.fromEntries(
      Array.from(acc, ([name, s]) => [
        name,
        { calls: s.calls, errors: s.errors, avgMs: Math.round(s.totalMs / s.calls) },
      ])
    );
  }

  // ─── Introspection ────────────────────────────────────────────────────────

  tools(): Array<{ name: string; description: string; circuitOpen: boolean }> {
    return this.registry.list().map((t) => ({
      name: t.name,
      description: t.description,
      circuitOpen: this.getCircuit(t.name).open,
    }));
  }

  describeTools() {
    return this.registry.list().map(({ name, description, inputSchema }) => ({
      name, description, inputSchema: z.toJSONSchema(inputSchema, { io: 'input' }),
    }));
  }

  health(): { status: 'healthy' | 'degraded'; tools: number; openCircuits: string[] } {
    const openCircuits = this.registry
      .names()
      .filter((n) => this.getCircuit(n).open);
    return {
      status: openCircuits.length === 0 ? 'healthy' : 'degraded',
      tools: this.registry.size(),
      openCircuits,
    };
  }
}

export const server = new MCPServer();
