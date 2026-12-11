import { checkCodePathRecord, checkRecordedRepositories } from './code-path-record'
import { runMechanicalChecks, runReportOnlyChecks } from './run-checks'
import type { CorpusPage } from '../write-shapes'

// A code-path record that actually parses, so a test about an exemption never passes because the
// record it declared was unreadable rather than because the exemption held.
const RECORD = ['code-paths:', "  - 'backend:src/core/kb/**'"]

// An origin that parses, used where a test needs the copy-state check to fire alongside this one.
const ORIGIN = "origin: 'https://example.invalid/standards/style'"

// A rule line that clears the duplicate check's own bar (at least 20 normalized characters and at
// least 4 words), so the `runMechanicalChecks` tests below can make the third check fire on demand.
const DUPLICATE_RULE = 'Every write path to L2, L3 and L5 owes a code-path record.'

// The default body is deliberately short: 14 normalized characters and 3 words, so it fails both of
// the duplicate check's size gates and can never produce a finding this file did not ask for.
function pageWith(lines: string[], body = 'The page body.'): string {
  return ['---', ...lines, '---', '', body, ''].join('\n')
}

function page(overrides: Partial<CorpusPage>): CorpusPage {
  return {
    wiki: 'general-wiki',
    path: 'projects/sampleapp/notes',
    layer: 'L5',
    content: '',
    ...overrides,
  }
}

describe('checkCodePathRecord', () => {
  describe('the layers that owe the record', () => {
    // `UC-KNOW-22`: "Every write path to L2, L3 and L5 owes that record"
    // (know-knowledge-and-context-architecture.md:646-648).
    it.each(['L2', 'L3', 'L5'] as const)('reports a %s page that records no code path', (layer) => {
      const findings = checkCodePathRecord([page({ layer, content: pageWith(['summary: notes']) })])
      expect(findings).toHaveLength(1)
      expect(findings[0].check).toBe('code-path-record')
      expect(findings[0].page).toBe('projects/sampleapp/notes')
    })

    it('names the layer in the detail, so the finding says which rule was broken', () => {
      const findings = checkCodePathRecord([page({ layer: 'L3', content: pageWith([]) })])
      expect(findings[0].detail).toContain('L3')
    })

    it('reports nothing for a page that records a code path', () => {
      expect(checkCodePathRecord([page({ layer: 'L5', content: pageWith(RECORD) })])).toEqual([])
    })

    // The corpus names L2, L3 and L5 and stops there, so a global memory page is out of scope. This
    // asserts a reading of a list rather than an inference (plan decision 5).
    it('reports nothing for an L1 page that records no code path', () => {
      expect(checkCodePathRecord([page({ layer: 'L1', content: pageWith([]) })])).toEqual([])
    })
  })

  describe('the mirrored exemption', () => {
    // The one assumption in D3 that plan decision 5 flags for review: `UC-KNOW-7` makes a mirrored
    // page machine-owned and says the documentation agent may not edit it (:170-174), so demanding a
    // record from it would produce a permanent finding nobody is allowed to fix.
    it('exempts a mirrored page that records no code path', () => {
      const content = pageWith(['copy-state: mirrored', ORIGIN])
      expect(checkCodePathRecord([page({ layer: 'L3', content })])).toEqual([])
    })

    it('exempts a mirrored page in every layer that would otherwise owe the record', () => {
      const drafted = (['L2', 'L3', 'L5'] as const).map((layer) =>
        page({
          layer,
          path: `space/${layer}`,
          content: pageWith(['copy-state: mirrored', ORIGIN]),
        }),
      )
      expect(checkCodePathRecord(drafted)).toEqual([])
    })

    // A migrated page belongs to the wiki (:145-146), so it is ours to edit and it owes the record
    // like any other page. The two states are deliberately not treated alike here.
    it('reports a migrated page that records no code path', () => {
      const content = pageWith(['copy-state: migrated', ORIGIN])
      const findings = checkCodePathRecord([page({ layer: 'L3', content })])
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('absent')
    })

    it('reports nothing for a mirrored page that does record a code path', () => {
      const content = pageWith(['copy-state: mirrored', ORIGIN, ...RECORD])
      expect(checkCodePathRecord([page({ layer: 'L2', content })])).toEqual([])
    })
  })

  describe('absent versus unreadable', () => {
    it('reports a page with no front matter at all, once', () => {
      const findings = checkCodePathRecord([page({ layer: 'L5', content: 'Just prose.\n' })])
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('absent')
    })

    it('reports an empty page, which declares nothing at all', () => {
      const findings = checkCodePathRecord([page({ layer: 'L5', content: '' })])
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('absent')
    })

    // An empty list is not a record. `parseFrontMatter` reports no fault for it, since it declares
    // nothing readable but nothing broken either, so it has to land on the absent side here.
    it('treats an empty code-paths list as absent rather than as a record', () => {
      const findings = checkCodePathRecord([
        page({ layer: 'L5', content: pageWith(['code-paths: []']) }),
      ])
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('absent')
    })

    // The refusal a caller meets FIRST on an ordinary wiki page is this one, and until now it named
    // no remedy: it said a record was owed and absent, and nothing about front matter, about the
    // `code-paths` key or about what an entry looks like. A person who has never seen the record
    // has nowhere to go from that sentence, so the detail has to carry the action.
    it('tells the absent case what to add: front matter, the code-paths key and an entry', () => {
      const findings = checkCodePathRecord([page({ layer: 'L5', content: pageWith([]) })])
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('absent')
      expect(findings[0].detail).toContain('front matter')
      expect(findings[0].detail).toContain('code-paths:')
      expect(findings[0].detail).toContain('repo:glob')
    })

    // The unreadable case sends its reader somewhere else: the block is there and does not parse,
    // so the action is to correct it rather than to add one. It names the same key, because a
    // reader who has to repair the block still has to know what belongs in it.
    it('tells the unreadable case to correct the block, and names the key it owes', () => {
      const findings = checkCodePathRecord([
        page({ layer: 'L5', content: pageWith(['code-paths: 42']) }),
      ])
      expect(findings[0].detail).toContain('not readable')
      expect(findings[0].detail).toContain('front matter')
      expect(findings[0].detail).toContain('code-paths:')
    })

    // Absent and unreadable send the page's author to different fixes, so they are different
    // findings with different details, and this asserts the second one exists at all.
    it('reports a page whose record is present but not readable', () => {
      const findings = checkCodePathRecord([
        page({ layer: 'L5', content: pageWith(['code-paths: 42']) }),
      ])
      expect(findings.map((finding) => finding.detail)).toEqual([
        expect.stringContaining('not readable'),
        expect.stringContaining('absent'),
      ])
    })

    // The case that makes the two findings independent rather than one with two wordings: the
    // code-path list parsed, so nothing is absent, and the unreadable part is the copy state. A
    // check that collapsed the two would let this page read as complete.
    it('reports the unreadable finding even when the code-paths list did parse', () => {
      const content = pageWith(['copy-state: mirrord', ...RECORD])
      const findings = checkCodePathRecord([page({ layer: 'L5', content })])
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('not readable')
      expect(findings[0].detail).not.toContain('absent')
    })

    // The fail-open hole this check must not have. The block SAYS mirrored, but the YAML throws, so
    // no fact was read and `facts.copyState` is undefined. A page must not be able to exempt itself
    // from the record by writing an unparseable block around the word.
    it('does not let an unparseable block claim the mirrored exemption', () => {
      const content = pageWith(['copy-state: mirrored', 'origin: [unclosed'])
      const findings = checkCodePathRecord([page({ layer: 'L3', content })])
      expect(findings).toHaveLength(2)
      expect(findings[0].detail).toContain('not readable')
      expect(findings[1].detail).toContain('absent')
    })

    // The layer gate runs before the readability one, so a page that owes no record owes no readable
    // one either. No fact is lost: the copy-state check reports the unreadable declaration on this
    // same page, and that is the check the broken key belongs to.
    it('reports nothing for an L1 page whose front matter is unreadable', () => {
      const content = pageWith(['copy-state: mirrored', 'origin: [unclosed'])
      expect(checkCodePathRecord([page({ layer: 'L1', content })])).toEqual([])
    })
  })

  // The third state. Before it, an on-call rota, a glossary and a decision list were permanently
  // unwritable: every ordinary page is L5, L5 owes the record, and a page describing no code had no
  // way to say so, so the absent finding could never be answered honestly.
  describe('the declaration that a page describes no code', () => {
    it.each(['L2', 'L3', 'L5'] as const)('exempts a %s page that declares none', (layer) => {
      const content = pageWith(['code-paths: none'])
      expect(checkCodePathRecord([page({ layer, content })])).toEqual([])
    })

    // The same fail-open guard the mirrored exemption carries, and for the same reason: the
    // exemption reads the PARSED fact, so a block that breaks around the word yields no fact at all
    // and the page falls through to the findings rather than exempting itself.
    it('does not let an unparseable block claim the declaration', () => {
      const content = pageWith(['code-paths: none', 'origin: [unclosed'])
      const findings = checkCodePathRecord([page({ layer: 'L5', content })])
      expect(findings).toHaveLength(2)
      expect(findings[0].detail).toContain('not readable')
      expect(findings[1].detail).toContain('absent')
    })

    // The finding is the only place a person is told the state exists, and the absent case is the
    // first refusal an ordinary page produces.
    it('names the declaration in the absent finding, so the state is discoverable', () => {
      const findings = checkCodePathRecord([page({ layer: 'L5', content: pageWith([]) })])
      expect(findings[0].detail).toContain('code-paths: none')
    })
  })

  // The repository half used to be a finding of THIS check, and every finding of this check refuses
  // a draft. It refused the truthful name of a system this deployment does not hold, and the repair
  // round answered by rewriting the record to a repository the harness happens to know. It is
  // `checkRecordedRepositories` now, which reports the same fact and blocks nothing.
  describe('the repository half, which this check no longer judges', () => {
    it('reports nothing for a record naming a repository this deployment does not read', () => {
      const content = pageWith(['code-paths:', "  - 'global-config:src/**'"])
      expect(checkCodePathRecord([page({ layer: 'L5', content })])).toEqual([])
    })

    // The presence of the record is still this check's business, so the two halves cannot be
    // confused for one another: the page below records nothing at all and is still refused.
    it('still reports the record itself when it is absent', () => {
      const findings = checkCodePathRecord([page({ layer: 'L5', content: pageWith([]) })])
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('absent')
    })
  })

  describe('order, emptiness and purity', () => {
    it('reports findings in drafted page order', () => {
      const findings = checkCodePathRecord([
        page({ path: 'space/first', layer: 'L5', content: pageWith([]) }),
        page({ path: 'space/second', layer: 'L5', content: pageWith(RECORD) }),
        page({ path: 'space/third', layer: 'L2', content: pageWith([]) }),
      ])
      expect(findings.map((finding) => finding.page)).toEqual(['space/first', 'space/third'])
    })

    it('produces nothing for an empty draft', () => {
      expect(checkCodePathRecord([])).toEqual([])
    })

    // Purity asserted the only way a caller can see it: the input is frozen, so any write to it
    // throws, and two calls over the same input answer the same thing.
    it('neither mutates its input nor depends on having been called before', () => {
      const drafted = [Object.freeze(page({ layer: 'L5', content: pageWith([]) }))]
      const first = checkCodePathRecord(Object.freeze(drafted) as CorpusPage[])
      const second = checkCodePathRecord(Object.freeze(drafted) as CorpusPage[])
      expect(second).toEqual(first)
    })
  })
})

// The report-only half, split out of `checkCodePathRecord` because every finding that check returns
// refuses a draft and this one must not. MEASURED on 2026-09-17: a source page recorded the
// repository `global-config`, this deployment reads only `ai-workbench`, the refusal sent the author
// back, and the repair round rewrote the record to `ai-workbench:src/**` and said in its notes that
// the machine knows no other repository. A true record became a false one.
describe('checkRecordedRepositories', () => {
  const ROOTS = ['/srv/repos/ai-workbench', '/srv/repos/sampleapp-core']
  const recording = (entry: string): CorpusPage =>
    page({ layer: 'L5', content: pageWith(['code-paths:', `  - '${entry}'`]) })

  // The fact is still computed and still reported: three committed pages recorded
  // `example-workbench:scripts/rollout.js` on a deployment whose one root is `ai-workbench`, and a
  // person reading the report is the one who can tell that invention from an honest foreign name.
  it('reports a recorded repository no configured root answers to', () => {
    const findings = checkRecordedRepositories(
      [recording('example-workbench:scripts/rollout.js')],
      ROOTS,
    )
    expect(findings).toHaveLength(1)
    expect(findings[0].check).toBe('code-path-record')
    expect(findings[0].page).toBe('projects/sampleapp/notes')
    expect(findings[0].detail).toContain('"example-workbench"')
    expect(findings[0].detail).toContain('not a repository this deployment reads')
  })

  it('names the repositories that do resolve, because a wrong name is usually one of them', () => {
    const findings = checkRecordedRepositories([recording('example-workbench:scripts/**')], ROOTS)
    expect(findings[0].detail).toContain('"ai-workbench"')
    expect(findings[0].detail).toContain('"sampleapp-core"')
  })

  // The sentence that keeps this report from becoming the old refusal by another route. Whoever
  // reads it must be told that the name can be right, or they ask the author for the same rewrite
  // the refusal used to force.
  it('says that keeping the name can be the right answer', () => {
    const findings = checkRecordedRepositories([recording('global-config:src/**')], ROOTS)
    expect(findings[0].detail).toContain('not wrong by itself')
    expect(findings[0].detail).toContain('documents systems this deployment does not hold')
  })

  it('reports nothing for a repository a root answers to, whatever its case', () => {
    expect(checkRecordedRepositories([recording('AI-Workbench:backend/src/**')], ROOTS)).toEqual([])
  })

  // One finding per unresolved repository, in the order the page records them, and a name recorded
  // twice is one finding: the reader looks at one entry per finding.
  it('reports one finding per unresolved repository, in record order', () => {
    const content = pageWith([
      'code-paths:',
      "  - 'example-workbench:scripts/**'",
      "  - 'ai-workbench:backend/**'",
      "  - 'parut:src/**'",
      "  - 'example-workbench:ops/**'",
    ])
    const findings = checkRecordedRepositories([page({ layer: 'L5', content })], ROOTS)
    expect(findings).toHaveLength(2)
    expect(findings[0].detail).toContain('"example-workbench"')
    expect(findings[1].detail).toContain('"parut"')
  })

  // A caller that does not know the estate must not turn every page into a finding, and an unset
  // `CODE_SEARCH_ROOTS` parses to the empty list, which is the same lack of knowledge.
  it.each([
    ['no roots are handed in', undefined],
    ['the root list is empty, which is what an unset configuration parses to', []],
  ])('reports nothing when %s', (_case, roots) => {
    expect(checkRecordedRepositories([recording('example-workbench:scripts/**')], roots)).toEqual(
      [],
    )
  })

  // It reads a record that is THERE, and the absent one is the other check's finding: a page with no
  // record must not be reported twice, once per half.
  it('says nothing for a page whose record is absent', () => {
    expect(
      checkRecordedRepositories([page({ layer: 'L5', content: pageWith([]) })], ROOTS),
    ).toEqual([])
  })

  // The three exemptions are shared with the refusing check on purpose. A page exempt there and not
  // here would carry a report nobody is allowed to answer, which is the permanently non-empty list
  // both checks avoid.
  it('says nothing for a page that declares it describes no code', () => {
    const content = pageWith(['code-paths: none'])
    expect(checkRecordedRepositories([page({ layer: 'L5', content })], ROOTS)).toEqual([])
  })

  it('says nothing for a mirrored page, which nobody may edit', () => {
    const content = pageWith(['copy-state: mirrored', ORIGIN, 'code-paths:', "  - 'parut:src/**'"])
    expect(checkRecordedRepositories([page({ layer: 'L3', content })], ROOTS)).toEqual([])
  })

  it('says nothing for an L1 page, which owes no record at all', () => {
    expect(checkRecordedRepositories([recording('parut:src/**')], ROOTS)).not.toEqual([])
    const content = pageWith(['code-paths:', "  - 'parut:src/**'"])
    expect(checkRecordedRepositories([page({ layer: 'L1', content })], ROOTS)).toEqual([])
  })
})

// `runMechanicalChecks` is tested here rather than in a file of its own, because what it adds over
// the three checks is one fact: which checks run, and in which order.
describe('runMechanicalChecks', () => {
  it('produces nothing for a clean draft', () => {
    const drafted = [
      page({ path: 'projects/sampleapp/notes.md', layer: 'L5', content: pageWith(RECORD) }),
    ]
    const corpus = [
      page({ path: 'general/style.md', layer: 'L3', content: 'Unrelated prose here.' }),
    ]
    expect(runMechanicalChecks({ drafted, corpus })).toEqual([])
  })

  it('produces nothing for an empty draft against an empty corpus', () => {
    expect(runMechanicalChecks({ drafted: [], corpus: [] })).toEqual([])
  })

  it('reports both findings when one draft fails two different checks', () => {
    const drafted = [
      page({ path: 'projects/sampleapp/notes.md', layer: 'L5', content: pageWith([ORIGIN]) }),
    ]
    const findings = runMechanicalChecks({ drafted, corpus: [] })
    expect(findings.map((finding) => finding.check)).toEqual(['code-path-record', 'copy-state'])
  })

  // The documented order in one assertion, so a later reordering of the eight calls is a failing
  // test rather than a silent change in what a caller reads first. This only asserts the first
  // three, which are D3's original set; the other five (`WP-40.6`) are covered by the composition
  // itself in `run-checks.ts` and are not this fixture's concern.
  it('concatenates the first three checks in the order code-path-record, copy-state, literal-duplicate', () => {
    const drafted = [
      page({
        path: 'projects/sampleapp/notes.md',
        layer: 'L5',
        content: pageWith([ORIGIN], DUPLICATE_RULE),
      }),
    ]
    const corpus = [page({ path: 'general/style.md', layer: 'L3', content: DUPLICATE_RULE })]
    expect(runMechanicalChecks({ drafted, corpus }).map((finding) => finding.check)).toEqual([
      'code-path-record',
      'copy-state',
      'literal-duplicate',
    ])
  })

  it('hands the imported set to the copy-state check', () => {
    const drafted = [
      page({ path: 'projects/sampleapp/notes.md', layer: 'L5', content: pageWith(RECORD) }),
    ]
    const imported = new Set(['projects/sampleapp/notes.md'])
    const findings = runMechanicalChecks({ drafted, corpus: [], imported })
    expect(findings.map((finding) => finding.check)).toEqual(['copy-state'])
  })

  it('reports no copy-state finding for the same draft when no import is named', () => {
    const drafted = [
      page({ path: 'projects/sampleapp/notes.md', layer: 'L5', content: pageWith(RECORD) }),
    ]
    expect(runMechanicalChecks({ drafted, corpus: [] })).toEqual([])
  })

  // THE SPLIT, asserted from the caller's side. A finding in this list refuses the draft, and a
  // repository outside the estate is usually the truthful thing to record, so the estate must not be
  // able to produce one here however the caller passes it.
  it('refuses nothing over a repository the deployment does not read, even given the roots', () => {
    const drafted = [
      page({
        path: 'projects/sampleapp/notes.md',
        layer: 'L5',
        content: pageWith(['code-paths:', "  - 'global-config:src/**'"]),
      }),
    ]
    expect(
      runMechanicalChecks({ drafted, corpus: [], codeRoots: ['/srv/repos/ai-workbench'] }),
    ).toEqual([])
  })
})

// The second list, for the call site that reports and refuses nothing. It exists because
// `MechanicalFinding` carries no severity, so "report this, do not block on it" can only be said by
// which list a finding is in.
describe('runReportOnlyChecks', () => {
  const drafted = [
    page({
      path: 'projects/sampleapp/notes.md',
      layer: 'L5',
      content: pageWith(['code-paths:', "  - 'example-workbench:scripts/**'"]),
    }),
  ]

  it('reports the unresolved repository the blocking list leaves alone', () => {
    const findings = runReportOnlyChecks({
      drafted,
      corpus: [],
      codeRoots: ['/srv/repos/ai-workbench'],
    })
    expect(findings.map((finding) => finding.check)).toEqual(['code-path-record'])
    expect(findings[0].detail).toContain('"example-workbench"')
  })

  // The roots are the one input a caller can legitimately lack, and a caller that lacks them knows
  // no repository rather than knowing that every recorded one is wrong.
  it('reports nothing for a deployment that configures no root', () => {
    expect(runReportOnlyChecks({ drafted, corpus: [] })).toEqual([])
  })

  // The other direction of the split: nothing that blocks a write may be duplicated into the report,
  // or the two lists would disagree about what a finding costs.
  it('holds none of the blocking findings, not even for a page that records nothing', () => {
    const page404 = [
      page({ path: 'projects/sampleapp/bare.md', layer: 'L5', content: pageWith([]) }),
    ]
    expect(runMechanicalChecks({ drafted: page404, corpus: [] })).toHaveLength(1)
    expect(
      runReportOnlyChecks({ drafted: page404, corpus: [], codeRoots: ['/srv/repos/ai-workbench'] }),
    ).toEqual([])
  })
})
