import type { DegradedReason, SearchResult } from '../kb-shape'

// The KB answer-generation seam (spec §3). An AnswerGenerator turns a question + the chunks that
// hybrid retrieval already found into a stream of grounded answer events. Two realisations sit behind
// this one contract — the mock|real seam: TemplateAnswerGenerator (no model) and
// AnthropicAnswerGenerator (Claude). The controller depends only on this interface.

// One retrieved chunk, flattened for the generator (subset of the backend SearchHit).
export interface AnswerChunk {
  documentId: string
  anchor: string
  title: string
  snippet: string
}

// Chunk-derived text (title, heading anchor, snippet, body) is INGESTED DOCUMENT CONTENT. Both answer
// generators map every `[n]` in the ANSWER back to a source, so a source carrying a literal `[2]`
// invites the model to copy a marker it was never given for that source. Only the digit form is this
// protocol's, so only it is neutralised to `(n)`; `[note]` and `[label](link.md)` stay as written.
// The pattern tolerates the fullwidth brackets and digits (what NFKC folds to ASCII) and zero-width
// characters inside and around the marker, and ONLY the matched span is rewritten: everything outside
// it stays byte-identical, so ligatures, CJK punctuation, ZWNJ and emoji ZWJ sequences survive.
const ZW = '[\\u200B-\\u200D\\u2060\\uFEFF]*'
const MARKER = new RegExp(`[\\[\\uFF3B]${ZW}((?:[0-9\\uFF10-\\uFF19]${ZW})+)[\\]\\uFF3D]`, 'g')
export const neutraliseMarkers = (text: string): string =>
  text.replace(MARKER, (_m, digits: string) => `(${digits.normalize('NFKC').replace(/\D/g, '')})`)

// A grounded citation — always points at a chunk that was actually retrieved (the grounding guarantee).
//
// `marker` is the `[n]` the prose actually carries, and it is the only thing that makes a marker
// resolvable at all: the emitted list holds ONLY the sources that were cited, so its POSITIONS are not
// the numbers in the text. Measured 2026-09-16 on both generators: an answer whose text marked a page
// [5] shipped a citations array whose fifth entry was a different document, and a reader following the
// number landed on it. The list is ordered by `marker` so it still reads upwards, gaps and all.
//
// Optional, and this is the one place in this file where an optional field is the honest shape rather
// than the omission-shaped bug the passages below warn about: absent means the prose carries no `[n]`
// at all (TemplateAnswerGenerator writes a summary with none), not "somebody forgot to fill it in". A
// generator whose prose does carry markers must set it.
//
// The identifying fields are taken from AnswerChunk, so "a citation names a retrieved chunk" holds in
// the types as well as in the prose.
export interface AnswerCitation extends Pick<AnswerChunk, 'documentId' | 'anchor'> {
  label: string
  marker?: number
}

// What one citation renders as, computed over the WHOLE cited set. It lives here because all three
// generators build the same string and used to build it three times over: measured 2026-09-16, the
// README and the CLAUDE page of the same repository both open with the same `# ` heading, so both got
// the title `paradise-knowledge` and both rendered `paradise-knowledge · paradise-knowledge#…` in one
// answer's list. The chips opened two different documents and nothing on screen said which was which.
//
// Per SET and never per entry, because a label is only ambiguous relative to the labels beside it:
// appending a path to every citation would make the common case noisier and buy nothing. Only the
// colliding ones grow, by the shortest tail of their document path that tells them apart.
export interface CitationLabelInput {
  documentId: string
  anchor: string
  title: string
}

const MAX_LABEL_PATH_SEGMENTS = 3

export function citationLabels(entries: readonly CitationLabelInput[]): string[] {
  const labels = entries.map((e) => `${e.title} · ${e.anchor}`)
  const groups = new Map<string, number[]>()
  labels.forEach((label, i) => groups.set(label, [...(groups.get(label) ?? []), i]))
  for (const indexes of groups.values()) {
    if (indexes.length < 2) {
      continue
    }
    const tails = distinguishingTails(indexes.map((i) => entries[i].documentId))
    indexes.forEach((i, k) => {
      labels[i] = `${entries[i].title} (${tails[k]}) · ${entries[i].anchor}`
    })
  }
  return labels
}

// The shortest tail of the document paths that separates them, and the whole id when no tail does (two
// ids identical except for their source prefix cannot be separated by any suffix of themselves).
function distinguishingTails(documentIds: string[]): string[] {
  for (let segments = 1; segments <= MAX_LABEL_PATH_SEGMENTS; segments++) {
    const tails = documentIds.map((id) => pathTail(id, segments))
    if (new Set(tails).size === documentIds.length) {
      return tails
    }
  }
  return documentIds
}

// Document ids are `${source}:${path}` (search-hit.ts builds its citations from the same two halves).
// The source is dropped first: within one answer it is usually the same for every hit, so it separates
// nothing while costing the whole width of the label.
function pathTail(documentId: string, segments: number): string {
  const path = documentId.slice(documentId.indexOf(':') + 1)
  const parts = path.split('/').filter((p) => p.length > 0)
  return parts.slice(-segments).join('/') || documentId
}

// The streamed events the generator yields. token*/citations/done is the tier-2 (single-shot) shape;
// searching/reading are agentic-only progress events (design 2026-07-14 §6) — a caller may see any mix
// of them before the terminal token*→citations→done sequence, but only when KbAnswerGenerator escalated.
//
// `degraded` carries `SearchResult.degraded` up to the answer layer (design 2026-08-04 §6.1, human
// ruling 2026-08-04). Contract, and it is the ordering that makes it usable:
//   - **Never an error.** The answer is still produced; this event only says "the retrieval it stands
//     on was not trustworthy". A degraded retrieval that still found hits is still answered from them.
//   - **Emitted before the first `token` of the generation it qualifies.** A caller renders tokens as
//     they arrive and stops reading at `done`; a caveat that arrives after either is a caveat nobody
//     sees. This is why it is its own event and not a field on `done`: `done` is emitted by every inner
//     generator (template / Anthropic / agentic / CLI), so a field there would have to be retrofitted
//     into each of them and would still arrive last.
//   - **Any occurrence makes the whole answer untrustworthy.** More than one can appear — the agentic
//     escape hatch re-retrieves through its fallback, and its tool searches report their own — and the
//     rule is `worstDegraded`'s (kb-shape.ts): one bad leg is enough, several do not cancel out.
// Structured on purpose: prose in the answer text is for the human, this is what a harness branches on.
export type AnswerEvent =
  | { type: 'token'; text: string }
  | { type: 'citations'; citations: AnswerCitation[] }
  | { type: 'searching'; query: string }
  | { type: 'reading'; documentId: string }
  | { type: 'degraded'; reason: DegradedReason }
  // This round's escalation goes through the channel that carries the code tools (spec §4.1). **It only
  // says "it has started", it carries no query/path** — the sole data source for those two is the CLI's
  // tool_use stream, which this iteration does not parse (spec §9.1). Without it, the user flips the
  // switch, is told the cost is 20–50×, and then stares at 20–90 seconds of pure blank: the CLI runs
  // several rounds on its own inside a single spawn, and the outer layer receives nothing.
  | { type: 'code_search_started' }
  | { type: 'done' }

// What a single-shot generator answers FROM: the retrieved chunks, AND how far the retrieval that
// produced them can be trusted.
//
// One object rather than a second `degraded?` argument, deliberately. The `degraded` event above is
// structured and precedes the prose, which is enough for a UI that branches on it — but the PROSE is
// the only channel a template/CLI-only deployment has (no Anthropic key → `agentic` is null in
// kb.module.ts), and with `AnswerGenerator.generate(question, chunks)` the generator structurally
// could not see `degraded`, so it wrote "I couldn't find anything in the knowledge base for X" over a
// dead embedder — the exact sentence design 2026-08-04 §6.1 exists to eliminate, reporting an outage
// as an answer.
//
// Widening an existing parameter's TYPE (rather than appending an optional one) is the same move
// `RetrieveThenGenerate.retrieve` already made on this branch, for the same reason: an optional
// argument is satisfied by omission, and omission is how the original bug survived `tsc`. This shape
// breaks every call site and every implementation at once, which is the point.
//
// `degraded` is redeclared REQUIRED (possibly `undefined`): `Pick` would copy the optional modifier
// from SearchResult, and a `{ chunks }` literal would then compile, which is the omission this shape
// exists to rule out. Read-only, like `history` below: a generator answers from what it was handed
// and must not reorder or splice the caller's copy.
export interface RetrievedContext {
  degraded: SearchResult['degraded']
  readonly chunks: readonly AnswerChunk[]
}

export interface AnswerGenerator {
  // Produce a grounded answer for `question` using only `retrieved.chunks`. Implementations MUST NOT
  // cite anything outside them (grounding), and MUST NOT state that the knowledge base has nothing on
  // the subject while `retrieved.degraded` is set. The async iterable lets the HTTP layer stream as it
  // goes.
  generate(question: string, retrieved: RetrievedContext): AsyncIterable<AnswerEvent>
}

// The options for a single question. **An object rather than yet more positional parameters**: hanging a
// `codeSearch` after `limit` and `deepSearch` gives you two adjacent optional booleans, and the passage
// above in this file has already recorded that class of defect — "an optional argument is satisfied by
// omission, and omission is how the original bug survived tsc". Turning it into an object lets tsc break
// every implementation and every call site at once, which is exactly the point.
export interface KbAskOptions {
  limit?: number
  // The user explicitly asked to "search deeper" (design 2026-07-14 §2.4).
  deepSearch?: boolean
  // Whether the toolbox should contain code retrieval when escalating to agentic (spec §3.1). **admin
  // only**, checked by the controller; hiding the switch in the frontend is not enough on its own.
  codeSearch?: boolean
  // The question/answer turns already completed earlier in the same conversation, **held by the caller
  // and passed up on every call** (stateless: the backend stores no sessions). Only the agentic channel
  // reads it — that path was multi-round anyway (`renderTranscript` replays the whole transcript every
  // round); the only thing missing was that "the history array starts empty every time". Route B has its
  // own `--resume` and does not go through here.
  history?: readonly AskHistoryTurn[]
}

// One completed question/answer turn. Only the original question and the final answer text: the tool
// trace (tool_use/tool_result) is bulky, and its `[n]` numbering belongs to **that round's**
// CitationLedger, so replaying it in here would only point at different documents.
export interface AskHistoryTurn {
  question: string
  answer: string
}

// The top-level answer seam (design 2026-07-14 §2.2) — what KbController.askStream calls. Unlike
// AnswerGenerator, this owns retrieval itself (it's given the question + caller identity, not
// pre-fetched chunks) because the tiered implementation needs to decide, from its own retrieval, whether
// to escalate to multi-round tool search.
//
// What a caller may rely on: the events arrive in order, `degraded` and `code_search_started`
// precede the first `token`, and the stream ends with `citations` then `done`. Every tier decision
// is taken BEFORE the first token, so a token reaches the caller as soon as the model produces it
// and nothing is held back. The second look, which bought a later tier switch by buffering the
// opening, was removed 2026-09-18; see tiered-answer-generator.ts.
export interface KbAnswerGenerator {
  generate(question: string, username: string, opts?: KbAskOptions): AsyncIterable<AnswerEvent>
}
