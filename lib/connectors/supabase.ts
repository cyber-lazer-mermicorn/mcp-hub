import { z } from 'zod';
import type { MCPTool } from '../mcp';

const MAX_QUERY_LIMIT = 100;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;

const INVALID_PROVIDER_URL = 'SUPABASE_URL must use HTTPS or literal loopback HTTP and must not contain user credentials';

function validProviderUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' &&
      (url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)));
  } catch { return false; }
}

// Only fixed categories and a numeric status are logged; never the Location,
// provider origin, credentials or response body.
function reportRedirect(response: Response, endpoint: URL): void {
  let relation = 'missing';
  const location = response.headers.get('location');
  if (location !== null) {
    try { relation = new URL(location, endpoint).origin === endpoint.origin ? 'same' : 'different'; }
    catch { relation = 'invalid'; }
  }
  process.stderr.write(`Supabase redirect refused: status=${response.status} location_origin=${relation}\n`);
}

const INVALID_TIMEOUT = 'SUPABASE_MCP_TIMEOUT_MS must be an integer from 100 to 60000';

function providerDeadline(): AbortSignal | null {
  const raw = process.env.SUPABASE_MCP_TIMEOUT_MS;
  if (raw !== undefined && !/^[0-9]+$/.test(raw)) return null;
  const ms = raw === undefined ? DEFAULT_TIMEOUT_MS : Number(raw);
  if (!Number.isInteger(ms) || ms < 100 || ms > MAX_TIMEOUT_MS) {
    return null;
  }
  // One signal covers connection, headers and the entire decoded response.
  return AbortSignal.timeout(ms);
}

// Count decoded bytes from fetch, not Content-Length (which may be absent or
// describe compressed wire bytes). Cancel on overflow before decoding or parsing.
async function boundedResponseText(response: Response): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const buffer = Buffer.allocUnsafe(MAX_RESPONSE_BYTES);
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder().decode(buffer.subarray(0, used));
      if (value.byteLength > MAX_RESPONSE_BYTES - used) {
        // A deterministic oversized reply is not a reason to replay a request.
        await reader.cancel().catch(() => {});
        return null;
      }
      buffer.set(value, used);
      used += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const selectExpression = /^[A-Za-z0-9_.*,()\s]+$/;

function configuredTables(): Set<string> {
  const raw = process.env.SUPABASE_MCP_ALLOWED_TABLES ?? '';
  const tables = raw
    .split(',')
    .map((table) => table.trim())
    .filter((table) => identifier.test(table));
  return new Set(tables);
}

function requireApprovedTable(table: string): void {
  const tables = configuredTables();
  if (tables.size === 0) {
    throw new Error('SUPABASE_MCP_ALLOWED_TABLES must list one or more permitted tables');
  }
  if (!tables.has(table)) {
    throw new Error(`Table '${table}' is not approved for MCP access`);
  }
}

function getSupabaseConfig(): { url: string; anonKey: string } {
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_ANON_KEY');
  }
  return { url, anonKey };
}

function restUrl(baseUrl: string, table: string): URL {
  return new URL(`/rest/v1/${encodeURIComponent(table)}`, baseUrl);
}

const tableSchema = z.string().regex(identifier, 'table must be a simple identifier');
const columnSchema = z.string().regex(identifier, 'filter keys must be simple identifiers')
  .refine((key) => !['select', 'limit', 'offset', 'order', 'and', 'or', 'on_conflict', 'columns'].includes(key),
    'filter key conflicts with a PostgREST query control');

const supabaseQueryToolInputSchema = z.object({
  table: tableSchema,
  select: z.string().regex(selectExpression, 'select contains unsupported characters').optional().default('*'),
  filter: z.record(columnSchema, z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  limit: z.number().int().positive().max(MAX_QUERY_LIMIT).optional().default(MAX_QUERY_LIMIT),
});

export const supabaseQueryTool: MCPTool = {
  name: 'supabase_query',
  retrySafe: true,
  description: 'Run a bounded SELECT query against an explicitly approved Supabase table.',
  inputSchema: supabaseQueryToolInputSchema,
  outputSchema: z.object({
    rows: z.array(z.unknown()),
    count: z.number(),
    error: z.string().nullable(),
    failureCode: z.enum(['response_too_large', 'redirect_blocked', 'query_timeout', 'invalid_timeout_config', 'invalid_provider_url']).optional(),
  }),
  handler: async (raw) => {
    const input = supabaseQueryToolInputSchema.parse(raw);
    requireApprovedTable(input.table);
    const { url, anonKey } = getSupabaseConfig();
    if (!validProviderUrl(url)) return { rows: [], count: 0, error: INVALID_PROVIDER_URL, failureCode: 'invalid_provider_url' };
    const endpoint = restUrl(url, input.table);
    endpoint.searchParams.set('select', input.select);
    endpoint.searchParams.set('limit', String(input.limit));

    for (const [column, value] of Object.entries(input.filter ?? {})) {
      endpoint.searchParams.set(column, value === null ? 'is.null' : `eq.${String(value)}`);
    }

    const signal = providerDeadline();
    if (signal === null) return { rows: [], count: 0, error: INVALID_TIMEOUT, failureCode: 'invalid_timeout_config' };
    try {
      const response = await fetch(endpoint, {
        // Never follow a redirect beyond the configured provider endpoint.
        redirect: 'manual',
        signal,
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${anonKey}`,
        },
      });
      if (response.status >= 300 && response.status < 400) {
        reportRedirect(response, endpoint);
        await response.body?.cancel().catch(() => {});
        return { rows: [], count: 0, error: 'Supabase provider redirect refused', failureCode: 'redirect_blocked' };
      }
      const body = await boundedResponseText(response);
      if (body === null) return { rows: [], count: 0, error: 'Supabase response exceeds 1 MiB', failureCode: 'response_too_large' };
      if (!response.ok) return { rows: [], count: 0, error: body };
      const rows: unknown = JSON.parse(body);
      // Validate actual returned rows against the requested bound, not just the URL.
      if (!Array.isArray(rows) || rows.length > input.limit ||
          rows.some((row) => row === null || typeof row !== 'object' || Array.isArray(row))) {
        return { rows: [], count: 0, error: 'Supabase query response violates bounded row contract' };
      }
      return { rows, count: rows.length, error: null };
    } catch (error) {
      if (!signal.aborted) throw error;
      return { rows: [], count: 0, error: 'Supabase query deadline exceeded', failureCode: 'query_timeout' };
    }
  },
};

const supabaseInsertToolInputSchema = z.object({
  table: tableSchema,
  data: z.record(z.string(), z.unknown()),
});

export const supabaseInsertTool: MCPTool = {
  name: 'supabase_insert',
  description: 'Insert a validated row into an explicitly approved Supabase table using RLS-scoped credentials.',
  inputSchema: supabaseInsertToolInputSchema,
  outputSchema: z.object({
    success: z.boolean(),
    inserted: z.unknown().nullable(),
    error: z.string().nullable(),
    failureCode: z.enum(['insert_ack_too_large', 'insert_redirect_blocked', 'insert_timeout', 'invalid_timeout_config', 'invalid_provider_url']).optional(),
  }),
  handler: async (raw) => {
    const input = supabaseInsertToolInputSchema.parse(raw);
    requireApprovedTable(input.table);
    const { url, anonKey } = getSupabaseConfig();
    if (!validProviderUrl(url)) return { success: false, inserted: null, error: INVALID_PROVIDER_URL, failureCode: 'invalid_provider_url' };
    const endpoint = restUrl(url, input.table);
    const signal = providerDeadline();
    if (signal === null) return { success: false, inserted: null, error: INVALID_TIMEOUT, failureCode: 'invalid_timeout_config' };
    try {
      const response = await fetch(endpoint, {
        // Following a 307/308 could replay this mutation at another endpoint.
        redirect: 'manual',
        signal,
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${anonKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: JSON.stringify(input.data),
      });
      if (response.status >= 300 && response.status < 400) {
        reportRedirect(response, endpoint);
        await response.body?.cancel().catch(() => {});
        return { success: false, inserted: null, error: 'Supabase insert redirect refused; write may have committed; do not retry blindly', failureCode: 'insert_redirect_blocked' };
      }
      const body = await boundedResponseText(response);
      if (body === null) return { success: false, inserted: null, error: 'Supabase insert acknowledgment exceeds 1 MiB; write may have committed; do not retry blindly',
        failureCode: 'insert_ack_too_large' };
      if (!response.ok) return { success: false, inserted: null, error: body };
      const inserted: unknown = JSON.parse(body);
      // A 2xx alone is not confirmation of the requested single-row write.
      // Do not replay: the provider may already have committed the mutation.
      if (!Array.isArray(inserted) || inserted.length !== 1 ||
          inserted[0] === null || typeof inserted[0] !== 'object' || Array.isArray(inserted[0])) {
        return { success: false, inserted: null, error: 'Supabase insert acknowledgment not confirmed' };
      }
      return { success: true, inserted: inserted[0], error: null };
    } catch (error) {
      if (!signal.aborted) throw error;
      return { success: false, inserted: null, error: 'Supabase insert deadline exceeded; write may have committed; do not retry blindly', failureCode: 'insert_timeout' };
    }
  },
};
