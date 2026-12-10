import type { CodePath } from '../../kb/front-matter'

// The seam the documentation agent reads code through (`WP-40.5`). It exists for a reason that is
// about proof rather than about layering: `UC-DOCAG-2`'s first scenario asserts that the agent
// "does not analyze the code" on a documented topic, and an absence of output proves nothing on its
// own, since an analysis whose result was thrown away also produces none. A port makes that
// sentence a count of calls on a spy.
//
// `cli-code-analysis.ts` is the implementation; the binding lives in
// `src/doc-agent-api/doc-agent-api.module.ts`, next to the roots it needs from configuration. There is no
// module under this directory.
//
// No `available()` on the port. Availability is answered inside `analyze`, over
// `TextGenerationService.workspaceAvailable`, because a second question the caller has to remember
// to ask is a question some caller will forget, and the outcome already has a shape for the answer.

// The injection token. A symbol whose description is its own name, so a Nest resolution error reads
// as `Nest can't resolve CODE_ANALYSIS` rather than naming an anonymous symbol.
export const CODE_ANALYSIS = Symbol('CODE_ANALYSIS')

export interface CodeAnalysisRequest {
  // The topic in the words of the user. Not a search query the agent built: the model reads the
  // repository with its own tools, and this is what it reads for.
  topic: string
  // What the knowledge base already records about where the topic lives, taken off the front matter
  // of the pages the search returned (`front-matter.ts`). `repo` is a NAME, and `repositories.ts`
  // is the one place that turns a name into a directory. Empty is the ordinary case for a topic the
  // knowledge base does not document, which is exactly the case that reaches this port.
  codePaths: CodePath[]
}

export type CodeAnalysisOutcome =
  | {
      kind: 'analyzed'
      // What the model read out of the code, as prose the drafting step authors from.
      notes: string
      // The directories that were actually read, so the caller can say where the notes come from
      // instead of implying that the whole estate was searched.
      roots: string[]
    }
  // The code WAS read, and it does not hold the topic. Its own member, because the caller drafts a
  // page out of `notes`: `CODE_ANALYSIS_SYSTEM` asks the model to say plainly when a repository
  // does not hold the topic at all, and an absence reported inside `analyzed` is that one honest
  // sentence handed straight to the authoring step. MEASURED against the running deployment: a
  // request about a topic neither the knowledge base nor the code holds came back as a drafted wiki
  // page whose subject was the absence.
  //
  // Not `unavailable` either, and the difference is who has to act. That member says this
  // deployment cannot read code and sends an operator to a binding; this one says the reading
  // happened and answers the request, so the person who asked is the one it is addressed to.
  | { kind: 'not-in-code'; detail: string }
  // THE DEPLOYMENT CANNOT READ CODE: no analysis is bound, no root is configured, or the workspace
  // call is not available on a root. A binding or a setting, and an operator is the reader.
  | { kind: 'unavailable'; detail: string }
  // THE READING WAS ATTEMPTED AND THE MODEL DID NOT DELIVER: the call threw (its budget ran out,
  // the CLI died), or it came back with nothing anybody could draft from. Split off `unavailable`
  // on 2026-09-18 for the reason the outcome union next door was split: both used to send their
  // reader after a binding, and half of them had nothing wrong with the binding. Nobody is at fault
  // here and asking again is reasonable, which is the line `unavailable` cannot carry.
  //
  // Not `not-in-code`, which is the model having READ the repositories and reported the topic
  // absent. Here nothing was read, so nothing is known about the topic either way, and a caller
  // that treated this as an absence would be documenting one it never established.
  | { kind: 'model-gave-up'; detail: string }

export interface CodeAnalysisPort {
  analyze(request: CodeAnalysisRequest): Promise<CodeAnalysisOutcome>
}

// The sentence a deployment with no analysis gets. It names both halves an operator has to provide,
// because a reader of this line is somebody who has to bind something, and "code analysis failed"
// would tell them nothing about what is missing.
export const NO_CODE_ANALYSIS_DETAIL =
  'no code analysis is bound in this deployment, so the repositories that hold this topic were ' +
  'not read and no page is written about them; the analysis needs a local claude CLI or opencode ' +
  'and at least one directory in CODE_SEARCH_ROOTS'

// Reports unavailable BY NAME rather than throwing, the same way `UnavailableDocReview` refuses by
// name (`kb/write/doc-review.port.ts`), and for the same reason: there is a shape in this outcome
// for "this deployment cannot do it", so an exception at the route would read as a server fault
// instead of a missing setting.
//
// What must not exist is a THIRD IMPLEMENTATION, a stand-in that answers `analyzed` with empty
// notes. The caller drafts from `notes`, so that stand-in would author a documentation page out of
// nothing, and every gate behind it would then be reviewing invented text. `not-in-code` is not
// that stand-in and is its opposite: it is a reading that happened and found the topic absent, and
// it carries no notes for anyone to draft from.
/** @public test-support: imported by code-analysis.port.spec.ts */
export class UnavailableCodeAnalysis implements CodeAnalysisPort {
  // The request is ignored on purpose, and the parameter is kept so the class satisfies the port
  // rather than a narrower version of it.
  analyze(_request: CodeAnalysisRequest): Promise<CodeAnalysisOutcome> {
    return Promise.resolve({ kind: 'unavailable', detail: NO_CODE_ANALYSIS_DETAIL })
  }
}
