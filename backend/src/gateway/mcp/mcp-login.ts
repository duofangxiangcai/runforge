import { documentRequiresLogin } from '../../core/docs/agent/docs-agent-toolset'

// Which developer-lane calls need a signed-in person (WP-41.19 unit B), decided from the JSON-RPC
// body BEFORE the session exists, because the 401 that makes an MCP client start its sign-in has to
// be an HTTP answer. Reading the body is a gate for the 401 only: the tool layer refuses an unsigned
// caller again (`docs-agent-toolset.ts`), so a body shape this misses is still refused one layer down.

// The documentation agent's draft lane. A person owns the run, so these need one once
// MCP_DOCUMENT_REQUIRES_LOGIN is on, and the Pod lane is refused them outright
// (`mcp-server.factory.ts`).
export const PERSON_ONLY_TOOLS: readonly string[] = Object.freeze([
  'kb.document',
  'kb.document.feedback',
])

// Stays open without a person even when reads require login: the agentkit intent gate calls it before
// anything else, and an unsigned session must still work.
const ALWAYS_OPEN_TOOLS: readonly string[] = Object.freeze(['session.intent'])

// On unless the value is exactly 'false' (an explicit opt-out for a deployment that has no SSO for
// the lane yet). Read per request so flipping it is a restart-free config change in tests and a
// plain env change in production.
export function readsRequireLogin(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCP_READS_REQUIRE_LOGIN !== 'false'
}

export function loginRequired(body: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const messages: unknown[] = Array.isArray(body) ? body : [body]
  return messages.some((message) => {
    const { method, params } = (message ?? {}) as {
      method?: unknown
      params?: { name?: unknown }
    }
    if (method === 'tools/call') {
      const name = params?.name
      if (typeof name !== 'string') return false
      if (PERSON_ONLY_TOOLS.includes(name) && documentRequiresLogin(env)) return true
      return readsRequireLogin(env) && !ALWAYS_OPEN_TOOLS.includes(name)
    }
    // docs://sources is a read too.
    return method === 'resources/read' && readsRequireLogin(env)
  })
}
