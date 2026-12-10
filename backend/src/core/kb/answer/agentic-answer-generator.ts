import { Logger } from '@nestjs/common'
import { GatewayRefusal } from '../../ai-provider'
import type { ContractKbDocument } from '../kb-read'
import type { KbReadService, ResolvedCitation } from '../kb-read.service'
import type { SearchResult } from '../kb-shape'
import { buildKbTools, type KbTool } from './kb-agent-tools'
import { citationLabels, neutraliseMarkers } from './answer.types'
import type {
  AnswerCitation,
  AnswerEvent,
  AskHistoryTurn,
  KbAnswerGenerator,
  KbAskOptions,
} from './answer.types'

const MAX_ROUNDS = 6

export interface ToolDef {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

// The thinking blocks are carried, not shown: with thinking on, an assistant turn that is sent back
// with its tool_use must keep the turn's thinking blocks unmodified (signature included), or the API
// refuses the next round.
export type AgenticContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }

export type AgenticMessage =
  | {
      role: 'user'
      content: string | { type: 'tool_result'; tool_use_id: string; content: string }[]
    }
  | { role: 'assistant'; content: AgenticContentBlock[] }

export interface AgenticTurn {
  content: AgenticContentBlock[]
  stopReason: string | null
}

// One round-trip to Claude with tool definitions. `onText` fires with each text delta as it streams
// (only meaningful on the final, no-tool-use turn — every earlier turn is all tool_use, no text); the
// returned promise resolves with the complete assistant turn once Claude finishes that round (tool_use
// blocks only ever exist complete, so the caller always waits for the full turn before dispatching).
export type AgenticStreamFn = (
  params: { system: string; messages: AgenticMessage[]; tools: ToolDef[] },
  onText: (text: string) => void,
) => Promise<AgenticTurn>

export const SYSTEM = [
  'You are a knowledge-base assistant with search tools. Use kb_search to find relevant sources; use',
  'kb_read to open a document or section a search result pointed at. Only cite a source after you have',
  'actually seen it via kb_search or kb_read — never cite from memory. If your first results are not',
  'good enough, try kb_search again with different words. Cite every claim with its source number in',
  'square brackets, e.g. [1]. If you genuinely cannot find the answer after searching, say so plainly —',
  'do not invent an answer.',
].join(' ')

// The system prompt for the code channel (spec §5.3). On top of the original SYSTEM it appends routing
// criteria, failure handling and convergence discipline.
//
// Why routing criteria are needed: this path has **two tool mechanisms** — on the outside the
// `TOOL_CALL {json}` text protocol of cli-agentic-streamer (kb_search / kb_read), on the inside the
// CLI's own native tools (Grep/Glob/Read). The model has to understand both at once, and by default
// it does not know when to use which.
//
// Line 1 of the criteria is the main scenario, and it is also the countermeasure that lets the whole
// design go without a symbol layer (rev.4 §6.1/§4.4): the verbatim error message a customer gives you,
// UI text, and config key names are naturally unique strings, so picking the right signal sidesteps
// the problem a symbol layer would have to solve.
//
// The "suspect the text is in a database" item under failure handling especially has to stay: it was
// measured that jobmonitor-backend's UI text really does live in the database (the labeledit module),
// and grepping the code will never find it. Without that item, the agent burns round after round
// swapping words when it gets zero hits.
//
// Two appended constraints (added in code review):
// 1. The grounding constraint of the original SYSTEM is a closed enumeration (it only knows
//    kb_search/kb_read) and must be explicitly extended to Grep/Read — otherwise nothing in the text
//    stands in the way of the bad habit "a Grep hit means I have seen it".
// 2. `CitationLedger` only registers [n] numbers from kb_search/kb_read results (see formatToolResult);
//    Grep/Glob/Read are native CLI tools and do not pass through it at all. If this is not spelled out,
//    the model will mark code findings with [n] too; that number does not exist in the ledger,
//    `citationsIn()` silently drops it — the digit is still there in the body text, there is no matching
//    item in the citations event, and the user sees a footnote pointing into the void (spec §4.0: in
//    this iteration code locations appear only as file:line inside the prose, with no structured
//    presentation).
export const CODE_SEARCH_SYSTEM = [
  SYSTEM,
  '',
  'You ALSO have your own Grep / Glob / Read tools over the checked-out source repositories.',
  'Those are NOT called through TOOL_CALL — use them directly, the way you normally would. A Grep',
  'or Glob hit is only a location, not content — before you cite or describe what a file says, you',
  'must open it with Read.',
  '',
  'Which channel to use:',
  '- The input looks like UI text or an error message (a quoted sentence, often not English)',
  '  -> Grep for that literal string. This is the main case.',
  '- A concrete symbol, config key, or file path -> Grep.',
  '- Only a conceptual description, no concrete words to search for -> TOOL_CALL kb_search.',
  '- Use what kb_search returns to extract concrete symbols, then Grep for those.',
  '',
  'When a search does not land:',
  '- More than 20 matches: add a path constraint, then a file-type constraint, then try a longer',
  '  string. If three tries do not narrow it, switch signals — do not start reading everything.',
  '- Zero matches: try case-insensitive, drop word endings, swap camelCase/snake_case. Then suspect',
  '  the string is assembled at runtime, and then suspect the text lives in a database rather than',
  '  in the code at all — some projects keep all their UI labels there, and no grep will ever find them.',
  '',
  'Two citation styles, and do not mix them. A knowledge-base source gets a bracketed number like',
  '[1], assigned the moment you see it via kb_search or kb_read. A code location you found through',
  'Grep/Glob/Read is cited inline as path:line (for example src/foo.ts:42) and never gets a [n]',
  'number — the citation ledger only tracks kb_search/kb_read results, so a bracketed number on a',
  'code finding would point at nothing and silently disappear from the citation list.',
  '',
  'At every step you must be able to say how much search space you just eliminated. If you cannot,',
  'switch signals rather than reading more files.',
].join('\n')

// One entry per (documentId, anchor) the agent has actually seen via a tool call, in first-seen order
// (design §5 step 2) — `[n]` in the model's final answer indexes into this, not into whatever chunks a
// single search call happened to return.
class CitationLedger {
  private readonly order: { documentId: string; anchor: string; title: string }[] = []
  private readonly index = new Map<string, number>()

  register(documentId: string, anchor: string, title: string): number {
    const key = `${documentId}#${anchor}`
    const existing = this.index.get(key)
    if (existing) {
      return existing
    }
    this.order.push({ documentId, anchor, title })
    const n = this.order.length
    this.index.set(key, n)
    return n
  }

  // The emitted list carries its ledger numbers and is ordered by them. Walking the text and pushing in
  // first-mention order used to produce an array whose positions had nothing to do with the `[n]` in the
  // prose: measured 2026-09-16, an answer marking [5] [4] [8] [1] [2] [3] [6] [7] emitted them in that
  // order, so a reader following [5] into the list landed on the fifth entry, which was a different
  // document. The number is what the ledger assigned (design §5 step 2), so it travels with the entry
  // rather than being implied by where it sits.
  citationsIn(text: string): AnswerCitation[] {
    const markers = new Set<number>()
    for (const m of text.matchAll(/\[(\d+)\]/g)) {
      const n = Number.parseInt(m[1], 10)
      if (this.order[n - 1]) {
        markers.add(n)
      }
    }
    const cited = [...markers].sort((a, b) => a - b)
    const labels = citationLabels(cited.map((n) => this.order[n - 1]))
    return cited.map((n, i) => ({
      documentId: this.order[n - 1].documentId,
      anchor: this.order[n - 1].anchor,
      label: labels[i],
      marker: n,
    }))
  }
}

function docTitle(doc: { title: { en: string; de: string; zh: string } }): string {
  return doc.title.en || doc.title.de || doc.title.zh
}

// Format one tool's raw result as text for Claude's next tool_result message, registering every
// (documentId, anchor) it names into the ledger so a later [n] resolves correctly.
function formatToolResult(name: string, raw: unknown, ledger: CitationLedger): string {
  if (name === 'kb_search') {
    const result = raw as SearchResult
    if (!result.hits.length) {
      // The structured `degraded` event covers the programmatic caller, but the PROSE the model writes
      // from this string is what a human reads, and a bare "No results." is precisely the sentence a
      // model turns into "the knowledge base has nothing on this" (design 2026-08-04 §6.1). Only the
      // empty case is qualified: an empty degraded result is the one that manufactures a false
      // negative, while a degraded result WITH hits already gives the model something real to cite.
      return result.degraded
        ? `No results. WARNING: this search ran in a degraded state (${result.degraded.reason}), so ` +
            `an empty result does NOT mean the knowledge base has nothing on this topic. Do not tell ` +
            `the user that nothing exists — say the search could not be completed reliably.`
        : 'No results.'
    }
    return result.hits
      .map((h) => {
        const n = ledger.register(h.via.documentId, h.via.anchor, h.title)
        return `[${n}] ${neutraliseMarkers(h.title)} (#${neutraliseMarkers(h.via.anchor)})\n${neutraliseMarkers(h.snippet)}`
      })
      .join('\n\n')
  }
  // kb_read
  if (!raw) {
    return 'Not found.'
  }
  if (typeof raw === 'object' && raw !== null && 'anchor' in raw && 'snippet' in raw) {
    const r = raw as ResolvedCitation
    const n = ledger.register(r.document.id, r.anchor, docTitle(r.document))
    return `[${n}] ${neutraliseMarkers(docTitle(r.document))} (#${neutraliseMarkers(r.anchor)})\n${neutraliseMarkers(r.snippet)}`
  }
  const doc = raw as ContractKbDocument
  const n = ledger.register(doc.id, '', docTitle(doc))
  return `[${n}] ${neutraliseMarkers(docTitle(doc))}\n${neutraliseMarkers(doc.body[doc.sourceLang] ?? '')}`
}

// Take only the error's **type name**, not the message body. On this path the message body may carry
// file paths the model just read, code snippets, or (as measured in spec §5.2) a plaintext secret, and
// the log is not where those belong; whereas "which kind of failure it was" is the one bit of
// information the operators want — `ClaudeCliTimeoutError` says "this retrieval did not converge",
// anything else says "something went wrong on the model's side".
function errorLabel(err: unknown): string {
  if (err instanceof Error) {
    return err.name || err.constructor.name
  }
  return typeof err
}

// Both limits are hard-coded on **this side**, not trusting the caller: `history` comes from the request
// body, and a long conversation (especially the code-retrieval one, where a single round already burns a
// lot) would push the input of every follow-up question up without bound. Drop the oldest rounds, because
// "asking on from here" picks up from the most recent ones.
export const MAX_HISTORY_TURNS = 6
export const MAX_HISTORY_ANSWER_CHARS = 2000

// A `[n]` in a historical answer belongs to the CitationLedger of **the round that produced it** — the
// ledger is rebuilt on every run() and the numbering restarts from 1, so an old [1] points at a different
// document in this round. Replaying it verbatim makes the model treat the old numbers as citations
// available in this round and keep writing with them: at best the footnote points at the wrong source,
// at worst it points at a number that does not exist in the ledger, gets silently dropped by
// `citationsIn`, and the user sees a footnote pointing into the void. The numbers are stripped rather
// than the whole passage discarded, because the sentences themselves are still the context this
// follow-up question picks up from.
// Same result as `text.replace(/\s*\[\d+\]/g, '')`, but linear: that regex retries a long whitespace
// run from every start position, and `text` is model output replayed from the request body.
function stripCitationMarkers(text: string): string {
  let out = ''
  let last = 0
  for (const marker of text.matchAll(/\[\d+\]/g)) {
    out += text.slice(last, marker.index).trimEnd()
    last = marker.index + marker[0].length
  }
  return out + text.slice(last)
}

// Lay out the historical questions and answers the caller passed up as the prefix of this round's messages.
export function replayHistory(history: readonly AskHistoryTurn[] | undefined): AgenticMessage[] {
  return (history ?? []).slice(-MAX_HISTORY_TURNS).flatMap((turn): AgenticMessage[] => {
    const answer = stripCitationMarkers(turn.answer)
    // Leave a marker when truncating: a passage cut off silently reads to the model as "the previous
    // round stopped mid-sentence", and it will complete a conclusion that does not exist. Only by
    // saying that it was truncated does the model know that what is missing there is content, not
    // meaning.
    const text =
      answer.length > MAX_HISTORY_ANSWER_CHARS
        ? `${answer.slice(0, MAX_HISTORY_ANSWER_CHARS)} … (truncated)`
        : answer
    return [
      { role: 'user', content: turn.question },
      { role: 'assistant', content: [{ type: 'text', text }] },
    ]
  })
}

type ToolUseBlock = Extract<AgenticContentBlock, { type: 'tool_use' }>
type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string }

// The progress event a tool call announces before it runs, if any.
function progressEvent(use: ToolUseBlock): AnswerEvent | null {
  if (use.name === 'kb_search') {
    return { type: 'searching', query: typeof use.input.query === 'string' ? use.input.query : '' }
  }
  if (use.name === 'kb_read') {
    return {
      type: 'reading',
      documentId: typeof use.input.documentId === 'string' ? use.input.documentId : '',
    }
  }
  return null
}

// Run one round's tool calls in order, yielding their progress events, and return the tool_result
// blocks for the next message. `reported.degraded` carries "degraded already emitted" across rounds.
async function* runTools(
  toolUses: ToolUseBlock[],
  byName: Map<string, KbTool>,
  ledger: CitationLedger,
  reported: { degraded: boolean },
): AsyncGenerator<AnswerEvent, ToolResultBlock[]> {
  const results: ToolResultBlock[] = []
  for (const use of toolUses) {
    const progress = progressEvent(use)
    if (progress) {
      yield progress
    }
    const tool = byName.get(use.name)
    const raw = tool ? await tool.handler(use.input) : null
    const degraded = use.name === 'kb_search' ? (raw as SearchResult | null)?.degraded : undefined
    if (degraded && !reported.degraded) {
      reported.degraded = true
      // Ahead of the tool_result it describes, and therefore ahead of every token: `finish` is
      // the only place this generator yields text.
      yield { type: 'degraded', reason: degraded.reason }
    }
    results.push({
      type: 'tool_result',
      tool_use_id: use.id,
      content: formatToolResult(use.name, raw, ledger),
    })
  }
  return results
}

export class AgenticAnswerGenerator implements KbAnswerGenerator {
  private readonly logger = new Logger('KbAgenticAnswer')

  constructor(
    private readonly read: KbReadService,
    private readonly stream: AgenticStreamFn,
    private readonly fallback: KbAnswerGenerator,
    // The default is the original constant, so no existing call site needs a single word changed and the
    // behaviour does not change by a single byte (the zero-regression hard constraint).
    private readonly system: string = SYSTEM,
  ) {}

  async *generate(
    question: string,
    username: string,
    opts?: KbAskOptions,
  ): AsyncIterable<AnswerEvent> {
    try {
      yield* this.run(question, username, opts?.history)
    } catch (err) {
      // A gateway refusal (provider or model disabled, credential missing, a budget) is not an API
      // misbehaving: the operator's configuration said no, and answering from the fast path would be
      // exactly the silent switch of upstream that F7/F8 forbid. The caller gets the typed error.
      if (err instanceof GatewayRefusal) throw err
      // Any Claude API error, at any round — fall back to a fresh fast-path answer rather than retry
      // (design §5/§7: if the API itself is misbehaving, retrying is unlikely to help).
      //
      // But it must **not** fall back without a word. With all tools switched off the CLI exits once it
      // has emitted its output and this catch essentially never fires; once `Grep` is allowed,
      // "retrieval does not converge → 90s timeout" is a normal outcome the design expects (spec §5.1),
      // so this path goes from rare to common: the user turns on the switch, watches "searching the
      // code…" for a full 90 seconds, and receives an ordinary KB answer that looks exactly like a
      // successful code search, while on the operators' side not even "it timed out" is visible. This
      // one log line at least makes it visible to the operators. How to tell the user is an open item in
      // spec §10 — no `degraded` is emitted here on purpose, as that would change the behaviour of the
      // existing non-code channel.
      this.logger.warn(`agentic answer failed (${errorLabel(err)}) — falling back to the fast path`)
      yield* this.fallback.generate(question, username, opts)
    }
  }

  private async *run(
    question: string,
    username: string,
    history?: readonly AskHistoryTurn[],
  ): AsyncIterable<AnswerEvent> {
    const kbTools = buildKbTools(this.read, username)
    const byName = new Map<string, KbTool>(kbTools.map((t) => [t.name, t]))
    const toolDefs: ToolDef[] = kbTools.map(({ name, description, input_schema }) => ({
      name,
      description,
      input_schema,
    }))
    const ledger = new CitationLedger()
    const messages: AgenticMessage[] = [
      ...replayHistory(history),
      { role: 'user', content: question },
    ]
    // The agentic loop runs its OWN searches (kb_search), so the fast path's retrieval saying nothing
    // was wrong does not vouch for these. `formatToolResult` qualifies a degraded empty result for the
    // MODEL, which fixes the prose; this event is the same fact for the CALLER, which is the only one
    // a UI can branch on. Once per answer: repeating it for every round would say nothing new, and a
    // caller only needs "any occurrence".
    const reported = { degraded: false }

    for (let round = 0; round < MAX_ROUNDS; round++) {
      let text = ''
      const turn = await this.stream(
        { system: this.system, messages, tools: toolDefs },
        (delta) => {
          text += delta
        },
      )
      const toolUses = turn.content.filter((b): b is ToolUseBlock => b.type === 'tool_use')
      if (toolUses.length === 0) {
        yield* this.finish(text, ledger)
        return
      }

      messages.push({ role: 'assistant', content: turn.content })
      const results = yield* runTools(toolUses, byName, ledger, reported)
      messages.push({ role: 'user', content: results })
    }

    // Round budget spent with no final answer yet: one more call with no tools, forcing a close-out
    // from whatever was found so far (design §5 step 4 — not a failure, use what's there).
    messages.push({
      role: 'user',
      content: 'Please give the best answer you can from what you found so far.',
    })
    let text = ''
    const turn = await this.stream({ system: this.system, messages, tools: [] }, (delta) => {
      text += delta
    })
    yield* this.finish(
      text || turn.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
      ledger,
    )
  }

  private async *finish(text: string, ledger: CitationLedger): AsyncIterable<AnswerEvent> {
    if (text) {
      yield { type: 'token', text }
    }
    yield { type: 'citations', citations: ledger.citationsIn(text) }
    yield { type: 'done' }
  }
}
