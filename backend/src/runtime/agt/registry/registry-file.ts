import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { load } from 'js-yaml'
import { z } from 'zod'
import type { AgentRow, ModelTier } from '../agt.types'
import { MCP_CAPABLE_CLI_FAMILIES } from '../cli/mcp-server-key'

// agents/registry.yaml: schema, parsing and the static per-row validation (K-116, F-115). One bad row
// is marked invalid and only that Agent is refused; a bad file-level section makes the file unreadable.

const MODEL_TIERS = ['flash', 'standard', 'strong'] as const
const nonEmpty = z.string().trim().min(1)

const guardrailSchema = z.strictObject({
  egress: z.array(nonEmpty),
  push: z.array(nonEmpty),
  tools: z.array(nonEmpty),
  writableScope: z.array(nonEmpty),
  user: z.string(),
})

const tuningSchema = z.strictObject({
  modelTier: z.enum(MODEL_TIERS),
  tools: z.array(nonEmpty),
  mcp: z.array(nonEmpty),
  budget: z.strictObject({
    durationSec: z.number().int().positive(),
    tokens: z.number().int().positive(),
  }),
  guide: nonEmpty,
  prompts: z.array(nonEmpty).optional(),
  variant: nonEmpty.optional(),
  innerLoop: z.enum(['none', 'single-reviewer', 'panel-lanes']),
  subagents: z.boolean(),
  innerReviewerTier: z.enum(MODEL_TIERS).optional(),
  contextTokens: z.number().int().positive().optional(),
})

// `version` is deliberately not a key: strictObject rejects it (K-117). `owner` is optional here so
// that a missing owner reaches admission as `core/agent:no-owner` rather than as a malformed row.
const rowSchema = z.strictObject({
  id: nonEmpty,
  kind: z.enum(['pod', 'in-process', 'reviewer']),
  agentRole: nonEmpty,
  owner: z
    .strictObject({
      person: z.string(),
      failureOwners: z.strictObject({ business: nonEmpty, harness: nonEmpty }),
    })
    .optional(),
  cli: z.array(nonEmpty),
  failureModes: z.array(nonEmpty),
  purposes: z.array(nonEmpty),
  tuning: tuningSchema.optional(),
  guardrail: guardrailSchema.optional(),
  sources: z.array(nonEmpty).optional(),
  sessionHostCapable: z.boolean().optional(),
  exemption: z
    .strictObject({
      kind: z.enum(['grader', 'local-session', 'mock-cli', 'legacy']),
      reason: nonEmpty,
    })
    .optional(),
})

const fileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  tierTable: z.array(z.strictObject({ tier: z.enum(MODEL_TIERS), cli: nonEmpty, model: nonEmpty })),
  cliAllowList: z.array(nonEmpty),
  platformEgress: z.array(
    z.strictObject({
      name: nonEmpty,
      host: nonEmpty,
      port: z.number().int().min(1).max(65535),
      note: z.string().optional(),
    }),
  ),
  // MCP servers a Pod CLI may be given; `tuning.mcp` names entries here (undeclared ones are absent, K-131).
  mcpServers: z
    .record(nonEmpty, z.strictObject({ url: nonEmpty, tools: z.array(nonEmpty) }))
    .default({}),
  agents: z.array(z.unknown()),
})

export interface PlatformEgress {
  name: string
  host: string
  port: number
  note?: string
}
export type LoadedRow =
  | { id: string; row: AgentRow; invalid?: undefined }
  | { id: string; row?: undefined; invalid: string }

export interface RegistryContent {
  tierTable: { tier: ModelTier; cli: string; model: string }[]
  cliAllowList: string[]
  platformEgress: PlatformEgress[]
  mcpServers: Record<string, { url: string; tools: string[] }>
  rows: Map<string, LoadedRow>
  baseDir: string
}

/** `agent:`-prefixed ids are in-process / reviewer agents, plain ids are Pod agents. */
export const AGENT_ID_RE = /^(agent:)?[a-z][a-z0-9]*(-[a-z0-9]+)*$/
// K-139: an Agent id is neither a Station id nor a CLI family name. Station ids are plugin data, so
// the rule recognises the reserved shapes only (`s<digits>`, `station-*`); WFR checks the rest.
const STATION_SHAPE = /^(s\d+|station-.*)$/

export function resolveSource(baseDir: string, path: string): string {
  return isAbsolute(path) ? path : join(baseDir, path)
}

function validateRow(
  row: AgentRow,
  file: { cliAllowList: string[]; mcpServers: Record<string, unknown> },
  baseDir: string,
): string | null {
  const bare = row.id.replace(/^agent:/, '')
  if (!AGENT_ID_RE.test(row.id)) return `id "${row.id}" is not kebab-case`
  if (STATION_SHAPE.test(bare)) return `id "${row.id}" looks like a Station id (K-139)`
  if (file.cliAllowList.includes(bare) || row.cli.includes(bare))
    return `id "${row.id}" equals a CLI family name (K-139)`
  if (row.kind === 'pod' && row.id.startsWith('agent:'))
    return `kind pod with in-process id prefix "agent:"`
  if (row.kind !== 'pod' && !row.id.startsWith('agent:'))
    return `kind ${row.kind} needs an "agent:" id prefix`
  if (row.kind === 'pod') {
    if (!row.tuning) return 'pod agent without tuning'
    if (row.sources) return 'pod agent may not carry sources'
    const t = row.tuning
    if (t.innerLoop === 'panel-lanes' && !t.subagents)
      return 'innerLoop panel-lanes with subagents:false'
    if (row.sessionHostCapable && t.innerLoop === 'none')
      return 'sessionHostCapable without an inner loop'
    if (t.innerLoop !== 'none' && !t.innerReviewerTier)
      return 'inner loop without innerReviewerTier'
    if (t.innerLoop === 'none' && t.innerReviewerTier)
      return 'innerReviewerTier without an inner loop'
    for (const f of [t.guide, ...(t.prompts ?? [])]) {
      if (!existsSync(resolveSource(baseDir, f))) return `file "${f}" does not resolve`
    }
    for (const m of t.mcp)
      if (!(m in file.mcpServers)) return `mcp "${m}" is not a declared mcpServer`
    if (row.purposes.length === 0) return 'pod agent without purposes'
    const blind = row.cli.filter(
      (c) => !(MCP_CAPABLE_CLI_FAMILIES as readonly string[]).includes(c),
    )
    if (t.mcp.length > 0 && blind.length > 0)
      return `mcp declared but ${blind.join(', ')} cannot be given an MCP config`
  } else {
    if (row.tuning) return `${row.kind} agent may not carry tuning`
    if (!row.sources || row.sources.length === 0) return `${row.kind} agent needs sources`
    for (const s of row.sources) {
      if (!existsSync(resolveSource(baseDir, s))) return `source "${s}" does not resolve`
    }
  }
  if (row.cli.length === 0) return 'cli list is empty'
  return null
}

/** Parses the registry text. Throws on a file-level error; rows fail one by one. */
export function parseRegistry(text: string, baseDir: string): RegistryContent {
  const raw = load(text)
  const file = fileSchema.parse(raw) // ZodError → registry unreadable
  const tierKeys = new Set<string>()
  for (const t of file.tierTable) {
    const k = `${t.tier}/${t.cli}`
    if (tierKeys.has(k)) throw new Error(`tierTable lists ${k} twice`)
    tierKeys.add(k)
  }
  const egressNames = new Set<string>()
  for (const e of file.platformEgress) {
    if (egressNames.has(e.name)) throw new Error(`platformEgress lists ${e.name} twice`)
    egressNames.add(e.name)
  }
  const rows = new Map<string, LoadedRow>()
  for (const item of file.agents) {
    const id =
      typeof (item as { id?: unknown })?.id === 'string'
        ? (item as { id: string }).id
        : `#${rows.size}`
    if (rows.has(id)) {
      rows.set(id, { id, invalid: `id "${id}" listed twice` })
      continue
    }
    const parsed = rowSchema.safeParse(item)
    if (!parsed.success) {
      rows.set(id, {
        id,
        invalid: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      })
      continue
    }
    const row = parsed.data as AgentRow
    const err = validateRow(row, file, baseDir)
    rows.set(id, err === null ? { id, row } : { id, invalid: err })
  }
  return {
    tierTable: file.tierTable,
    cliAllowList: file.cliAllowList,
    platformEgress: file.platformEgress,
    mcpServers: file.mcpServers,
    rows,
    baseDir,
  }
}

export function readRegistryFile(path: string, baseDir: string): RegistryContent {
  return parseRegistry(readFileSync(path, 'utf8'), baseDir)
}
