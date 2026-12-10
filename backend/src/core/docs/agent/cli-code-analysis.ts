import type { TextGenerator } from '../../../runtime/agt/admitted-text-generation'
import { AgentNotAdmittedError } from '../../../runtime/agt/agent-not-admitted.error'
import { globsFor, repositoriesOf, repositoryNameOf } from './repositories'
import type {
  CodeAnalysisOutcome,
  CodeAnalysisPort,
  CodeAnalysisRequest,
} from './code-analysis.port'
import { errorMessage } from '../../util/error-message'
import { parsePositiveEnv } from '../../util/env-number'

// The code-analysis port over the workspace-bound text generation seam (`WP-40.5`). The seam grants
// Read, Grep and Glob and nothing else (`provider-selection.ts`'s `WORKSPACE_TOOLS`), so the model
// reads the repository and cannot change it: every change to the knowledge base still goes through
// the draft chain, and every change to the code goes through a person.
//
// **One call per repository**, because the seam takes one directory: `selectWorkspaceStreamer` sets
// the CLI's cwd and its single `--add-dir` from it. A single call over the first root would be
// cheaper and would report a scope it did not read, which is the failure `repositoriesOf` exists to
// prevent, so the cost is paid in calls instead. The fallback scope is therefore the expensive one,
// and that is the honest shape: a topic no page places is a topic nobody knows the repository of.
//
// **No failure here is ever `analyzed`.** A caller drafts a page from `notes`; an empty or partial
// `analyzed` would be a documentation page authored from nothing, read afterwards by every gate as
// though somebody had read the code.
//
// **Which failure it is depends on who has to act**, and the two do not share a member since
// 2026-09-18. A missing root and a workspace call that is not available are `unavailable`: a
// binding or a setting, and an operator reads it. A call that threw and an answer nobody can draft
// from are `model-gave-up`: nothing here is misconfigured, and the person who asked can simply ask
// again. They used to be one word, and it sent half of its readers after a binding that was fine.
//
// **A repository that does not hold the topic is neither of those.** It is a reading that happened
// and came back empty-handed, so it answers `not-in-code` and the caller tells the person instead
// of drafting. The model says it with ONE LINE rather than in its own words, because the caller has
// to act on the difference and a sentence nobody can recognise reliably is a sentence that gets
// drafted from. The prompt below names the line, and `saysNotInRepository` is its only reader.
//
// **A repository nobody here holds is named rather than passed over.** `repositoriesOf` answers
// with the roots it resolved plus the names it could not, and the second half used to be dropped
// here: a request naming a system this deployment has no directory for read every configured root
// instead, and the notes came back headed with a repository nobody asked about. The reading still
// happens, because it is the best this deployment can do and the person may be served by it, but it
// travels with the sentence saying what was NOT read (`unresolvedNote`, `notInCodeDetail`).

// The word the analysis answers when the repository does not hold the topic. Upper case and
// hyphenated so that a model writing it inside a sentence of prose does not match it: only a line
// that is nothing else counts.
export const NOT_IN_REPOSITORY = 'NOT-IN-THIS-REPOSITORY'

export const CODE_ANALYSIS_SYSTEM = [
  'You are reading one repository so that a documentation page can be written from what its code',
  'actually does. You have Read, Grep and Glob and nothing else, so you can read this repository',
  'and you cannot change it.',
  '',
  'Report what you read, in English, as plain prose:',
  '- the behaviour the topic covers, in the order a reader meets it,',
  '- the file path and the symbol behind every statement you make,',
  '- what the code does not do, where you looked for it and did not find it.',
  '',
  'Two rules bound the answer. Write nothing you did not read in this repository: a plausible',
  'sentence about a framework is worth less than nothing here, because the page it ends up on is',
  'read afterwards as a record of this code. And if this repository does not hold the topic at all,',
  `answer with the single line ${NOT_IN_REPOSITORY} and nothing else, instead of reporting the`,
  'nearest thing you found.',
].join('\n')

// Nothing to read. Either `CODE_SEARCH_ROOTS` is unset, or every directory in it was dropped for
// not existing (`code-search-config.ts` drops those silently, on purpose).
export const NO_CODE_ROOTS_DETAIL =
  'no repository directory is configured for this deployment, so there is nothing to read the ' +
  'topic out of; CODE_SEARCH_ROOTS names the directories the analysis may read'

// The asymmetry above, as a sentence for the person who has to fix it.
export const NO_WORKSPACE_DETAIL =
  'this deployment cannot read a repository: the workspace-scoped run needs the local claude CLI ' +
  'and a docs-workspace route on the anthropic or cli wire, so no code was read and no page is ' +
  'written from it'

export const EMPTY_ANALYSIS_DETAIL =
  'the code analysis returned nothing at all, so there is nothing to write a page from; a blank ' +
  'answer is not a documented absence of the topic'

/**
 * The sentence for a reading that found the topic in no repository it read.
 *
 * It names the repositories, because "the code does not hold this" is a claim whose worth is
 * exactly the estate it was made over, and it says which of the two estates that was: the
 * repositories the knowledge base records for this topic, or every repository this deployment
 * reads because no page records one (`RepositoryScope.fellBack`).
 *
 * And it names what was asked for and not read at all. "Naming the repository would let me look
 * again" is an invitation the fallback can only make while nothing was named: where `unresolved`
 * holds something, the repository WAS named and this deployment has no directory for it, so the
 * invitation is withdrawn and the reason put in its place.
 */
export function notInCodeDetail(
  repositories: readonly string[],
  fellBack: boolean,
  unresolved: readonly string[],
): string {
  const lookAgain = unresolved.length === 0 ? ' Naming the repository would let me look again.' : ''
  return [
    'I read the code and did not find this topic in it, so there is nothing for me to write a',
    `page from. What I read: ${repositories.join(', ')}.`,
    fellBack
      ? 'No page of the knowledge base records where this topic lives, so every repository this ' +
        'deployment reads was searched.' +
        lookAgain
      : 'Those are the repositories the knowledge base records for this topic.',
    // The name that was asked for and is not in the list above. Said to the person because it is
    // the one half of this answer they can act on: "I did not find it" over an estate that never
    // contained the repository they named is a different sentence from "I did not find it", and
    // without this clause the two are indistinguishable.
    ...(unresolved.length === 0 ? [] : [notReadDetail(unresolved)]),
  ].join(' ')
}

/**
 * The clause for a repository name the analysis was asked about and no configured root answers to.
 *
 * ONE SPELLING for the two readers, the person and the author, because they are told the same fact
 * and a second wording would let the report and the notes disagree about which repository was read.
 */
function notReadDetail(unresolved: readonly string[]): string {
  return [
    `What I did not read: ${unresolved.join(', ')}.`,
    'This deployment is pointed at no directory of that name, so what I read is not',
    unresolved.length === 1 ? 'that repository.' : 'those repositories.',
  ].join(' ')
}

/**
 * The note that goes in FRONT of the reading when it was asked for a repository it could not read.
 *
 * `repositoriesOf` puts such a name in `unresolved` and then reads the resolved roots, or every
 * configured root when none resolved, and the notes that come back are headed with a repository
 * nobody named. The author is told to write about the settled system and to spell it the way the
 * headings spell it (`change-set-prompt.ts`), and those two instructions are contradictory on
 * exactly this path, so the author is the one who has to be told which of the two it is holding.
 *
 * A note and not a refusal. The reading happened and answers the request as far as it goes;
 * `unavailable` is the member for a deployment that cannot read code and would send an operator
 * after a binding that is not missing, `model-gave-up` is the member for a reading that was
 * attempted and delivered nothing, and `not-in-code` is the member for a reading that came back
 * empty-handed. An unresolved name is none of the three, and dropping the notes for it would throw
 * away a reading the person may still be served by. What was not allowed to stand is the silence.
 */
export function unresolvedNote(unresolved: readonly string[], read: readonly string[]): string {
  return [
    notReadDetail(unresolved),
    `What was read instead: ${read.join(', ')}.`,
    'If the page is supposed to be about what was not read, say so in notes instead of presenting',
    'the reading below as that repository.',
  ].join(' ')
}

/**
 * What one repository is asked. The globs are the ones the knowledge base already records for this
 * repository, so a page that knows where its topic lives sends the model straight there; their
 * absence is stated rather than left blank, since "no path is recorded" and "the paths are these"
 * are different instructions.
 */
export function renderAnalysisRequest(request: CodeAnalysisRequest, root: string): string {
  const globs = globsFor(request.codePaths, root)
  const where =
    globs.length > 0
      ? `The knowledge base records these paths for this repository: ${globs.join(', ')}. ` +
        'Start there and read outwards where the topic leads.'
      : 'The knowledge base records no path for this repository, so find the topic yourself, and ' +
        'say plainly if this repository does not hold it.'
  return [`Topic: ${request.topic}`, '', `Repository: ${repositoryNameOf(root)}`, '', where].join(
    '\n',
  )
}

// How long one repository may be read for. NOT the streamer's own default, which is the answer
// lane's 90s ("Agentic 20-90 s", spec §6): that is the budget of a person waiting for a sentence in
// a page, and this is a model reading a repository so that a document can be written from it.
//
// MEASURED, against this repository with the topic left open (no `code-paths` recorded, so the
// prompt says find it yourself): first output after 764 ms, then 766 KB of stream and a clean exit
// after 139,735 ms. The run was never stuck; it was working the whole time. The 90s budget is wall
// clock rather than idle time, so it killed that run at 90s and reported "produced no result
// within 90000ms", which reads like a hang and was not one.
//
// Ten minutes is not a claim that ten minutes is the right answer to that request. A synchronous
// POST that may take ten minutes is a poor shape whichever number stands here, and the real answer
// is a run the caller polls by its `runId` rather than waits on; the run store this package already
// keeps is what such a change would build on. Until then this is the number that lets a real
// repository be read, and `CODE_ANALYSIS_TIMEOUT_MS` moves it without a deployment.
export const DEFAULT_ANALYSIS_TIMEOUT_MS = 600_000

// How long the analysis may say nothing before it is taken for wedged. Two minutes: the measured run
// streamed its first output after 764 ms and never went quiet, so this catches a CLI that is stuck
// rather than one that is thinking.
export const ANALYSIS_IDLE_MS = 120_000

export class CliCodeAnalysis implements CodeAnalysisPort {
  constructor(
    private readonly textgen: TextGenerator,
    // The configured code-search roots, handed in by the module rather than read here, so this
    // class stays testable against a fixed estate and the parsing keeps happening once at startup.
    private readonly roots: readonly string[],
    // Per repository, not for the whole analysis: the scope is one call per root, and a budget
    // spent across them would make the last repository of an estate the one that never gets read.
    private readonly timeoutMs: number = DEFAULT_ANALYSIS_TIMEOUT_MS,
  ) {}

  async analyze(request: CodeAnalysisRequest): Promise<CodeAnalysisOutcome> {
    const scope = repositoriesOf(request.codePaths, this.roots)
    if (scope.roots.length === 0) {
      return { kind: 'unavailable', detail: NO_CODE_ROOTS_DETAIL }
    }

    const notes: string[] = []
    // The repositories that answered the one line, by name. Counted rather than treated as a blank
    // answer: a repository that was read and does not hold the topic is a FINDING, and the two
    // cannot share `EMPTY_ANALYSIS_DETAIL`, whose own sentence says a blank answer is not a
    // documented absence.
    const absent: string[] = []
    for (const root of scope.roots) {
      // Checked rather than caught, the way `DocReviewAgent` checks `available()`: the throw is
      // true but it sends an operator looking for a fault when what is missing is a binding.
      if (!this.textgen.workspaceAvailable('docs-workspace')) {
        return { kind: 'unavailable', detail: NO_WORKSPACE_DETAIL }
      }
      const answer = await this.answerFrom(request, root)
      if (typeof answer !== 'string') return answer
      if (saysNotInRepository(answer)) {
        absent.push(repositoryNameOf(root))
        continue
      }
      if (answer.trim() !== '') {
        // Named by repository, not by server path: the notes are what a page gets drafted from, and
        // the absolute directory of the backend host is not a fact about the code.
        notes.push(`### ${repositoryNameOf(root)}\n\n${answer.trim()}`)
      }
    }

    if (notes.length === 0) {
      // EVERY repository that was read has to have said it, and a blank answer beside them takes
      // the whole reading down: one repository that said nothing at all is a repository nobody
      // read, and reporting the estate as searched would be a claim about it.
      //
      // `model-gave-up` and not `unavailable`, since the split of 2026-09-18: a model answering
      // with nothing is a model that did not deliver, and the estate it was pointed at is bound and
      // readable. Not `not-in-code` either, and that is the distinction the branch is written for:
      // a repository saying the topic is not there is a finding, a repository saying nothing is an
      // answer nobody can use, and folding the second into the first would document an absence this
      // analysis never established.
      return absent.length === scope.roots.length
        ? { kind: 'not-in-code', detail: notInCodeDetail(absent, scope.fellBack, scope.unresolved) }
        : { kind: 'model-gave-up', detail: EMPTY_ANALYSIS_DETAIL }
    }
    // A repository that answered the line contributes no notes and does not take the reading down
    // with it: the topic lives in the ones that answered, and that is what a page is written from.
    //
    // THE UNREAD NAME COMES FIRST, above the headings, and it is not a heading itself: the prompt
    // that renders these notes says every section is headed with a repository as this deployment
    // holds it (`change-set-prompt.ts`), and a section headed with a name no directory answers to
    // would be the very claim this note exists to deny.
    const unread =
      scope.unresolved.length === 0
        ? []
        : [unresolvedNote(scope.unresolved, scope.roots.map(repositoryNameOf))]
    return { kind: 'analyzed', notes: [...unread, ...notes].join('\n\n'), roots: [...scope.roots] }
  }

  // One repository's answer, or the outcome that ends the whole analysis when the call failed.
  private async answerFrom(
    request: CodeAnalysisRequest,
    root: string,
  ): Promise<string | CodeAnalysisOutcome> {
    try {
      return await this.textgen.generateInWorkspace(
        CODE_ANALYSIS_SYSTEM,
        renderAnalysisRequest(request, root),
        root,
        {
          purpose: 'docs-workspace',
          // Silence rather than work, for the reason the streamer states: this call streams from
          // its first second and then reads for minutes, and a wall clock limit kills it while it
          // is working. `timeoutMs` stays the ceiling.
          budget: { totalMs: this.timeoutMs, idleMs: ANALYSIS_IDLE_MS },
        },
      )
    } catch (err) {
      // A call the agent register refused (UC-OPS-11) never reached a model, so the model did not
      // give up: it is `unavailable`, and the remedy is a register row, which the detail names.
      if (err instanceof AgentNotAdmittedError) return { kind: 'unavailable', detail: err.message }
      // One repository failing ends the whole analysis, and it does not return the repositories
      // that did answer. There is no member of this outcome for "partly", so a partial result
      // would travel as a complete one and the page would be missing a repository with nothing
      // anywhere saying which.
      //
      // `model-gave-up` and not `unavailable`: the workspace call was there and was made, and
      // what ended it is the analysis budget running out or the CLI dying. The root is bound, so
      // an operator sent here finds nothing to fix and the next attempt may well succeed.
      return { kind: 'model-gave-up', detail: analysisFailure(err) }
    }
  }
}

/**
 * Whether one repository answered "this repository does not hold the topic".
 *
 * The FIRST non-empty line and nothing else, with decoration stripped: a model told to answer one
 * word answers `**NOT-IN-THIS-REPOSITORY**` or puts a full stop behind it often enough to matter,
 * and both of those are the answer. A line with any other word left in it is not: prose that
 * mentions the word ("I did not answer NOT-IN-THIS-REPOSITORY, because ...") is a reading, and a
 * reading is what the notes are made of.
 *
 * Exported for its own test rather than inferred through `analyze`: this one predicate is what
 * decides between a page being written and a person being told the code holds nothing.
 */
export function saysNotInRepository(answer: string): boolean {
  const first = answer
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '')
  return first?.toUpperCase().replace(/[^A-Z-]/g, '') === NOT_IN_REPOSITORY
}

function analysisFailure(err: unknown): string {
  const message = errorMessage(err)
  return message === ''
    ? 'the code analysis failed without saying anything, so this repository was not read'
    : `the code analysis failed rather than answering: ${message}`
}

// Milliseconds, and anything that is not a positive number falls back. Exported for direct unit
// testing, the way `runTtlMsOf` is: the join between an environment variable and the field it lands
// in is what a factory silently loses.
export function analysisTimeoutMsOf(raw: string | undefined): number {
  return parsePositiveEnv(raw, DEFAULT_ANALYSIS_TIMEOUT_MS)
}
