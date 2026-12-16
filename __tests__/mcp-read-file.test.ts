import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPServer } from '../lib/mcp';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mcp-read-test-'));
  vi.stubEnv('MCP_READ_ROOT', root);
  vi.stubEnv('MCP_API_TOKEN', 'local-test-only');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function read(path: string, encoding: 'utf-8' | 'base64' = 'utf-8') {
  return new MCPServer().handle({
    tool: 'read_file', input: { path, encoding }, authorization: 'local-test-only',
  });
}

describe('read_file regular-file handling', () => {
  it('preserves the UTF-8 and base64 response contract for real files', async () => {
    const content = 'file content';
    writeFileSync(join(root, 'file.txt'), content);
    expect(await read('file.txt')).toMatchObject({
      success: true, data: { content, sizeBytes: Buffer.byteLength(content), encoding: 'utf-8' },
    });
    expect(await read('file.txt', 'base64')).toMatchObject({
      success: true, data: { content: Buffer.from(content).toString('base64'), sizeBytes: Buffer.byteLength(content), encoding: 'base64' },
    });
  });

  it('uses UTF-8 when encoding is omitted and rejects unsupported encodings', async () => {
    writeFileSync(join(root, 'default.txt'), 'default encoding');
    const server = new MCPServer();
    const result = await server.handle({
      tool: 'read_file', input: { path: 'default.txt' }, authorization: 'local-test-only',
    });
    expect(result).toMatchObject({ success: true, data: { content: 'default encoding', encoding: 'utf-8' } });
    const invalid = await server.handle({
      tool: 'read_file', input: { path: 'default.txt', encoding: 'hex' }, authorization: 'local-test-only',
    });
    expect(invalid).toMatchObject({ success: false, error: expect.stringContaining('Input validation failed') });
  });

  it('isolates caller-specific missing file errors from subsequent valid reads', async () => {
    const server = new MCPServer();
    for (let i = 0; i < 6; i++) {
      const result = await server.handle({
        tool: 'read_file', input: { path: `missing-${i}.txt` }, authorization: 'local-test-only',
      });
      expect(result.success).toBe(false);
      expect(result.error).not.toContain('Circuit open');
    }
    expect(server.health().openCircuits).not.toContain('read_file');
    writeFileSync(join(root, 'valid.txt'), 'still available');
    expect(await server.handle({
      tool: 'read_file', input: { path: 'valid.txt' }, authorization: 'local-test-only',
    })).toMatchObject({ success: true, data: { content: 'still available' } });
  });

  it('accepts a regular file exactly at the 8 MiB limit', async () => {
    const size = 8 * 1024 * 1024;
    writeFileSync(join(root, 'boundary.txt'), Buffer.alloc(size, 97));
    const result = await read('boundary.txt');
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ sizeBytes: size, encoding: 'utf-8' });
    expect((result.data as { content: string }).content).toBe('a'.repeat(size));
  });

  it('rejects an oversized sparse file without returning content', async () => {
    const path = join(root, 'oversized.txt');
    writeFileSync(path, '');
    truncateSync(path, 8 * 1024 * 1024 + 1);
    const result = await read('oversized.txt');
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('8 MiB read limit') });
    expect(result.data).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('rejects a real named pipe without opening a blocking reader', async () => {
    execFileSync('mkfifo', [join(root, 'pipe')]);
    expect(await read('pipe')).toMatchObject({ success: false, error: expect.stringContaining('not a regular file') });
  });
});
