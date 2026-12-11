import { createHash } from 'node:crypto'
import type {
  AgentCliPort,
  AttemptContext,
  LaunchSpec,
  TokenUsage,
  UnifiedEvent,
} from '../agt.types'
import { claudeCodeInnerReview, claudeCodeSingleReviewer } from './claude-code-inner-review'
import { claudeCodeModelEnv } from './claude-code-model-env'
import { ANTHROPIC_API_KEY_ENV, CLAUDE_CODE_OAUTH_TOKEN_ENV } from './credential-env'
import { AUTHOR_AGENT } from './inner-loop'
import {
  ALIAS_INNER_REVIEW,
  PROMPT_FILE,
  SESSION_ID_SHAPES,
  STOP_SEQUENCE,
  assertSessionId,
  launchesBlind,
} from './launch-refs'

// The executable this adapter spawns: what must exist on PATH inside the runner image.
export const CLAUDE_CODE_BIN = 'claude'

// The name Claude Code gives an MCP tool is `mcp__<server>__<tool>`, not the bare name the server
// self-reports, and `.` is normalised to `_` (measured 2026-08-05, Claude Code 2.1.222). Both
// spellings are granted: an unknown name in --allowedTools is silently ignored, so the second costs
// nothing and survives CLI version drift. No whole-server wildcard: granularity is the point.
export function mcpToolGrants(server: string, tool: string): string[] {
  const asDeclared = `mcp__${server}__${tool}`
  const normalised = `mcp__${server}__${tool.replace(/[^A-Za-z0-9_-]/g, '_')}`
  return normalised === asDeclared ? [asDeclared] : [asDeclared, normalised]
}

// The tool vocabulary of the registry (lowercase, CLI-neutral) -> Claude Code's own tool names. A
// lowercase name passed through is silently ignored by the CLI and the tool is never authorised
// (measured 2026-08-12): exit 0, no commits, looks like the model refused. `list` is `LS`.
const CLI_TOOL_NAMES = new Map<string, string>([
  ['read', 'Read'],
  ['list', 'LS'],
  ['glob', 'Glob'],
  ['grep', 'Grep'],
  ['edit', 'Edit'],
  ['write', 'Write'],
  ['bash', 'Bash'],
])
// Known names are translated, unknown ones pass through unchanged: swallowing a name this table has
// not caught up with is the silent failure above; one name too many costs nothing.
const cliToolName = (tool: string): string => CLI_TOOL_NAMES.get(tool.toLowerCase()) ?? tool

const HARNESS_TOOLS = ['Task', 'Skill'] // subagents and skills the harness itself needs
const INNER_REVIEW_TOOLS = ['SendMessage', 'TaskOutput', 'Read', 'Glob']
const BUILT_IN_NAME = /^[A-Za-z]+$/
const RULE_FOR_TOOL = /^([A-Za-z]+)\(.*\)$/s

const toolOfEntry = (tool: string): string => {
  const rule = RULE_FOR_TOOL.exec(tool)
  return cliToolName(rule === null ? tool : rule[1])
}

export function allowedToolsArg(tools: string[], mcp: Record<string, { tools: string[] }>): string {
  const out = tools.map(cliToolName)
  for (const [server, def] of Object.entries(mcp))
    for (const t of def.tools) out.push(...mcpToolGrants(server, t))
  return out.join(',')
}

/** `--tools`: the built-in tools that reach the request (every tool shipped stays in it otherwise, ~37k tokens). */
export function builtInToolsArg(tools: string[], innerReview: boolean): string {
  const names = tools.map(toolOfEntry).filter((n) => BUILT_IN_NAME.test(n))
  return [
    ...new Set([...names, ...HARNESS_TOOLS, ...(innerReview ? INNER_REVIEW_TOOLS : [])]),
  ].join(',')
}

// `subagents: false` without an inner loop: Claude Code's Agent tool asks no permission, so
// --allowedTools cannot withhold it and a PreToolUse hook refuses it. Exit 2 is the one blocking result
// and the command is a shell builtin so nothing has to be installed.
export const NO_SUBAGENT_SETTINGS = JSON.stringify({
  hooks: {
    PreToolUse: [
      {
        matcher: 'Agent|Task',
        hooks: [
          {
            type: 'command',
            command: "echo 'Subagents are not allowed: do the task yourself.' >&2; exit 2",
          },
        ],
      },
    ],
  },
})

const positiveOrZero = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0

// Non-numeric/negative values count as 0: a NaN would make every later comparison false and
// silently lift the ceiling.
const usageOf = (u: Record<string, unknown>): TokenUsage => ({
  input: positiveOrZero(u.input_tokens),
  output: positiveOrZero(u.output_tokens),
  cacheRead: positiveOrZero(u.cache_read_input_tokens),
  cacheWrite: positiveOrZero(u.cache_creation_input_tokens),
})

// `result.modelUsage` holds every model incl. subagents' (measured 2.1.222: `usage` was the main
// session only), so the attempt is charged from there when present.
function modelUsageOf(modelUsage: unknown): TokenUsage | null {
  if (typeof modelUsage !== 'object' || modelUsage === null) return null
  const models = Object.values(modelUsage as Record<string, unknown>)
  if (models.length === 0) return null
  const sum: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const m of models) {
    if (typeof m !== 'object' || m === null) continue
    const u = m as Record<string, unknown>
    sum.input += positiveOrZero(u.inputTokens)
    sum.output += positiveOrZero(u.outputTokens)
    sum.cacheRead += positiveOrZero(u.cacheReadInputTokens)
    sum.cacheWrite += positiveOrZero(u.cacheCreationInputTokens)
  }
  return sum
}

type Block = { type?: unknown; name?: unknown; input?: { subagent_type?: unknown } }

/**
 * Claude Code (`claude -p`, stream-json). Pure launch builder; `parseEvent` is stateful only in the
 * inner-revision counter, so RNR creates one instance per Attempt.
 */
export class ClaudeCodeAdapter implements AgentCliPort {
  readonly cliFamily = 'claude-code'
  readonly credentialEnv = [ANTHROPIC_API_KEY_ENV, CLAUDE_CODE_OAUTH_TOKEN_ENV] as const

  private authorStarts = 0
  private revisions = 0

  buildLaunch(ctx: AttemptContext): LaunchSpec | { refused: 'core/agent:blind-run' } {
    const mcp = Object.fromEntries(
      ctx.mcp.map((n) => [n, ctx.mcpServers?.[n]]).filter(([, v]) => v !== undefined),
    ) as Record<string, { url: string; tools: string[] }>
    if (ctx.mcp.length !== Object.keys(mcp).length)
      throw new Error('an mcp server named in the launch is not declared')
    const login = ctx.subscriptionLogin === true
    const inner = this.inner(ctx, login)
    // A first-line slash command expands in the main session only (the coordinator on an inner-review
    // launch): the factory skills carry disable-model-invocation. Without a variant, launch as is.
    const prompt =
      ctx.variant === undefined || inner !== null ? ctx.prompt : `/${ctx.variant}\n${ctx.prompt}`
    const argv = [
      CLAUDE_CODE_BIN,
      '-p', // the prompt arrives on stdin (PROMPT_FILE), not in argv
      // The user's settings only, never the target repository's own .claude/settings.json: its hooks are
      // its developers' and would run repository code at session start.
      '--setting-sources',
      'user',
      '--output-format',
      'stream-json',
      '--verbose', // mandatory: without it stream-json has no effect
      '--allowedTools',
      allowedToolsArg(ctx.tools, mcp),
      '--tools',
      builtInToolsArg(ctx.tools, inner !== null),
      '--model',
      ctx.modelAlias,
      ...(inner?.argv ?? []),
      ...(ctx.subagents === false && inner === null ? ['--settings', NO_SUBAGENT_SETTINGS] : []),
    ]
    if (Object.keys(mcp).length > 0) {
      argv.push(
        '--mcp-config',
        JSON.stringify({
          mcpServers: Object.fromEntries(
            Object.entries(mcp).map(([n, d]) => [n, { type: 'http', url: d.url }]),
          ),
        }),
      )
    }
    const env = {
      ...claudeCodeModelEnv(ctx.modelAlias, {
        subagentPin: inner === null,
        subscriptionLogin: login,
      }),
      ...(inner?.env ?? {}),
    }
    if (launchesBlind(this.credentialEnv, env)) return { refused: 'core/agent:blind-run' }
    return {
      argv,
      env,
      files: [{ path: PROMPT_FILE, content: prompt }],
      sessionIdShape: SESSION_ID_SHAPES['claude-code'],
      modelAlias: ctx.modelAlias,
    }
  }

  private inner(ctx: AttemptContext, login: boolean) {
    if (ctx.innerLoop === 'none') return null
    if (ctx.innerLoop === 'single-reviewer') {
      // A login route calls Anthropic directly, where no reviewer route exists.
      if (login)
        throw new Error(
          'the single reviewer on claude-code runs on the model gateway; a login route has no reviewer route',
        )
      return claudeCodeSingleReviewer(
        ctx.modelAlias,
        ctx.innerReviewerAlias ?? ALIAS_INNER_REVIEW,
        ctx.prompt,
        {
          noAuthorSubagents: ctx.subagents === false,
        },
      )
    }
    if (!ctx.panelCommand) throw new Error('panel-lanes needs the panelCommand of the lane panel')
    return claudeCodeInnerReview(ctx.modelAlias, ctx.prompt, ctx.panelCommand)
  }

  resumeSpec(sessionId: string, ctx: AttemptContext): LaunchSpec {
    assertSessionId(SESSION_ID_SHAPES['claude-code'], sessionId)
    const spec = this.buildLaunch({ ...ctx, variant: undefined })
    if ('refused' in spec) throw new Error(spec.refused)
    // `--resume` continues the cut session; the prompt is the continuation.
    return { ...spec, argv: [...spec.argv, '--resume', sessionId] }
  }

  stopInnerLoop(): { signal: 'SIGINT' | 'stdin'; payload?: string } {
    return { signal: 'SIGINT' }
  }

  stopSequence(): { signal: string; afterMs: number }[] {
    return STOP_SEQUENCE
  }

  parseEvent(line: string): UnifiedEvent[] {
    const trimmed = line.trim()
    if (trimmed === '') return []
    let p: Record<string, unknown>
    try {
      const v = JSON.parse(trimmed) as unknown
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return []
      p = v as Record<string, unknown>
    } catch {
      return [] // human-readable output is never parsed
    }
    const out: UnifiedEvent[] = []
    const message = p.message as
      | { id?: unknown; usage?: Record<string, unknown>; content?: unknown }
      | undefined

    if (message && Array.isArray(message.content))
      this.trackSubagents(message.content as Block[], out)

    if (message?.usage) {
      // The stream repeats a message's usage on every content-block line; the consumer counts it once
      // per messageId. A message without an id is its own (fail-closed): a hash of the line.
      const messageId =
        typeof message.id === 'string' && message.id !== ''
          ? message.id
          : `anon:${createHash('sha1').update(trimmed).digest('hex').slice(0, 16)}`
      out.push({ type: 'usage-delta', messageId, usage: usageOf(message.usage) })
      return out
    }
    if (p.type === 'result') {
      const usage =
        modelUsageOf(p.modelUsage) ?? (p.usage ? usageOf(p.usage as Record<string, unknown>) : null)
      if (usage) out.push({ type: 'result-total', usage })
      // An API error ends the turn with is_error: the turn was cut, not completed.
      const cut =
        p.is_error === true || (typeof p.subtype === 'string' && p.subtype.startsWith('error'))
      out.push({ type: cut ? 'stream-cut' : 'turn-end' })
      return out
    }
    if (p.type === 'system' && p.subtype === 'init') {
      out.push({ type: 'turn-start' })
    }
    if (out.length === 0)
      out.push({ type: 'cli-event', name: String(p.type ?? 'unknown'), data: p })
    return out
  }

  // The author started once; every later start or SendMessage to it is a revision.
  private trackSubagents(content: Block[], out: UnifiedEvent[]): void {
    for (const b of content) {
      if (b.type !== 'tool_use') continue
      const name = String(b.name)
      const sub = b.input?.subagent_type
      if ((name === 'Agent' || name === 'Task') && typeof sub === 'string') {
        out.push({ type: 'subagent', name: sub })
        if (sub === AUTHOR_AGENT && ++this.authorStarts > 1)
          out.push({ type: 'inner-revision', n: ++this.revisions })
      } else if (name === 'SendMessage') {
        out.push({ type: 'inner-revision', n: ++this.revisions })
      }
    }
  }
}
