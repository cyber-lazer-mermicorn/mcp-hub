import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCPServer } from '../lib/mcp';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function setup(payload: unknown) {
  vi.stubEnv('MCP_API_TOKEN', 'test-only-token');
  vi.stubEnv('LINEAR_API_KEY', 'local-test-token');
  const fetcher = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
  vi.stubGlobal('fetch', fetcher);
  return { server: new MCPServer(), fetcher };
}

describe('Linear response integrity', () => {
  it('rejects GraphQL errors and missing nodes instead of reporting an empty successful list', async () => {
    for (const payload of [{ errors: [{ message: 'denied' }] }, { data: {} },
      { data: { viewer: { assignedIssues: { nodes: [] } } }, errors: [{ message: 'partial' }] }]) {
      const { server, fetcher } = setup(payload);
      const result = await server.handle({ tool: 'linear_list_issues', input: {}, authorization: 'test-only-token' });
      expect(result.success).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });

  it('preserves a genuine empty result and rejects invalid page limits before fetching', async () => {
    const { server, fetcher } = setup({ data: { viewer: { assignedIssues: { nodes: [] } } } });
    for (const first of [0, -1, 1.5, 101]) {
      expect((await server.handle({ tool: 'linear_list_issues', input: { first }, authorization: 'test-only-token' })).success).toBe(false);
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(await server.handle({ tool: 'linear_list_issues', input: {}, authorization: 'test-only-token' })).toMatchObject({ success: true, data: { issues: [], count: 0 } });
  });

  it('requires confirmed creation identity without replaying a mutation', async () => {
    for (const payload of [{ data: { issueCreate: { success: true } } },
      { data: { issueCreate: { success: true, issue: { id: 'i1', url: 'https://linear.app/example' } } }, errors: [{ message: 'partial' }] }]) {
      const { server, fetcher } = setup(payload);
      expect((await server.handle({ tool: 'linear_create_issue', input: { teamId: 't1', title: 'Example' }, authorization: 'test-only-token' })).success).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
    const { server, fetcher } = setup({ data: { issueCreate: { success: true, issue: { id: 'i1', url: 'https://linear.app/example' } } } });
    expect(await server.handle({ tool: 'linear_create_issue', input: { teamId: 't1', title: 'Example' }, authorization: 'test-only-token' })).toMatchObject({ success: true, data: { success: true, issueId: 'i1' } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
