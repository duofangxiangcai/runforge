// **The names the knowledge MCP endpoint serves**, written out.
//
// The operative answer is computed, not listed: `mcp-server.factory.ts` exposes every gateway tool
// whose `axis` is in `MCP_TOOL_AXES` (`gateway.list().filter(isExposedAxis)`), and that filter stays
// the single source of truth for what `tools/list` returns and what `tools/call` accepts. This list
// is a second statement of the same set, and it exists because one caller needs the answer where
// the computation cannot run.
//
// That caller is `harness/cli/opencode-permission.ts`. It builds opencode's permission table inside
// `OpenCodeAdapter.launchSpec`, a pure translation from a station declaration to a config object,
// with no Nest container in reach — while the exposed set is a RUNTIME value off
// `ToolGatewayService`, whose `GATEWAY_TOOLSET` factory injects seven services. The harness knows
// the endpoint by URL only (`declaration/mcp-host.ts`), deliberately, and importing the gateway's
// runtime into the harness to read a list of names would invert that. Importing the factory module
// itself is not an option either: it pulls the MCP SDK in at module load, which is why this is a
// leaf file holding nothing but the names.
//
// **A second statement of a computed set drifts — so this one is pinned rather than trusted.**
// `gateway.module.spec.ts` builds the REAL production toolset out of `GatewayModule`'s own
// `@Module` metadata, applies the real axis filter, and fails if the two sets differ by one name.
// So a tool added on an exposed axis breaks that test on the day it is added, instead of quietly
// becoming a tool no station's permission table denies. Do not edit this list to make that test
// pass without understanding which direction the drift went: a name here that the gateway no longer
// serves is harmless, a name the gateway serves and this list omits is a permission entry nobody
// writes, and under opencode's `* -> allow` default that is an open tool.
//
// NOT the same question as `KNOWLEDGE_MCP_TOOLS` in `harness/context/context-mounter.ts`, which is
// derived from context SOURCES (`MCP_BACKED_SOURCES`) and answers "which tool names can a station
// DECLARE". The two sets overlap and are not equal: `docs.sources`, `kb.document` and
// `session.intent` are served here and nameable by no source, and `gateway.*` is a source-side name
// this endpoint never serves. Using either one for the other's job is how the gap below opened.
//
// A frozen ARRAY for the reason `MCP_TOOL_AXES` gives in mcp-server.factory.ts: `Object.freeze` does
// not reach a Set's internal data, so a frozen Set still accepts `.add()`.
export const MCP_EXPOSED_TOOLS: readonly string[] = Object.freeze([
  // axis `kb`
  'kb.search',
  'kb.read',
  // The documentation agent's draft lane (`WP-40.5`) — the first `write` tool reachable over MCP,
  // reachable because the filter is by axis and this one is `kb`.
  'kb.document',
  'kb.document.feedback',
  // The intent call is a tool because its caller is the agent (`WP-39.7`), and its axis is `kb`
  // rather than a `session` axis — which is why no prefix rule could derive this list from names.
  'session.intent',
  // axis `docs`
  'docs.sources',
  'docs.route',
  'docs.read',
  // axis `prompt`
  'prompt.read',
])
