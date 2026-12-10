import type { CorpusPage } from '../write-shapes'
import { checkDocumentShape, MAX_PAGE_CHARACTERS } from './document-shape'

const page = (path: string, content: string): CorpusPage => ({
  wiki: 'w',
  path,
  layer: 'L5',
  content,
})

describe('checkDocumentShape', () => {
  it('passes a well-shaped page', () => {
    expect(checkDocumentShape([page('one-topic.md', 'Text.')], [])).toEqual([])
  })

  it('flags a page past the character limit and names both numbers', () => {
    const [finding] = checkDocumentShape([page('long.md', 'x'.repeat(MAX_PAGE_CHARACTERS + 1))], [])
    expect(finding).toMatchObject({ check: 'document-shape', page: 'long.md' })
    expect(finding.detail).toContain(String(MAX_PAGE_CHARACTERS + 1))
    expect(finding.detail).toContain(String(MAX_PAGE_CHARACTERS))
  })

  it('flags a filename that is not kebab-case', () => {
    const [finding] = checkDocumentShape([page('One_Topic.md', 'Text.')], [])
    expect(finding).toMatchObject({ check: 'document-shape', page: 'One_Topic.md' })
    expect(finding.detail).toContain('kebab-case')
  })

  it('flags a relative link whose target is in neither the draft nor the corpus', () => {
    const [finding] = checkDocumentShape([page('a.md', 'See [it](./gone.md).')], [])
    expect(finding.detail).toContain('gone.md')
  })

  it('allows a relative link to another page of the same draft', () => {
    const drafted = [page('a.md', 'See [it](./b.md).'), page('b.md', 'Text.')]
    expect(checkDocumentShape(drafted, [])).toEqual([])
  })

  it('allows a relative link to a page already in the corpus', () => {
    expect(checkDocumentShape([page('a.md', 'See [it](./b.md).')], [page('b.md', 'T.')])).toEqual(
      [],
    )
  })

  it('flags an absolute path, because the convention is a relative path', () => {
    const [finding] = checkDocumentShape([page('a.md', 'See [it](/b.md).')], [page('b.md', 'T.')])
    expect(finding.detail).toContain('relative')
  })

  it('flags a relative link that climbs above the wiki root', () => {
    const drafted = [page('sub/a.md', 'See [it](../../gone.md).')]
    const [finding] = checkDocumentShape(drafted, [page('gone.md', 'Text.')])
    expect(finding.detail).toContain('../../gone.md')
    expect(finding.detail).toMatch(/above the wiki root|outside the wiki/)
  })

  it('still resolves a legitimate parent-directory link', () => {
    const drafted = [page('sub/a.md', 'See [it](../b.md).'), page('b.md', 'Text.')]
    expect(checkDocumentShape(drafted, [])).toEqual([])
  })

  // An external URL and a bare anchor name nothing in this wiki.
  // I3: this check reads links off the raw page, unlike every sibling check, which reads `proseOf`.
  // An example link sitting inside a fenced block or an inline span is not a real link, and must not
  // be resolved as one.
  it.each([
    [
      'ignores an external URL and a bare anchor, which name nothing in this wiki',
      'See [x](https://example.invalid/p) and [y](#section).',
    ],
    [
      'does not flag a link inside a fenced code block as broken',
      'Text.\n```md\nSee [it](./gone.md) for the syntax.\n```\nMore text.',
    ],
    [
      'does not flag a link inside an inline code span as broken',
      'Write it as `[it](./gone.md)` in the source.',
    ],
  ])('%s', (_title, content) => {
    expect(checkDocumentShape([page('a.md', content)], [])).toEqual([])
  })

  it('still flags a genuine broken link that sits outside any code', () => {
    const content =
      'Text.\n```md\nSee [it](./gone.md) for the syntax.\n```\nSee [real](./also-gone.md).'
    const [finding] = checkDocumentShape([page('a.md', content)], [])
    expect(finding.detail).toContain('also-gone.md')
  })

  // `![alt](x.svg)` CONTAINS `[alt](x.svg)`, so the link scan used to resolve an image's asset path
  // against the page set, fail to find it (an asset is not a page) and block the draft — which is
  // exactly the check-nobody-trusts outcome this file's own doc comment warns about.
  it('does not read an embedded image as a broken page link', () => {
    expect(checkDocumentShape([page('a.md', 'See ![diagram](./flow.svg) here.')], [])).toEqual([])
  })

  it('does not read an embedded image with an absolute path as an absolute page link', () => {
    expect(checkDocumentShape([page('a.md', 'See ![demo](/kb/x.svg) here.')], [])).toEqual([])
  })

  it('does not read an image whose path climbs above the root as a climbing page link', () => {
    expect(checkDocumentShape([page('a.md', '![d](../../x.svg)')], [])).toEqual([])
  })

  it('still flags a real link that follows an image on the same line', () => {
    const findings = checkDocumentShape([page('a.md', '![d](./f.svg) and [it](./gone.md)')], [])
    expect(findings).toHaveLength(1)
    expect(findings[0].detail).toContain('./gone.md')
  })

  // A run of `[` without a `]` made the link scan retry from every bracket to the end of the page.
  it('scans a long run of opening brackets in linear time', () => {
    const started = Date.now()
    const findings = checkDocumentShape([page('a.md', '['.repeat(50_000) + 'x')], [])
    // The length finding only: no link was read out of the brackets.
    expect(findings).toHaveLength(1)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
