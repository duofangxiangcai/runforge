// The three decisions a session hook makes, stated a second time.
//
// **This is NOT the operative code.** The hooks run from the plugin repository, and the rules they
// evaluate live in `agentkit`'s `plugin/hooks/lib/pure.js`. Two repositories cannot share one
// function, so this is a second statement of the same three rules, and it exists so a corpus
// scenario has something in THIS repository to assert against: the claim scanner walks
// `backend/src` and `frontend/src` only (`uc-runner/consistency.spec.ts`). **If the two ever
// disagree, the one in `agentkit` is right, because it is the one a session runs.** `WP-39.5`
// settled the same split for the version check, and `knowledge-layers/layer-declaration.ts` says
// so in the same words.
//
// Only rules a hook evaluates are mirrored. The intent vocabulary and the guideline routing are
// this server's own and are never evaluated client-side, so they live in `intent-vocabulary.ts`
// and `guideline-routing.ts` with no second copy anywhere.

/** Narrow to wide. A declared intent permits its own class and every narrower one (`UC-KNOW-19`). */
export const TOOL_CLASSES = ['read', 'write', 'execute'] as const

export type ToolClass = (typeof TOOL_CLASSES)[number]

// Knowledge about the harness rather than policy, which is why the operative copy sits in the hook:
// the gate reads it on every tool call and cannot afford a round trip to ask. Policy — which intent
// permits which class — is this server's, and `intent-vocabulary.ts` holds it.
export const TOOL_CLASS_BY_NAME: Record<string, ToolClass> = {
  Read: 'read',
  Glob: 'read',
  Grep: 'read',
  WebFetch: 'read',
  WebSearch: 'read',
  BashOutput: 'read',
  TodoWrite: 'read', // writes no file and runs nothing: it is session bookkeeping
  Edit: 'write',
  Write: 'write',
  NotebookEdit: 'write',
  Bash: 'execute',
  Task: 'execute', // a subagent may reach for anything its own prompt asks for
  KillShell: 'execute',
}

// Session start fires on five events and the right answer differs per event, measured 2026-09-14
// against Claude Code 2.1.270:
//
//   startup  nothing in context yet                  inject
//   clear    the block is discarded                  inject
//   compact  the block is compacted away             inject
//   resume   the block is restored with the history  SKIP, or the context holds it twice
//   fork     the block is inherited by the child     SKIP, same reason
//
// **No signal other than `source` decides this.** `compact` and `resume` share a session id and a
// state file and want opposite answers; `clear` and `fork` both arrive under a NEW session id and
// also want opposite answers. A rule reading "does this session have state already" gets two of the
// five wrong, and one of those two is the expensive one: a compaction that is not re-injected
// leaves the session running with no guide layer at all (`UC-KNOW-17`).

// The registration is what makes the table above reachable at all: a firing the hooks are not
// registered for never asks `shouldInject`, so it skips silently rather than by rule — the
// unregistered-firing failure `UC-KNOW-17` calls the most expensive one the plan has. Mirrored from
// the matcher `startup|resume|clear|compact|fork` in `agentkit`'s `plugin/hooks/hooks.json`, for the
// reason this file's header gives: the claim scanner cannot see that repository, and the matcher is
// where the registration actually lives. `INJECTING_SOURCES` is a SUBSET of this — registering for a
// firing and injecting on it are two decisions, and `resume` and `fork` are registered precisely so
// that they can be skipped deliberately.
/** @public test-support: imported by uc-know-17.spec.ts */
export const SESSION_START_SOURCES = ['startup', 'clear', 'compact', 'resume', 'fork'] as const

export const INJECTING_SOURCES = ['startup', 'clear', 'compact'] as const

// The workbench's own MCP tools by bare name (the part after `mcp__<server>__`). Closed on purpose:
// a tool this table does not name, or the same name on another server, stays `execute`. The server
// half comes from the configured intent tool in the hook, never from a constant. Mirrors `agentkit`'s
// `WORKBENCH_TOOL_CLASS`; `session.intent` is whitelisted by full name in the gate, so it is absent.
export const WORKBENCH_TOOL_CLASS: Record<string, ToolClass> = {
  'kb.search': 'read',
  'kb.read': 'read',
  'docs.sources': 'read',
  'docs.route': 'read',
  'docs.read': 'read',
  'prompt.read': 'read',
  'kb.document': 'write',
  'kb.document.feedback': 'write',
}

// A Bash command that is only a test, a build or a lint run. ALLOW-LIST, not a parser: the command
// must be one simple command made of plain word characters, so every shell metacharacter fails the
// shape check and the command stays `execute`. `npm run <other>` is deliberately not allowed.
const BASH_ARGS = String.raw`(?: [A-Za-z0-9_@./=:,+-]+)*`
const BASH_ALLOWED = [
  String.raw`(?:npm|pnpm|yarn)(?: run)? (?:test|build|lint)`,
  String.raw`npx (?:jest|vitest)`,
  String.raw`(?:jest|vitest)`,
  String.raw`node --test`,
].map((head) => new RegExp(`^${head}${BASH_ARGS}$`))
// Flags that make a runner load and run code the command line names.
const CODE_LOADING_FLAGS = [
  'config',
  'c',
  'require',
  'r',
  'import',
  'loader',
  'eval',
  'e',
  'print',
  'p',
  'prefix',
  'script-shell',
  'shell',
  String.raw`setup\w*`,
  String.raw`globalSetup\w*`,
  'preset',
  'runner',
  'reporters?',
  'transform',
  String.raw`test-reporter\w*`,
]
const BASH_CODE_LOADING_FLAG = new RegExp(
  String.raw`^--?(?:${CODE_LOADING_FLAGS.join('|')})(?:[=:]|$)`,
)

function isTestOrBuildCommand(command: unknown): boolean {
  if (typeof command !== 'string' || !BASH_ALLOWED.some((re) => re.test(command))) return false
  return !command.split(' ').some((word) => BASH_CODE_LOADING_FLAG.test(word))
}

/**
 * `input` is the call's `tool_input` (Bash is classified by its command); `mcpPrefix` is
 * `mcp__<server>__` of the workbench server.
 */
export interface ToolContext {
  input?: { command?: unknown } | null
  mcpPrefix?: string
}

/**
 * The class a tool belongs to, or `'execute'` for a tool this table does not name.
 *
 * Unknown is the WIDEST class on purpose. A tool nobody classified may do anything, so reading it
 * as `read` would let an exploring session run it. The gate whitelists the intent call itself by
 * name before it ever asks this question, so the widest default cannot lock a session out.
 */
export function toolClassOf(toolName: string | undefined, context: ToolContext = {}): ToolClass {
  if (typeof toolName !== 'string') return 'execute'
  const { input, mcpPrefix } = context
  if (toolName === 'Bash') {
    return isTestOrBuildCommand(input?.command) ? 'write' : 'execute'
  }
  if (Object.hasOwn(TOOL_CLASS_BY_NAME, toolName)) return TOOL_CLASS_BY_NAME[toolName]
  if (mcpPrefix && toolName.startsWith(mcpPrefix)) {
    const bare = toolName.slice(mcpPrefix.length)
    if (Object.hasOwn(WORKBENCH_TOOL_CLASS, bare)) return WORKBENCH_TOOL_CLASS[bare]
  }
  return 'execute'
}

/**
 * Whether a session holding `intentClass` may call `toolName`. An unknown class permits nothing.
 * @public test-support: imported by session-rules.spec.ts, uc-dev-19.spec.ts and others
 */
export function permits(
  intentClass: string | undefined | null,
  toolName: string,
  context?: ToolContext,
): boolean {
  const held = TOOL_CLASSES.indexOf(intentClass as ToolClass)
  if (held === -1) return false
  // `toolClassOf` only ever returns a member of `TOOL_CLASSES`, so this `indexOf` cannot be -1.
  return TOOL_CLASSES.indexOf(toolClassOf(toolName, context)) <= held
}

/**
 * Whether a page exceeds its hook's injection budget.
 *
 * **Characters, not bytes**, and the difference is not academic: measured against Claude Code
 * 2.1.270, 10000 characters of three-byte text (21752 bytes) arrive whole while 11000 characters of
 * ASCII (11000 bytes) do not. A byte comparison would refuse a German or Chinese memory page at
 * roughly a third of its real allowance.
 * @public test-support: imported by session-rules.spec.ts
 */
export function overBudget(text: string, limit: number): boolean {
  return text.length > limit
}

/**
 * Whether this firing of the session-start event injects. See `INJECTING_SOURCES` for why.
 * @public test-support: imported by session-rules.spec.ts, uc-dev-19.spec.ts and others
 */
export function shouldInject(source: string | undefined): boolean {
  return (INJECTING_SOURCES as readonly string[]).includes(source ?? '')
}
