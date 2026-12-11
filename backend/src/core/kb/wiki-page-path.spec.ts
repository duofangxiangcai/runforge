import { layerOf } from './write/layer'
import { wikiDocumentId } from './write/write-corpus'
import {
  isMarkdownWikiFormat,
  wikiPagePath,
  wikiPageSlug,
  WIKI_MARKDOWN_FORMAT,
} from './wiki-page-path'

describe('wikiPagePath', () => {
  it('extends a slug with the extension of its format', () => {
    expect(wikiPagePath('memory', 'markdown')).toBe('memory.md')
    expect(wikiPagePath('guidelines/coding-style', 'markdown')).toBe('guidelines/coding-style.md')
  })

  it('keeps the nesting a slug already carries', () => {
    expect(wikiPagePath('a/b/c', 'markdown')).toBe('a/b/c.md')
  })

  it('maps every wiki format GitLab stores', () => {
    expect(wikiPagePath('page', 'rdoc')).toBe('page.rdoc')
    expect(wikiPagePath('page', 'asciidoc')).toBe('page.asciidoc')
    expect(wikiPagePath('page', 'org')).toBe('page.org')
  })

  // The event route reads the format off a payload it does not control, so an unreadable one has to
  // degrade to a page that can still be looked up rather than to no page at all.
  it('falls back to markdown for an absent or unknown format', () => {
    expect(wikiPagePath('memory')).toBe('memory.md')
    expect(wikiPagePath('memory', 'textile')).toBe('memory.md')
  })

  // The whole point of the file path over the slug: the accepted layer table matches `memory.md`,
  // and L1/L2/L3 are the layers UC-KNOW-12 forces a human confirmation for. A page keyed by its
  // slug classifies L5 and slips past that confirmation, which is why this assertion sits here and
  // not only in layer.spec.ts.
  it('produces a path the accepted layer table classifies', () => {
    expect(layerOf('general-wiki', wikiPagePath('memory', 'markdown'))).toBe('L1')
    expect(layerOf('workbench-demo/sampleapp', wikiPagePath('memory', 'markdown'))).toBe('L2')
    expect(layerOf('workbench-demo/sampleapp', wikiPagePath('guidelines/prose', 'markdown'))).toBe(
      'L3',
    )
  })

  // The id the reader writes has to be the id the corpus reader parses back. Both go through one
  // pair of functions; this is the assertion that they agree.
  it('builds a document id the write corpus can address', () => {
    expect(wikiDocumentId('workbench-demo/sampleapp', wikiPagePath('memory', 'markdown'))).toBe(
      'wiki:workbench-demo/sampleapp/memory.md',
    )
  })
})

describe('wikiPageSlug', () => {
  it('strips the markdown extension a drafted page always carries', () => {
    expect(wikiPageSlug('memory.md')).toBe('memory')
    expect(wikiPageSlug('guidelines/coding-style.md')).toBe('guidelines/coding-style')
  })
})

describe('isMarkdownWikiFormat', () => {
  it('accepts markdown and an absent format', () => {
    expect(isMarkdownWikiFormat(WIKI_MARKDOWN_FORMAT)).toBe(true)
    expect(isMarkdownWikiFormat(undefined)).toBe(true)
  })

  it('rejects a format this index cannot chunk', () => {
    expect(isMarkdownWikiFormat('rdoc')).toBe(false)
    expect(isMarkdownWikiFormat('asciidoc')).toBe(false)
  })
})
