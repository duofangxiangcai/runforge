import { buildTree, documentBody, findAnchor, inferContentType, toContractDoc } from './kb-read'
import { boundChunkSize, chunkByHeading } from './chunking'
import type { KbChunk, KbDocument } from './kb-shape'
import { toHit } from './search-hit'

// One chunk of the fixture document. Written as a helper because the anchor/ordinal pair is the whole
// subject of the section tests below, and a full literal would bury it in embeddings and token lists.
function chunk(ordinal: number, anchor: string, content: string): KbChunk {
  return {
    id: `confluence:billing/sepa#${ordinal}`,
    documentId: 'confluence:billing/sepa',
    anchor,
    ordinal,
    content,
    tokens: [],
    embedding: [0.1, 0.2],
  }
}

// A small fixture document in the index shape (two chunks, stable anchors).
function doc(overrides: Partial<KbDocument> = {}): KbDocument {
  return {
    id: 'confluence:billing/sepa',
    source: 'confluence',
    url: 'https://confluence.team/billing/sepa',
    title: { de: 'SEPA-Mandat', en: 'SEPA mandate', zh: 'SEPA 授权' },
    sourceLang: 'en',
    contentHash: 'abc123',
    sourceLastModified: '2026-06-06T08:00:00Z',
    ingestedAt: '2026-06-07T00:00:00Z',
    tombstoned: false,
    chunks: [
      {
        id: 'confluence:billing/sepa#0',
        documentId: 'confluence:billing/sepa',
        anchor: '(intro)',
        ordinal: 0,
        content: 'Mandates are exported nightly.',
        tokens: ['mandates', 'exported', 'nightly'],
        embedding: [0.1, 0.2],
      },
      {
        id: 'confluence:billing/sepa#1',
        documentId: 'confluence:billing/sepa',
        anchor: 'Nightly run',
        ordinal: 1,
        content: '## Nightly run\nThe job writes one file per mandate.',
        tokens: ['nightly', 'run', 'job'],
        embedding: [0.3, 0.4],
      },
    ],
    ...overrides,
  }
}

describe('kb-read pure helpers (DESIGN-0003 read contract)', () => {
  it('builds a source → document tree, sources sorted, documents sorted by id', () => {
    const tree = buildTree([
      doc({ id: 'wiki:b', source: 'wiki' }),
      doc({ id: 'gitlab:a', source: 'gitlab' }),
      doc({ id: 'gitlab:b', source: 'gitlab' }),
    ])
    expect(tree.map((n) => n.source)).toEqual(['gitlab', 'wiki'])
    expect(tree[0].type).toBe('source')
    expect(tree[0].children?.map((c) => c.documentId)).toEqual(['gitlab:a', 'gitlab:b'])
    expect(tree[0].children?.[0].type).toBe('document')
  })

  it('nests documents under their path folders, folders before documents, both sorted', () => {
    const [gitlab] = buildTree([
      doc({
        id: 'gitlab:specification/coding-style/vue',
        source: 'gitlab',
        path: ['specification', 'coding-style'],
      }),
      doc({
        id: 'gitlab:specification/coding-style/node',
        source: 'gitlab',
        path: ['specification', 'coding-style'],
      }),
      doc({
        id: 'gitlab:specification/git-convention',
        source: 'gitlab',
        path: ['specification'],
        title: { de: 'Git-Konvention', en: 'Git convention', zh: 'Git 约定' },
      }),
      doc({ id: 'gitlab:README', source: 'gitlab', path: [] }),
    ])
    // Top of the source: the 'specification' folder first, then the root-level README document.
    expect(gitlab.children?.map((n) => [n.type, n.key])).toEqual([
      ['folder', 'folder:gitlab:specification'],
      ['document', 'gitlab:README'],
    ])
    const spec = gitlab.children?.find((n) => n.type === 'folder')
    // Inside 'specification': the nested 'coding-style' folder first, then git-convention.
    expect(spec?.children?.map((n) => [n.type, n.title.en])).toEqual([
      ['folder', 'coding-style'],
      ['document', 'Git convention'],
    ])
    const codingStyle = spec?.children?.find((n) => n.type === 'folder')
    // Leaves sorted by id: node before vue.
    expect(codingStyle?.children?.map((n) => n.documentId)).toEqual([
      'gitlab:specification/coding-style/node',
      'gitlab:specification/coding-style/vue',
    ])
  })

  it('reconstructs the document body from chunks in ordinal order', () => {
    const body = documentBody(doc())
    expect(body).toContain('Mandates are exported nightly.')
    expect(body.indexOf('exported')).toBeLessThan(body.indexOf('Nightly run'))
  })

  it('reconstructs in ordinal order even when chunks are stored shuffled', () => {
    const d = doc()
    const body = documentBody({ ...d, chunks: [d.chunks[1], d.chunks[0]] })
    expect(body.indexOf('Mandates')).toBeLessThan(body.indexOf('writes one file'))
  })

  it('picks the mermaid renderer only when a mermaid fence is present', () => {
    expect(inferContentType('# Title\nplain text')).toBe('markdown')
    expect(inferContentType('```mermaid\nflowchart TB\n```')).toBe('mermaid')
  })

  it('resolves a citation anchor to its chunk and returns undefined for an unknown anchor', () => {
    expect(findAnchor(doc(), 'Nightly run')?.ordinal).toBe(1)
    expect(findAnchor(doc(), 'No such heading')).toBeUndefined()
  })

  // A search hit's citation carries the SLUG of the heading path (`toHit`), so the anchor a reader
  // clicks through with or a lane passes to an anchored `kb.read` is the slug, not the path.
  it('resolves the slug of a heading path, as a citation carries it, to the same section', () => {
    const nested = doc({
      chunks: [
        chunk(0, 'Export#Nightly run', '### Nightly run\nThe job writes one file per mandate.'),
        chunk(1, 'SampleApp (Plattform)#Systemüberblick', '## Systemüberblick\nThe system.'),
      ],
    })
    expect(findAnchor(nested, 'export-nightly-run')?.ordinal).toBe(0)
    expect(findAnchor(nested, 'sampleapp-plattform-systemüberblick')?.content).toBe(
      '## Systemüberblick\nThe system.',
    )
    // The raw path still resolves, and wins over a heading whose slug happens to equal it.
    expect(findAnchor(nested, 'Export#Nightly run')?.ordinal).toBe(0)
    const clash = doc({
      chunks: [chunk(0, 'Notes', '## Notes\nSlugs to notes.'), chunk(1, 'notes', 'notes\nRaw.')],
    })
    expect(findAnchor(clash, 'notes')?.ordinal).toBe(1)
  })

  // A section over the embedder's 480-character budget is stored as several chunks that all carry the
  // section's anchor, and the first of them is frequently the heading alone: the split runs on
  // paragraph breaks, and a heading followed by a blank line is a paragraph of its own. Measured
  // 2026-09-16 on the running index, the citation route for 'SampleApp (Plattform)#Systemueberblick'
  // answered with the word 'Systemueberblick' and nothing else, which is what both the reader's
  // click-through and the answer layer's rehydration were shown.
  it('resolves a split section to every one of its pieces, in ordinal order', () => {
    const split = doc({
      chunks: [
        chunk(2, 'Overview', '- the core is a library, not a service'),
        // Each piece cut at a paragraph break carries the break (`boundChunkSize`).
        chunk(0, 'Overview', 'Overview\n\n'),
        chunk(1, 'Overview', '```\nBrowser -> frontend -> pca -> PSA\n```\n\n'),
      ],
    })
    const resolved = findAnchor(split, 'Overview')
    expect(resolved?.content).toBe(
      'Overview\n\n```\nBrowser -> frontend -> pca -> PSA\n```\n\n- the core is a library, not a service',
    )
    // The position stays the section's first piece: that is where this anchor sits in the document.
    expect(resolved?.ordinal).toBe(0)
  })

  // Two sibling headings with the same text under the same parent produce the same heading path, so
  // an anchor can name two sections, and joining by anchor alone would hand a citation the text of a
  // section the reader never pointed at.
  it('joins only the contiguous run, so two sections sharing an anchor stay apart', () => {
    const twice = doc({
      chunks: [
        chunk(0, 'Notes', 'Notes\nThe first section.'),
        chunk(1, 'Rollout', 'Rollout\nSomething else entirely.'),
        chunk(2, 'Notes', 'Notes\nThe second section.'),
      ],
    })
    expect(findAnchor(twice, 'Notes')?.content).toBe('Notes\nThe first section.')
  })

  // The two sections are adjacent when the first one has no subsections, so the ordinal alone does
  // not tell them apart: the second one opens with its own heading line.
  it('keeps two adjacent sections sharing an anchor apart', () => {
    const adjacent = doc({
      chunks: [
        chunk(0, 'Notes', '## Notes\nThe first section.'),
        chunk(1, 'Notes', '## Notes\nThe second section.'),
      ],
    })
    expect(findAnchor(adjacent, 'Notes')?.content).toBe('## Notes\nThe first section.')
    expect(documentBody(adjacent)).toBe(
      '## Notes\nThe first section.\n\n## Notes\nThe second section.',
    )
  })

  // Chunks stored before chunk format 2 (`kb-ingestor.ts`'s CHUNK_FORMAT) open a section with the
  // bare heading text and drop the paragraph break a piece was cut at. Until the first refresh
  // rewrites them, their pieces still have to come back apart, as they did before.
  it('keeps the paragraphs of an old-format split section apart', () => {
    const old = doc({
      chunks: [
        chunk(0, 'Overview', 'Overview\n\nThe first paragraph.'),
        chunk(1, 'Overview', 'The second paragraph.'),
        chunk(2, 'Rollout', 'Rollout\nSomething else.'),
      ],
    })
    expect(documentBody(old)).toBe(
      'Overview\n\nThe first paragraph.\n\nThe second paragraph.\n\nRollout\nSomething else.',
    )
    expect(findAnchor(old, 'Overview')?.content).toBe(
      'Overview\n\nThe first paragraph.\n\nThe second paragraph.',
    )
  })

  // The format is the document's, not the anchor's: the pieces of the intro carry no heading to
  // read it off, so a later section stored the old way is what marks the whole document old.
  it('joins the pieces of an old-format intro with the paragraph break', () => {
    const old = doc({
      chunks: [
        chunk(0, '(intro)', 'Para one.'),
        chunk(1, '(intro)', 'Para two.'),
        chunk(2, 'Rollout', 'Rollout\nSomething else.'),
      ],
    })
    expect(findAnchor(old, '(intro)')?.content).toBe('Para one.\n\nPara two.')
  })

  it('projects an index document into the read contract with source-language provenance only', () => {
    const contract = toContractDoc(doc(), '2026-06-07T00:00:00Z')
    expect(contract.sourceLang).toBe('en')
    expect(contract.title.zh).toBe('SEPA 授权')
    expect(contract.body.en).toContain('Mandates are exported nightly.')
    // Non-source languages are absent, never silently labelled authoritative.
    expect(contract.body.de).toBeUndefined()
    expect(contract.translations.en).toBe('authoritative')
    expect(contract.translations.de).toBeUndefined()
    expect(contract.asOf).toBe('2026-06-07T00:00:00Z')
  })

  // The record cannot be recovered from `body`: `buildDocument` strips the front-matter block
  // before it chunks, and this projection rebuilds the body out of those chunks. So a consumer that
  // needs what the page declares about itself reads this field, and it is the only way out.
  it('carries the facts the ingest parsed into the read contract', () => {
    const facts = {
      copyState: 'mirrored' as const,
      codePaths: [{ repo: 'backend', glob: 'src/**' }],
    }
    const contract = toContractDoc(doc({ facts }), '2026-06-07T00:00:00Z')
    expect(contract.facts).toEqual(facts)
    expect(contract.body.en).not.toContain('code-paths')
  })

  // Absent stays absent, and the KEY stays absent with it: this contract is serialized onto the read
  // route, so a document declaring nothing projects the object it projected before the field existed.
  it('projects no facts key for a document that declares nothing', () => {
    const contract = toContractDoc(doc(), '2026-06-07T00:00:00Z')
    expect('facts' in contract).toBe(false)
  })
})

function pluginKbDoc(id: string, source: string): KbDocument {
  return {
    id,
    source,
    url: `file://${id}`,
    title: { de: id, en: id, zh: id },
    sourceLang: 'de',
    contentHash: 'h',
    sourceLastModified: '2026-07-15T00:00:00Z',
    ingestedAt: '2026-07-15T00:00:00Z',
    tombstoned: false,
    chunks: [],
    path: [],
  }
}

describe('buildTree source labels', () => {
  it('labels a builtin source and falls back to the id for a registered plugin-KB source', () => {
    const tree = buildTree([pluginKbDoc('gitlab:a', 'gitlab'), pluginKbDoc('pk:x', 'pk')])
    const bySource = new Map(tree.map((n) => [n.source, n.title]))
    expect(bySource.get('gitlab')).toEqual({
      de: 'GitLab Wiki',
      en: 'GitLab wiki',
      zh: 'GitLab 知识库',
    })
    expect(bySource.get('pk')).toEqual({ de: 'pk', en: 'pk', zh: 'pk' })
  })
})

// L-0157: repeated headings. The chunks are produced by the real chunker, so this is the ingest's
// output and the reader's resolution together; every section is reached by the citation its own
// search hit carries, and an old citation (the un-suffixed slug) still names the first occurrence.
describe('duplicate headings', () => {
  const markdown = [
    '# Run',
    'first body',
    '# Run',
    'second body',
    '# A B',
    '## C',
    'path one',
    '# A',
    '## B C',
    'path two',
  ].join('\n')
  const chunks = boundChunkSize(chunkByHeading(markdown), 0).map((c) =>
    chunk(c.ordinal, c.anchor, c.content),
  )
  const stored = doc({ chunks })

  it('resolves each section by the citation of its own search hit', () => {
    const bodies = chunks.map((c) => {
      const hit = toHit(c, { ...stored, chunks: [] }, 1)
      return findAnchor(stored, hit.citation.split('#').pop()!)?.content
    })
    expect(bodies).toEqual(chunks.map((c) => c.content))
  })

  it('keeps the un-suffixed citation on the first occurrence', () => {
    expect(findAnchor(stored, 'run')?.content).toContain('first body')
    expect(findAnchor(stored, 'run-1')?.content).toContain('second body')
    expect(findAnchor(stored, 'a-b-c')?.content).toContain('path one')
    expect(findAnchor(stored, 'a-b-c-1')?.content).toContain('path two')
  })

  it('still resolves chunks stored before unique anchors to their first twin', () => {
    const legacy = doc({
      chunks: [chunk(0, 'Run', '# Run\nfirst body'), chunk(1, 'Run', '# Run\nsecond body')],
    })
    expect(findAnchor(legacy, 'run')?.content).toBe('# Run\nfirst body')
  })
})
