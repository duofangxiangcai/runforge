import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { AgentRow, AgtFailureReason, GuardrailProfile } from '../agt.types'
import type { PlatformEgress } from './registry-file'

// Guardrail composition (K-120, K-129, K-040, D-13.3). Pure except for the host resolver.

export type HostResolver = (host: string) => Promise<boolean>

export const dnsResolver: HostResolver = async (host) => {
  if (isIP(host) !== 0 || host === 'localhost') return true
  try {
    await lookup(host)
    return true
  } catch {
    return false
  }
}

// Model-provider hosts are never platform egress; the CLI reaches the model through the backend (K-310).
const PROVIDER_HOST =
  /(^|\.)(anthropic\.com|openai\.com|deepseek\.com|bigmodel\.cn|z\.ai|moonshot\.cn|openrouter\.ai|opencode\.ai|googleapis\.com)$/i

export type GuardResult =
  | { ok: true; profile: GuardrailProfile }
  | { ok: false; reason: AgtFailureReason; detail: string }

const fail = (reason: AgtFailureReason, detail: string): GuardResult => ({
  ok: false,
  reason,
  detail,
})

function parseUser(user: string): { uid: number; gid: number } | 'root' | 'unparsable' {
  const u = user.trim()
  if (u === '' || u === 'root') return 'root'
  const m = /^(\d+)(?::(\d+))?$/.exec(u)
  if (!m) return 'unparsable'
  const uid = Number(m[1])
  const gid = m[2] === undefined ? uid : Number(m[2])
  return uid === 0 ? 'root' : { uid, gid }
}

const touchesGit = (p: string): boolean => p.split('/').some((seg) => seg === '.git')

export async function composeGuardrail(
  row: AgentRow,
  platformEgress: readonly PlatformEgress[],
  resolve: HostResolver,
): Promise<GuardResult> {
  const g = row.guardrail
  if (!g) return fail('core/agent:guardrail-missing', `${row.id} declares no guardrail`)

  const user = parseUser(g.user)
  if (user === 'root')
    return fail('core/agent:root-user', `${row.id} runs as root (user "${g.user}")`)
  if (user === 'unparsable')
    return fail('core/agent:guardrail-missing', `user "${g.user}" is not a numeric uid[:gid]`)

  if (row.kind === 'pod' && g.egress.length === 0) {
    return fail('core/agent:empty-egress', `${row.id} is a pod agent with an empty egress list`)
  }
  const egress: { host: string; port: number }[] = []
  for (const name of g.egress) {
    const entry = platformEgress.find((e) => e.name === name)
    if (!entry || PROVIDER_HOST.test(entry.host)) {
      return fail(
        'core/agent:undeclared-host',
        `egress "${name}" is not a platformEgress entry a guardrail may name`,
      )
    }
    if (!(await resolve(entry.host))) {
      return fail(
        'core/agent:egress-unresolvable',
        `egress "${name}" (${entry.host}) does not resolve`,
      )
    }
    egress.push({ host: entry.host, port: entry.port })
  }

  const declaredTools = new Set(g.tools)
  const used = row.tuning?.tools ?? []
  const stray = used.filter((t) => !declaredTools.has(t))
  if (stray.length > 0)
    return fail('core/agent:undeclared-tool', `tools not in the guardrail: ${stray.join(', ')}`)

  if (g.writableScope.some(touchesGit)) {
    return fail('core/agent:config-contradiction', `writableScope may never include .git`)
  }
  if (g.push.some((p) => p !== 'agent/**')) {
    return fail('core/agent:config-contradiction', `push refPatterns may only be agent/**`)
  }

  return {
    ok: true,
    profile: {
      egress,
      runAsUser: user.uid,
      runAsGroup: user.gid,
      readOnlyRoot: true,
      tools: [...used],
      mcp: [...(row.tuning?.mcp ?? [])],
      writableScope: [...g.writableScope],
      pushRefPatterns: ['agent/**'],
      fenceUntrusted: true,
    },
  }
}
