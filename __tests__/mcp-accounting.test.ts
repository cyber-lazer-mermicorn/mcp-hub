import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCPServer } from '../lib/mcp';

afterEach(() => vi.unstubAllEnvs());

describe('MCPServer request accounting', () => {
  it('accounts for arbitrary rejected names without corrupting aggregate counts', async () => {
    vi.stubEnv('MCP_API_TOKEN', 'local-test-only');
    const hub = new MCPServer();
    for (const tool of ['constructor', 'toString', 'unknown', 'constructor']) {
      const result = await hub.handle({ tool, input: {}, authorization: 'local-test-only' });
      expect(result.success).toBe(false);
    }
    const stats = hub.stats();
    expect(Object.keys(stats).sort()).toEqual(['constructor', 'toString', 'unknown']);
    expect(Object.getOwnPropertyDescriptor(stats, 'constructor')?.value).toMatchObject({ calls: 2, errors: 2 });
    expect(Object.getOwnPropertyDescriptor(stats, 'toString')?.value).toMatchObject({ calls: 1, errors: 1 });
    expect(stats.unknown).toMatchObject({ calls: 1, errors: 1 });
    expect(hub.health().status).toBe('healthy');
  });

  it('does not allocate circuit state for unknown tools', async () => {
    vi.stubEnv('MCP_API_TOKEN', 'local-test-only');
    const hub = new MCPServer();
    const circuits = Reflect.get(hub, 'circuits') as Map<string, unknown>;
    for (let i = 0; i < 1200; i++) {
      const result = await hub.handle({ tool: 'missing-' + i, input: {}, authorization: 'local-test-only' });
      expect(result.success).toBe(false);
    }
    expect(circuits.size).toBe(0);
    expect(Object.keys(hub.stats()).length).toBeLessThanOrEqual(1000);
    expect(hub.health().openCircuits).toEqual([]);
    expect(circuits.size).toBe(hub.tools().length);
  });
});
