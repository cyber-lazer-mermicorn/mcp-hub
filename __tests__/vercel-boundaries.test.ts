import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCPServer } from '../lib/mcp';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Vercel request boundaries', () => {
  it('rejects path and query delimiters and invalid limits before fetching', async () => {
    vi.stubEnv('MCP_API_TOKEN', 'test-only-token');
    vi.stubEnv('VERCEL_API_TOKEN', 'local-test-token');
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const server = new MCPServer();
    for (const value of ['', '.', '..', '../projects', 'demo?teamId=other', 'demo&limit=100', 'demo%2Fenv']) {
      for (const [tool, input] of [
        ['vercel_get_project', { idOrName: value }],
        ['vercel_list_deployments', { projectId: value }],
      ] as const) {
        const result = await server.handle({ tool, input, authorization: 'test-only-token' });
        expect(result.success).toBe(false);
        expect(result.error).toContain('Input validation failed');
      }
    }
    for (const limit of [0, -1, 1.5, 101]) {
      const result = await server.handle({
        tool: 'vercel_list_deployments', input: { limit }, authorization: 'test-only-token',
      });
      expect(result.success).toBe(false);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('preserves valid project names and query controls in the outgoing URL', async () => {
    vi.stubEnv('MCP_API_TOKEN', 'test-only-token');
    vi.stubEnv('VERCEL_API_TOKEN', 'local-test-token');
    const requested: URL[] = [];
    vi.stubGlobal('fetch', async (input: URL | string) => {
      const url = new URL(input);
      requested.push(url);
      return new Response(JSON.stringify(url.pathname.endsWith('deployments')
        ? { deployments: [] } : { id: 'prj_example' }), { status: 200 });
    });
    const server = new MCPServer();
    expect((await server.handle({
      tool: 'vercel_list_deployments', input: { projectId: 'demo.app_1', limit: 3, state: 'READY' },
      authorization: 'test-only-token',
    })).success).toBe(true);
    expect((await server.handle({
      tool: 'vercel_get_project', input: { idOrName: 'demo.app_1' }, authorization: 'test-only-token',
    })).success).toBe(true);
    expect(requested[0].origin).toBe('https://api.vercel.com');
    expect(requested[0].pathname).toBe('/v6/deployments');
    expect(Object.fromEntries(requested[0].searchParams)).toEqual({
      limit: '3', projectId: 'demo.app_1', state: 'READY',
    });
    expect(requested[1].pathname).toBe('/v9/projects/demo.app_1');
    expect(requested[1].search).toBe('');
  });
});
