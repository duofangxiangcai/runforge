import { ucScenario } from '../../testing/uc-scenario'
import { checkTermVariants } from '../../kb/write/checks/term-variants'
import { renderRequest } from './review-prompt'
import type { CorpusPage, Draft } from '../../kb/write/write-shapes'

const page = (content: string): CorpusPage => ({ wiki: 'w', path: 'p.md', layer: 'L5', content })

ucScenario(
  {
    uc: 'UC-DOCGL-5',
    anchor: '3164ca50',
    scenario: 'The harness flags one token that appears under two surface forms',
  },
  () => {
    // The sentence pairs "front-end"/"frontend" as a unigram AND folds "The front-end"/"The
    // frontend" to the same key as a bigram, but the bigram finding is suppressed: it collides only
    // because the word "front-end"/"frontend" already collides on its own, and a pair finding that
    // is only a second name for a word finding adds nothing the word finding did not already say.
    // So this fixture reports exactly one finding, the unigram — `checks/term-variants.spec.ts`
    // reads the same fixture and asserts that count directly with `toHaveLength(1)`, not by taking
    // the first finding on faith.
    const hyphenation = checkTermVariants([page('The front-end calls it. The frontend answers.')])
    expect(hyphenation).toHaveLength(1)
    expect(hyphenation[0].check).toBe('term-variants')
    expect(hyphenation[0].detail).toContain('front-end')
    expect(hyphenation[0].detail).toContain('frontend')

    const british = checkTermVariants([page('The colour is fixed.')])
    expect(british[0].detail).toContain('color')
  },
)

ucScenario(
  {
    uc: 'UC-DOCGL-5',
    anchor: 'd38fca65',
    scenario: 'The harness does not flag a term it does not know',
  },
  () => {
    expect(checkTermVariants([page('The widgetizer runs once per batch.')])).toEqual([])
  },
)

ucScenario(
  {
    uc: 'UC-DOCGL-5',
    anchor: 'd7dbc895',
    scenario: 'The whole draft goes to the doc-review agent for the naming question',
  },
  () => {
    const draft: Draft = {
      chain: 'c',
      id: 'd',
      wiki: 'w',
      base: 'b',
      patch: '',
      files: [
        { path: 'a.md', kind: 'added', addedLines: 1, removedLines: 0 },
        { path: 'b.md', kind: 'added', addedLines: 1, removedLines: 0 },
      ],
      pages: [
        { path: 'a.md', content: 'The Nuxt server answers.' },
        { path: 'b.md', content: 'The Nuxt tier answers. The frontend answers.' },
      ],
      rounds: 0,
      reviewRounds: 0,
      class: { kind: 'free' },
      checks: [],
      capped: false,
      createdAt: '2026-09-11T00:00:00.000Z',
    }
    const rendered = renderRequest({ draft })
    // The WHOLE draft, both pages, in one call — not one sentence at a time. The naming question
    // spans files, which is exactly why the harness's own term check does not answer it.
    expect(rendered).toContain('The Nuxt server answers.')
    expect(rendered).toContain('The Nuxt tier answers.')
  },
)
