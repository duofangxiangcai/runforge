// The rules a documentation draft is measured by, in the author's own words, for BOTH authors: the
// documentation agent (`agent/change-set-prompt.ts`) and Station 6 (`station6/station6-prompt.ts`).
//
// ONE copy, because it is one set of gates read by two writers. Both drafts pass the same mechanical
// checks (`kb/write/checks/run-checks.ts`) and the same doc-review agent (`review/review-prompt.ts`),
// and an author that meets a rule for the first time as a refusal spends a whole round on it. Station
// 6 has two review rounds before its draft is held for a person, so a first draft written without
// these rules made the hold the normal outcome. Two hand-written copies drift the first time a check
// is added, which is the argument `excluded-categories.ts` makes for its list, applied to these.
//
// A restatement can still drift from the checks it restates, and that is the cost of having one at
// all: the checks stay the authority, and these lines are what keep a draft from meeting them first
// as a refusal. It sits one directory above both authors for the reason the excluded categories do:
// the two are peers, and a list that lived in one would make the other's import read as a dependency
// on a package it is not part of.

// The machine checks. Each line is one check under `kb/write/checks/`, and the numbers are theirs:
// `MAX_SENTENCE_WORDS` and `MAX_PAGE_CHARACTERS`. A draft that breaks one of these is refused before
// any reader sees it, so they cost one line each here and a whole round each there.
export const MACHINE_CHECK_RULES = [
  'THE HARNESS CHECKS THIS BY MACHINE BEFORE ANYONE READS THE DRAFT. A draft that breaks one of',
  'these is refused, so write to them from the start:',
  '- No sentence over 20 words.',
  '- No semicolon, no em dash and no contraction. Write "does not", never the shortened form.',
  '- No marketing adjective. Say what the thing does, never how good it is.',
  '- No passive voice that names its actor. "The parser reads the file", not "read by the parser".',
  '- No nominalization and no phrasal verb where a plain verb works. "decide", not "make a',
  '  decision", and "start", not "spin up".',
  '- One spelling for one term across the page. Never "front-end" in one line and "frontend" in',
  '  the next.',
  '- No sentence copied from another page of the knowledge base. Link to that page instead.',
  '- A filename is kebab-case and ends in .md. A page stays under 12000 characters. A link to',
  '  another page of this wiki is a relative path.',
  '- Every page carries a YAML front matter block at the very top, fenced by --- lines, holding a',
  '  "code-paths:" key: one "repo:glob" entry per code path the page describes, for example',
  '  "backend:src/core/kb/**". Write "code-paths: none" when the page describes no code at all,',
  '  which is the honest answer for a glossary, a decision list or an on-call rota.',
] as const satisfies readonly string[]

// The reviewer's lanes, restated. They are judgement rather than machine checks, and a draft that
// reaches the reviewer has already passed everything above, so a draft refused here costs a whole
// round: measured, two of three documentation agent runs died on lanes the author was never shown.
//
// THE LIST HAS TO GROW WITH `REVIEW_SYSTEM`, and the eighth lane is why that is written down: it
// was added to the reviewer while this restatement still named seven, so the author could be
// refused on a rule nobody had shown it. A lane missing here costs the round the whole block exists
// to save. `draft-rules.spec.ts` holds it to one bullet per numbered lane.
export const REVIEWER_LANES = [
  'A REVIEWER THEN READS THE DRAFT AND CAN REFUSE IT. It reads for:',
  '- value per character. Would anyone look for this? A minute detail nobody would look for is',
  '  refused.',
  '- one topic per file.',
  '- whether a correction clause is load-bearing. An "X, not Y" that corrects nothing a reader',
  '  would get wrong is refused.',
  '- one name for one thing across the whole draft, and the canonical name is the one to use.',
  '- structure. Never flatten a table into sentences to meet the sentence limit. The table wins.',
  '- every removal, which has to be covered by the request or match what changed in the code.',
  '- whether an addition falls in an excluded category, a repetition of what another page already',
  '  says among them.',
  '- whether the draft supports its own claims. It holds no repository and reads the draft against',
  '  itself: a sentence another part of the draft contradicts, and a scope word ("only", "all",',
  '  "every", "never", "always") that nothing in the draft shows.',
  '- the short common word. "use", not "utilize", "start", not "commence", "make sure", not',
  '  "ensure". A term of art keeps its name.',
  '- the language. Every page is written in English. A quoted identifier, command or UI label in',
  '  another language is fine.',
  '- where a rule sits. A coding rule or convention belongs under "guidelines/". On any other page',
  '  it is refused, "memory.md" included. A fact about how a system behaves is not a rule, and neither',
  '  is a procedure, an instruction or a runbook step.',
  '- a copy of a lower layer. A page that restates a rule a global page already states is refused.',
  '  Link to that page instead of repeating the rule.',
] as const satisfies readonly string[]
