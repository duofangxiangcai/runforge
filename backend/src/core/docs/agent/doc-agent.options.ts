import type { Layer } from '../../kb/write/write-shapes'
import { DEFAULT_RUN_TTL_MS } from './draft-lifecycle'
import { parsePositiveEnv } from '../../util/env-number'

// What the service is paced by and cannot read for itself. One injected value rather than four
// providers, so a test constructs it as an object literal and a deployment builds it in one
// factory (`DocAgentApiModule`, Task 25).
export const DOC_AGENT_OPTIONS = Symbol('DOC_AGENT_OPTIONS')

export interface DocAgentOptions {
  // The wiki this deployment documents into, from `KB_WRITE_GENERAL_WIKI`, so the agent and the
  // write gate cannot be pointed at two different wikis. One wiki per instance: where a piece of
  // text belongs is `placeOf`'s answer, and a caller-chosen wiki would be the caller picking the
  // layer.
  wiki: string
  // The wiki of each PROJECT this deployment documents, by project name (`KB_PROJECT_WIKIS`,
  // `parseProjectWikis`). `wiki` above is the general wiki and the default; a request that names a
  // project declared here drafts into that project's wiki, which is how a project's L2 and L3 pages
  // are reachable at all (W-65). Optional because a deployment with no project wiki declares none.
  projectWikis?: Record<string, string>
  // Milliseconds. A run gone quiet past it has its chain disposed and its end reported.
  runTtlMs: number
  // The wall clock budget for ONE model call of this agent, in milliseconds. It exists because the
  // streamer's own default is the answer lane's 90s, which is the budget of a person waiting for a
  // sentence; this agent writes whole pages through the same seam. MEASURED: a repair round
  // rewriting a 6.8 KB page ran past 90s and failed the request with a timeout.
  //
  // It is a ceiling and not a wait, so the small calls (the intent reading, the guideline gate) pay
  // nothing for it. The code analysis has a budget of its own (`cli-code-analysis.ts`) because it
  // runs on the workspace seam and reads a repository, which is a different job again.
  modelTimeoutMs: number
  // How long ONE model call may produce nothing, in milliseconds. The ceiling above catches a call
  // that never stops; this catches the one that never starts, which is the failure a budget is
  // actually for.
  //
  // Measuring silence instead of work is the fix for a failure that arrived three times at three
  // different numbers: a repository read killed at 90s, a page rewritten killed at 90s and the same
  // page killed again at 300s, every one of them streaming steadily when it died. Raising the
  // ceiling each time was answering the wrong question, since the calls were never stuck.
  modelIdleMs: number
  // The repositories this deployment is pointed at, by NAME: `repositoryNameOf` over the configured
  // `CODE_SEARCH_ROOTS`, which `DocAgentApiModule` already parses for the code analysis. They are
  // systems this deployment can document, so they are offered as candidates beside the ones the
  // pages record (`systemsKnownTo`).
  //
  // WHAT THIS BUYS, AND WHAT IT DOES NOT. `known` has three sources (`systemsKnownTo`): the `facts`
  // of the pages a search returned, the `facts` of the write corpus's own wiki pages, and this list.
  // `ambiguityOf` asks a person only where TWO names come together across all three of them; one
  // name is settled without anybody being asked, and none leaves the request unconstrained. So this
  // list is a necessary source for the ask-back of `UC-DOCAG-3` and it is not a sufficient one.
  //
  // MEASURED against the running deployment, which reaches neither of the other two: of its 342
  // ingested documents not one carries a `facts` record (`kb-shape.ts`) and not one has a `wiki:`
  // id, so the first two sources are empty, and `CODE_SEARCH_ROOTS` names a single directory, so
  // this list holds exactly one name. `ambiguityOf` can therefore only answer `settled` on that one
  // name or `unconstrained`, and `{kind:'question'}` cannot be produced for any request at all.
  // Adding this source MOVED that failure rather than removing it: where the empty list continued
  // unconstrained, a one-element list settles silently on a system nobody chose.
  //
  // WHAT IS MISSING is a source reader for the write wiki. No reader ingests one, so no `wiki:`
  // document exists in any store (`pages.ts`, `write-corpus.ts`) and the pages this deployment wrote
  // itself, code-path record and all, reach `known` through no path whatsoever. Until such a reader
  // exists, a deployment with one configured root and no page-declared system never reaches the
  // question, whatever this list carries.
  //
  // The NAMES and not the directories, because a name is what a page writes and what a person
  // types; the directories are the code-reading surface and belong to `repositories.ts`. Optional
  // rather than required, because it is genuinely empty on a deployment that configured no root,
  // and a fixture that is not about systems should not have to spell one.
  codeRepositories?: string[]
  // Handed in, not read inside, so a sweep can be run at a chosen instant without waiting for one.
  now: () => number
  newRunId: () => string
}

// Milliseconds, and anything that is not a positive number falls back. Exported for direct unit
// testing, the way `readKbWriteConfig` is: the join between an environment variable and the field
// it lands in is what a factory silently loses.
export function runTtlMsOf(raw: string | undefined): number {
  return parsePositiveEnv(raw, DEFAULT_RUN_TTL_MS)
}

// The ceiling for one model call of the documentation agent. TEN MINUTES, set by the developer on
// 2026-09-18 from what the lane was measured to cost: a drafting request that succeeded took 359
// seconds over three calls, and accepting an answer took 209 seconds over one. So this leaves a
// single call roughly twice its measured worst case, and with silence measured beside it
// (`DEFAULT_MODEL_IDLE_MS`) it stops a runaway rather than a long answer.
//
// It is a ceiling PER CALL and not per request: a request that authors, repairs and reviews spends
// several of them, so a gateway or a front end in front of this backend needs its own budget well
// above this number rather than equal to it.
export const DEFAULT_MODEL_TIMEOUT_MS = 600_000

// And how long it may say nothing. Two minutes: a healthy call streams within a second or two, so
// this is the difference between a model that is writing and a CLI that is wedged.
export const DEFAULT_MODEL_IDLE_MS = 120_000

// Milliseconds, and anything that is not a positive number falls back, the same reading as
// `runTtlMsOf` above.
export function modelTimeoutMsOf(raw: string | undefined): number {
  return parsePositiveEnv(raw, DEFAULT_MODEL_TIMEOUT_MS)
}

// Milliseconds, and anything that is not a positive number falls back, the same reading as the two
// above.
export function modelIdleMsOf(raw: string | undefined): number {
  return parsePositiveEnv(raw, DEFAULT_MODEL_IDLE_MS)
}

// A request named a project that no `KB_PROJECT_WIKIS` entry declares. Refused instead of falling
// back to the general wiki: a draft meant for a project's L2 or L3 that lands in the general wiki
// is a project rule written into the global layer, which is the wrong-layer write this agent exists
// to prevent.
export class UnknownProjectWikiError extends Error {
  constructor(project: string) {
    super(
      `No wiki is declared for the project "${project}", so nothing is drafted for it. ` +
        'A project wiki is declared in KB_PROJECT_WIKIS (project=wiki, comma separated).',
    )
    this.name = 'UnknownProjectWikiError'
  }
}

// `KB_PROJECT_WIKIS`: `project=wiki` entries, comma separated. A malformed entry stops the boot
// (like a mistyped language) instead of being skipped, because a skipped entry silently sends that
// project's drafts to a refusal or, worse, to nowhere anybody looks.
export function parseProjectWikis(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of (raw ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)) {
    const at = entry.indexOf('=')
    const project = at < 0 ? '' : entry.slice(0, at).trim()
    const wiki = at < 0 ? '' : entry.slice(at + 1).trim()
    if (project === '' || wiki === '') {
      throw new Error(`KB_PROJECT_WIKIS: "${entry}" is not project=wiki`)
    }
    if (out[project] !== undefined && out[project] !== wiki) {
      throw new Error(`KB_PROJECT_WIKIS: "${project}" is given two different wikis`)
    }
    out[project] = wiki
  }
  return out
}

// The wiki one draft is written into, from where the text is placed (its layer) and the project it
// is about. L1 is the global memory and always belongs to the general wiki, whatever project the
// request names. Everything else follows the project: a named project goes to its declared wiki
// (L2 memory, L3 guidelines and L5 pages all live in the project's own wiki) and an unnamed request
// stays in the general one, as every deployment did before. Pure, so the choice is testable apart
// from the service.
export function targetWikiOf(
  options: Pick<DocAgentOptions, 'wiki' | 'projectWikis'>,
  project: string | undefined,
  layer?: Layer,
): string {
  if (layer === 'L1' || project === undefined || project === '') {
    return options.wiki
  }
  const wiki = options.projectWikis?.[project]
  if (wiki === undefined) {
    throw new UnknownProjectWikiError(project)
  }
  return wiki
}
