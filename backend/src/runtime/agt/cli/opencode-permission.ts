// The registry's tool list is an ALLOWLIST; opencode has per-tool allow/ask/deny in its config layer
// (the command line has no --allowedTools). Rule: of the known tool kinds, anything not declared is
// denied.
//
// Not complete by nature, so `unexpressible` is returned and logged. MEASURED on opencode 1.18.11:
//   1. The first rule opencode resolves is its OWN default `* -> allow`: a tool kind missing from this
//      table is ALLOWED. Coverage here is a security property.
//   2. An unrecognised config key is accepted verbatim and never matches; nothing warns.
//   3. The file-writing patch tool is `apply_patch`; `patch` is kept alongside it (denying a name that
//      does not exist costs nothing, and it survives a rename back).
// Deliberately not added: `question`, `doom_loop`, `plan_enter`, `plan_exit` (no file write, escape or
// execution; defaults already refuse-or-prompt; precedence for `question` unsettled).
export const OPENCODE_TOOL_KINDS = [
  'bash',
  'edit',
  'write',
  'read',
  'list',
  'glob',
  'grep',
  'patch',
  'apply_patch',
  'webfetch',
  'websearch',
  'lsp',
  'task',
  // Paths OUTSIDE the workspace; its default is `ask`, which in a headless Pod nobody answers.
  'external_directory',
  'todowrite',
  'skill',
] as const

export interface TranslatedPermission {
  permission: Record<string, 'allow' | 'deny'>
  // Declared names for which no permission entry was written: nothing governs them, so opencode's
  // `* -> allow` does. Reported, never hidden.
  unexpressible: string[]
}

export type McpServers = Record<string, { url: string; tools: string[] }>

// opencode's CLI-side name for an MCP tool (measured 1.18.11): `<server>_<tool>` with one underscore,
// no `mcp__` prefix; the server still receives the ORIGINAL tool name. Only one spelling is given:
// opencode's permission is a config object, so an unrecognised key is a permanent lie in the config.
export function opencodeMcpToolName(server: string, tool: string): string {
  return `${server}_${tool.replace(/[^A-Za-z0-9_-]/g, '_')}`
}

/**
 * `declared` are the built-in tools; every tool of an attached MCP server is allowed (the server list
 * is itself the declaration: `tuning.mcp`, K-131) and written explicitly. The wildcard deny comes first
 * so a kind the table does not name is denied too where opencode honours it.
 */
export function translatePermission(
  declared: string[],
  mcp: McpServers = {},
): TranslatedPermission {
  const known = new Set<string>(OPENCODE_TOOL_KINDS)
  const permission: Record<string, 'allow' | 'deny'> = {}
  for (const kind of OPENCODE_TOOL_KINDS)
    permission[kind] = declared.includes(kind) ? 'allow' : 'deny'
  for (const [server, def] of Object.entries(mcp)) {
    for (const tool of def.tools) permission[opencodeMcpToolName(server, tool)] = 'allow'
  }
  const unexpressible = declared.filter((t) => !known.has(t))
  return { permission, unexpressible }
}
