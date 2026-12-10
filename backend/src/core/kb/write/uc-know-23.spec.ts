// `UC-KNOW-23` — Drift candidates arrive on the owner's desk and never rewrite themselves.
//
// All three scenarios are claimed. "A candidate becomes a proposal and not a rewrite" is proved by
// the draft-chain assertions below. The other two were `pending` until `WP-41.21`, because they end
// in a step that DELIVERS to the knowledge base owner and neither the scan nor a notification kind
// addressed to that owner existed. Now `core/kb/freshness/` is the scan and `kb.freshness` is the
// kind, and the two scenarios run the scan over a real git repository named like the repository the
// page records, so "at HEAD" is read by git and not by a fake.
//
// What the draft-chain assertions prove is the property the use-case exists for: a candidate has no
// privileged path.
// "The list goes to the knowledge base owner and not to an agent, because a rewrite that nobody
// asked for is how silent information loss happens."
//
// **How much of that the assertions below actually prove**, stated precisely because the obvious
// reading is too generous. The runtime assertions prove that a drift-prompted change takes the
// ordinary path AS THE CODE STANDS: they cannot fail for an exemption that does not exist yet,
// because no fixture can carry a provenance field nobody has added. What covers that direction is
// the pair of compile-time key checks at the bottom of this file: adding a field to `CorpusPage` or
// to `WorkspaceMaterial` — which is what an exemption would have to do to be readable at all —
// fails `tsc` there and sends whoever added it here.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuditStore } from '../../audit/audit.store'
import { FreshnessScanService } from '../freshness/freshness-scan.service'
import { GitCliProbe } from '../freshness/git-probe'
import { assembleDraft, draftId } from './draft'
import { classifyDraft } from './forced-class'
import { layerOf } from './layer'
import { parseUnifiedDiff } from './diff'
import { runMechanicalChecks } from './checks/run-checks'
import type { AssembleDraftInput } from './draft'
import type { CorpusPage, WorkspaceMaterial } from './write-shapes'
import { ucScenario } from '../../testing/uc-scenario'

const WIKI = 'general-wiki'
const BASE = '9f1c0d4e2b6a8c7d5e3f1a0b9c8d7e6f5a4b3c2d'

// The page a drift candidate points at, and it has to be a page the drift job could actually name:
// one that RECORDS the code paths it describes. A page without that record is invisible to the
// sensor — `checks/code-path-record.ts` exists because "without the record the drift job returns
// almost nothing, and the empty list reads as no drift" — so a fixture missing it would be a
// candidate the scan could never have produced.
const PAGE_PATH = 'guidelines/retrieval.md'
// The body carries one real sentence rather than a token line. The duplicate check only compares
// lines that could carry a rule — at least four words and twenty normalised characters, headings and
// front matter skipped — so a page of short lines is one it silently has nothing to say about, and
// an assertion resting on it would pass for the wrong reason.
const RULE_LINE = 'The retrieval answers a query with the passage and the page it came from.'
const PAGE_BODY = [
  '---',
  "code-paths: ['ai-workbench:backend/src/core/kb/**']",
  '---',
  '',
  '# Retrieval',
  RULE_LINE,
  '',
].join('\n')

const patchFor = (path: string): string =>
  [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,6 +1,6 @@',
    ' ---',
    " code-paths: ['ai-workbench:backend/src/core/kb/**']",
    ' ---',
    ' ',
    ' # Retrieval',
    '-The retrieval answers a query with the passage alone, and names no page.',
    `+${RULE_LINE}`,
    '',
  ].join('\n')

const material = (over: Partial<WorkspaceMaterial> = {}): WorkspaceMaterial => ({
  wiki: WIKI,
  base: BASE,
  patch: patchFor(PAGE_PATH),
  pages: [{ path: PAGE_PATH, content: PAGE_BODY }],
  ...over,
})

// The class is DERIVED, never asserted into the fixture. `assembleDraft` takes it as an input and
// never validates it, so a hand-written `{ kind: 'free' }` would record "no human confirmation
// required" on a draft the real classifier forces — which is the rewrite-nobody-asked-for this
// use-case forbids, written into the test that claims it cannot happen.
const assembleInput = (over: Partial<AssembleDraftInput> = {}): AssembleDraftInput => {
  const used = over.material ?? material()
  return {
    chain: 'chain-drift',
    material: used,
    class: classifyDraft(used.wiki, parseUnifiedDiff(used.patch)),
    checks: [],
    rounds: 0,
    reviewRounds: 0,
    capped: false,
    createdAt: '2026-09-20T08:00:00.000Z',
    ...over,
  }
}

// The layer comes from `layerOf`, the way `write-gate.helpers.ts` builds `draftedPages`, rather
// than from a literal here: a fixture that hard-codes L3 keeps asserting a finding the real pipeline
// would stop producing if the rules or the path ever changed.
const draftedFrom = (pages: WorkspaceMaterial['pages']): CorpusPage[] =>
  pages.map((page) => ({
    wiki: WIKI,
    path: page.path,
    layer: layerOf(WIKI, page.path),
    content: page.content,
  }))

ucScenario(
  {
    uc: 'UC-KNOW-23',
    anchor: '6bf785e6',
    scenario: 'A candidate becomes a proposal and not a rewrite',
  },
  () => {
    // Given a drift candidate / When the knowledge base owner starts a change / Then the change is
    // a proposal.
    //
    // A proposal rather than a rewrite means the change is addressed by its CONTENT and has to be
    // confirmed as that content. `draftId` hashes `(wiki, base, patch)` and nothing else, so the
    // same material from two different chains is one draft: where a change came from is not part of
    // what a confirmation names.
    const draft = assembleDraft(assembleInput())
    expect(draft.id).toBe(draftId(WIKI, BASE, patchFor(PAGE_PATH)))
    expect(assembleDraft(assembleInput({ chain: 'chain-ordinary' })).id).toBe(draft.id)

    // And it is not a rewrite: this draft removes a line from a rule-layer page, so the classifier
    // FORCES it — a human confirmation is owed before anything is written. Asserted on the derived
    // class, which is the value the chain would carry.
    expect(draft.class.kind).toBe('forced')

    // And the proposal passes the same draft chain as any other change.
    //
    // Run over the draft's OWN pages, not a second hand-built list, so this step also covers the
    // page copy `assembleDraft` makes. The candidate records its code paths, so the check that
    // would fire on a page missing them stays silent; what fires is the duplicate check, against a
    // corpus page carrying the same body. Either way the point is the same: the checks read the
    // page and nothing about where the change came from, so there is no input on which one could
    // be waved through.
    const drafted = draftedFrom(draft.pages)
    expect(drafted.map((page) => page.layer)).toEqual(['L3'])

    const clean = runMechanicalChecks({ drafted, corpus: [] })
    expect(clean.map((finding) => finding.check)).not.toContain('code-path-record')

    // A DIFFERENT layer on the corpus side, because that is what the check compares: one rule
    // living in two layers is the duplicate it looks for, and two pages of the same layer are not.
    const duplicated = runMechanicalChecks({
      drafted,
      corpus: [{ wiki: WIKI, path: 'memory.md', layer: 'L2', content: PAGE_BODY }],
    })
    const duplicate = duplicated.find((finding) => finding.check === 'literal-duplicate')
    expect(duplicate?.page).toBe(PAGE_PATH)
  },
)

const FRESH_OWNERS = {
  version: 1 as const,
  layers: {
    L1: { owner: 'unassigned' },
    L2: { owner: 'unassigned' },
    L3: { owner: 'unassigned' },
    machinery: { owner: 'unassigned' },
    L5: { owner: 'unassigned' },
  },
  wikis: [{ wiki: WIKI, kbOwner: 'anna', products: [] }],
}

function gitIn(cwd: string, args: string[], date?: string) {
  execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args], {
    cwd,
    env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
    stdio: 'ignore',
  })
}

// A real repository named like the repository the page records, so the scan resolves the page's
// `sampleapp-core:` against a checkout and reads its HEAD with real git.
function checkout(): { dir: string; root: string } {
  const dir = mkdtempSync(join(tmpdir(), 'uc-know-23-'))
  const root = join(dir, 'sampleapp-core')
  mkdirSync(join(root, 'src'), { recursive: true })
  gitIn(root, ['init', '-q', '-b', 'main'])
  writeFileSync(join(root, 'src', 'kept.ts'), '1\n')
  writeFileSync(join(root, 'src', 'gone.ts'), '1\n')
  gitIn(root, ['add', '-A'])
  gitIn(root, ['commit', '-q', '-m', 'one'], '2026-01-01T00:00:00Z')
  return { dir, root }
}

function scanOf(root: string, pages: CorpusPage[], notified: unknown[]) {
  return new FreshnessScanService({
    owners: FRESH_OWNERS,
    corpus: { pages: async () => pages, page: async () => undefined },
    lastEdited: async () => '2026-02-01T00:00:00Z',
    roots: [root],
    probe: new GitCliProbe(),
    notifications: { publish: async (event) => void notified.push(event) },
    audit: new AuditStore(),
  })
}

const recorded = (codePaths: string): CorpusPage => ({
  wiki: WIKI,
  path: 'billing.md',
  layer: 'L5',
  content: `---\ncode-paths: ${codePaths}\n---\n# Billing\n`,
})

ucScenario(
  { uc: 'UC-KNOW-23', anchor: 'd3e89cc9', scenario: 'The candidate list goes to a person' },
  async () => {
    const { dir, root } = checkout()
    try {
      // Given commits that touch the code paths a page records (after the page's last edit).
      writeFileSync(join(root, 'src', 'kept.ts'), '1\n2\n')
      gitIn(root, ['commit', '-q', '-am', 'two'], '2026-03-01T00:00:00Z')
      const notified: Array<{ kind: string; audience: unknown; subject: { summary: string } }> = []

      // When the drift job runs.
      await scanOf(root, [recorded("['sampleapp-core:src/**']")], notified as unknown[]).run()

      // Then the job sends a candidate list to the knowledge base owner.
      expect(notified).toHaveLength(1)
      expect(notified[0].kind).toBe('kb.freshness')
      expect(notified[0].audience).toEqual({ kind: 'principal', principal: 'user:anna' })
      expect(notified[0].subject.summary).toContain(`${WIKI}/billing.md`)

      // And the job triggers no agent: the service is constructed from a corpus reader, a git probe,
      // a notification port and an audit store, so a list and a row are the only things it can
      // produce. There is no agent, draft or writer port to call.
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-23',
    anchor: '513a42f8',
    scenario: 'A dangling code reference is reported as a fact',
  },
  async () => {
    const { dir, root } = checkout()
    try {
      // Given a code reference in the knowledge base, to a file that has since been deleted.
      gitIn(root, ['rm', '-q', 'src/gone.ts'])
      gitIn(root, ['commit', '-q', '-m', 'delete'], '2026-03-01T00:00:00Z')
      const notified: Array<{ audience: unknown; subject: { summary: string } }> = []

      // When the scan resolves it against the repository at HEAD.
      const [report] = await scanOf(
        root,
        [recorded("['sampleapp-core:src/gone.ts']")],
        notified as unknown[],
      ).run()

      // Then the scan reports a path that no longer exists as a fact.
      expect(report.dangling).toEqual([
        { page: `${WIKI}/billing.md`, repo: 'sampleapp-core', glob: 'src/gone.ts' },
      ])
      expect(report.drift).toEqual([])

      // And the report goes to the knowledge base owner.
      expect(notified).toHaveLength(1)
      expect(notified[0].audience).toEqual({ kind: 'principal', principal: 'user:anna' })
      expect(notified[0].subject.summary).toContain('no longer exists')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

// The direction the runtime assertions cannot cover. An exemption for drift-prompted changes has to
// be READABLE somewhere, which means a new field on what the chain carries or on what the checks
// are given. These two fail to compile the moment such a field appears — a `Record` over `keyof`
// owes a key for every member — so the person adding it arrives here and has to say what it means
// for this claim. Runtime `Object.keys` would not do it: the fixtures above are object literals,
// and a widened interface leaves them untouched and green.
const CORPUS_PAGE_KEYS: Record<keyof CorpusPage, true> = {
  wiki: true,
  path: true,
  layer: true,
  content: true,
  // Marks an ingested `gitlab:` document as the canonical copy for the duplicate check
  // (`UC-KNOW-21`). It names where a text came from, not why a change was made: no exemption.
  ingested: true,
}

const MATERIAL_KEYS: Record<keyof WorkspaceMaterial, true> = {
  wiki: true,
  base: true,
  patch: true,
  pages: true,
}

describe('what an exemption would have to widen', () => {
  it('reads a page by five fields, none of which is where the change came from', () => {
    expect(Object.keys(CORPUS_PAGE_KEYS).sort()).toEqual([
      'content',
      'ingested',
      'layer',
      'path',
      'wiki',
    ])
  })

  it('carries material by four fields, none of which is where the change came from', () => {
    expect(Object.keys(MATERIAL_KEYS).sort()).toEqual(['base', 'pages', 'patch', 'wiki'])
  })
})
