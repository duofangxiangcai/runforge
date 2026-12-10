import { repositoriesOf } from '../../../docs/agent/repositories'
import { parseFrontMatter } from '../../front-matter'
import { checkBannedWords } from './banned-words'
import { checkCodePathRecord, checkRecordedRepositories } from './code-path-record'
import { checkCopyState } from './copy-state'
import { checkDocumentShape } from './document-shape'
import { checkLiteralDuplicate } from './literal-duplicate'
import { checkSteSentence } from './ste-sentence'
import { checkSteVoice } from './ste-voice'
import { checkTermVariants } from './term-variants'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// The one entry point to all eight mechanical checks: D3's three integrity checks, which decide
// whether a page may exist at all, and `WP-40.6`'s five guideline checks, which decide how it
// reads. (Why that split determines the order below is explained at the five, not repeated here.)
//
// It exists because the checks have TWO call sites by design and not by accident: "The checks inside
// the draft chain block a draft. The checks on the event run on whatever landed. The event checks are
// the backstop and not the gate." (know-knowledge-and-context-architecture.md:644-645). A backstop
// that runs a different set of checks than the gate is not a backstop, it is a second opinion, and the
// two would then disagree about what "the mechanical checks passed" means: the chain would let a page
// through that the event sweep reports, or worse, the sweep would stay quiet about a page the chain
// would have blocked.
//
// This is the `WP-37.5` argument applied to the checks rather than to the message. `agent-register`
// renders every refusal through one function (`harness/agent-register/gate.ts:31-48`) precisely
// because two call sites with two texts drift, and then the two halves of one rule read as two rules.
// The same holds one level up: two call sites each assembling their own list of checks drift, and then
// the two halves of one gate ARE two gates. So the composition is the shared thing, and adding
// another check is one edit here rather than a hunt for every caller.
//
// **There are TWO compositions, and the second one does not weaken that argument.** `MechanicalFinding`
// carries no severity, and a finding handed to the gate refuses the write: it stops at the first one
// (`write-gate.ts:113`) and the documentation agent spends a repair round answering it. So a check that
// should be READ and not obeyed has no way to say so inside one list, and the split is where that fact
// lives. `runMechanicalChecks` is the blocking set, every caller runs it, and it decides what "the
// mechanical checks passed" means, exactly as before. `runReportOnlyChecks` is for the call sites that
// refuse nothing over what it returns: the event backstop (`event-checks.ts`) and the gate's authorize
// record (`write-gate.service.ts`). A caller still picks a list here rather than assembling one, so
// the two halves of one gate are still one gate.

export interface CheckInput {
  drafted: CorpusPage[]
  // The pages already in the store. Only the duplicate check reads it, and it is required rather than
  // optional on purpose: a caller that has not loaded the corpus would otherwise pass nothing and get
  // a clean result from a check that never ran, which is the one failure mode a gate must not have.
  corpus: CorpusPage[]
  // The paths the caller knows to be imports (`UC-KNOW-31`). Optional, because the ordinary draft
  // carries no import and the copy-state check then reads the pages' own declarations only.
  imported?: ReadonlySet<string>
  // The repository roots this deployment reads (`CODE_SEARCH_ROOTS`), so the code-path check can ask
  // whether a recorded repository is one of them. Optional for the reason stated at the check: a
  // caller that does not know the estate must not turn every recorded repository into a finding, and
  // it is the one input here a caller can legitimately lack.
  //
  // **Read by `runReportOnlyChecks` alone, and it will stay that way.** The blocking list had a
  // reader for one afternoon and the developer ruled it out again on 2026-09-17 with a measurement
  // behind the ruling (`checks/code-path-record.ts` above `checkRecordedRepositories`): an
  // unresolvable repository name is often the truthful one, and refusing over it bought a name that
  // resolves rather than a name that is true. So nothing here is waiting for the estate to come
  // back into the blocking set.
  //
  // `runMechanicalChecks` still ACCEPTS the field and ignores it, so that one object can be built
  // once and handed to both lists (`event-checks.ts` does exactly that). A caller that runs only the
  // blocking list should pass `ReportOnlyInput` to the other one instead of this whole shape, which
  // is what the gate does: handing the estate to a list that cannot read it is how six comments came
  // to explain a refusal that no longer existed.
  codeRoots?: readonly string[]
  // The repository names an operator has looked at and accepted as genuinely foreign, so the remark
  // about them stops repeating. Folded case-insensitively, like every other reading of a repository
  // name (`docs/agent/repositories.ts`).
  //
  // **Why an excuse has to exist at all.** The remark fires on a page's RECORD, and a page that
  // truthfully documents a system this deployment holds no checkout of produces the identical
  // remark on every event that touches it, for as long as the page exists. That is the
  // "permanently non-empty list" plan decision 6 refuses (`event-checks.ts:20-23`), arriving one
  // check at a time: a report that always says the same thing is one nobody reads, and the pages it
  // would then bury are the ones that need reading.
  //
  // **It excuses a PAGE and not a single finding, and that is a limit rather than a choice.**
  // `MechanicalFinding` carries no repository field (`write-shapes.ts`), so a finding cannot be
  // matched back to the name that produced it without re-reading its prose. A page is therefore
  // dropped from the report-only run only when EVERY repository it records that no root answers to
  // is excused: one unexcused name keeps the whole page in the report, which is the direction that
  // reports too much rather than too little.
  excusedRepositories?: readonly string[]
}

/**
 * Runs all eight mechanical checks and concatenates their findings. Every one of them blocks a
 * write: what only reports is in `runReportOnlyChecks` below.
 *
 * The order is cheapest first and it is part of the contract: the two front-matter checks read one
 * page each, while the duplicate check indexes the whole corpus. A caller that renders only the first
 * refusal (D4 stops at the first one) therefore does the least work for the commonest finding, and a
 * test can assert a sequence rather than a set.
 */
export function runMechanicalChecks(input: CheckInput): MechanicalFinding[] {
  return [
    ...checkCodePathRecord(input.drafted),
    ...checkCopyState(input.drafted, input.imported),
    ...checkLiteralDuplicate(input.drafted, input.corpus),
    // The five guideline checks (`WP-40.6`). They come after the write path's own three because
    // those three are about whether the page may exist at all, while these are about how it reads:
    // a page with no code-path record has a different reader and a different fix than a page with a
    // semicolon in it. Within the five the order is cheapest first, the way the doc comment above
    // states for the whole list — `document-shape` reads one page, `term-variants` indexes it.
    ...checkDocumentShape(input.drafted, input.corpus),
    ...checkBannedWords(input.drafted),
    ...checkSteSentence(input.drafted),
    ...checkSteVoice(input.drafted),
    ...checkTermVariants(input.drafted),
  ]
}

// What the report-only list actually reads: the pages, the estate and the excuses. A `Pick` rather
// than a second declaration, so the two lists still describe one input and every field still carries
// its reason in one place.
//
// It exists because the two lists no longer have the same CALLER. One that runs both hands over the
// whole `CheckInput` and always will (`event-checks.ts`); one that runs only this list has no corpus
// to load, and requiring it would make that caller invent an empty one, which is the exact shape of
// the trap `corpus` is required to avoid on the other list.
export type ReportOnlyInput = Pick<CheckInput, 'drafted' | 'codeRoots' | 'excusedRepositories'>

/**
 * The findings that are worth READING and are not worth blocking a write over. One check today: the
 * repository half of the code-path record (`checks/code-path-record.ts`).
 *
 * **The rule is about the LIST and not about which service calls it.** What may never happen is a
 * finding from here reaching `Draft.checks`: the gate stops at the first entry there
 * (`write-gate.ts:113`) and the documentation agent spends a repair round answering it, and this one
 * is a page naming a repository outside the estate, which is usually the truthful thing to name. The
 * measured cost of getting that wrong is at the check.
 *
 * So a caller may READ these findings as long as it refuses nothing over them, and two do:
 *
 *   * the event backstop, which runs on what already landed and whose whole output is a report
 *     (`event-checks.ts:20-23`);
 *   * the gate's authorize record, which puts the remark in the audit row a person reads before the
 *     write goes through (`write-gate.service.ts`'s `authorize`). It is there because the backstop
 *     alone reached NOBODY in this deployment: its only trigger is the wiki webhook, and an unset
 *     `KB_WIKI_WEBHOOK_SECRET` refuses every delivery at the door (`kb-api/kb-events.controller.ts`).
 *
 * Kept beside `runMechanicalChecks`, so the one place that says which check belongs in which list is
 * this file. It takes either input for the reason `ReportOnlyInput` states, and reads only the
 * fields the two shapes have in common.
 */
export function runReportOnlyChecks(input: CheckInput | ReportOnlyInput): MechanicalFinding[] {
  const codeRoots = input.codeRoots ?? []
  const excused = new Set((input.excusedRepositories ?? []).map(fold))
  const judged = input.drafted.filter((page) => !allForeignNamesExcused(page, codeRoots, excused))
  return [...checkRecordedRepositories(judged, codeRoots)]
}

// A repository name is prose out of a page on one side and an operator's configuration on the other,
// so the two are compared the way `docs/agent/repositories.ts` compares a name against a directory.
const fold = (value: string): string => value.trim().toLowerCase()

// True when this page records at least one repository no root answers to and EVERY one of them is
// excused. Both halves are load-bearing: without the first, an empty excuse list would silence every
// page, and without the second a page that mixes a true foreign name with an invented one would buy
// its silence with the true one.
//
// `repositoriesOf` is asked rather than a fold written here, for the reason `code-path-record.ts`
// gives at its own call: it is the ONE map between the names a page writes and the directories a
// deployment reads, and a second answer here would part company with the check the moment either
// changes.
function allForeignNamesExcused(
  page: CorpusPage,
  codeRoots: readonly string[],
  excused: ReadonlySet<string>,
): boolean {
  if (excused.size === 0) {
    return false
  }
  // The PARSED record and never the page text, the same choice `event-checks.ts`'s `isMirroredPage`
  // makes: a block the parser cannot read yields no repository at all, so a page cannot claim an
  // excuse by breaking the very record the check reads.
  const recorded = parseFrontMatter(page.content).facts.codePaths
  if (!recorded) {
    return false
  }
  const { unresolved } = repositoriesOf(recorded, codeRoots)
  return unresolved.length > 0 && unresolved.every((repo) => excused.has(fold(repo)))
}
