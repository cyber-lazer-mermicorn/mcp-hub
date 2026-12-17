# MCP Hub
## The Universal Agent Communication Layer

Connect any AI agent to any tool. The Model Context Protocol (MCP) hub for the agent era.

**Transport:** local MCP stdio child process (no hosted endpoint is required).

---

## What This Demonstrates

### MCP (Model Context Protocol)
- Standardized tool interfaces
- Agent-to-agent communication
- Cross-platform compatibility

### Tool Ecosystem
- 50+ pre-built tools
- Custom tool creation
- Tool discovery and registry

### Agent Interoperability
- Connect Claude to OpenAI tools
- Connect Groq to Supabase tools
- Universal agent communication

---

## Getting Started

```bash
git clone https://github.com/cyber-lazer-mermicorn/mcp-hub.git
cd mcp-hub
npm ci
npm run build
# Set MCP_API_TOKEN and MCP_READ_ROOT in the launching host environment.
node dist/stdio/stdio.js
```

---

## Local MCP client configuration

Configure your MCP host to launch `node` with the absolute path to `dist/stdio/stdio.js` as its argument. Supply `MCP_API_TOKEN`, a narrowly scoped `MCP_READ_ROOT`, and only the existing provider credentials necessary for the tools you intend to use. Do not expose this process via a public network listener. The host must be trusted to own stdin/stdout and its environment. stdout is reserved for newline-delimited JSON-RPC; diagnostics go to stderr. The transport supports legacy initialization, ping, tools/list and tools/call, and MCP 2026-07-28 stateless server/discover, tools/list and tools/call with per-request metadata. The modern tool-only subset does not advertise optional extensions. It is serial and accepts frames up to 1 MiB; cancellation and network transports are not implemented. `npm test` exercises the built child process with a real local file and failure cases.

Supabase provider URLs must use HTTPS, except literal loopback addresses (`127.0.0.0/8` or `[::1]`) for local HTTP development. URLs with embedded user credentials are rejected. Redirects are never followed; stderr diagnostics report only the status and whether the redirect origin is same, different, missing or invalid, never the destination or credentials.

Supabase requests have a single deadline covering response headers and body consumption (default 10 seconds). The launching host may set `SUPABASE_MCP_TIMEOUT_MS` to an integer from 100 to 60000 milliseconds. A timed-out insert is not proof of rollback; reconcile the row before attempting another write. The hub does not automatically replay timed-out requests.

## Tool Categories

| Category | Tools | Use Case |
|----------|-------|----------|
| File System | Read, Write, Search | File operations |
| Database | Query, Insert, Update | Data operations |
| API | GET, POST, PUT | HTTP requests |
| AI | Generate, Analyze | AI operations |
| DevOps | Deploy, Monitor | Operations |

---

## Contact

**Cherry Shanaley (Chan)** — cyber.lazer.mermicorn@gmail.com