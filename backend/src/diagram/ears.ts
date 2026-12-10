// Backend mirror of frontend/src/diagram/annotationToRequirements.ts (the deterministic EARS
// transform) — the same intentional-mirror discipline used for diagramGen.ts <-> diagram-artifact.ts.
// This is the FALLBACK when the model is unavailable or its output fails to parse/validate. Pure:
// same input -> identical output, no model, no I/O.
//
// Kept in sync by ears.spec.ts, which compares the code below (comments and blank lines aside) with
// the frontend copy from `EarsKind` on. Intentionally NOT mirrored: the frontend's `draftToMarkdown`
// (a rendering concern of the EARS editor, nothing on this side renders a draft) and the import of
// `Annotation`, which comes from `../agent/diagram-artifact` here and from `./contract` there (two
// declarations of the same four-field shape, one per package).
import type { Annotation } from '../agent/diagram-artifact'

export type EarsKind = 'ubiquitous' | 'event' | 'guard' | 'todo'

export interface EarsClause {
  kind: EarsKind
  text: string
}

export interface RequirementsDraft {
  title: string
  story: string
  invest: string
  clauses: EarsClause[]
}

// Marker for an empty annotation section — surfaced verbatim so a reviewer sees exactly what is missing.
const TODO = '**TODO (needs human input)**'

// Negation / limit cues (DE · EN · ZH). An assumption carrying one of these reads as a *constraint*,
// so it maps to an unwanted-behaviour guard rather than a plain ubiquitous shall-statement.
// A heuristic with known false positives: the Chinese cues are single characters matched without a
// word boundary (Chinese has none), so a cue inside an ordinary word counts too, and the English
// limit words (`no`, `only`, `min`, `max`) also catch statements that are not constraints. The cost
// is a `guard` where a ubiquitous clause was meant, in a draft a human reviews before it leaves the
// tool. The cue list is shared with the backend copy (`backend/src/diagram/ears.ts`, kept in parity
// by its spec), so tightening it is a change to both.
const EN_CUES = [
  'not',
  'never',
  'only',
  'no',
  'none',
  'forbid',
  'forbidden',
  'must not',
  'cannot',
  "can't",
  'without',
  'except',
  'limit',
  'limited',
  'max',
  'maximum',
  'min',
  'minimum',
]
const DE_CUES = ['nicht', 'kein', 'keine', 'nur', 'niemals', 'verboten', 'darf nicht']
// Chinese "not", "forbid", "only", "must not", "cannot", "none", "at most", "at least".
const ZH_CUES = [
  '\u4e0d',
  '\u7981\u6b62',
  '\u4ec5',
  '\u4e0d\u5f97',
  '\u4e0d\u80fd',
  '\u65e0',
  '\u6700\u591a',
  '\u6700\u5c11',
]
// English cues match as whole words; German and Chinese ones anywhere, in this order.
const NEGATION_CUE = new RegExp(
  `\\b(${EN_CUES.join('|')})\\b|${DE_CUES.join('|')}|${ZH_CUES.join('|')}`,
  'i',
)

// Trim, collapse whitespace, and cap a free-text fragment so a clause stays readable.
function clean(text: string, cap = 160): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > cap ? `${t.slice(0, cap - 1).trimEnd()}…` : t
}

// The subject of every shall-statement. An empty title falls back to a neutral subject (and a TODO is
// raised separately) rather than emitting an empty "<>" hole.
function subjectOf(title: string): string {
  const t = clean(title, 80)
  return t || 'the system'
}

// description → ubiquitous shall-statement; absent → a TODO marker.
function descriptionClause(subject: string, description: string): EarsClause {
  const d = clean(description)
  return d
    ? { kind: 'ubiquitous', text: `While active, ${subject} shall realise ${d}.` }
    : { kind: 'todo', text: `${TODO}: describe what ${subject} realises.` }
}

// each nodeNote → an event-driven shall-statement; an empty list → one TODO marker.
function nodeNoteClauses(subject: string, nodeNotes: string[]): EarsClause[] {
  const notes = nodeNotes.map((n) => clean(n)).filter(Boolean)
  if (notes.length === 0) {
    return [
      { kind: 'todo', text: `${TODO}: list the behaviours (node notes) ${subject} responds to.` },
    ]
  }
  return notes.map((note) => ({
    kind: 'event',
    text: `When "${note}" occurs, ${subject} shall respond.`,
  }))
}

// each assumption → a ubiquitous hold-statement, or (when it carries a negation/limit cue) an
// unwanted-behaviour guard; an empty list → one TODO marker.
function assumptionClauses(subject: string, assumptions: string[]): EarsClause[] {
  const items = assumptions.map((a) => clean(a)).filter(Boolean)
  if (items.length === 0) {
    return [
      { kind: 'todo', text: `${TODO}: capture the assumptions / constraints for ${subject}.` },
    ]
  }
  return items.map((item) =>
    NEGATION_CUE.test(item)
      ? {
          kind: 'guard',
          text: `If the constraint "${item}" is violated, then ${subject} shall reject the change.`,
        }
      : { kind: 'ubiquitous', text: `${subject} shall hold ${item}.` },
  )
}

// The deterministic transform (DESIGN-0007 §Annotation → EARS mapping). Builds a User Story, a fixed
// INVEST note, and the ordered EARS clauses (description, then node notes, then assumptions).
export function annotationToRequirements(annotation: Annotation): RequirementsDraft {
  const title = clean(annotation.title, 80)
  const subject = subjectOf(annotation.title)
  const description = clean(annotation.description)

  const story = `As a stakeholder, I want ${title || TODO}, so that ${description || TODO}.`
  const invest =
    'INVEST check — review each draft clause for Independent · Negotiable · Valuable · Estimable · ' +
    'Small · Testable before Attaching to a relay ticket.'

  const clauses: EarsClause[] = [
    descriptionClause(subject, annotation.description),
    ...nodeNoteClauses(subject, annotation.nodeNotes),
    ...assumptionClauses(subject, annotation.assumptions),
  ]
  return { title, story, invest, clauses }
}
