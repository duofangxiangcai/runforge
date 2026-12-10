import { repositoriesOf } from '../../docs/agent/repositories'
import { parseFrontMatter, type CodePath } from '../front-matter'
import { owesCodePathRecord } from '../write/layer'
import type { CorpusPage } from '../write/write-shapes'
import { isSafeGlob, type GitProbe } from './git-probe'

import { errorMessage } from '../../util/error-message'
// The two freshness sensors that did not exist (`W-59`, `UC-KNOW-23`): which pages may be out of
// date because the code they describe moved, and which record code that is gone. This module judges
// and never acts; it has no way to write a page, start an agent or send a message, so a report is
// all it can produce.
//
// **A finding it could not make is a finding, not silence.** The corpus names the failure this
// avoids: a drift job that answers "no drift" because it was never told where to look. So a
// reference the scan could not check (no checkout of that repository, an unsafe glob, git failing, a
// page with no known last edit) lands in `unresolved` with the reason, and the report counts the
// pages it examined, so an empty list always carries the number it is empty OVER.

export interface Finding {
  /** `wiki/path` of the page. */
  page: string
  repo: string
  glob: string
}
export interface DriftCandidate extends Finding {
  commits: number
}
export interface UnresolvedReference extends Finding {
  reason: string
}

export interface FreshnessReport {
  wiki: string
  ranAt: string
  /** Pages that owe a code-path record, i.e. the ones this scan is about. */
  pagesExamined: number
  /** Of those, the ones that record no code path at all (the drift job cannot see them). */
  withoutRecord: number
  drift: DriftCandidate[]
  dangling: Finding[]
  unresolved: UnresolvedReference[]
}

export interface ScanInput {
  wiki: string
  pages: readonly CorpusPage[]
  /** ISO time the page was last edited, or undefined when the store does not know. */
  lastEdited: (path: string) => Promise<string | undefined>
  roots: readonly string[]
  probe: GitProbe
  now?: () => Date
}

const REASON_NO_CHECKOUT = 'no checkout of this repository is configured'
const REASON_UNSAFE_GLOB = 'not a repository-relative glob'
const REASON_NO_EDIT = 'the page has no known last edit, so drift cannot be judged'

const failure = (error: unknown): string => `git failed: ${errorMessage(error)}`.slice(0, 200)

export async function scanWiki(input: ScanInput): Promise<FreshnessReport> {
  const report: FreshnessReport = {
    wiki: input.wiki,
    ranAt: (input.now ?? (() => new Date()))().toISOString(),
    pagesExamined: 0,
    withoutRecord: 0,
    drift: [],
    dangling: [],
    unresolved: [],
  }

  for (const page of input.pages) {
    const { facts } = parseFrontMatter(page.content)
    // The same three exemptions as the write-time check (`checks/code-path-record.ts`): a layer
    // that owes no record, a mirrored page (machine-owned), and a page that declares it describes
    // no code. Counting them as "without a record" would be a permanent non-empty list.
    if (
      !owesCodePathRecord(page.layer) ||
      facts.copyState === 'mirrored' ||
      facts.describesNoCode
    ) {
      continue
    }
    report.pagesExamined += 1
    const codePaths = facts.codePaths ?? []
    if (codePaths.length === 0) {
      report.withoutRecord += 1
      continue
    }
    // A store that cannot answer costs the drift judgement of this page, not the wiki's scan.
    let editedAt: string | undefined
    let noEdit = REASON_NO_EDIT
    try {
      editedAt = await input.lastEdited(page.path)
    } catch (error) {
      noEdit = `last edit unknown: ${errorMessage(error)}`.slice(0, 200)
    }
    for (const codePath of codePaths) {
      await scanReference(report, input, `${page.wiki}/${page.path}`, codePath, editedAt, noEdit)
    }
  }
  return report
}

async function scanReference(
  report: FreshnessReport,
  input: ScanInput,
  pageId: string,
  { repo, glob }: CodePath,
  editedAt: string | undefined,
  noEdit: string,
): Promise<void> {
  const finding = { page: pageId, repo, glob }
  const unresolved = (reason: string) => report.unresolved.push({ ...finding, reason })

  if (!isSafeGlob(glob)) return void unresolved(REASON_UNSAFE_GLOB)

  // `repositoriesOf` answers every configured root when nothing resolves (`fellBack`), which is the
  // right answer for "read everything" and the wrong one here: reading some other repository and
  // finding the files absent would report a dangling reference that is only a wrong checkout.
  const scope = repositoriesOf([{ repo, glob }], input.roots)
  if (scope.fellBack || scope.roots.length === 0) return void unresolved(REASON_NO_CHECKOUT)

  try {
    let present = false
    for (const root of scope.roots) {
      if ((await input.probe.filesMatching(root, glob)).length > 0) present = true
    }
    if (!present) {
      report.dangling.push(finding)
      return
    }
    if (editedAt === undefined) return void unresolved(noEdit)

    let commits = 0
    for (const root of scope.roots) commits += await input.probe.commitsSince(root, glob, editedAt)
    if (commits > 0) report.drift.push({ ...finding, commits })
  } catch (error) {
    unresolved(failure(error))
  }
}
