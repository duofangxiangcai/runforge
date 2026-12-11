import {
  AUTHOR_AGENT,
  COORDINATOR_AGENT,
  PANEL_REVIEWER_AGENT,
  REVIEWER_AGENT,
  panelCoordinatorPrompt,
  reviewerPrompt,
  singleReviewerCoordinatorPrompt,
} from './inner-loop'

// The inner review on Claude Code: the main session is the coordinator, `author` and the reviewer(s)
// are `--agents` subagents, and a PreToolUse hook holds the coordinator and the reviewer to their
// tools (design record 2026-10-11-inner-review-on-claude-code, 2026-11-09-single-reviewer).

/** The env variable that carries the hook script into the Pod. */
export const INNER_REVIEW_HOOK_ENV = 'WB_INNER_REVIEW_HOOK'

// Linux limits one argv string to 128 KiB (MAX_ARG_STRLEN); `--agents` is one.
export const AGENTS_ARG_LIMIT_BYTES = 122_880

const AUTHOR_PROMPT =
  'You do the work: write and revise the artefacts the request you are given asks for.'

// The request rides in the author's own definition rather than in the coordinator's Agent calls:
// copying it there verbatim cost ~1 800 output tokens and 25-35 s at every author start.
const requestSection = (request: string): string => `\n\n# The request\n\n${request}`

// Claude Code blocks a call only on exit 2; any other failure of the hook lets the call through, so a
// missing script, a node that cannot start or a script that throws all end in exit 2.
const HOOK_COMMAND = `[ -n "$${INNER_REVIEW_HOOK_ENV}" ] && node -e "$${INNER_REVIEW_HOOK_ENV}" || exit 2`

/**
 * The hook's decision script (Claude Code passes a JSON object on stdin). `agent_id` and `agent_type`
 * are present only for a subagent's call (measured on 2.1.222 and 2.1.318), so a call without them is
 * the coordinator's. Unreadable input is treated as the coordinator's, which denies everything but its
 * own tools. The panel reviewer may run exactly the panel command; any other subagent only reads; the
 * coordinator may start only the author and its reviewers (a built-in agent would run on the author's
 * model and make the review a same-model one). `.env` files are never readable in a review.
 */
export const innerReviewHookScript = (panelCommand: string | null): string => `
let raw = ''
process.stdin.on('data', (d) => (raw += d)).on('end', () => {
  let e = {}
  try { e = JSON.parse(raw) || {} } catch {}
  const isSub = typeof e.agent_id === 'string' && e.agent_id !== ''
  const decide = (decision, reason) => process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }))
  const deny = (reason) => decide('deny', reason)
  const input = e.tool_input || {}
  if (isSub && e.agent_type === '${AUTHOR_AGENT}') return
  if (isSub && e.agent_type === '${PANEL_REVIEWER_AGENT}') {
    const command = String(input.command || '').trim()
    if (e.tool_name === 'Bash' && ${JSON.stringify(panelCommand)} !== null && command === ${JSON.stringify(panelCommand)})
      return decide('allow', 'The inner panel command.')
    return deny('The review panel only runs its one command.')
  }
  const allowed = isSub ? ['Read', 'Glob'] : ['Agent', 'Task', 'SendMessage', 'TaskOutput']
  if (!allowed.includes(e.tool_name))
    return deny(isSub ? 'A reviewer only reads.' : 'The coordinator writes nothing; the author does the work.')
  const type = String(input.subagent_type || '')
  if (!isSub && (e.tool_name === 'Agent' || e.tool_name === 'Task') && !${JSON.stringify([AUTHOR_AGENT, PANEL_REVIEWER_AGENT, REVIEWER_AGENT])}.includes(type))
    return deny(${JSON.stringify(`The coordinator starts only the author and its reviewer: set subagent_type to "${AUTHOR_AGENT}", "${REVIEWER_AGENT}" or "${PANEL_REVIEWER_AGENT}".`)})
  const path = String(input.file_path || input.path || '')
  if (e.tool_name === 'Read' && /\\.env(\\.[^/]*)?$/.test(path)) return deny('Environment files are not readable in a review.')
})
`

// Blocks (exit 2) an Agent or Task call a subagent makes; the main session (no agent_id) passes.
export const NO_SUB_SUBAGENTS =
  `node -e "let r='';process.stdin.on('data',d=>r+=d).on('end',()=>{let e={};try{e=JSON.parse(r)||{}}catch{}` +
  `if(e.agent_id){process.stderr.write('Subagents are not allowed: do the task yourself.\\n');process.exit(2)}})"`

export interface InnerReviewLaunch {
  argv: string[]
  env: Record<string, string>
  prompts: { name: string; prompt: string }[]
}

function checkedAgents(agents: object, what: string): string {
  const json = JSON.stringify(agents)
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes > AGENTS_ARG_LIMIT_BYTES) {
    throw new Error(
      `the ${what}'s agent definitions are ${bytes} bytes, above the 120 KiB one argument may carry`,
    )
  }
  return json
}

const hookSettings = (extra: object[] = []): string =>
  JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: HOOK_COMMAND }] }, ...extra],
    },
  })

/** panel-lanes: the author, and one review agent that runs the lanes as one command. */
export function claudeCodeInnerReview(
  authorModel: string,
  request: string,
  panelCommand: string,
): InnerReviewLaunch {
  const authorPrompt = `${AUTHOR_PROMPT}${requestSection(request)}`
  const coordinator = panelCoordinatorPrompt(panelCommand)
  const panel = `Run exactly \`${panelCommand}\` once with the Bash tool, with run_in_background set to false, and reply with its full output verbatim.`
  const agents = checkedAgents(
    {
      [AUTHOR_AGENT]: {
        description: 'Does the work: writes and revises the artefacts.',
        prompt: authorPrompt,
        model: authorModel,
      },
      // It only runs a command, so the cheapest model serves; the lanes run on the reviewer model inside the command.
      [PANEL_REVIEWER_AGENT]: {
        description: 'Runs the review panel command and returns its output verbatim.',
        prompt: panel,
        tools: ['Bash'],
        model: 'haiku',
      },
    },
    'inner review',
  )
  return {
    argv: ['--agents', agents, '--append-system-prompt', coordinator, '--settings', hookSettings()],
    prompts: [
      { name: COORDINATOR_AGENT, prompt: coordinator },
      { name: AUTHOR_AGENT, prompt: authorPrompt },
      { name: PANEL_REVIEWER_AGENT, prompt: panel },
    ],
    env: { [INNER_REVIEW_HOOK_ENV]: innerReviewHookScript(panelCommand) },
  }
}

/** single-reviewer: the author and a read-only `reviewer` subagent on the inner-review alias. */
export function claudeCodeSingleReviewer(
  authorModel: string,
  reviewerAlias: string,
  request: string,
  opts: { noAuthorSubagents?: boolean } = {},
): InnerReviewLaunch {
  const authorPrompt = `${AUTHOR_PROMPT}${requestSection(request)}`
  const coordinator = singleReviewerCoordinatorPrompt()
  const reviewer = reviewerPrompt('Glob')
  const agents = checkedAgents(
    {
      [AUTHOR_AGENT]: {
        description: 'Does the work: writes and revises the artefacts.',
        prompt: authorPrompt,
        model: authorModel,
      },
      [REVIEWER_AGENT]: {
        description:
          'Read-only reviewer. Reads the named files from disk and answers PASS or FAIL.',
        prompt: reviewer,
        tools: ['Read', 'Glob'],
        model: reviewerAlias,
      },
    },
    'single reviewer',
  )
  // `subagents: false` binds the author, not the coordinator, which has to start it.
  const noSub = opts.noAuthorSubagents
    ? [{ matcher: 'Agent|Task', hooks: [{ type: 'command', command: NO_SUB_SUBAGENTS }] }]
    : []
  return {
    argv: [
      '--agents',
      agents,
      '--append-system-prompt',
      coordinator,
      '--settings',
      hookSettings(noSub),
    ],
    prompts: [
      { name: COORDINATOR_AGENT, prompt: coordinator },
      { name: AUTHOR_AGENT, prompt: authorPrompt },
      { name: REVIEWER_AGENT, prompt: reviewer },
    ],
    env: { [INNER_REVIEW_HOOK_ENV]: innerReviewHookScript(null) },
  }
}
