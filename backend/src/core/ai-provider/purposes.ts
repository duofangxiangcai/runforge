// The gateway's purpose list (design P§3.14) and the rules that read it. A purpose id is the key of
// a route, a token scope and a ledger row; a tier suffix (`attempt-agent:opencode:strong`) selects a
// more specific route than its parent. Pure data and pure functions: no imports.

export type PurposeId = string
export type CallClass = 'interactive' | 'batch'

export interface PurposeDecl {
  id: PurposeId
  class: CallClass
  /** The wire the purpose speaks: 'text' = in-process text, any route that can answer a ChatInput. */
  wire: 'text' | 'openai' | 'anthropic'
  tools: boolean
  /** i18n key of the Routes tab row label. */
  labelKey: string
  group?: 'backend-text' | 'review-lanes'
  /** An author-token purpose: its calls are charged against the attempt token's `m`. */
  chargesAttempt?: boolean
  idleMs?: number
  /** `m` of an internal token for a host-spawned CLI; default SPAWN_MAX_TOKENS_DEFAULT. */
  spawnMaxTokens?: number
  reviewMaxTokens?: number
  /** Slice 1 only: still routed by environment, shown read-only on the Routes tab. */
  envRoutedUntilSlice2?: boolean
  /** Wires a tool-using purpose may be routed to, when more than one. */
  wires?: readonly ('openai' | 'anthropic' | 'cli')[]
}

/** Provider ids a user cannot create: the mock upstream of specs and the live walk. */
export const RESERVED_PROVIDER_IDS = ['mock'] as const

/**
 * Counted tokens one attempt's reviewer token may spend (the reviewer token's `m`). Derived from the
 * walk's measured inner-review volume (walk DB workbench_speed_20261012, design record 3.3):
 *  - largest lane prompt 162 757 bytes = 40 700 tokens (chars / 4); a call answers about 13 600;
 *  - a lane counts 2 turns: turn 1 = 40 700 + 13 600 = 54 300; turn 2 = 40 700 + 13 600 + 10 000
 *    (tool-result allowance, UNVERIFIED) + 13 600 = 77 900; one lane run is about 132 200;
 *  - measured maximum (attempt 790): 82 lane runs = 10.8 M; spec shape (every lane retried once,
 *    164 lane runs) = 21.7 M; code bound without retries (INNER_REVISION_CAP 5: 6 x 19 + 18 = 132
 *    lane runs) = 17.5 M. 32 M is about 1.5x the spec shape and 1.8x the code bound; half of it
 *    (16 M) sits above the measured maximum.
 *  - not covered: the code bound with every lane also retried (about 34.9 M); that ends in a
 *    `budget-attempt` refusal naming the limit.
 */
export const REVIEW_MAX_TOKENS = 32_000_000

// ponytail: one constant per purpose, a page setting if a purpose needs to tune it
export const SPAWN_MAX_TOKENS_DEFAULT = 1_000_000

const AGENT_IDLE_MS = 120_000

const interactive = (id: PurposeId, extra: Partial<PurposeDecl> = {}): PurposeDecl => ({
  id,
  class: 'interactive',
  wire: 'text',
  tools: false,
  labelKey: `ai.purpose.${id}`,
  group: 'backend-text',
  ...extra,
})

const batch = (id: PurposeId, extra: Partial<PurposeDecl> = {}): PurposeDecl => ({
  id,
  class: 'batch',
  wire: 'text',
  tools: false,
  labelKey: `ai.purpose.${id}`,
  ...extra,
})

// The TextGen consumer ids (`textgen:*`, `send-back-translation`, `mr-review`, `agent-executor`) are
// one per `TextGenerationService` call site (grep over `generate(` / `generateInWorkspace(`, Task
// 5.6): P§3.14's list plus the two sites it missed (`textgen:ai-ops-station-runner`,
// `textgen:alert-opinion`) and the workspace purpose of requirement interrogation (E2-4-4).
export const PURPOSES: readonly PurposeDecl[] = [
  batch('attempt-agent:opencode', {
    wire: 'openai',
    tools: true,
    chargesAttempt: true,
    idleMs: AGENT_IDLE_MS,
  }),
  batch('attempt-agent:claude-code', {
    wire: 'anthropic',
    tools: true,
    chargesAttempt: true,
    idleMs: AGENT_IDLE_MS,
    // On a claude CLI login the Pod's CLI runs on that login's subscription token (`grantAttempt`).
    wires: ['anthropic', 'cli'],
  }),
  batch('agent:ticket-investigator', { wire: 'anthropic', tools: true }),
  batch('inner-review', {
    wire: 'openai',
    group: 'review-lanes',
    reviewMaxTokens: REVIEW_MAX_TOKENS,
  }),
  batch('inner-review:opencode', {
    wire: 'openai',
    tools: true,
    group: 'review-lanes',
    chargesAttempt: true,
    idleMs: AGENT_IDLE_MS,
  }),
  // The single reviewer of `implementing` on claude-code: a `--agents` subagent of the author's
  // claude process, so it speaks the author's wire and rides on the author token (design record
  // 2026-11-09-single-reviewer-on-claude-code).
  batch('inner-review:claude-code', {
    wire: 'anthropic',
    tools: true,
    group: 'review-lanes',
    chargesAttempt: true,
    idleMs: AGENT_IDLE_MS,
  }),
  batch('outer-review', { group: 'review-lanes', envRoutedUntilSlice2: true }),
  batch('eval-judge', { envRoutedUntilSlice2: true }),
  batch('ocr-review', { group: 'backend-text', envRoutedUntilSlice2: true }),
  batch('advisors', { envRoutedUntilSlice2: true }),
  batch('oom-diagnosis', { group: 'backend-text' }),
  batch('ci-verdict', { group: 'backend-text' }),

  interactive('agent-executor'),
  interactive('textgen:relay'),
  interactive('textgen:handoff'),
  interactive('textgen:requirement-session'),
  interactive('textgen:requirement-interrogation'),
  interactive('textgen:clarify-product-owner'),
  interactive('textgen:clarify-ui-ux'),
  interactive('textgen:docs-agent'),
  interactive('textgen:doc-review'),
  interactive('textgen:text-clarify'),
  interactive('textgen:eval-uc-capabilities'),
  interactive('textgen:station4-assembly'),
  interactive('textgen:ai-ops-station-runner'),
  interactive('textgen:alert-opinion'),
  interactive('send-back-translation'),
  interactive('mr-review'),
  interactive('kb-answer'),
  interactive('kb-agentic', {
    wire: 'anthropic',
    tools: true,
    wires: ['anthropic', 'cli', 'openai'],
  }),
  interactive('kb-code-search', {
    wire: 'anthropic',
    tools: true,
    wires: ['anthropic', 'cli', 'openai'],
  }),
  interactive('kb-translation'),
  interactive('diagram'),

  interactive('docs-workspace', {
    group: undefined,
    wire: 'anthropic',
    tools: true,
    wires: ['anthropic', 'cli'],
  }),
  interactive('station6-draft', {
    group: undefined,
    wire: 'anthropic',
    tools: true,
    wires: ['anthropic', 'cli'],
  }),
  interactive('requirement-workspace', {
    group: undefined,
    wire: 'anthropic',
    tools: true,
    wires: ['anthropic', 'cli'],
  }),
  interactive('provider-test', { group: undefined }), // pinned, never routed
]

/**
 * Who must not share a model: each reviewer purpose against its author. `author` is a purpose
 * prefix (every tier of it) or `group:<g>` (every member of that group).
 */
export const INDEPENDENCE_PAIRS: readonly { reviewer: readonly PurposeId[]; author: string }[] = [
  {
    reviewer: ['inner-review', 'inner-review:opencode', 'inner-review:claude-code', 'outer-review'],
    author: 'attempt-agent',
  },
  { reviewer: ['eval-judge'], author: 'group:backend-text' },
]

const BY_ID = new Map(PURPOSES.map((p) => [p.id, p]))

/** The declaration whose id is the longest `:`-prefix of `id` (tier suffixes ride on their parent). */
export function declOf(id: PurposeId): PurposeDecl | undefined {
  for (let cur = id; ; ) {
    const hit = BY_ID.get(cur)
    if (hit) return hit
    const cut = cur.lastIndexOf(':')
    if (cut < 0) return undefined
    cur = cur.slice(0, cut)
  }
}

/** Route lookup order: 'a:b:c' -> ['a:b:c', 'a:b', 'a', 'group:<g>', '*']. */
export function purposeChain(id: PurposeId): string[] {
  const chain: string[] = []
  for (let cur = id; ; ) {
    chain.push(cur)
    const cut = cur.lastIndexOf(':')
    if (cut < 0) break
    cur = cur.slice(0, cut)
  }
  const group = declOf(id)?.group
  if (group) chain.push(`group:${group}`)
  chain.push('*')
  return chain
}
