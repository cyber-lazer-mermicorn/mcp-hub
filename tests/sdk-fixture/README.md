# Official SDK test fixture

Test-only, isolated from MCP Hub runtime. The direct client version and its 14-package dependency closure are pinned. The initial closure was projected from the official [MCP servers lockfile](https://github.com/modelcontextprotocol/servers/blob/172e0d52ae4add9ce7bbade3bfa842fce34157ce/package-lock.json) (Git blob `67e9b10819168389edd25c5b98316f5acc074557`), retaining npm registry URLs, integrity hashes, license and dependency metadata. No upstream source code was copied. The client package is Apache-2.0; dependency licenses are recorded in the lock.

CI copies both manifests to a temporary directory, runs `npm ci --ignore-scripts`, verifies the lock did not change, audits the installed tree, and executes the real SDK subprocess consumer. To update, use npm in this directory, review the dependency diff and audit, and pass all consumer tests. Never install this fixture as a production dependency.
