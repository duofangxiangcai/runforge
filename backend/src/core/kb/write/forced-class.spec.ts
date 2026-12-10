import { RULE_LAYERS, type DiffFile, type Layer } from './write-shapes'
import { GENERAL_WIKI, type LayerRule } from './layer'
import { classifyDraft } from './forced-class'

// Which wiki a page sits in is what decides L1 against L2 (`layer.ts:60-64`), so both a general and
// a project wiki are named once here rather than a project name being repeated for no reason.
const PROJECT_WIKI = 'ai-workbench'

// A page in the residue layer: no rule of the default table claims it, so it is L5, and it is the
// one layer whose addition "stays the call of the caller"
// (`know-knowledge-and-context-architecture.md:315`).
const FACT_PAGE = 'decisions/2026-09-09-store.md'
const SECOND_FACT_PAGE = 'decisions/2026-09-08-embeddings.md'

// The guideline tree, which the default table puts in L3.
const GUIDELINE_PAGE = 'guidelines/node.md'

// The three builders spell out every field of `DiffFile`, because the field the tests are about is
// `removedLines` and a builder that defaulted it would hide the very number under test.
const added = (path: string, removedLines = 0): DiffFile => ({
  path,
  kind: 'added',
  addedLines: 12,
  removedLines,
})

const modified = (path: string, removedLines: number): DiffFile => ({
  path,
  kind: 'modified',
  addedLines: 3,
  removedLines,
})

const removed = (path: string): DiffFile => ({
  path,
  kind: 'removed',
  addedLines: 0,
  removedLines: 9,
})

describe('classifyDraft: the free class of UC-KNOW-12', () => {
  it('leaves a draft that only adds to L5 free, which is the third scenario verbatim', () => {
    expect(classifyDraft(PROJECT_WIKI, [added(FACT_PAGE)])).toEqual({ kind: 'free' })
  })

  it('leaves a draft free that adds several L5 pages at once', () => {
    expect(classifyDraft(PROJECT_WIKI, [added(FACT_PAGE), added(SECOND_FACT_PAGE)])).toEqual({
      kind: 'free',
    })
  })

  it('leaves an edit to an L5 page free as long as it deletes nothing', () => {
    expect(classifyDraft(PROJECT_WIKI, [modified(FACT_PAGE, 0)])).toEqual({ kind: 'free' })
  })

  it('calls an empty file list free', () => {
    // An empty patch never becomes a draft at all: `draft.ts` refuses it, so this function does not
    // have to invent a class for a draft that changes nothing. It answers rather than throwing
    // because a class is what the signature promises, and there is no forced reason to be found in
    // nothing.
    expect(classifyDraft(PROJECT_WIKI, [])).toEqual({ kind: 'free' })
  })
})

describe('classifyDraft: every removal is forced', () => {
  it('forces a deleted page and names it', () => {
    expect(classifyDraft(PROJECT_WIKI, [removed(FACT_PAGE)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: FACT_PAGE, removes: 'page' }],
    })
  })

  it('separates a modification that deletes a line from one that deletes none', () => {
    // The free case of the third scenario is a draft that ONLY ADDS, so an edit deleting lines
    // removes information and owes the same ramifications report as a deleted page.
    expect(classifyDraft(PROJECT_WIKI, [modified(FACT_PAGE, 0)])).toEqual({ kind: 'free' })
    expect(classifyDraft(PROJECT_WIKI, [modified(FACT_PAGE, 1)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: FACT_PAGE, removes: 'text' }],
    })
  })

  // The two shapes a removal takes are DIFFERENT decisions for the person who confirms it, and
  // this is the assertion that they arrive as different reasons. A page that survives and lost one
  // line was reported as a deleted page, and the trimmed page is the commoner of the two by far
  // (`uc-know-12.spec.ts`: "most rules are deleted a line at a time out of a page that survives"),
  // so the wrong one of the two was the one a person read most often.
  //
  // The field is on the removal variant rather than a second `kind`, because `kind` is what the
  // two later packages switch on at this seam: a consumer that reads only `kind` and `path` keeps
  // working, and one that wants to say which of the two it is has the fact.
  it('says whether the page goes or only some of its text does', () => {
    expect(classifyDraft(PROJECT_WIKI, [removed(FACT_PAGE)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: FACT_PAGE, removes: 'page' }],
    })
    expect(classifyDraft(PROJECT_WIKI, [modified(FACT_PAGE, 3)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: FACT_PAGE, removes: 'text' }],
    })
  })

  // The malformed count of the case above answers `text` rather than `page`, and the reading is
  // the honest one: the diff says the page is still there, and only its own line count is
  // unreadable. Over-classifying to `page` would tell a person a page disappears when nothing in
  // the diff says so.
  it('reads an unreadable line count as lost text, since the page itself is still there', () => {
    expect(classifyDraft(PROJECT_WIKI, [modified(FACT_PAGE, Number.NaN)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: FACT_PAGE, removes: 'text' }],
    })
  })

  it('forces on a removed-line count that is not verifiably zero', () => {
    // The fail-closed direction, and the one that matters: a count this function cannot read as
    // zero is a count that may well describe deleted text, and a removal that lands unconfirmed is
    // exactly what UC-KNOW-12 exists to prevent. Zero itself is the only value that says nothing
    // was deleted here.
    const nonsense = [Number.NaN, -1, Number.POSITIVE_INFINITY]
    for (const removedLines of nonsense) {
      expect(classifyDraft(PROJECT_WIKI, [modified(FACT_PAGE, removedLines)])).toEqual({
        kind: 'forced',
        reasons: [{ kind: 'removal', path: FACT_PAGE, removes: 'text' }],
      })
    }
  })

  it('forces an added page whose own numbers claim it deleted something', () => {
    // A page that did not exist cannot delete a line, so a positive count here is malformed input.
    // It still forces: the draft is not the pure addition the free class is written for, and the
    // alternative is to believe the `kind` over the count and let a deletion through.
    // `text` rather than `page`, for the same reason as the malformed count above: the diff says
    // the file was added, so nothing claims the page disappears, and only the count is nonsense.
    expect(classifyDraft(PROJECT_WIKI, [added(FACT_PAGE, 4)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: FACT_PAGE, removes: 'text' }],
    })
  })
})

describe('classifyDraft: every change to a rule layer is forced', () => {
  // One page per rule layer, so no layer is forced merely by accident of a single example. L1 and
  // L2 are the same file name in two different wikis, which is what makes the wiki argument load
  // bearing.
  const ruleLayerPages: Array<[Layer, string, string]> = [
    ['L1', GENERAL_WIKI, 'memory.md'],
    ['L2', PROJECT_WIKI, 'memory.md'],
    ['L3', PROJECT_WIKI, GUIDELINE_PAGE],
  ]

  it('covers exactly the layers UC-KNOW-12 forces, with nothing left untested', () => {
    expect(ruleLayerPages.map(([layer]) => layer)).toEqual([...RULE_LAYERS])
  })

  it.each(ruleLayerPages)(
    'forces a new %s page, because a new rule page is a rule',
    (layer, wiki, path) => {
      expect(classifyDraft(wiki, [added(path)])).toEqual({
        kind: 'forced',
        reasons: [{ kind: 'rule-layer', path, layer }],
      })
    },
  )

  it.each(ruleLayerPages)(
    'forces an edit to an %s page that deletes nothing',
    (layer, wiki, path) => {
      expect(classifyDraft(wiki, [modified(path, 0)])).toEqual({
        kind: 'forced',
        reasons: [{ kind: 'rule-layer', path, layer }],
      })
    },
  )

  it.each(ruleLayerPages)(
    'forces a deleted %s page with both reasons, removal first',
    (layer, wiki, path) => {
      expect(classifyDraft(wiki, [removed(path)])).toEqual({
        kind: 'forced',
        reasons: [
          { kind: 'removal', path, removes: 'page' },
          { kind: 'rule-layer', path, layer },
        ],
      })
    },
  )

  it('reads a Windows-shaped path through layerOf rather than around it', () => {
    // `layer.ts:210-219` folds a backslash into a separator precisely so a path that arrived
    // Windows-shaped cannot fall out of L3. That only holds if this function hands the raw path
    // over instead of normalizing it itself, so the guarantee is asserted where it is relied on.
    expect(classifyDraft(PROJECT_WIKI, [added('guidelines\\node.md')])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: 'guidelines\\node.md', layer: 'L3' }],
    })
  })

  it('answers the layer of the wiki it was given, not of some other wiki', () => {
    // The same file name is L1 in the general wiki and L2 in a project wiki, and both are forced,
    // so the assertion is on the layer in the reason rather than on being forced at all.
    expect(classifyDraft(GENERAL_WIKI, [modified('memory.md', 0)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: 'memory.md', layer: 'L1' }],
    })
    expect(classifyDraft(PROJECT_WIKI, [modified('memory.md', 0)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: 'memory.md', layer: 'L2' }],
    })
  })
})

describe('classifyDraft: the whole diff is classified', () => {
  it('forces on a page nobody nominated, when only the second file of the draft forces', () => {
    // An agent free in a workspace can touch a page nobody asked about (plan 5.1 point 5), so the
    // draft is classified per path and not per nominated page.
    expect(classifyDraft(PROJECT_WIKI, [added(FACT_PAGE), added(GUIDELINE_PAGE)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: GUIDELINE_PAGE, layer: 'L3' }],
    })
  })

  it('forces TWO reasons when a draft adds to L5 and deletes one line in an L3 page', () => {
    // The case a test asserting only `forced` would pass on: a bug that forgot the second reason
    // would still refuse the write, and the person confirming it would then be shown a rule change
    // as if it were a plain removal, or a removal as if it were a plain rule change. Both reasons
    // name the L3 path, because that is the page whose ramifications a person is owed.
    expect(classifyDraft(PROJECT_WIKI, [added(FACT_PAGE), modified(GUIDELINE_PAGE, 1)])).toEqual({
      kind: 'forced',
      reasons: [
        { kind: 'removal', path: GUIDELINE_PAGE, removes: 'text' },
        { kind: 'rule-layer', path: GUIDELINE_PAGE, layer: 'L3' },
      ],
    })
  })

  it('keeps the reasons in file order across files', () => {
    expect(
      classifyDraft(PROJECT_WIKI, [
        removed(FACT_PAGE),
        added(GUIDELINE_PAGE),
        removed(SECOND_FACT_PAGE),
      ]),
    ).toEqual({
      kind: 'forced',
      reasons: [
        { kind: 'removal', path: FACT_PAGE, removes: 'page' },
        { kind: 'rule-layer', path: GUIDELINE_PAGE, layer: 'L3' },
        { kind: 'removal', path: SECOND_FACT_PAGE, removes: 'page' },
      ],
    })
  })

  it('does not repeat an identical reason', () => {
    // A path twice in one file list is malformed, and duplicating its reason would show a person
    // the same removal twice and make one removal look like two.
    expect(classifyDraft(PROJECT_WIKI, [removed(FACT_PAGE), removed(FACT_PAGE)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: FACT_PAGE, removes: 'page' }],
    })
    expect(
      classifyDraft(PROJECT_WIKI, [added(GUIDELINE_PAGE), modified(GUIDELINE_PAGE, 0)]),
    ).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: GUIDELINE_PAGE, layer: 'L3' }],
    })
  })

  it('keeps two different paths apart even when their reasons are the same kind', () => {
    expect(classifyDraft(PROJECT_WIKI, [removed(FACT_PAGE), removed(SECOND_FACT_PAGE)])).toEqual({
      kind: 'forced',
      reasons: [
        { kind: 'removal', path: FACT_PAGE, removes: 'page' },
        { kind: 'removal', path: SECOND_FACT_PAGE, removes: 'page' },
      ],
    })
  })

  // The dedup key holds every field of the reason, which is what the two entries here are about:
  // one path can lose the page in one file of a diff and lose text in another (a malformed diff,
  // or a rename spelled as a removal plus an edit), and the two are different things to confirm.
  // A key built from the path alone would keep whichever came first and hide the other.
  it('keeps a deleted page and a trimmed page of the same path apart', () => {
    expect(classifyDraft(PROJECT_WIKI, [removed(FACT_PAGE), modified(FACT_PAGE, 2)])).toEqual({
      kind: 'forced',
      reasons: [
        { kind: 'removal', path: FACT_PAGE, removes: 'page' },
        { kind: 'removal', path: FACT_PAGE, removes: 'text' },
      ],
    })
  })
})

describe('classifyDraft: the configured rule table decides', () => {
  it('forces a page the handed table puts in a rule layer', () => {
    const rules: LayerRule[] = [{ wiki: '*', pathPrefix: 'notes/', layer: 'L3' }]
    expect(classifyDraft(PROJECT_WIKI, [added('notes/style.md')], rules)).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: 'notes/style.md', layer: 'L3' }],
    })
  })

  it('uses the default table when the argument is omitted or undefined', () => {
    // Omitted and explicitly undefined have to answer the same, because a caller threading an
    // optional configuration through passes undefined rather than omitting the argument, and a
    // difference between the two would drop the whole table for that caller.
    const files = [added(GUIDELINE_PAGE)]
    const expected = {
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: GUIDELINE_PAGE, layer: 'L3' }],
    }
    expect(classifyDraft(PROJECT_WIKI, files)).toEqual(expected)
    expect(classifyDraft(PROJECT_WIKI, files, undefined)).toEqual(expected)
  })

  it('still forces every removal when the handed table matches nothing at all', () => {
    // A table that claims no page answers L5 everywhere, which is why `parseLayerRules` refuses to
    // produce an empty one (`layer.ts:124-133`). The removal half of UC-KNOW-12 does not depend on
    // the table, so a misconfigured table cannot take a deletion past the confirmation.
    expect(classifyDraft(PROJECT_WIKI, [removed(GUIDELINE_PAGE)], [])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: GUIDELINE_PAGE, removes: 'page' }],
    })
    expect(classifyDraft(PROJECT_WIKI, [added(GUIDELINE_PAGE)], [])).toEqual({ kind: 'free' })
  })
})

describe('classifyDraft is pure', () => {
  it('does not touch its arguments, even when they are frozen', () => {
    const files = Object.freeze([
      Object.freeze(removed(FACT_PAGE)),
      Object.freeze(added(GUIDELINE_PAGE)),
    ])
    const rules = Object.freeze([
      Object.freeze<LayerRule>({ wiki: '*', pathPrefix: 'guidelines/', layer: 'L3' }),
    ])
    expect(() => classifyDraft(PROJECT_WIKI, files, rules)).not.toThrow()
    expect(files).toEqual([removed(FACT_PAGE), added(GUIDELINE_PAGE)])
  })

  it('answers the same thing twice for the same input', () => {
    const files = [added(FACT_PAGE), modified(GUIDELINE_PAGE, 2)]
    expect(classifyDraft(PROJECT_WIKI, files)).toEqual(classifyDraft(PROJECT_WIKI, files))
  })

  it('returns a fresh reasons array each time, so a caller cannot edit the next answer', () => {
    const files = [removed(FACT_PAGE)]
    const first = classifyDraft(PROJECT_WIKI, files)
    const second = classifyDraft(PROJECT_WIKI, files)
    expect(first).not.toBe(second)
    if (first.kind === 'forced' && second.kind === 'forced') {
      expect(first.reasons).not.toBe(second.reasons)
    }
  })
})

describe('classifyDraft: malformed paths', () => {
  it('answers deterministically for an empty path instead of throwing', () => {
    // A patch whose path cannot be read never reaches here: `diff.ts` raises `MalformedPatchError`
    // rather than handing over a file nobody can classify. An empty path is therefore recorded here
    // for what it does, not defended against: it matches no rule and answers L5, which is the
    // under-classifying direction, and it is named rather than left to be discovered.
    expect(classifyDraft(PROJECT_WIKI, [added('')])).toEqual({ kind: 'free' })
    // The removal half does not depend on the path at all, so it still forces.
    expect(classifyDraft(PROJECT_WIKI, [removed('')])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: '', removes: 'page' }],
    })
  })

  it('forces on an empty wiki name, because a caller that lost it must not lose the layer', () => {
    // `layer.ts` answers L2 for the memory page of an unnamed wiki on purpose
    // (`layer.spec.ts:44-48`), and this asserts the class decision inherits that rather than
    // reading L5 out of a blank name.
    expect(classifyDraft('', [modified('memory.md', 0)])).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: 'memory.md', layer: 'L2' }],
    })
  })
})
