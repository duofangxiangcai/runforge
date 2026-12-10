import { DOC_AGENT_ACTIONS } from './doc-agent-actions'
import { DOC_VERDICTS, FEEDBACK_DIRECTIONS } from './intent'
import type { DocAgentCaller, DocAgentCallerKind, DocAgentOutcome } from './agent-shapes'
import type { DocAgentService } from './doc-agent.service'
import type { DocVerdict, FeedbackDirection } from './intent'
import type { CallContext, GatewayTool } from '../../../gateway/tool'
import { MCP_SERVICE_USERNAME } from '../../governance/identity'

// The MCP front end of the documentation agent, built like `core/docs/docs-toolset.ts`: one function
// over one service, returning gateway tools, so the call passes the same governance envelope and is
// audited the same way as every other tool. MCP is a second transport, never a second door.
//
// **Who the caller is.** A developer who signed in to the MCP server (WP-41.19) calls as themselves:
// the run's `requestedBy` is that person, so `resumedRun`, `requireRequester` and the notice owner
// all work on the same field the page lane uses, and no per-session owner map is needed. A session
// with no sign-in still runs as the frozen `MCP_PRINCIPAL` (`mcp-service`) and is refused both tools
// (`requirePerson`), because the service would be comparing itself with itself.
//
// The request is `via: 'agent'` acting for that person (WP-41.40), so it can never
// pass a human-approval route. The tool returns a DRAFT and never a write (`UC-KNOW-10`): the
// authorization is a second step over `kb-api/kb-write.controller.ts`'s `POST /kb/write/drafts/:id/authorize`,
// reachable by chain and id, both in the outcome this tool returns. The gate does not require the
// opener, and a forced draft still needs a confirmer who is not the requester.
//
// **The boundary is the person.** Both tools refuse a session with no signed-in person (below), the
// controller answers such a call 401 before it gets here, and the Pod lane is refused them in
// `mcp-server.factory.ts`. The refusal of a declared pipeline agent in admission stays as the
// corpus's statement (UC-DOCAG-1), no longer the only thing between a Pod and a run. Authorizing
// a draft stays with the person on the authenticated route: the doc-agent `authorize` is open to
// agent-marked requests (WP-41.28 D4) for free drafts of the caller's OWN run, and `requireRequester`
// is what weighs the owner, so a stranger holding a run id is refused there.
export const DOC_AGENT_TOOL = 'kb.document'
// One round of feedback on a draft that DOC_AGENT_TOOL returned (UC-KNOW-11).
export const DOC_AGENT_FEEDBACK_TOOL = 'kb.document.feedback'

// **The axis is `kb` and not `docs`, and that is a decision rather than a default.**
// `mcp-tool-schemas.ts` attaches the pk subset note by AXIS and warns in that file that "a fourth
// docs tool would land on the wrong side of the line, and it would do so silently". This is that
// fourth tool, and it belongs on the other side: the `docs` axis is index routing over clones of the
// engineering standards and paradise-knowledge, while this tool drafts changes to the wiki knowledge
// base that `kb.search` and `kb.read` serve. On `docs` it would have been handed a scope sentence
// about the pk plugin's skills and subagent, which is false of it, and nobody would have written a
// line to make that happen.
const DOC_AGENT_AXIS = 'kb' as const

// The transport's word for who is calling, translated into the corpus's word. A table rather than an
// if-chain because `satisfies` makes it exhaustive: a third member added to `CallContext.callerKind`
// stops compiling here instead of falling through to a default the corpus never wrote.
const MCP_CALLER_KINDS = {
  editor: 'session',
  agent: 'pipeline-agent',
} as const satisfies Record<NonNullable<CallContext['callerKind']>, DocAgentCallerKind>

// Absent stays absent. It is NOT defaulted to `session`, which is the one line that would make
// `UC-DOCAG-1` decorative: `POST /api/gateway/invoke` is a third door whose context carries no
// caller kind at all, and admission has to fail closed on it.
export function callerKindOf(declared: CallContext['callerKind']): DocAgentCallerKind | undefined {
  return declared === undefined ? undefined : MCP_CALLER_KINDS[declared]
}

// The caller the agent admits on, assembled from the transport's declaration and the transport's
// principal. An undeclared kind yields no caller at all, and `admitRequest` refuses that as
// `undeclared-caller`.
function callerOf(ctx: CallContext): DocAgentCaller | undefined {
  const kind = callerKindOf(ctx.callerKind)
  return kind === undefined ? undefined : { kind, username: ctx.identity.username }
}

export function docsAgentToolset(agent: DocAgentService): GatewayTool[] {
  return [
    {
      name: DOC_AGENT_TOOL,
      axis: DOC_AGENT_AXIS,
      // A write, because the call opens a chain and a workspace on this host and spends a round of a
      // budget. Nothing of the wiki changes: what makes it a write is the state it creates here, the
      // same reading `kb.write.chain` takes of itself. The action is the one `DocAgentApiModule`
      // registered; the gateway's own `registerWrite(tool.action)` at assembly adds the same string
      // to a `Set` and therefore adds nothing, so this name and the controller's are one name on
      // purpose and neither file owns a second.
      kind: 'write',
      action: DOC_AGENT_ACTIONS.request,
      // The contract a model reads before it calls. The second sentence is the one that has to be
      // here rather than in a comment: a client that believed this call landed the change would
      // stop after it, and the draft would sit unauthorized until the sweep ended it.
      title:
        'Ask the documentation agent to change the knowledge base, or to answer a question about ' +
        'it. Returns a draft and never a write: a person authorizes the draft afterwards over the ' +
        'authenticated HTTP route, which this call cannot do.',
      // The async is not decoration: the argument validation throws SYNCHRONOUSLY, and a handler
      // that throws synchronously bypasses every caller that only awaits the return value.
      handler: async (ctx: CallContext): Promise<DocAgentOutcome> => {
        requirePerson(ctx, DOC_AGENT_TOOL)
        const outcome = await agent.request({
          // The authenticated principal of this transport and never a field of the input. Over MCP
          // it is always `mcp-service`; an input that named a person would be a caller nominating
          // the party the gate later weighs a confirmation against.
          caller: callerOf(ctx),
          prompt: requireStr(ctx.input, 'prompt'),
          verdict: verdictOf(ctx.input),
          supplied: optionalStr(ctx.input, 'supplied'),
          // THE SAME FLAG THE HTTP ROUTES TAKE, and neither this handler nor the schema read it
          // until now, which left one row of the routing table unreachable over this transport: a
          // caller who says a page is too thin gets that page rearranged, because "documented plus
          // too-thin" reads the code only where the pages record where the topic lives, and no page
          // of this deployment records one. On the other lane a person can spend a round of
          // feedback asking for the code; there is no feedback tool here, so this argument was the
          // only way in and it was not declared. Two contracts for one service is what the HTTP
          // controller names as the thing that must not happen, and this was one.
          needsCodeAnalysis: optionalBool(ctx.input, 'needsCodeAnalysis'),
          acknowledgedReport: optionalStr(ctx.input, 'acknowledgedReport'),
          // THE OTHER HALF OF THE SECOND TWO-CALL SHAPE, and this handler was missing it exactly as
          // the HTTP route was. The service no longer infers the acceptance of an offer from the
          // shape of a call: it is named, by the id of the answer it is about (`UC-DOCAG-7`), and a
          // follow-up that continues a run without naming either the report or the answer is
          // refused. So this lane advertised `run` as the way to take an offer up while dropping
          // the only field that makes it one, and every acceptance over this transport was refused.
          acknowledgedAnswer: optionalStr(ctx.input, 'acknowledgedAnswer'),
          // The run this call continues, weighed rather than forwarded: see `ownRun` and the head
          // of this file for why this transport cannot leave that to `resumedRun`.
          run: ownRun(ctx),
        })
        return outcome
      },
    },
    {
      name: DOC_AGENT_FEEDBACK_TOOL,
      axis: DOC_AGENT_AXIS,
      // A write for the reason `kb.document` is: a round spends budget and changes the draft held
      // on this host. The service weighs the draft's run owner against the caller (`requireRequester`),
      // so only the person who opened the run can send it.
      kind: 'write',
      action: DOC_AGENT_ACTIONS.feedback,
      title:
        'Send one round of feedback on a draft kb.document returned: the agent revises the draft ' +
        'within the guidelines and the reviewer reads it again. Only the person who opened the ' +
        'run can do this. Returns the revised draft; it still writes nothing.',
      handler: async (ctx: CallContext): Promise<DocAgentOutcome> => {
        requirePerson(ctx, DOC_AGENT_FEEDBACK_TOOL)
        return agent.feedback({
          caller: callerOf(ctx),
          chain: requireStr(ctx.input, 'chain', DOC_AGENT_FEEDBACK_TOOL),
          id: requireStr(ctx.input, 'draftId', DOC_AGENT_FEEDBACK_TOOL),
          prompt: requireStr(ctx.input, 'prompt', DOC_AGENT_FEEDBACK_TOOL),
          direction: directionOf(ctx.input),
          needsCodeAnalysis: optionalBool(ctx.input, 'needsCodeAnalysis'),
        })
      },
    },
  ]
}

// Both tools belong to a person (WP-41.19). The frozen service principal is what an unsigned session
// runs as, and the service would be comparing itself with itself on every owner check.
// Off unless MCP_DOCUMENT_REQUIRES_LOGIN is 'true': until then a tokenless call still runs as
// the service.
export function documentRequiresLogin(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCP_DOCUMENT_REQUIRES_LOGIN === 'true'
}

function requirePerson(ctx: CallContext, tool: string): void {
  if (documentRequiresLogin() && ctx.identity.username === MCP_SERVICE_USERNAME) {
    throw new Error(`${tool} needs a signed-in person: sign in to the MCP server first.`)
  }
}

function directionOf(input: CallContext['input']): FeedbackDirection | undefined {
  const value = input?.direction
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !(FEEDBACK_DIRECTIONS as readonly string[]).includes(value)) {
    throw new Error(
      `${DOC_AGENT_FEEDBACK_TOOL}: direction must be one of ${FEEDBACK_DIRECTIONS.join(' | ')}`,
    )
  }
  return value as FeedbackDirection
}

// The run this call continues. The run record's owner is its `requestedBy`, and `resumedRun` weighs
// it against the caller's username, so a run id is a handle and not a permission: only the signed-in
// person who opened a run continues it (an unsigned session never gets this far, `requirePerson`).
function ownRun(ctx: CallContext): string | undefined {
  return optionalStr(ctx.input, 'run')
}

// Validated at the ENTRY POINT, the way `docs-toolset.ts` validates its own closed enum: a blank
// prompt is a caller error, and reading it as "no prompt" would present this call to the write path
// as Station 6 and take the one path where no reviewer reads the draft.
function requireStr(input: CallContext['input'], key: string, tool = DOC_AGENT_TOOL): string {
  const value = input?.[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${tool}: ${key} is required and must not be blank`)
  }
  return value
}

// Absence is legal, and "given yet unusable" is an error. An empty string reads as absent, which is
// the safe direction for both of these: an empty `supplied` means the user supplied nothing, and an
// empty `acknowledgedReport` names no report, so a removal answers with the report again instead of
// opening a chain.
function optionalStr(input: CallContext['input'], key: string): string | undefined {
  const value = input?.[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new TypeError(`${DOC_AGENT_TOOL}: ${key} must be a string when given`)
  }
  return value
}

// The one flag of this call, read as strictly as `optionalStr` reads the strings beside it, and for
// the reason `doc-agent.controller.ts` gives for its own `optionalBoolean`: one layer down the value
// has been validated already and anything but `true` honestly means "no analysis", while up here a
// caller that sent the string 'yes' made a mistake that has an answer, and handing them the row that
// does not read the code without a word is not it.
//
// `false` is NOT folded into absent, and there is no empty twin to fold: a caller that says no to
// the read has said something, and it travels as itself.
function optionalBool(input: CallContext['input'], key: string): boolean | undefined {
  const value = input?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    throw new TypeError(`${DOC_AGENT_TOOL}: ${key} must be a boolean when given`)
  }
  return value
}

function verdictOf(input: CallContext['input']): DocVerdict | undefined {
  const value = input?.verdict
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !(DOC_VERDICTS as readonly string[]).includes(value)) {
    throw new Error(`${DOC_AGENT_TOOL}: verdict must be one of ${DOC_VERDICTS.join(' | ')}`)
  }
  return value as DocVerdict
}
