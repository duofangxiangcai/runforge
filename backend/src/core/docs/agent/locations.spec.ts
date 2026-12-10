import { comparableWikis, wikiDocumentId } from '../../kb/write/write-corpus'
import { locationsOf } from './locations'
import type { SearchHit } from '../../kb/kb-shape'
import type { CorpusPage, Layer } from '../../kb/write/write-shapes'

const PROJECT = 'workbench-demo/sampleapp'
const GENERAL = 'workbench-demo/general-wiki'

const corpusPage = (
  wiki: string,
  path: string,
  content: string,
  layer: Layer = 'L5',
): CorpusPage => ({
  wiki,
  path,
  layer,
  content,
})

const hit = (documentId: string, title: string): SearchHit => ({
  title,
  source: 'confluence',
  score: 0.9,
  citation: `confluence://${title}#top`,
  snippet: 'the export runs at 02:00',
  via: {
    source: 'confluence',
    documentId,
    anchor: 'top',
    url: 'https://confluence.invalid/doc',
  },
})

describe('locationsOf', () => {
  it('takes a location from every hit, in the order the search ranked them', () => {
    const hits = [
      hit('confluence:billing/sepa', 'SEPA export'),
      hit('gitlab:sampleapp/README.md', 'README'),
    ]
    expect(locationsOf(hits, [], 'SEPA export').map((l) => l.documentId)).toEqual([
      'confluence:billing/sepa',
      'gitlab:sampleapp/README.md',
    ])
  })

  it('reads one document once, however many chunks of it the search returned', () => {
    const hits = [
      hit('confluence:billing/sepa', 'SEPA export'),
      hit('confluence:billing/sepa', 'SEPA export'),
    ]
    expect(locationsOf(hits, [], 'SEPA export')).toHaveLength(1)
  })

  it('adds a page of either comparable wiki that the search never surfaced', () => {
    const [own, general] = comparableWikis(PROJECT, GENERAL)
    const pages = [
      corpusPage(own, 'billing/sepa-export.md', 'The SEPA export runs at 02:00.'),
      corpusPage(general, 'guidelines/billing.md', 'The SEPA export window is a rule.', 'L3'),
    ]
    const locations = locationsOf([], pages, 'SEPA export')

    expect(locations.map((l) => l.documentId)).toEqual([
      wikiDocumentId(own, 'billing/sepa-export.md'),
      wikiDocumentId(general, 'guidelines/billing.md'),
    ])
    expect(locations.map((l) => l.foundBy)).toEqual(['corpus', 'corpus'])
    expect(locations[1].page).toEqual({ wiki: general, path: 'guidelines/billing.md', layer: 'L3' })
  })

  it('names the wiki page behind a hit the search did surface, and lists it once', () => {
    const page = corpusPage(PROJECT, 'billing/sepa-export.md', 'The SEPA export runs at 02:00.')
    const id = wikiDocumentId(PROJECT, 'billing/sepa-export.md')
    const locations = locationsOf([hit(id, 'SEPA export')], [page], 'SEPA export')

    expect(locations).toHaveLength(1)
    expect(locations[0]).toEqual({
      documentId: id,
      title: 'SEPA export',
      page: { wiki: PROJECT, path: 'billing/sepa-export.md', layer: 'L5' },
      foundBy: 'search',
    })
  })

  it('matches a literal mention and folds case, and passes over a page with none', () => {
    const pages = [
      corpusPage(PROJECT, 'a.md', 'The sepa EXPORT is nightly.'),
      corpusPage(PROJECT, 'b.md', 'The invoice run is weekly.'),
    ]
    expect(locationsOf([], pages, 'SEPA export').map((l) => l.title)).toEqual(['a.md'])
  })

  it('takes no corpus location for an empty topic, because an empty needle is in every page', () => {
    const pages = [corpusPage(PROJECT, 'a.md', 'Anything at all.')]
    expect(locationsOf([], pages, '   ')).toEqual([])
  })
})
