import { ADVANCE_TARGETS, STATUS_ORDER } from '../../core/connectors/relay-shape'
import { DOC_VERDICTS, FEEDBACK_DIRECTIONS } from '../../core/docs/agent/intent'
import { DOC_TASKS } from '../../core/docs/docs.types'
import { LOCALES } from '../../core/prompts/prompt-shape'
import type { ToolParam } from '../../core/registry/spi'
import { VOCABULARY } from '../../session/intent-vocabulary'
import { RELAY_DIRECTIONS } from '../../relay/relay-contract'
import type { ToolAxis } from '../tool'

// The annotation key that marks the argument a run's free text may fill (see `paramsFor` below).
// Declared before SCHEMAS so the table writes it through this constant: a literal copy of the key
// would stop matching the strip loop in `inputSchemaFor` the day the constant changed, and the
// annotation would leak into the schema a client is handed.
const RUN_TEXT = 'x-fromRunText'

// **`minLength: 1` means "not blank"**, and this file's validator enforces it on the TRIMMED value —
// `'   '` is refused exactly as `''` is (mcp-arg-validation.ts). Standard JSON Schema has no keyword
// for "non-whitespace", so that one step is deliberately stricter than the letter of the schema a
// client is handed; a client that pre-validates locally therefore gets a loud refusal from us rather
// than a wrong answer, which is the direction this endpoint is allowed to differ in.
//
// Why every REQUIRED string carries it (REVIEW FIX, the empty twin of the null case): `required`
// answers presence only, so `{"q": ""}` and `{"q": "   "}` walked straight through the guard written
// to stop `{"q": null}` — measured, both reached kb.search, which short-circuits on a falsy query,
// returns `{query:'', hits:[]}` with NO `degraded`, and caches it. Same shape on every other axis: a
// blank documentId/entry_point/source/path can never name a real thing, so the only sentence it can
// produce downstream is "found nothing" — design §6.1's worst failure mode, spoken by our own front
// door. Whitespace-only is refused with the empty string on all of them for one reason: each of these
// values is either trimmed before use or compared verbatim against ids that carry no spaces, so a
// whitespace-only value is a caller bug in both readings and cannot be a legitimate lookup.
//
// Where it is deliberately NOT declared:
//  - `task` / `locale` — a closed enum already refuses `''`, and adding minLength would report one
//    mistake under two different words (the same reason the validator does not re-report a missing
//    required property in its property loop).
//  - the OPTIONAL strings (`anchor`, `revision`, `language`, `docs.route.source`) — the code behind them reads a
//    falsy value as "unset" (`input.source ? [require(source)] : this.mounted`), so `''` means
//    exactly what an omitted property means. Refusing it here would make this edge stricter than the
//    service it fronts, which is the mirror-image bug.
const NOT_BLANK = 1

// The largest `limit` this transport accepts on kb.search. Chosen as `DEFAULT_RERANK_POOL`, the
// deepest candidate pool KbSearchService fetches on its own initiative: at or below it the caller is
// asking for hits the service was going to retrieve anyway, above it the caller alone sets the
// retrieval depth, the number of cross-encoder scorings, and the size of a cache entry — on an
// endpoint that is unauthenticated by the §6 ruling. `limit: 1e9` and `Number.MAX_SAFE_INTEGER` were
// both measured passing validation before this bound existed (REVIEW FIX).
//
// A literal rather than an import of `DEFAULT_RERANK_POOL`: that constant is only the DEFAULT pool
// (the real one is a KbSearchService constructor argument), so importing it would tie the advertised
// protocol contract to a tuning knob and move the client-visible maximum whenever someone turned it.
// The number is a protocol decision that happens to have been taken from there.
export const MAX_SEARCH_LIMIT = 30

// The client-facing contract of each gateway tool: **plain JSON Schema**, isomorphic with
// `core/kb/answer/kb-agent-tools.ts` and with no zod anywhere. The low-level MCP `Server` takes
// `inputSchema` as-is, so declaring tools here costs nothing beyond the shapes themselves.
const SCHEMAS: Record<string, Record<string, unknown>> = {
  'kb.search': {
    type: 'object',
    properties: {
      // The ONE argument in this table a run's free text may fill (see `paramsFor` / RUN_TEXT). It is
      // declared here rather than inferred from the type because `kb.read.documentId`,
      // `docs.route.repo` and `docs.read.path` are required strings too, and a ticket body is not an
      // id, a repository or a path. Stripped before the schema reaches a client.
      q: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'Search query (may not be blank)',
        [RUN_TEXT]: true,
      },
      // `integer` + `minimum: 1`, not a bare `number`. Task 5 measured limit 0 and -3 returning
      // `{hits: 0}` with no `degraded` — a caller bug indistinguishable from a trustworthy "the KB
      // does not say" — because hybridSearchCandidates answers limit <= 0 with [] and the toolset's
      // num() passes any finite number through. Declaring the bound is what lets the MCP edge
      // refuse it; see mcp-arg-validation.ts. `maximum` is the other end of the same axis; see
      // MAX_SEARCH_LIMIT for why it sits where it does.
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_SEARCH_LIMIT,
        // No default named here: the default hit count is a KbSearchService tuning knob, and a number
        // copied into the contract would go on telling clients the old value once it was turned.
        description: `Max hits (at most ${MAX_SEARCH_LIMIT}; omitted, the service default applies)`,
      },
    },
    required: ['q'],
  },
  'kb.read': {
    type: 'object',
    properties: {
      documentId: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'Document id from a kb.search hit (via.documentId)',
      },
      anchor: {
        type: 'string',
        description: 'Optional section anchor; omit to read the whole document',
      },
      // WP-39.7. Optional, and naming it never refuses: the bytes come back either way and the
      // answer carries `citationChanged` when the passage has moved. Taken from the `revision` a
      // search hit carried, so a decision that rests on exact wording can tell whether the wording
      // it read is the wording it is acting on. No `minLength`, like the other optional strings:
      // `kb-toolset.ts` reads `''` as "no revision named", so refusing it here would make this edge
      // stricter than the tool it fronts.
      revision: {
        type: 'string',
        description: 'The revision a search hit reported for this passage, to detect a change',
      },
    },
    required: ['documentId'],
  },
  // `WP-40.5`. The draft lane of the documentation agent, and the only tool on this surface that is
  // a `write`. Its arguments are declared for the reason the whole table exists: a model handed an
  // unintrospectable write tool starts guessing, and this one opens a chain when it guesses right.
  'kb.document': {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        minLength: NOT_BLANK,
        description:
          'What you want documented, removed or answered, in your own words (may not be blank)',
      },
      verdict: {
        type: 'string',
        enum: [...DOC_VERDICTS],
        description:
          'Your verdict on documentation that already exists: too-thin expands it, too-long ' +
          'removes from it, none returns it and asks',
      },
      supplied: {
        type: 'string',
        description: 'The information itself, when you have it. Omitted, the agent reads the code.',
      },
      // THE SAME FLAG THE TWO HTTP ROUTES TAKE (`doc-agent.controller.ts`), and the MCP lane was
      // behind them on it: neither this table nor the handler read it, so one row of the routing
      // table was unreachable over this transport. "Documented plus too-thin" reads the code only
      // where the pages record where the topic lives, which is no page of this deployment, so a
      // caller who calls a page too thin was answered with that same page rearranged. The other
      // lane can spend a round of feedback asking for the code; this one has no feedback tool, so
      // the flag on the request is the only way in, and an argument no client is told about is one
      // no client sends. Typed, so the edge refuses a non-boolean the way the handler does
      // (`optionalBool`) rather than reading 'yes' as a request for the read.
      needsCodeAnalysis: {
        type: 'boolean',
        description:
          'Ask for the code to be read for this request. It reaches the one row where the topic ' +
          'is documented and you call the page too thin, which otherwise drafts from the existing ' +
          'pages alone. Omitted, that row decides for itself.',
      },
      acknowledgedReport: {
        type: 'string',
        description:
          'The id of the ramifications report a removal returned. A removal needs two calls: the ' +
          'first returns the report, the second names it here.',
      },
      // The second call of the OTHER two-call shape, and this table declared it nowhere while its
      // `run` description invited clients into it. An answered outcome ends with an offer to
      // document what it just answered; taking that offer up is naming the run AND this id, and the
      // service refuses a follow-up that names only the run. So a client that read this table sent
      // the call that is refused, and the acceptance was unreachable over this transport.
      //
      // THE ID AND NOT A FLAG, because it names WHICH answer the yes is about: a run can answer
      // again, and a yes meant for the answer the caller read must not draft the one that replaced
      // it. No `minLength`, like the optional strings beside it.
      acknowledgedAnswer: {
        type: 'string',
        description:
          'The answerId an answered outcome returned. Taking up its offer to document that answer ' +
          'needs two values: this id and the run it came from. The id says which answer you are ' +
          'accepting, since a run can answer more than once.',
      },
      // The other half of BOTH two-call shapes, and useless without the id beside it: what the call
      // acknowledges is checked against what that run holds, so a second call that names a report
      // or an answer but no run opens a fresh run, never reads the stored one back, and answers
      // with the report again. No `minLength`, like the other optional strings here: the handler
      // reads `''` as "no run named" (`optionalStr` in `docs-agent-toolset.ts`), so an empty value
      // means what an omitted property means and refusing it would make this edge stricter than the
      // lane it fronts.
      //
      // THE DESCRIPTION USED TO LEAD A CLIENT INTO THE ONE REFUSED SHAPE. It said the run came
      // "from the runId of a previous answer" and that omitting it starts a new request, which
      // reads as "name the run and say yes" for the offer of an answered run. That is exactly the
      // call the service refuses: it no longer infers an acceptance from the shape of a follow-up,
      // because every follow-up on an answered run names the run, and a second question, a
      // correction or a retry were all silently redrafting the old answer. The run id is the
      // conversation; the id beside it is what this call answers.
      //
      // THE SESSION RULE IS PART OF THE CONTRACT, not an implementation detail, which is why it is
      // in the text a client reads rather than only in the handler that enforces it. Every caller
      // of this transport is one principal, so the service's own requester check cannot separate
      // two sessions; `docs-agent-toolset.ts` binds a run to the session it was opened under and
      // refuses the rest. A client that knows the rule can see why its call was refused.
      run: {
        type: 'string',
        description:
          'The run this call continues. Omit it to start a new request. Two calls continue a run, ' +
          'and each of them names what it answers beside the run: the second call of a removal, ' +
          'beside acknowledgedReport, and taking up the offer to have an answer documented, ' +
          'beside acknowledgedAnswer. A run id on its own is not an acceptance and is refused. ' +
          'Only the signed-in person who opened a run may continue it.',
      },
    },
    required: ['prompt'],
  },
  // WP-41.19. One round of feedback on a draft `kb.document` returned, the MCP twin of the page's
  // `POST /docs-agent/drafts/:id/feedback`. The draft is addressed by the PAIR, as there: two chains
  // can hold a byte-identical draft. Only the person who opened the run may send it.
  'kb.document.feedback': {
    type: 'object',
    properties: {
      chain: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'The chain of the draft, as the draft in the kb.document outcome carries it',
      },
      draftId: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'The draftId of the draft, as the kb.document outcome returned it',
      },
      prompt: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'What should change in the draft, in your own words (may not be blank)',
      },
      direction: {
        type: 'string',
        enum: [...FEEDBACK_DIRECTIONS],
        description:
          'add (the default) puts more into the documentation; remove takes something out of it',
      },
      needsCodeAnalysis: {
        type: 'boolean',
        description: 'Ask for the code to be read again for this round',
      },
    },
    required: ['chain', 'draftId', 'prompt'],
  },
  // Admitted to the MCP surface by the 2026-08-04 human ruling, because DESIGN-0023 names it the
  // gateway face "for out-of-stack callers and agents over MCP". Admitting it without this schema
  // would have dropped it onto the permissive `{properties:{}}` fallback — the exact shape the axis
  // ruling exists to remove.
  //
  // `required` + `minLength` together catch at the protocol edge what prompt-resource.ts:28-31 does
  // not catch at the gateway edge: its `str()` turns a missing entry_point into '', so an empty
  // lookup and a real one are indistinguishable down there. **`required` alone did NOT catch it**
  // — this comment used to claim it did, naming the very value it let past: `{"entry_point": ""}`
  // satisfies presence, so it walked through and reached the gateway (measured). `minLength` is the
  // half that was missing, and the claim is now true of the pair rather than of `required`.
  'prompt.read': {
    type: 'object',
    properties: {
      entry_point: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'Capability entry point, e.g. "commit", "code-review", "diagram"',
      },
      locale: {
        type: 'string',
        // The locales `prompt.read` serves (DESIGN-0023: en is authoritative, the others fall back
        // to it): `prompt-shape`'s runtime list, the one the `Locale` type is derived from, so a
        // locale added there is advertised and accepted here with no second list to forget.
        enum: [...LOCALES],
        description: 'Requested locale; anything missing falls back to en',
      },
    },
    required: ['entry_point'],
  },
  'docs.sources': { type: 'object', properties: {} },
  'docs.route': {
    type: 'object',
    properties: {
      // Closed enum, sourced from DOC_TASKS so the protocol surface cannot drift from the routing
      // table's own task dimension (Q1). An open string would let a client invent a task the router
      // silently has no entry for, which reads as "nothing documented" rather than "bad input".
      task: { type: 'string', enum: [...DOC_TASKS], description: 'What you are about to do' },
      repo: {
        type: 'string',
        minLength: NOT_BLANK,
        description:
          'The repository you are working in (e.g. "workbench-demo/ai-workbench"). Required: it selects which ' +
          'knowledge applies. Note this is a relevance signal, not access control — you may query ' +
          'documentation for repositories you are not working in.',
      },
      language: {
        type: 'string',
        description: 'For task=edit-code: which language file to route to (e.g. "node", "vue")',
      },
      source: {
        type: 'string',
        description: 'Optional: restrict to one source id from docs.sources',
      },
    },
    required: ['task', 'repo'],
  },
  'docs.read': {
    type: 'object',
    properties: {
      source: { type: 'string', minLength: NOT_BLANK, description: 'Source id from docs.sources' },
      path: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'Repository-relative path from a docs.route hit',
      },
    },
    required: ['source', 'path'],
  },
  // WP-39.7. A real schema rather than the permissive `{properties:{}}` fallback, for the reason
  // `mcp-server.factory.ts` gives about admitting `prompt.read`: a model handed an unintrospectable
  // tool starts guessing its arguments, and this one's whole point is that the intent is a CLOSED
  // vocabulary. Declaring the enum is what lets the MCP edge refuse a guess before it reaches the
  // service -- and the service refuses it again with the vocabulary attached, because an edge is
  // not a gate.
  'session.intent': {
    type: 'object',
    properties: {
      intent: {
        type: 'string',
        // The service's own vocabulary, the list it refuses against and hands back, so the edge can
        // never advertise or accept an intent the service would refuse.
        enum: [...VOCABULARY],
        description: 'What kind of work this session is doing',
      },
      project: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'The project this session is working in, as `resolve` answered it',
      },
      sessionId: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'The harness session id, so a repeat call can answer that nothing changed',
      },
    },
    required: ['intent', 'project'],
  },
  // WP-41.27: the erpnext axis is real (HD Ticket, per-user credential). Not on MCP_TOOL_AXES, so these
  // are enforced at the gateway door only. Strings only: this validator has no nested objects.
  'erpnext.relay.read': {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: NOT_BLANK, description: 'HD Ticket id' },
      fresh: { type: 'boolean', description: 'Bypass the short read cache' },
    },
    required: ['id'],
  },
  'erpnext.relay.search': {
    type: 'object',
    properties: {
      status: { type: 'string', enum: [...STATUS_ORDER, 'Cancelled'] },
      direction: { type: 'string', enum: [...RELAY_DIRECTIONS] },
      type: { type: 'string' },
      owner: { type: 'string', description: 'an assignee' },
      open: { type: 'boolean', description: 'Only unfinished tickets' },
      source: {
        type: 'string',
        enum: ['erpnext', 'jira', 'internal'],
        description: 'One ticket source; absent = every configured source',
      },
      fresh: { type: 'boolean', description: 'Bypass the short read cache' },
    },
  },
  'erpnext.relay.update': {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: NOT_BLANK, description: 'HD Ticket id' },
      title: { type: 'string' },
      description: { type: 'string' },
      direction: { type: 'string', enum: [...RELAY_DIRECTIONS] },
      requirementRef: { type: 'string' },
      ticketType: { type: 'string' },
      repo: { type: 'string' },
    },
    required: ['id'],
  },
  'erpnext.relay.advance': {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: NOT_BLANK, description: 'HD Ticket id' },
      to: { type: 'string', enum: [...ADVANCE_TARGETS], description: 'Next status, or Cancelled' },
    },
    required: ['id', 'to'],
  },
  'erpnext.thread.post': {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: NOT_BLANK, description: 'HD Ticket id' },
      text: {
        type: 'string',
        minLength: NOT_BLANK,
        description: 'Comment text (English or German)',
      },
    },
    required: ['id', 'text'],
  },
  'gitlab.mr.read': {
    type: 'object',
    properties: {
      project: { type: 'string', minLength: NOT_BLANK, description: 'GitLab project path' },
      iid: { type: 'string', minLength: NOT_BLANK, description: 'Merge request iid' },
    },
    required: ['project', 'iid'],
  },
  'gitlab.mr.comment': {
    type: 'object',
    properties: {
      project: { type: 'string', minLength: NOT_BLANK, description: 'GitLab project path' },
      iid: { type: 'string', minLength: NOT_BLANK, description: 'Merge request iid' },
      note: { type: 'string', minLength: NOT_BLANK, description: 'Comment text' },
    },
    required: ['project', 'iid', 'note'],
  },
}

// The tools this file declares a schema for. Exported so the "every required string is non-blank"
// invariant can be checked over the real table rather than over a hand-copied list of names — a list
// that would go stale the first time a tool is added, and go stale silently, since a missing name
// only makes the check pass on fewer schemas.
/** @public test-support: imported by docs-agent-toolset.spec.ts, docs-toolset.spec.ts and others */
export function toolsWithSchema(): string[] {
  return Object.keys(SCHEMAS)
}

// What the protocol **cannot** carry, stated to the client that will rely on it. The MCP view of
// `paradise-knowledge` is its documents and nothing else: forced guidelines injection, the ~20
// auto-triggering skills and the `pk:research` subagent all stay behind, because Claude Code
// establishes those by scanning the filesystem at startup, whereas an MCP tool result is just a
// string produced at runtime and never joins that inventory. Left unwritten, the next maintainer
// reads "paradise-knowledge is reachable over MCP" as "the harness has pk", and omits the
// harness-side equivalents that actually deliver those three things.
export const PK_SUBSET_NOTE =
  'Scope: over MCP, paradise-knowledge is a documents-only subset of the pk plugin. Forced ' +
  'guidelines injection, the auto-triggering skills and the pk:research subagent do not travel ' +
  'over this protocol — Claude Code establishes those by scanning the filesystem at startup, while ' +
  'an MCP tool result is only text returned at runtime. Anything depending on them must be ' +
  'reproduced harness-side; it is not implied by this tool being available.'

// Which tools carry the note, decided by AXIS — `docs` is the axis that exposes pk. This used to be
// `new Set(['docs.sources', 'docs.route', 'docs.read'])`, and a hardcoded name table is the thing
// this file already argues against twice (see `toolsWithSchema` and `RUN_TEXT` below), for the same
// reason the tools/list filter in mcp-server.factory.ts is by axis: a fourth docs tool would land on
// the wrong side of the line, and it would do so silently — a name missing from the table only makes
// the annotation apply to fewer tools, which no assertion about the existing three can notice.
//
// Taken once, by `WP-40.5`: `kb.document` is the documentation agent's draft lane and sits on the
// `kb` axis, so it carries no note. It drafts changes to the wiki knowledge base rather than reading
// the pk clone, and on `docs` it would have advertised a scope sentence about skills and a subagent
// that is not true of it. Moving it to `docs` later attaches that sentence with no line changed
// here, which is what this comment is for.
const PK_SUBSET_AXIS: ToolAxis = 'docs'

// Tools with no schema of their own (the four-system relays, etc.) get a permissive object. The
// gateway validates its own inputs; pretending to know a shape we do not would be worse than
// admitting we do not.
export function inputSchemaFor(toolName: string): Record<string, unknown> {
  const schema = SCHEMAS[toolName]
  // Structured-cloned per call: the returned object is handed to the SDK and then to a client, and
  // a shared mutable schema is a cross-request bug waiting to happen.
  if (!schema) return { type: 'object', properties: {} }
  const copy = structuredClone(schema) as { properties?: Record<string, Record<string, unknown>> }
  // …and stripped of OUR annotation on the way out. `RUN_TEXT` is a note to the agent SPI about which
  // argument a run's free text may fill; it is not part of the contract any client agreed to, and the
  // schema a client is handed must stay byte-identical to the one it would have got without it.
  for (const property of Object.values(copy.properties ?? {})) {
    delete property[RUN_TEXT]
  }
  return copy as Record<string, unknown>
}

// `RUN_TEXT` (declared at the top) is put ON the property rather than in a side table of tool names,
// because a name list is the thing that goes stale silently when a tool is added (the same argument
// `toolsWithSchema` exists for) — and because the fact it records is a fact about that one argument.
// The same table read the other way, for the agent SPI: what does this tool DECLARE, so a caller can
// build its arguments out of a run instead of forwarding the run wholesale (core/registry/spi.ts)?
//
// `undefined` for a tool with no schema is load-bearing and NOT the same as `[]`: absent means "there
// is no contract to project onto", and the SPI keeps forwarding the run input to those (the mock
// relays read it directly); `[]` means "this tool declares no arguments", and it gets `{}`.
export function paramsFor(toolName: string): ToolParam[] | undefined {
  const schema = SCHEMAS[toolName] as
    | { properties?: Record<string, Record<string, unknown>>; required?: string[] }
    | undefined
  if (!schema) return undefined
  const required = new Set(schema.required ?? [])
  return Object.entries(schema.properties ?? {}).map(([name, property]) => ({
    name,
    required: required.has(name),
    ...(typeof property.type === 'string' ? { type: property.type } : {}),
    ...(property[RUN_TEXT] === true ? { fromRunText: true as const } : {}),
  }))
}

// The description a client sees. Defaults to the gateway descriptor's own title, so there is one
// source of truth for what a tool does; only the protocol-specific caveat is added here, because it
// is true of the MCP surface and not of the REST one.
export function descriptionFor(axis: ToolAxis, title: string): string {
  return axis === PK_SUBSET_AXIS ? `${title}\n\n${PK_SUBSET_NOTE}` : title
}
