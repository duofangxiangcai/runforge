import { parseIndex, parseMarkdownIndex, parseTocJson } from './toc-index'

describe('parseTocJson (paradise-knowledge tooling/toc.json)', () => {
  it('keeps path, description and the repositories mapping', () => {
    const raw = JSON.stringify([
      {
        path: 'projects/sampleapp/sampleapp-vulnerabilities.md',
        description: 'Known vulnerabilities',
        repositories: ['ppa/admintool', 'pca/sampleapp'],
      },
      { path: 'general/style.md', description: 'House style' },
    ])
    const out = parseTocJson(raw)
    expect(out[0].repositories).toEqual(['ppa/admintool', 'pca/sampleapp'])
    expect(out[0].description).toBe('Known vulnerabilities')
    expect(out[1].repositories).toEqual([]) // 50 of 100 entries carry no repositories; absent means empty
  })

  it('throws on a non-array — a half-read index must not look like a thin one', () => {
    expect(() => parseTocJson('{}')).toThrow(/array/)
  })

  it('skips entries with no path rather than emitting an unreadable pointer', () => {
    expect(parseTocJson(JSON.stringify([{ description: 'orphan' }]))).toEqual([])
  })
})

describe('parseMarkdownIndex (ai-first-development index.md)', () => {
  it('reads "- [label](path) — description" rows', () => {
    const raw = [
      '# Index',
      '',
      '- [Coding style](coding-style/index.md) — start here, then the language file',
      '- [Git convention](git-convention.md) — Conventional Commits + AI-Contribution trailer',
      '',
      'Some prose that is not a row.',
    ].join('\n')
    const out = parseMarkdownIndex(raw)
    expect(out.map((e) => e.path)).toEqual(['coding-style/index.md', 'git-convention.md'])
    expect(out[1].description).toContain('Conventional Commits')
    expect(out[0].repositories).toEqual([]) // a hand-written index has no repo mapping
  })

  it('ignores external links — the index routes to files in this repo', () => {
    expect(parseMarkdownIndex('- [x](https://example.test/a.md) — no')).toEqual([])
  })

  it('tolerates a plain hyphen instead of an em dash', () => {
    expect(parseMarkdownIndex('- [x](a.md) - desc')[0].description).toBe('desc')
  })

  it('falls back to the label when a row carries no description', () => {
    expect(parseMarkdownIndex('- [Git convention](git-convention.md)')).toEqual([
      { path: 'git-convention.md', description: 'Git convention', repositories: [] },
    ])
  })

  it('keeps a title attribute out of the path — a pointer that cannot be read is worse than none', () => {
    expect(parseMarkdownIndex('- [x](a.md "the title") — desc')[0].path).toBe('a.md')
  })
})

// This group pins down the **known row-dropping behavior**, not the desired behavior.
//
// The reason it exists: Tasks 9/10 want the read point to judge "the index file is non-empty, yet it
// parses to 0 entries" as degraded, and that requirement only holds up once the fact that "there really
// are row forms that get silently dropped" has been pinned down. If the regex is ever relaxed enough to
// recognize these forms, these tests will go red — what has to change then are the assertions here, and
// at the same time you go back and confirm whether the degraded verdict is still needed.
//
// Note that this form is not hypothetical: this repository's own docs/design/index.md is full of rows
// written as `- [DESIGN-0014 (overview)](mcp-gateway.md) · siblings: [governance](…)`.
describe('parseMarkdownIndex — row shapes that are silently dropped (documented, not desired)', () => {
  it('drops a row whose separator is not a dash', () => {
    expect(parseMarkdownIndex('- [DESIGN-0014](mcp-gateway.md) · siblings: gov')).toEqual([])
  })

  it('drops a row carrying more than one link, losing the first link too', () => {
    const row = '- [DESIGN-0014](mcp-gateway.md) · [governance](mcp-gateway-governance.md)'
    expect(parseMarkdownIndex(row)).toEqual([])
  })

  it('drops a row whose link is wrapped in emphasis', () => {
    expect(parseMarkdownIndex('- **[Bold](b.md)** — bold row')).toEqual([])
  })

  it('so a whole index in that dialect parses to zero entries while the file is plainly non-empty', () => {
    const raw = [
      '# Index',
      '',
      '- [DESIGN-0014 (overview)](mcp-gateway.md) · siblings: [governance](gov.md)',
      '- [REQ-0014](../requirements/REQ-0014.md) · consumer: REQ-0006',
    ].join('\n')
    // This is exactly the moment Tasks 9/10 have to report degraded: 0 entries ≠ "not written down in the spec".
    expect(parseMarkdownIndex(raw)).toEqual([])
    expect(raw.trim()).not.toBe('')
  })
})

describe('parseTocJson over non-object elements', () => {
  // `JSON.parse` legitimately produces `null`, a number or a nested array inside an array, and the
  // cast to `{ path?: unknown }` used to trust every element: `e.path` on `null` threw a TypeError,
  // which `DocsService.snapshot` turns into `unparsable` for the WHOLE index. One junk element must
  // be skipped like a path-less entry, not cost the other ninety-nine their routes.
  it.each([
    ['a null element', '[null]'],
    ['a number element', '[42]'],
    ['a string element', '["not-an-entry"]'],
    ['a nested array element', '[[]]'],
    ['a boolean element', '[false]'],
  ])('skips %s instead of throwing', (_name, raw) => {
    expect(parseTocJson(raw)).toEqual([])
  })

  it('keeps the well-formed entries that sit beside a null one', () => {
    const raw = JSON.stringify([null, { path: 'a.md', description: 'A', repositories: ['r'] }])
    expect(parseTocJson(raw)).toEqual([{ path: 'a.md', description: 'A', repositories: ['r'] }])
  })
})

describe('parseIndex', () => {
  it('dispatches on kind', () => {
    expect(parseIndex('toc-json', '[]')).toEqual([])
    expect(parseIndex('markdown-index', '')).toEqual([])
  })
})

describe('parseMarkdownIndex on a long line', () => {
  it('reads a row of 100,000 characters in linear time', () => {
    const started = Date.now()
    expect(parseMarkdownIndex(`- [a](${'x'.repeat(50_000)}${' '.repeat(50_000)}`)).toEqual([])
    expect(Date.now() - started).toBeLessThan(500)
  })
})
