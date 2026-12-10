import type { SearchResult } from '../kb/kb-shape'
import {
  boundToRun,
  type TextGenerator,
} from '../../runtime/agt/admitted-text-generation'
import type { Citation, CitationKind } from './citation'
import { CITATION_KINDS } from './citation'
import { endOfObject } from './escalation-protocol'
import type { Judge, JudgeInput, Verdict } from './judge.port'
import { UNTRUSTED_RULE, untrusted } from './untrusted'

// The deciding judge of a level 1 question. It is handed the specs, the ticket, the knowledge-base
// search and the question, and searches for itself — JudgeInput has no field the calling agent's
// context could arrive in.
export class ProductOwnerAgent implements Judge {
  readonly name = 'product-owner' as const
  readonly role = 'decider' as const

  constructor(private readonly textgen: TextGenerator) {}

  async rule(input: JudgeInput): Promise<Verdict> {
    const found = await input.search(input.question.text)
    // A degraded search is not an answer, so no ruling may be built on it. `SearchResult.degraded`
    // states the reason a search is NOT trustworthy, and kb-shape.ts records why the field exists:
    // an unattended harness that cannot tell "the spec does not say so" from "the spec could not be
    // read" goes on with the confidence of having looked it up. Ruling here from a crippled index
    // would let exactly that stand as a level 1 ruling, so the judge names no citation — which
    // settleRuling turns into level 4 — and says in the ruling text why, rather than falling silent.
    if (found.degraded) return this.noRuling(degradedRuling(found.degraded))
    // One ruling is one run, admitted under the work order it rules on (UC-OPS-11).
    const raw = await boundToRun(this.textgen, input.ticket.ref).generate(
      SYSTEM,
      renderInput(input, found),
      { purpose: 'textgen:clarify-product-owner', ticketId: input.ticket.ref },
    )
    const answer = payload(raw)
    // Fail closed: an output that does not parse yields no citation, and settleRuling refuses a
    // verdict with none. The reason travels in the ruling text, because all three refusals arrive at
    // level 4 as `{ruling, citation: null}` and a reader there would otherwise see one shape for
    // three different failures.
    if (!answer) return this.noRuling(UNPARSEABLE_RULING)
    const ruling = readRuling(answer)
    // A payload carrying a citation but no ruling text answers nothing, so it may not stand as a
    // level 1 ruling either. Dropping the citation with the ruling is what makes settleRuling refuse
    // it; keeping them independent let `{stands: true, verdict: {ruling: ''}}` through.
    if (!ruling.trim()) return this.noRuling(NO_RULING_TEXT_RULING)
    return { judge: this.name, ruling, citation: readCitation(answer) }
  }

  private noRuling(ruling: string): Verdict {
    return { judge: this.name, ruling, citation: null }
  }
}

// One constant per cause, each carried in the refused verdict's ruling text. The reason is in the
// ruling text because the verdict is kept in full when it is refused, and a refused verdict whose
// ruling is empty cannot tell a reader whether the judge found nothing or never got to look. Three
// different failures reach level 4 through the same `{ruling, citation: null}` shape, so without
// these a reader at level 4 sees three identical refusals.
export const RULING_SEARCH_DEGRADED = 'No ruling: the knowledge-base search could not be trusted'
export const RULING_OUTPUT_UNPARSEABLE = 'No ruling: the judge output could not be parsed'
export const RULING_NO_RULING_TEXT = 'No ruling: the model answered with no ruling text'

function degradedRuling(degraded: NonNullable<SearchResult['degraded']>): string {
  return (
    `${RULING_SEARCH_DEGRADED} (${degraded.reason}), so "the spec does not say so" cannot be told ` +
    'apart from "the spec could not be read".'
  )
}

const UNPARSEABLE_RULING =
  `${RULING_OUTPUT_UNPARSEABLE}, so "no written source answers the question" cannot be told apart ` +
  'from "the model answered in a shape this judge cannot read".'

const NO_RULING_TEXT_RULING =
  `${RULING_NO_RULING_TEXT}, so a payload that named a source but answered nothing cannot be told ` +
  'apart from an answer that named no source.'

// The question is untrusted input from a station agent, so it never enters the system half of the
// prompt — only the user text below.
const SYSTEM = [
  'You rule on one question about a software work order, as the Product Owner.',
  'You are given the specs, the ticket and the results of a knowledge-base search you asked for.',
  'You must rule ONLY from a written source, and you must name that source and the line you rule',
  'from. The admissible kinds are: spec, kb-document, engineering-standard, decision-record.',
  'A question asking HOW something must happen can never be answered from a spec, because specs',
  'state what must happen and not how — cite a standard, a convention or a decision record instead.',
  'If no written source answers the question, name no citation rather than inventing one.',
  'Respond with the word RULING on its own line, then one JSON object:',
  '{"ruling": "<your answer>", "citation": {"kind": "...", "source": "...", "line": "..."}}',
  'Omit "citation" entirely when no written source answers the question.',
  UNTRUSTED_RULE,
].join(' ')

function renderInput(input: JudgeInput, found: { hits: unknown[] }): string {
  const hitCount = found.hits.length
  return [
    `QUESTION (${input.question.kind}):\n${untrusted('QUESTION', input.question.text)}`,
    `TICKET ${input.ticket.ref}:\n${untrusted('TICKET', input.ticket.body)}`,
    ...input.specs.map((s) => `SPEC ${s.path}:\n${untrusted(`SPEC ${s.path}`, s.text)}`),
    `KNOWLEDGE BASE (${hitCount} hits):\n${JSON.stringify(found.hits)}`,
  ].join('\n\n')
}

const MARKER = 'RULING'

function payload(raw: string): Record<string, unknown> | null {
  const markerAt = raw.indexOf(MARKER)
  if (markerAt < 0) return null
  const braceAt = raw.indexOf('{', markerAt + MARKER.length)
  if (braceAt < 0) return null
  // Brace-balanced, the same scan the escalation protocol uses: slicing to the end of the output
  // made any trailing prose after the object throw, and a ruling that fails to parse escalates to a
  // human. Models routinely add trailing prose.
  const end = endOfObject(raw, braceAt)
  if (end < 0) return null
  try {
    const parsed: unknown = JSON.parse(raw.slice(braceAt, end))
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

// Both readers take the parsed payload rather than the raw output, so `rule` parses once and can
// tell an output that did not parse from one that parsed and carried no ruling.
function readRuling(answer: Record<string, unknown>): string {
  const value = answer.ruling
  return typeof value === 'string' ? value : ''
}

// Fail closed: a payload naming no admissible citation yields none, and settleRuling refuses a
// verdict with none. An unparseable verdict must never become a standing ruling.
function readCitation(answer: Record<string, unknown>): Citation | null {
  const value = answer.citation
  if (!value || typeof value !== 'object') return null
  const c = value as Record<string, unknown>
  const kind = c.kind
  if (!(CITATION_KINDS as readonly unknown[]).includes(kind)) return null
  if (typeof c.source !== 'string' || typeof c.line !== 'string') return null
  return { kind: kind as CitationKind, source: c.source, line: c.line }
}
