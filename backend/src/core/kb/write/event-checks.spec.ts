import { normalizeMarkdown } from '../chunking'
import { MockEmbedder } from '../embedding'
import { renderFrontMatter, type PageFacts } from '../front-matter'
import { KbIngestor } from '../kb-ingestor'
import type { KbChunk, KbDocument } from '../kb-shape'
import { runMechanicalChecks } from './checks/run-checks'
import { checkLandedPage, corpusPageOfDocument, isMirroredPage } from './event-checks'
import { GRANT_TRAILER, grantTrailerLine, writeReceipt } from './write-grant'
import type { CorpusPage, EventFinding, Layer, WikiPageEvent } from './write-shapes'

// The second run of `UC-KNOW-22`, and every test in this file is about the same distinction: these
// checks are "the backstop and not the gate"
// (know-knowledge-and-context-architecture.md:644-645). A backstop that reports nothing is not a
// backstop, and a backstop that reports everything is one nobody reads, so both directions are
// asserted rather than only the first.

const SECRET = 'a-server-side-receipt-secret'
const WIKI = 'workbench-demo/general-wiki'
const DRAFT = 'a1b2c3d4e5f6'
// The page the default event is about, as a constant rather than a repeated literal: the receipt is
// signed over the page now, so the page the message was minted for and the page the event names have
// to be the same string in every authorized case and a different one in every laundered case.
const PAGE = 'guidelines/node.md'
// A second page in the SAME wiki, which is the page the receipt was never minted for.
const OTHER_PAGE = 'guidelines/security.md'

// A landed page, assembled the way a caller would: a front matter block over some prose. The prose
// is long enough to be nothing the duplicate check would look at on its own, since the corpus in
// these tests is empty and this file is not where that check is specified.
function landedPage(
  layer: Layer,
  facts: Parameters<typeof renderFrontMatter>[0],
  path = PAGE,
): CorpusPage {
  return {
    wiki: WIKI,
    path,
    layer,
    content: `${renderFrontMatter(facts)}# Node\n\nThe backend follows the node standard.\n`,
  }
}

function event(over: Partial<WikiPageEvent> = {}): WikiPageEvent {
  return { wiki: WIKI, page: PAGE, kind: 'update', ...over }
}

// A commit message carrying a receipt the way the writer (D6) writes it: the trailer at column 0 of
// the last line, produced by the same `grantTrailerLine` the writer uses, so this spec cannot pass
// against a spelling the writer does not emit. The page is a parameter because the receipt is signed
// over it, so an authorized case has to name the page the event names.
function authorizedMessage(wiki = WIKI, page = PAGE, secret = SECRET, draftId = DRAFT): string {
  return `docs(wiki): update the node guideline\n\n${grantTrailerLine(
    writeReceipt(wiki, page, draftId, secret),
  )}\n`
}

function chunk(over: Partial<KbChunk>): KbChunk {
  return {
    id: 'wiki:x#0',
    documentId: 'wiki:x',
    anchor: 'Node',
    ordinal: 0,
    content: 'body',
    tokens: [],
    embedding: [],
    ...over,
  }
}

function document(over: Partial<KbDocument> = {}): KbDocument {
  return {
    id: `wiki:${WIKI}/guidelines/node.md`,
    source: 'gitlab',
    url: 'https://gitlab.example.com/workbench-demo/general-wiki/-/wikis/guidelines/node',
    title: { de: 'Node', en: 'Node', zh: 'Node' },
    sourceLang: 'en',
    contentHash: 'deadbeef',
    sourceLastModified: '2026-09-09T10:00:00.000Z',
    ingestedAt: '2026-09-09T10:00:01.000Z',
    tombstoned: false,
    chunks: [chunk({})],
    ...over,
  }
}

const RECORD = { codePaths: [{ repo: 'ai-workbench', glob: 'backend/src/**' }] }

describe('isMirroredPage', () => {
  it('reads the declared state of a mirrored page', () => {
    expect(isMirroredPage(landedPage('L3', { copyState: 'mirrored' }))).toBe(true)
  })

  const NOT_MIRRORED: [string, PageFacts][] = [
    ['a migrated page, which belongs to the wiki and is ours to edit', { copyState: 'migrated' }],
    ['a page that declares nothing', {}],
  ]

  it.each(NOT_MIRRORED)('does not exempt %s', (_case, facts) => {
    expect(isMirroredPage(landedPage('L3', facts))).toBe(false)
  })

  // THE HOLE THIS CLOSES: the exemption is a total pass on every check, so if it could be claimed by
  // text rather than by a parsed fact, any page could buy its way out of the whole backstop by
  // breaking the very block the checks read. It reads the PARSED fact for the same reason
  // `checks/code-path-record.ts:50-56` does.
  it('does not exempt a page whose block is unreadable and merely contains the word mirrored', () => {
    const page: CorpusPage = {
      wiki: WIKI,
      path: 'guidelines/node.md',
      layer: 'L3',
      content: '---\ncopy-state: [mirrored]\n---\n\n# Node\n',
    }
    expect(isMirroredPage(page)).toBe(false)
  })

  it('does not exempt a page that names mirrored in its prose', () => {
    const page: CorpusPage = {
      wiki: WIKI,
      path: 'guidelines/node.md',
      layer: 'L3',
      content: '# Node\n\nThis page is mirrored from the specification repository.\n',
    }
    expect(isMirroredPage(page)).toBe(false)
  })
})

describe('checkLandedPage, the mirrored exemption', () => {
  // `UC-KNOW-7`: the refresh of a mirrored page "lands without a gate", "no review runs on it", "the
  // checks skip the guideline checks for that page" and "the report holds no failure for that page"
  // (:164-196). A refresh carries no grant, so without this exemption every refresh would be
  // reported as a bypass forever.
  //
  // THE HOLE THIS CLOSES is not a fail-open one, it is the other failure the corpus names by name:
  // "Without the exemption every refresh fills the report with failures that nobody is allowed to
  // fix" (:170-174), which is the permanently non-empty list plan decision 6 refuses. A report
  // everybody has learned to ignore reports nothing at all.
  it('produces no finding at all for a mirrored page with no trailer and no code-path record', () => {
    const findings = checkLandedPage({
      event: event({ message: 'Refreshed from the origin' }),
      landed: landedPage('L3', { copyState: 'mirrored' }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings).toEqual([])
  })

  // The control for the test above, so the exemption is shown to suppress findings that genuinely
  // exist rather than to agree with an input that produces none. Same page, same absent trailer, one
  // word of the declaration changed.
  it('reports the same page when it declares migrated instead of mirrored', () => {
    const findings = checkLandedPage({
      event: event({ message: 'Refreshed from the origin' }),
      landed: landedPage('L3', { copyState: 'migrated' }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings.map((f) => f.check)).toEqual(['bypass', 'code-path-record', 'copy-state'])
  })

  it('exempts a mirrored page even when its own declaration is otherwise incomplete', () => {
    // A mirrored page with no origin would fail the copy-state check of `UC-KNOW-6`, and it is still
    // exempt: the correction goes to the original (:145-146), so a finding here names a page nobody
    // on our side may edit.
    expect(
      checkLandedPage({
        event: event(),
        landed: landedPage('L3', { copyState: 'mirrored' }),
        corpus: [],
        receiptSecret: SECRET,
      }),
    ).toEqual([])
  })
})

describe('checkLandedPage, bypass detection (plan decision 3)', () => {
  // THE HOLE THIS CLOSES, for all of the cases below: the grant id in the commit message is the only
  // thing in the store that shows a page passed the gate, which is the corpus's own open question at
  // `:970-972`. Every input a reader could mistake for a receipt has to be refused here, or the
  // backstop reports "all clear" over a wiki somebody edited raw.
  it('reports a commit with no grant trailer', () => {
    const findings = checkLandedPage({
      event: event({ message: 'Fixed a typo', commit: 'c0ffee' }),
      landed: landedPage('L3', { copyState: 'migrated', origin: 'https://x/y', ...RECORD }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings).toEqual([
      {
        check: 'bypass',
        page: 'guidelines/node.md',
        detail: expect.stringContaining(GRANT_TRAILER),
      },
    ])
  })

  // An absent message is the same as no trailer. Failing open here would mean a platform payload
  // that carries no message at all silences the only sight of a raw edit, and the shape of a webhook
  // payload is not something this side controls.
  it.each([
    ['an absent message', undefined],
    ['an empty message', ''],
    ['a message that only mentions the trailer key in prose', `see ${GRANT_TRAILER} for details`],
    ['a trailer with an empty value', `subject\n\n${GRANT_TRAILER}:\n`],
  ])('reports a commit with %s', (_case, message) => {
    const findings = checkLandedPage({
      event: event({ message }),
      landed: landedPage('L3', { copyState: 'migrated', origin: 'https://x/y', ...RECORD }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings.map((f) => f.check)).toEqual(['bypass'])
  })

  it('reports a receipt whose signature does not verify', () => {
    const forged = `subject\n\n${grantTrailerLine(`${DRAFT}.${'0'.repeat(64)}`)}\n`
    const findings = checkLandedPage({
      event: event({ message: forged }),
      landed: landedPage('L3', { copyState: 'migrated', origin: 'https://x/y', ...RECORD }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings).toEqual([
      { check: 'bypass', page: PAGE, detail: expect.stringContaining('verifies') },
    ])
  })

  it('reports no bypass for a verified receipt', () => {
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage() }),
      landed: landedPage('L3', { copyState: 'migrated', origin: 'https://x/y', ...RECORD }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings).toEqual([])
  })

  // A receipt is signed over the wiki as well as the draft (`write-grant.ts:98-104`), and this is the
  // test that makes that binding worth something: a receipt lifted out of one wiki's public history
  // and pasted into another wiki's commit message is useless there. Without it, one authorized write
  // anywhere would launder every raw edit in every other wiki forever, and the trailer is public to
  // anyone who can read a wiki's git history (plan decision 3).
  it('refuses a receipt minted for a different wiki', () => {
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage('workbench-demo/other-wiki') }),
      landed: landedPage('L3', { copyState: 'migrated', origin: 'https://x/y', ...RECORD }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings.map((f) => f.check)).toEqual(['bypass'])
  })

  // THE HOLE THIS CLOSES, and it is the one the wiki binding above does NOT close: the receipt is
  // public, it sits in the wiki's git history, and that history is exactly what the actor this
  // backstop exists for can read (plan decision 2 names them: "a Maintainer editing raw, a permission
  // that silently reverts, and the migration itself"). So one trailer line copied out of any earlier
  // gate commit of this wiki has to stop verifying for a page it was not minted for, or the only
  // sensor this package has for a raw edit reports nothing at all. Plan decision 3 settled the
  // material as "an opaque id and a signature over the draft and page"
  // (`docs/plans/wp-39.6-write-gate.md`, decision 3).
  it('refuses a receipt minted for another page of the same wiki', () => {
    const findings = checkLandedPage({
      event: event({ page: OTHER_PAGE, message: authorizedMessage() }),
      landed: landedPage(
        'L3',
        { copyState: 'migrated', origin: 'https://x/y', ...RECORD },
        OTHER_PAGE,
      ),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings.map((f) => f.check)).toEqual(['bypass'])
  })

  // The other half of the page binding, and it is the half that would break an authorized write
  // rather than let a raw one through: a draft is a diff and a diff can touch several pages (plan 5.1
  // point 5), so one commit carries one receipt per page and the event for EACH of them has to find
  // its own. A check that read one trailer would report a bypass for every page of a multi-page write
  // but one, which is the permanently non-empty list plan decision 6 refuses.
  it('accepts any of several trailers, so every page of a multi-page commit is authorized', () => {
    const pages = [PAGE, OTHER_PAGE, 'notes/observed.md']
    const message = [
      'Update guidelines/node.md and 2 more pages',
      '',
      ...pages.map((page) => grantTrailerLine(writeReceipt(WIKI, page, DRAFT, SECRET))),
    ].join('\n')

    for (const page of pages) {
      const findings = checkLandedPage({
        event: event({ page, message }),
        landed: landedPage('L3', { copyState: 'migrated', origin: 'https://x/y', ...RECORD }, page),
        corpus: [],
        receiptSecret: SECRET,
      })
      expect(findings).toEqual([])
    }

    // And a fourth page that no trailer names is still reported, so the test above is not passing
    // because the check accepts any commit that carries three trailers.
    const untouched = 'guidelines/vue.md'
    expect(
      checkLandedPage({
        event: event({ page: untouched, message }),
        landed: landedPage(
          'L3',
          { copyState: 'migrated', origin: 'https://x/y', ...RECORD },
          untouched,
        ),
        corpus: [],
        receiptSecret: SECRET,
      }).map((f) => f.check),
    ).toEqual(['bypass'])
  })

  it('refuses a receipt minted under a different secret', () => {
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage(WIKI, PAGE, 'another-servers-secret') }),
      landed: landedPage('L3', { copyState: 'migrated', origin: 'https://x/y', ...RECORD }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings.map((f) => f.check)).toEqual(['bypass'])
  })

  it('names the commit in the finding, because that is what an operator can act on', () => {
    const [finding] = checkLandedPage({
      event: event({ message: 'Fixed a typo', commit: 'c0ffeeba' }),
      landed: landedPage('L3', { copyState: 'migrated', origin: 'https://x/y', ...RECORD }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(finding.detail).toContain('c0ffeeba')
  })
})

describe('checkLandedPage, a delete event', () => {
  // A delete leaves no page to read, so only the bypass check can run. THE HOLE THIS CLOSES: a raw
  // deletion is the most destructive raw edit there is, and a backstop that reported nothing for it
  // because it had no page to check would be silent about exactly the event that removes a rule from
  // the knowledge base.
  it('reports a raw delete, which has no landed page to check', () => {
    const findings = checkLandedPage({
      event: event({ kind: 'delete', page: 'guidelines/gone.md', message: 'Removed the page' }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings).toEqual([
      { check: 'bypass', page: 'guidelines/gone.md', detail: expect.any(String) },
    ])
  })

  // A delete is a write, so the writer mints a receipt for a removed path exactly as it does for an
  // added or a modified one (`gitlab-wiki-writer.ts`, `receiptsFor`). The receipt therefore names the
  // DELETED page, and this test is what says so: a delete whose commit carries the receipt of some
  // other page of the same wiki is a bypass, which is the case above.
  it('reports nothing for an authorized delete whose receipt names the deleted page', () => {
    const findings = checkLandedPage({
      event: event({
        kind: 'delete',
        page: 'guidelines/gone.md',
        message: authorizedMessage(WIKI, 'guidelines/gone.md'),
      }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings).toEqual([])
  })

  it('reports an authorized-looking delete whose receipt names another page', () => {
    const findings = checkLandedPage({
      event: event({ kind: 'delete', page: 'guidelines/gone.md', message: authorizedMessage() }),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings).toEqual([
      { check: 'bypass', page: 'guidelines/gone.md', detail: expect.any(String) },
    ])
  })

  // The mirrored exemption cannot be claimed by a delete: there is no page left whose declaration
  // could claim it, and a deletion of a mirrored page is not a refresh of one.
  it('does not exempt a delete that names a page which used to be mirrored', () => {
    const findings = checkLandedPage({
      event: event({ kind: 'delete', message: 'Removed the mirrored page' }),
      corpus: [landedPage('L3', { copyState: 'mirrored' })],
      receiptSecret: SECRET,
    })
    expect(findings.map((f) => f.check)).toEqual(['bypass'])
  })
})

describe('checkLandedPage, the mechanical checks over what landed', () => {
  // The reason `renderFrontMatter` exists. The ingest path carries the declaration on
  // `KbDocument.facts` rather than in the chunks, so a page rebuilt without its block reads as a page
  // that declared nothing. THE HOLE THIS CLOSES: it is a fail-LOUD one, and it is the one that gets a
  // backstop switched off. Every stored page in a record-owing layer would be reported for a missing
  // code-path record it actually carries, and the report would be the permanently non-empty list of
  // plan decision 6.
  it('reports no code-path finding for a stored page whose facts carry the record', () => {
    const landed = corpusPageOfDocument(document({ facts: RECORD }), {
      wiki: WIKI,
      page: 'guidelines/node.md',
      layer: 'L3',
    })
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage() }),
      landed,
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings).toEqual([])
  })

  it('reports the same page when the store holds no facts for it', () => {
    const landed = corpusPageOfDocument(document({}), {
      wiki: WIKI,
      page: 'guidelines/node.md',
      layer: 'L3',
    })
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage() }),
      landed,
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings).toEqual([
      { check: 'code-path-record', page: 'guidelines/node.md', detail: expect.any(String) },
    ])
  })

  // Same set of checks as the chain, in the same order, which is what makes this a backstop rather
  // than a second opinion (:644-645). Asserted against `runMechanicalChecks` itself rather than
  // against a copied list, so a fourth check added there cannot be missing here.
  it('runs exactly the chain checks, in their order, after the bypass finding', () => {
    const landed = landedPage('L5', { origin: 'https://x/y' }, 'notes/observed.md')
    const findings = checkLandedPage({
      event: event({ page: 'notes/observed.md', message: 'Wrote it straight into the wiki' }),
      landed,
      corpus: [],
      receiptSecret: SECRET,
    })
    const mechanical = runMechanicalChecks({ drafted: [landed], corpus: [] })
    expect(mechanical.length).toBeGreaterThan(1)
    expect(findings).toEqual([
      { check: 'bypass', page: 'notes/observed.md', detail: expect.any(String) },
      ...mechanical,
    ])
  })

  it('passes the imported set through, so a first import is reportable', () => {
    const landed = landedPage('L1', {}, 'memory.md')
    const findings = checkLandedPage({
      event: event({ page: 'memory.md', message: authorizedMessage(WIKI, 'memory.md') }),
      landed,
      corpus: [],
      receiptSecret: SECRET,
      imported: new Set(['memory.md']),
    })
    expect(findings.map((f) => f.check)).toEqual(['copy-state'])
  })

  // The estate travels the same way the imported set does. A backstop handed no roots silences this
  // check entirely, and there is no second answer to fall back on: the gate does not run the
  // repository half in its blocking list at all since the ruling of 2026-09-17.
  //
  // It comes back TAGGED AS A REMARK, which is the half of this case that is not about the estate.
  // Nothing would have blocked this page, so a consumer must be able to tell it from a finding that
  // would have: without the tag the audit row of this very event read `denied`, on every event that
  // touched the page, forever.
  it('passes the configured roots through, so a repository nobody configured is reportable', () => {
    const landed = corpusPageOfDocument(document({ facts: RECORD }), {
      wiki: WIKI,
      page: 'guidelines/node.md',
      layer: 'L3',
    })
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage() }),
      landed,
      corpus: [],
      receiptSecret: SECRET,
      codeRoots: ['/srv/repos/sampleapp-core'],
    })
    expect(findings).toEqual([
      {
        check: 'code-path-record',
        page: 'guidelines/node.md',
        detail: expect.stringContaining('"ai-workbench"'),
        remark: true,
      },
    ])
  })

  // The other side of the tag, and it is asserted on the findings that carry NO tag: a bypass and a
  // mechanical finding are what a consumer has to keep treating as serious, so a change that tagged
  // everything would pass the case above and fail this one.
  it('leaves the bypass and the mechanical findings untagged, so they count as blocking', () => {
    const findings = checkLandedPage({
      event: event({ message: 'Edited in the wiki UI' }),
      landed: landedPage('L3', {}),
      corpus: [],
      receiptSecret: SECRET,
    })

    expect(findings.map((f) => f.check)).toEqual(['bypass', 'code-path-record'])
    expect(findings.every((f) => f.remark === undefined)).toBe(true)
  })

  // THE WAY OUT OF A REMARK THAT IS TRUE AND REPEATS. The knowledge base documents systems this
  // deployment holds no checkout of, so a page naming one produces the identical remark on every
  // event that touches it for as long as the page exists. That is the permanently non-empty report
  // plan decision 6 refuses, and an operator who has looked at the name once needs a way to say so.
  it('excuses a recorded repository an operator has accepted as foreign', () => {
    const landed = corpusPageOfDocument(document({ facts: RECORD }), {
      wiki: WIKI,
      page: 'guidelines/node.md',
      layer: 'L3',
    })
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage() }),
      landed,
      corpus: [],
      receiptSecret: SECRET,
      codeRoots: ['/srv/repos/sampleapp-core'],
      // Spelled in another case than the record, because a repository name is prose out of a page
      // on one side and configuration on the other.
      excusedRepositories: ['AI-Workbench'],
    })
    expect(findings).toEqual([])
  })

  // The excuse must not become a way to silence a page. A page recording one accepted name and one
  // nobody has ever seen stays in the report, because the second name is exactly what the check is
  // for and the first one would otherwise buy its silence.
  it('keeps a page whose other recorded repository is not excused', () => {
    const landed = landedPage('L3', {
      codePaths: [
        { repo: 'ai-workbench', glob: 'backend/src/**' },
        { repo: 'example-workbench', glob: 'scripts/rollout.js' },
      ],
    })
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage() }),
      landed,
      corpus: [],
      receiptSecret: SECRET,
      codeRoots: ['/srv/repos/sampleapp-core'],
      excusedRepositories: ['ai-workbench'],
    })

    expect(findings.map((f) => f.check)).toEqual(['code-path-record', 'code-path-record'])
    expect(findings.map((f) => f.remark)).toEqual([true, true])
  })

  it('reports nothing when a configured root answers to the recorded repository', () => {
    // The other direction, so the case above cannot pass for a backstop that reports every record
    // it is shown. A deployment with no root at all is the third state and it is covered by every
    // other case in this block, which passes none and expects no such finding.
    const landed = corpusPageOfDocument(document({ facts: RECORD }), {
      wiki: WIKI,
      page: 'guidelines/node.md',
      layer: 'L3',
    })
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage() }),
      landed,
      corpus: [],
      receiptSecret: SECRET,
      codeRoots: ['/srv/repos/ai-workbench'],
    })
    expect(findings).toEqual([])
  })

  // The repository remark is the one finding here that blocks nothing, which is why it sits in
  // `runReportOnlyChecks` and the gate never runs it (`checks/run-checks.ts`). This run does, and it
  // puts it after the findings that would have stopped a write: a page that may not exist as it
  // stands outranks a page a person is merely asked to look at, and a reader who stops early stops
  // on what has to be fixed.
  it('reports the blocking findings before the repository remark', () => {
    const landed = landedPage('L3', RECORD)
    const findings = checkLandedPage({
      event: event({ message: authorizedMessage() }),
      // The same prose in another layer of this wiki, so the duplicate check has something to say
      // about a page whose record is present and whose repository does not resolve.
      corpus: [landedPage('L5', RECORD, OTHER_PAGE)],
      landed,
      receiptSecret: SECRET,
      codeRoots: ['/srv/repos/sampleapp-core'],
    })

    expect(findings.map((f) => f.check)).toEqual(['literal-duplicate', 'code-path-record'])
    expect(findings[1].detail).toContain('"ai-workbench"')
  })

  it('is pure: it does not mutate its input and answers the same twice', () => {
    const input = {
      event: event({ message: 'Fixed a typo' }),
      landed: landedPage('L3', { copyState: 'migrated' }),
      corpus: [landedPage('L5', {}, 'notes/other.md')],
      receiptSecret: SECRET,
    }
    const snapshot = JSON.stringify(input)
    const first = checkLandedPage(input)
    expect(checkLandedPage(input)).toEqual(first)
    expect(JSON.stringify(input)).toBe(snapshot)
  })
})

describe('corpusPageOfDocument', () => {
  // THE HOLE THIS CLOSES: `chunkByHeading` keeps a heading's TEXT and drops its '#' markers
  // (`chunking.ts`), so a page rebuilt from chunks has no heading syntax left in it. The duplicate
  // check skips a line iff it matches an ATX heading (`checks/literal-duplicate.ts`), so without the
  // marker the SAME heading is skipped on the chain's run and compared on the event's run: two runs
  // of one check disagreeing about what they read, which is the drift `runMechanicalChecks` exists to
  // prevent.
  it('puts the heading marker back, so both runs of the checks read the same page', () => {
    const doc = document({
      chunks: [
        chunk({ anchor: '(intro)', ordinal: 0, content: 'Lead paragraph of the page.' }),
        chunk({
          anchor: 'Naming#Files and directories',
          ordinal: 1,
          content: 'Files and directories\n\nEvery file name is lower case and hyphenated.',
        }),
      ],
    })

    expect(corpusPageOfDocument(doc, { wiki: WIKI, page: 'p.md', layer: 'L5' }).content).toBe(
      'Lead paragraph of the page.\n\n# Files and directories\n\n' +
        'Every file name is lower case and hyphenated.',
    )
  })

  // Only the piece that actually carries the heading. `boundChunkSize` splits a long section into
  // several chunks that all keep the section's anchor, and prefixing every one of them would invent
  // headings the page never had.
  it('leaves a continuation chunk of the same section alone', () => {
    const doc = document({
      chunks: [
        // A piece cut at a paragraph break carries the break (`boundChunkSize`).
        chunk({
          anchor: 'Naming',
          ordinal: 0,
          content: 'Naming\n\nFirst half of the section.\n\n',
        }),
        chunk({ anchor: 'Naming', ordinal: 1, content: 'Second half of the section.' }),
      ],
    })

    expect(corpusPageOfDocument(doc, { wiki: WIKI, page: 'p.md', layer: 'L5' }).content).toBe(
      '# Naming\n\nFirst half of the section.\n\nSecond half of the section.',
    )
  })

  // An old-format piece cut at a paragraph break does not carry the break, so the rebuild has to
  // put it back rather than run the two paragraphs into one.
  it('keeps the paragraphs of an old-format split section apart', () => {
    const doc = document({
      chunks: [
        chunk({ anchor: 'Naming', ordinal: 0, content: 'Naming\n\nFirst half of the section.' }),
        chunk({ anchor: 'Naming', ordinal: 1, content: 'Second half of the section.' }),
      ],
    })

    expect(corpusPageOfDocument(doc, { wiki: WIKI, page: 'p.md', layer: 'L5' }).content).toBe(
      '# Naming\n\nFirst half of the section.\n\nSecond half of the section.',
    )
  })

  it('carries the wiki, the page and the layer from the reference', () => {
    const page = corpusPageOfDocument(document({}), {
      wiki: WIKI,
      page: 'guidelines/node.md',
      layer: 'L3',
    })
    expect(page.wiki).toBe(WIKI)
    expect(page.path).toBe('guidelines/node.md')
    expect(page.layer).toBe('L3')
  })

  // THE HOLE THIS CLOSES: the store hands the chunks back in whatever order it wants, and a page
  // rebuilt out of order is a page whose front matter is no longer at the top. A block below the
  // first line is not front matter at all (`front-matter.ts:90-92`), so every declaration would read
  // as absent and every record-owing page would be reported.
  it('rebuilds the body in ordinal order, whatever order the chunks arrive in', () => {
    const doc = document({
      chunks: [
        chunk({ ordinal: 2, content: 'Third.' }),
        chunk({ ordinal: 0, content: 'First.\n\n' }),
        chunk({ ordinal: 1, content: 'Second.\n\n' }),
      ],
    })
    const page = corpusPageOfDocument(doc, { wiki: WIKI, page: 'p.md', layer: 'L5' })
    expect(page.content).toBe('First.\n\nSecond.\n\nThird.')
  })

  it('prepends the stored facts as a block the checks can parse', () => {
    const doc = document({ facts: { copyState: 'mirrored', origin: 'https://x/y' }, chunks: [] })
    const page = corpusPageOfDocument(doc, { wiki: WIKI, page: 'p.md', layer: 'L3' })
    expect(isMirroredPage(page)).toBe(true)
  })

  it('prepends nothing for a document with no facts', () => {
    const doc = document({ chunks: [chunk({ content: '# Node\n\nProse.' })] })
    expect(corpusPageOfDocument(doc, { wiki: WIKI, page: 'p.md', layer: 'L5' }).content).toBe(
      '# Node\n\nProse.',
    )
  })

  it('prepends nothing for a document whose facts are empty', () => {
    const doc = document({ facts: {}, chunks: [chunk({ content: 'Prose.' })] })
    expect(corpusPageOfDocument(doc, { wiki: WIKI, page: 'p.md', layer: 'L5' }).content).toBe(
      'Prose.',
    )
  })

  it('handles a document with no chunks at all', () => {
    const doc = document({ chunks: [] })
    expect(corpusPageOfDocument(doc, { wiki: WIKI, page: 'p.md', layer: 'L5' }).content).toBe('')
  })

  it('does not mutate the document it reads', () => {
    const doc = document({
      chunks: [chunk({ ordinal: 1, content: 'Second.' }), chunk({ ordinal: 0, content: 'First.' })],
    })
    const before = doc.chunks.map((c) => c.ordinal)
    corpusPageOfDocument(doc, { wiki: WIKI, page: 'p.md', layer: 'L5' })
    expect(doc.chunks.map((c) => c.ordinal)).toEqual(before)
  })
})

describe('checkLandedPage, the findings it produces are event findings', () => {
  // The `EventFinding` union in `write-shapes.ts` is what lets one report hold both kinds, and the
  // compiler is the only thing that checks it, so it is asserted once here.
  it('types every finding as an EventFinding', () => {
    const findings: EventFinding[] = checkLandedPage({
      event: event({ message: 'Fixed a typo' }),
      landed: landedPage('L3', {}),
      corpus: [],
      receiptSecret: SECRET,
    })
    expect(findings.length).toBeGreaterThan(0)
  })
})

// L-0074, through the path a landed page really takes: the ingestor chunks it, the store holds the
// chunks, and the backstop rebuilds the page from them. The rebuild used to join the pieces of a
// split section with a blank line and bring every heading back as `#`, which gave 6 of the 60
// general-wiki pages at 1c806da1 STE findings their source does not have.
describe('the backstop rebuild of an ingested page', () => {
  // One hard-wrapped paragraph far over the embedder budget, so it is cut between two sentences, and
  // a heading of every level the shape check reads. Each line holds a code span with a full stop and
  // a semicolon in it. The prose checks blank a code span; a cut inside one that comes back as a
  // blank line leaves two unpaired backticks, and the semicolon reads as prose.
  const wrapped = Array.from(
    { length: 12 },
    (_, i) => `Rule ${i + 1} quotes \`one; two. three; four. five; six.\` here.`,
  ).join('\n')
  const source = [
    '# Writing rules',
    '',
    'The page states its rules in short sentences.',
    '',
    '## Sentences',
    '',
    wrapped,
    '',
    '### Length',
    '',
    'A sentence has twenty words at most.',
  ].join('\n')

  const rebuild = async (): Promise<CorpusPage> => {
    const document = await new KbIngestor({} as never, [], new MockEmbedder()).buildDocument({
      id: `wiki:${WIKI}/p.md`,
      source: 'wiki',
      url: '',
      title: { de: 'Writing rules', en: 'Writing rules', zh: 'Writing rules' },
      sourceLang: 'en',
      markdown: source,
      sourceLastModified: '2026-10-17T00:00:00Z',
    })
    // The precondition that makes this a test of the split: the section is several chunks.
    expect(
      document.chunks.filter((c) => c.anchor === 'Writing rules#Sentences').length,
    ).toBeGreaterThan(1)
    return corpusPageOfDocument(document, { wiki: WIKI, page: 'p.md', layer: 'L3' })
  }

  it('rebuilds a split section byte for byte, heading levels included', async () => {
    expect((await rebuild()).content).toBe(normalizeMarkdown(source))
  })

  it('finds on the rebuild exactly what the gate finds on the source', async () => {
    const rebuilt = await rebuild()
    const sourcePage: CorpusPage = { ...rebuilt, content: source }
    const findings = (page: CorpusPage) =>
      runMechanicalChecks({ drafted: [page], corpus: [] }).map((f) => [f.check, f.detail])
    expect(findings(rebuilt)).toEqual(findings(sourcePage))
  })
})
