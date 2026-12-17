// Independent consumer fixture using the official MCP client SDK.
// Installed into an isolated test directory by CI, never a runtime dependency.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const entry = resolve(process.env.MCP_HUB_ENTRY ?? 'dist/stdio/stdio.js');
for (const mode of ['legacy', 'auto']) {
  test(`official SDK: ${mode} negotiation, discovery and real file invocation`, { timeout: 25000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'hub-sdk-'));
    writeFileSync(join(root, 'sample.txt'), 'official SDK consumer');
    const client = new Client({ name: 'hub-sdk-test', version: '1.0.0' },
      { versionNegotiation: { mode } });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [entry],
      env: { MCP_API_TOKEN: 'fixture-token', MCP_READ_ROOT: root },
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      assert.equal(client.getProtocolEra(), mode === 'legacy' ? 'legacy' : 'modern');
      assert.equal(client.getServerVersion().name, 'mermicorn-mcp-hub');
      const { tools } = await client.listTools();
      assert.equal(tools.length, 9);
      const read = tools.find(tool => tool.name === 'read_file');
      assert.equal(read.inputSchema.properties.path.type, 'string');
      assert.ok(read.inputSchema.required.includes('path'));
      const good = await client.callTool({ name: 'read_file', arguments: { path: 'sample.txt' } });
      assert.notEqual(good.isError, true);
      assert.equal(JSON.parse(good.content[0].text).content, 'official SDK consumer');
      const denied = await client.callTool({ name: 'read_file', arguments: { path: '../outside' } });
      assert.equal(denied.isError, true);
      assert.equal(denied.content[0].text, 'Tool execution failed');
    } finally {
      try { await client.close(); } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
}
