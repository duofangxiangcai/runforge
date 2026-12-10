import type { CallContext, GatewayTool } from '../gateway/tool'
import { UnknownIntentError, type IntentService } from './intent.service'
import type { SessionTelemetry } from './session-telemetry'

// The intent call, as a gateway tool.
//
// **It is a tool and not an HTTP route, because the caller is the AGENT.** The plan source is
// explicit: "Before Claude Code works, it declares an intent … and calls the AI-workbench with it."
// A hook cannot declare an intent — it does not know what the session is about to do — so the only
// caller that can is the session itself, and the only thing a session can call is a tool. Its twin,
// `resolve`, stays an HTTP route for the mirror-image reason: it needs `cwd` and `session_id`,
// which the hook has and the agent does not.
//
// **Axis `kb`, and that is a claim rather than a convenience.** The MCP surface is axis-filtered by
// a human ruling (`mcp-server.factory.ts`, 2026-08-04), and `kb` is what this call is: the corpus
// puts the intent call and the search on one retrieval surface — "the intent call serves it like a
// guideline, and the search serves what the intent call does not" (`UC-KNOW-20`). One is keyed by
// topic and the other by the kind of work, and both answer with pages of the knowledge base.
//
// `kind: 'read'` and no `authRef`: it serves pages and writes nothing, and the credential it would
// need belongs to the store this process already holds.

export const SESSION_INTENT_TOOL = 'session.intent'

// The gateway envelope audits every call that passes through it, which covers WHO called and
// WHETHER it succeeded. What it cannot know is WHICH intent was declared and how many guidelines
// that served, and those are the two facts `UC-KNOW-25` asks for by name: the distribution of
// declared intents is what shows a vocabulary being gamed instead of used. So the handler records
// them itself, in addition to the envelope's own row rather than instead of it.
export function sessionToolset(intents: IntentService, telemetry: SessionTelemetry): GatewayTool[] {
  return [
    {
      name: SESSION_INTENT_TOOL,
      axis: 'kb',
      kind: 'read',
      action: SESSION_INTENT_TOOL,
      title: 'Declare what kind of work this session is doing, and receive the guidelines for it',
      handler: async (ctx: CallContext) => {
        const sessionId = str(ctx.input, 'sessionId') || ctx.runId || ''
        const project = str(ctx.input, 'project')
        const actor = ctx.identity?.username ?? 'unknown'
        try {
          const answer = await intents.declare(sessionId, ctx.input?.intent, project, actor)
          telemetry.record(
            answer.unchanged ? 'session.intent.unchanged' : 'session.intent.declared',
            actor,
            sessionId,
            {
              intent: String(ctx.input?.intent),
              project,
              toolClass: answer.toolClass,
              guidelines: answer.guidelines.length,
            },
          )
          return answer
        } catch (error) {
          if (!(error instanceof UnknownIntentError)) throw error
          // The attempted intent is recorded, not just the refusal. UC-KNOW-25 asks for the
          // distribution of declared intents precisely to see a vocabulary being gamed, and the one
          // event that would evidence gaming is this one -- a refusal that dropped what was tried
          // would leave nothing to count. Bounded, because it is caller-supplied and lands in jsonb.
          telemetry.record('session.intent.refused', actor, sessionId, {
            intent: String(ctx.input?.intent).slice(0, 200),
            project,
            reason: 'unknown-intent',
          })
          // The vocabulary travels with the refusal: a caller that guessed cannot guess better
          // without it, and the harness makes no best-effort match on its behalf (`UC-KNOW-19`).
          // Returned rather than thrown, so the model reads the vocabulary instead of a stack.
          return { error: 'unknown-intent', vocabulary: error.vocabulary }
        }
      },
    },
  ]
}

function str(input: CallContext['input'], key: string): string {
  const value = input?.[key]
  return typeof value === 'string' ? value : ''
}
