// The CLI families this system can hand an MCP config to. Both are wired and measured: claude-code
// through `--mcp-config` (2026-08-05) and opencode through its config layer's `mcp` section
// (2026-09-08, opencode 1.18.11). A closed list on purpose: a registry row declaring `mcp` for a CLI
// outside it is a contradiction, so the failure is at load, not in a Pod that cannot reach the tools.
// Dependency-free: both adapters and the registry validator import it.
export const MCP_CAPABLE_CLI_FAMILIES = ['claude-code', 'opencode'] as const
