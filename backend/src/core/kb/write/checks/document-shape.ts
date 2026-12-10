import { codeBlankedOf } from './prose'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// The three conventions a machine can settle from the page alone, from the documentation
// guidelines' own Conventions list: "Filenames in kebab-case", "file length < ~12.000 characters",
// "Links to other files in the same knowledge-source as a relative path".
//
// Grouped as one check because `UC-DOCGL-4` groups them in one assertion, and because all three are
// facts about the page as a FILE rather than about its prose. The prose checks come after and read
// a different thing.

// The guidelines write "< ~12.000 characters". The tilde is an author's hedge and a check cannot
// hedge, so the number is exact and the finding reports both sides of it: a refusal that said "too
// long" without saying how long would leave the author guessing at how much to cut.
export const MAX_PAGE_CHARACTERS = 12_000

const KEBAB_CASE_MD = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/
// The `(?<!!)` is the difference between a link and an IMAGE. `![diagram](./flow.svg)` contains the
// substring `[diagram](./flow.svg)`, so without it every embedded image was resolved against the
// page set, found not to be a page — it is an asset — and reported as a broken or absolute link,
// blocking a draft that was correct. Images are not this check's business: it checks links BETWEEN
// PAGES, and nothing here knows where a wiki keeps its assets.
// The link text excludes `[` as well as `]`: with only `]` excluded, a run of `[` without a `]`
// was retried from every bracket to the end of the page (quadratic). The text therefore starts at
// the LAST `[` before its `]`, which is also the bracket the image lookbehind has to see.
const MARKDOWN_LINK = /(?<!!)\[[^[\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

const basenameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

const directoryOf = (path: string): string => {
  const cut = path.lastIndexOf('/')
  return cut === -1 ? '' : path.slice(0, cut)
}

// Resolves a relative target against the linking page's directory, collapsing `.` and `..`.
// Returns `null` when a `..` would pop an empty stack: that segment is not "close enough to the
// root that it collapses to the root", it is a step past the tree the wiki owns, and how many
// `..` it takes to get there depends on the linking page's own depth. Absorbing it, as an earlier
// version of this function did, made the resolved path indistinguishable from one written
// correctly, so a malformed link could silently resolve to a real page instead of being reported
// at all. The caller turns `null` into its own finding, the same way the absolute-path branch
// below is its own finding rather than folded into "link broken".
function resolveTarget(fromPage: string, target: string): string | null {
  const segments = [...directoryOf(fromPage).split('/'), ...target.split('/')].filter(
    (s) => s !== '' && s !== '.',
  )
  const out: string[] = []
  for (const segment of segments) {
    if (segment === '..') {
      if (out.length === 0) return null
      out.pop()
    } else {
      out.push(segment)
    }
  }
  return out.join('/')
}

/**
 * Flags every drafted page whose length, filename or links break the conventions.
 *
 * `corpus` is the pages already in the store, and it is required rather than optional for the
 * reason `run-checks.ts` gives about the duplicate check: a caller that has not loaded it would
 * otherwise get a clean result from a link check that could not see half the wiki. A link to a page
 * that exists would then read as a broken link, which is the noisiest possible false positive, and a
 * mechanical check nobody trusts still blocks drafts.
 *
 * Pure. The order is fixed and part of the contract: drafted page order, and within one page
 * length, then filename, then links in the order they appear.
 */
export function checkDocumentShape(
  drafted: CorpusPage[],
  corpus: CorpusPage[],
): MechanicalFinding[] {
  const known = new Set([...drafted, ...corpus].map((p) => p.path))
  const findings: MechanicalFinding[] = []

  for (const page of drafted) {
    if (page.content.length > MAX_PAGE_CHARACTERS) {
      findings.push({
        check: 'document-shape',
        page: page.path,
        detail:
          `the page is ${page.content.length} characters, past the ${MAX_PAGE_CHARACTERS} the ` +
          'guidelines set; split it by topic rather than condensing it, because condensing is ' +
          'what drops the qualifiers',
      })
    }

    const name = basenameOf(page.path)
    if (!KEBAB_CASE_MD.test(name)) {
      findings.push({
        check: 'document-shape',
        page: page.path,
        detail: `the filename "${name}" is not kebab-case with a .md extension`,
      })
    }

    // `codeBlankedOf`, not `page.content` and not `proseOf`. Every sibling check reads `proseOf`,
    // but `proseOf` blanks a link's TARGET on purpose — the STE checks must never read a URL as
    // prose — and that is exactly the field this scan resolves against the wiki. Reading raw
    // `page.content` instead would fix that, but it would also walk a link written as an EXAMPLE
    // inside a fenced code block or an inline span, and report it broken. `codeBlankedOf` blanks
    // only the code, so a link inside one never reaches this loop, while every real link keeps the
    // target this scan exists to check.
    for (const match of codeBlankedOf(page.content).matchAll(MARKDOWN_LINK)) {
      const finding = linkFinding(page.path, match[1], known)
      if (finding !== null) findings.push(finding)
    }
  }

  return findings
}

// The finding one link target earns, or null when it names a page that exists or nothing in this
// wiki at all.
function linkFinding(
  pagePath: string,
  target: string,
  known: ReadonlySet<string>,
): MechanicalFinding | null {
  // Neither of these names a page in this wiki, so neither is this check's business. An anchor
  // points inside the page it is on, and a URL points outside the knowledge source entirely.
  if (target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null

  if (target.startsWith('/')) {
    return {
      check: 'document-shape',
      page: pagePath,
      detail:
        `the link to "${target}" is an absolute path, and a link inside one knowledge ` +
        'source is written as a relative path',
    }
  }

  const resolved = resolveTarget(pagePath, target.split('#')[0])
  if (resolved === null) {
    // A different fault from "resolves to nothing", and one that sends the author somewhere
    // different: the link has too many `..` for where the page sits, not a wrong final
    // segment, so the fix is to remove a level rather than to look for a target that exists.
    return {
      check: 'document-shape',
      page: pagePath,
      detail: `the link to "${target}" climbs above the wiki root with "..", so it names no page`,
    }
  }
  if (known.has(resolved)) return null
  return {
    check: 'document-shape',
    page: pagePath,
    detail: `the link to "${target}" resolves to "${resolved}", which no page in this wiki is`,
  }
}
