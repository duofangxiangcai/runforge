import { Logger } from '@nestjs/common'
import { parseWholeNonNegativeEnv } from '../../core/util/env-number'

// How many reranked searches one attempt may run before the soft line reports. Twenty: a station
// reads a handful of standards and searches the knowledge base a few times per attempt, and twenty
// is the order at which "many searches" stops being work and starts being a loop.
//
// PROVISIONAL. M9 re-fits it against observed traffic — the plan is explicit that no number taken
// before the real path exists is anything but a guess, and the soft-line/hard-multiple shape is
// what keeps a wrong guess from becoming an incident.
const DEFAULT_RERANK_BUDGET = 20

// How far past the soft line a refusal starts. Three, the same value the sweep's budget uses, so an
// operator holds one concept rather than two. PROVISIONAL, same as above.
const DEFAULT_HARD_MULTIPLE = 3

// The session pools. Together they are the 64 `MAX_MCP_SESSIONS` was sized at; split so a burst of
// agent sessions cannot evict a developer's editor mid-use, which the shared LRU allowed.
const DEFAULT_AGENT_SESSIONS = 48
const DEFAULT_EDITOR_SESSIONS = 16

// `0` disables a guard outright, which an operator may want deliberately. Junk is not a request for
// anything, so it falls back (see `parseWholeNonNegativeEnv`) -- reading a typo as zero would
// silently remove the only ceiling on real spend.
export function parseRerankBudgetPerAttempt(raw: string | undefined): number {
  return parseWholeNonNegativeEnv(raw, DEFAULT_RERANK_BUDGET)
}

// The tightest multiple that still reports before it refuses. At one, `CallBudget` tests the hard
// line (`> soft * 1`) before the soft line (`> soft`), so the first call past the soft line is
// refused and `over-soft` can never be returned; below one the hard ceiling sits under the soft line.
// Either way the alarm could never fire before the refusal. Same floor, and the same reasoning, as
// the sweep's `parseHardMultiple` (workflow/triggers/triggers.config.ts).
const MIN_HARD_MULTIPLE = 2

// 0 and 1 are values an operator writes on purpose, so they are corrected to the tightest usable
// multiple rather than to the looser default, and said out loud: a value deliberately written and
// deliberately not used is the one case where silence reads as agreement.
export function parseRerankHardMultiple(raw: string | undefined): number {
  const n = parseWholeNonNegativeEnv(raw, DEFAULT_HARD_MULTIPLE)
  if (n >= MIN_HARD_MULTIPLE) return n
  new Logger('McpRerankBudget').warn(
    `MCP_RERANK_HARD_MULTIPLE=${n} would put the hard ceiling on or under the soft line, leaving ` +
      `the soft warning unreachable — using ${MIN_HARD_MULTIPLE}.`,
  )
  return MIN_HARD_MULTIPLE
}

// A pool of zero is NOT a disabled limit — it is an endpoint that admits nobody. The opposite
// reading from a budget's zero, and deliberate: a pool bounds a resource, a budget bounds spending.
// An explicit zero falls back to the default, and says so: otherwise `MCP_AGENT_SESSIONS=0` is
// indistinguishable at runtime from the variable being unset. Junk falls back silently, as
// everywhere `parseWholeNonNegativeEnv` reads.
function parsePool(name: string, raw: string | undefined, fallback: number): number {
  const n = parseWholeNonNegativeEnv(raw, fallback)
  if (n >= 1) return n
  new Logger('McpSessionPool').warn(
    `${name}=${n} would admit no session at all — using the default ${fallback}.`,
  )
  return fallback
}

export function parseAgentSessions(raw: string | undefined): number {
  return parsePool('MCP_AGENT_SESSIONS', raw, DEFAULT_AGENT_SESSIONS)
}

export function parseEditorSessions(raw: string | undefined): number {
  return parsePool('MCP_EDITOR_SESSIONS', raw, DEFAULT_EDITOR_SESSIONS)
}
