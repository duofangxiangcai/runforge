import {
  boundChunkSize,
  chunkByHeading,
  contentHash,
  joinChunks,
  MAX_CHUNK_INPUT_CHARS,
  normalizeMarkdown,
  slug,
} from './chunking'

describe('normalizeMarkdown', () => {
  it('normalizes line endings, trailing space and blank-line runs', () => {
    expect(normalizeMarkdown('a  \r\n\r\n\r\n\r\nb \n')).toBe('a\n\nb')
  })
})

describe('contentHash', () => {
  it('is stable for equal content and differs for changed content', () => {
    expect(contentHash('hello world')).toBe(contentHash('hello world'))
    expect(contentHash('hello world')).not.toBe(contentHash('hello worle'))
  })

  it('ignores cosmetic whitespace once normalized (skip-unchanged)', () => {
    expect(contentHash(normalizeMarkdown('a\n\n\n\nb'))).toBe(
      contentHash(normalizeMarkdown('a\n\nb')),
    )
  })
})

describe('chunkByHeading', () => {
  const md = [
    '# Export',
    '',
    'Intro body.',
    '',
    '## Nightly run',
    '',
    'Runs at midnight.',
    '',
    '## Troubleshooting',
    '',
    'Retry with backoff.',
  ].join('\n')

  it('splits at headings with a stable heading-path anchor and ordinals', () => {
    const chunks = chunkByHeading(md)
    expect(chunks.map((c) => c.anchor)).toEqual([
      'Export',
      'Export#Nightly run',
      'Export#Troubleshooting',
    ])
    expect(chunks.map((c) => c.ordinal)).toEqual([0, 1, 2])
    expect(chunks[1].content).toContain('Runs at midnight.')
  })

  it('captures content before the first heading as an (intro) chunk', () => {
    const chunks = chunkByHeading('lead paragraph\n\n# Title\n\nbody')
    expect(chunks[0].anchor).toBe('(intro)')
    expect(chunks[0].content).toBe('lead paragraph')
  })

  it('pops the heading path when a sibling heading appears', () => {
    const nested = ['# A', '## A1', 'x', '# B', 'y'].join('\n')
    expect(chunkByHeading(nested).map((c) => c.anchor)).toEqual(['A', 'A#A1', 'B'])
  })

  it('returns no chunks for blank input', () => {
    expect(chunkByHeading('   \n\n')).toEqual([])
  })

  // L-0157: a citation carries the slug of the anchor, so the slugs of one document must differ.
  describe('unique anchors', () => {
    it('suffixes identical sibling headings in document order and leaves the first alone', () => {
      const md = ['# Run', 'a', '# Run', 'b', '# Run', 'c'].join('\n')
      expect(chunkByHeading(md).map((c) => c.anchor)).toEqual(['Run', 'Run-1', 'Run-2'])
    })

    it('separates two different paths that slug to the same text', () => {
      const md = ['# A B', '## C', 'x', '# A', '## B C', 'y'].join('\n')
      const anchors = chunkByHeading(md).map((c) => c.anchor)
      expect(anchors).toEqual(['A B', 'A B#C', 'A', 'A#B C-1'])
      expect(new Set(anchors.map(slug)).size).toBe(anchors.length)
    })

    it('does not take the slug of a real heading that already reads like a suffix', () => {
      const md = ['# Foo', 'a', '# Foo', 'b', '# Foo-1', 'c'].join('\n')
      const anchors = chunkByHeading(md).map((c) => c.anchor)
      expect(anchors).toEqual(['Foo', 'Foo-2', 'Foo-1'])
    })

    it('is deterministic and survives bounding (pieces of one section keep one anchor)', () => {
      const long = 'word. '.repeat(200)
      const md = ['# Run', long, '# Run', long].join('\n')
      const bounded = boundChunkSize(chunkByHeading(md), 0)
      expect(new Set(bounded.map((c) => c.anchor))).toEqual(new Set(['Run', 'Run-1']))
      expect(boundChunkSize(chunkByHeading(md), 0)).toEqual(bounded)
    })

    it('keeps already-unique documents exactly as before', () => {
      const md = ['# A', '## B', 'x', '# C', '## B', 'y'].join('\n')
      expect(chunkByHeading(md).map((c) => c.anchor)).toEqual(['A', 'A#B', 'C', 'C#B'])
    })
  })
})

describe('boundChunkSize', () => {
  it('leaves chunks under budget untouched (same anchor/ordinal/content)', () => {
    const chunks = [
      { anchor: 'A', ordinal: 0, content: 'short' },
      { anchor: 'B', ordinal: 1, content: 'also short' },
    ]
    expect(boundChunkSize(chunks, 0)).toEqual(chunks)
  })

  it('splits an oversized chunk on paragraph breaks, keeping the shared anchor', () => {
    const para = (n: number): string => `p${n} ${'x'.repeat(76)}`
    const content = [para(1), para(2), para(3)].join('\n\n')
    // reserveChars=350 -> budget floors at 200; each paragraph (~80 chars) fits alone but not two together
    const out = boundChunkSize([{ anchor: 'Sec', ordinal: 0, content }], 350)
    expect(out.length).toBeGreaterThan(1)
    expect(out.every((c) => c.anchor === 'Sec')).toBe(true)
    expect(out.map((c) => c.ordinal)).toEqual(out.map((_, i) => i))
    expect(out.every((c) => c.content.length <= 200)).toBe(true)
    // Each piece keeps the break it was cut at, so the pieces concatenate back into the section.
    expect(out.map((c) => c.content).join('')).toBe(content)
  })

  it('renumbers ordinals sequentially across multiple original chunks, some split some not', () => {
    const big = Array.from({ length: 30 }, (_, i) => `paragraph ${i} ${'y'.repeat(20)}`).join(
      '\n\n',
    )
    const chunks = [
      { anchor: 'A', ordinal: 0, content: 'small' },
      { anchor: 'B', ordinal: 1, content: big },
      { anchor: 'C', ordinal: 2, content: 'small too' },
    ]
    const out = boundChunkSize(chunks, 0)
    expect(out.length).toBeGreaterThan(3)
    expect(out.map((c) => c.ordinal)).toEqual(out.map((_, i) => i))
    expect(out[0].anchor).toBe('A')
    expect(out[out.length - 1].anchor).toBe('C')
    expect(out.filter((c) => c.anchor === 'B').length).toBeGreaterThan(1)
  })

  it('falls back to sentence splitting for one paragraph with no blank lines', () => {
    const sentence = (n: number): string => `Sentence number ${n} has some words in it.`
    const content = Array.from({ length: 20 }, (_, i) => sentence(i)).join(' ')
    const out = boundChunkSize([{ anchor: 'X', ordinal: 0, content }], 500)
    expect(out.length).toBeGreaterThan(1)
    for (const c of out) expect(c.content.length).toBeLessThanOrEqual(200)
    // Each token carries its own trailing whitespace, so pieces concatenate with '' — no join
    // delimiter is invented at a piece boundary.
    expect(out.map((c) => c.content).join('')).toBe(content)
  })

  it('splits dense CJK text with no whitespace after sentence terminators', () => {
    const sentence = (n: number): string => `第${n}句包含一些用于测试分句边界的中文内容`
    const content = Array.from({ length: 20 }, (_, i) => sentence(i)).join('。') + '。'
    const out = boundChunkSize([{ anchor: 'X', ordinal: 0, content }], 400)
    expect(out.length).toBeGreaterThan(1)
    for (const c of out) expect(c.content.length).toBeLessThanOrEqual(200)
    // No whitespace existed between CJK sentences in the source — reconstruction must not invent any.
    expect(out.map((c) => c.content).join('')).toBe(content)
  })

  it('hard-slices a single token with no sentence or paragraph boundary', () => {
    const content = 'x'.repeat(1000)
    const out = boundChunkSize([{ anchor: 'X', ordinal: 0, content }], 0)
    for (const c of out) expect(c.content.length).toBeLessThanOrEqual(MAX_CHUNK_INPUT_CHARS)
    expect(out.map((c) => c.content).join('')).toBe(content)
  })

  it('never splits a UTF-16 surrogate pair (e.g. an emoji) across two hard-sliced pieces', () => {
    // 2026-07-20 incident: a fixed-stride hard slice landed between an emoji's two UTF-16 code units,
    // producing a lone surrogate on each side. Node's UTF-8 encoding silently mangled both into U+FFFD,
    // and because the split point is deterministic, the same 4 documents' same chunk re-corrupted on
    // every repair re-run. Position the emoji so a naive slice at the budget boundary would bisect it.
    const emoji = '🔴'
    const content = 'x'.repeat(MAX_CHUNK_INPUT_CHARS - 1) + emoji + 'y'.repeat(50)
    const out = boundChunkSize([{ anchor: 'X', ordinal: 0, content }], 0)
    for (const c of out) {
      const lastCode = c.content.charCodeAt(c.content.length - 1)
      const firstCode = c.content.charCodeAt(0)
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false) // no trailing lone high surrogate
      expect(firstCode >= 0xdc00 && firstCode <= 0xdfff).toBe(false) // no leading lone low surrogate
    }
    expect(out.map((c) => c.content).join('')).toBe(content)
  })

  it('reserves the caller-supplied prefix length, with a floor so the budget never collapses', () => {
    const content = 'z'.repeat(400)
    // reserveChars way over MAX_CHUNK_INPUT_CHARS would drive budget negative without the floor
    const out = boundChunkSize([{ anchor: 'X', ordinal: 0, content }], 10_000)
    expect(out.length).toBeGreaterThan(1)
    for (const c of out) expect(c.content.length).toBeLessThanOrEqual(200)
  })

  it('does not treat a comment inside a fenced code block as a heading', () => {
    const md = [
      '# Setup',
      'Run it:',
      '```bash',
      '# install deps',
      'npm ci',
      '## TODO later',
      '```',
      '# Teardown',
      'stop it',
    ].join('\n')
    const chunks = chunkByHeading(md)
    expect(chunks.map((c) => c.anchor)).toEqual(['Setup', 'Teardown'])
    // The fenced lines stay verbatim: the `#` is part of the shell comment, not heading syntax.
    expect(chunks[0].content).toContain('# install deps')
    expect(chunks[0].content).toContain('## TODO later')
    expect(chunks[1].content).toBe('# Teardown\nstop it')
  })

  it('keeps tilde fences and indented fences out of heading detection too', () => {
    const md = ['# A', '~~~', '# not a heading', '~~~', '## B', 'body'].join('\n')
    expect(chunkByHeading(md).map((c) => c.anchor)).toEqual(['A', 'A#B'])
  })

  it('treats an unclosed fence as swallowing the rest of the document', () => {
    const md = ['# A', '```', '# still code', 'x'].join('\n')
    expect(chunkByHeading(md).map((c) => c.anchor)).toEqual(['A'])
  })
})

// L-0074: the write backstop and the reader rebuild a page from its chunks, and a rebuild that is not
// the page gave 6 of the 60 general-wiki pages at 1c806da1 prose findings their source does not
// have. Every way `boundChunkSize` can cut a section is in this page once.
describe('joinChunks', () => {
  const sentence = (n: number): string => `Sentence ${n} of the long paragraph says a little more.`
  const page = [
    'Intro before any heading.',
    '',
    '# Title',
    '',
    '## Long section',
    '',
    // Paragraph cuts.
    ...[1, 2, 3].flatMap((n) => [`Paragraph ${n} ${'x'.repeat(90)}.`, '']),
    // Sentence cuts after a space and after a hard-wrapped line end.
    [1, 2, 3, 4, 5].map(sentence).join(' '),
    [6, 7, 8, 9].map(sentence).join('\n'),
    '',
    // A table: one paragraph, cut inside a cell where no whitespace follows the full stop.
    '| Rule | Example |',
    '| --- | --- |',
    ...[1, 2, 3, 4, 5, 6, 7, 8].map(
      (n) => `| Rule ${n} reads like this. | "Example ${n} reads." |`,
    ),
    '',
    // CJK sentences with no space after the terminator, and one token with no boundary at all.
    '这是第一句话。'.repeat(40),
    '',
    'y'.repeat(450),
    '',
    // A fence whose second paragraph opens with a shell comment, which is not a heading.
    '```bash',
    `echo ${'z'.repeat(150)}`,
    '',
    '# install deps',
    `npm ci ${'w'.repeat(150)}`,
    '```',
    '',
    '### Level three',
    '',
    'Deeper body.',
    '',
    // Two sibling sections with the same text, adjacent because the first has no subsections.
    '## Notes',
    'The first notes.',
    '',
    '## Notes',
    'The second notes.',
  ].join('\n')

  // reserveChars=350 floors the budget at 200, so the long section is cut many times.
  const pieces = boundChunkSize(chunkByHeading(page), 350)

  it('cuts the long section in every way the page is built to exercise', () => {
    const longSection = pieces.filter((c) => c.anchor === 'Title#Long section')
    const cuts = longSection.slice(1).map((next, i) => [longSection[i].content, next.content])
    const cutWhere = (before: RegExp, after: RegExp): boolean =>
      cuts.some(([a, b]) => before.test(a) && after.test(b))
    expect(cutWhere(/\n\n$/, /^Paragraph/)).toBe(true)
    expect(cutWhere(/\. $/, /^Sentence/)).toBe(true)
    expect(cutWhere(/\.\n$/, /^Sentence/)).toBe(true)
    expect(cutWhere(/reads\.$/, /^"/)).toBe(true)
    expect(cutWhere(/。$/, /^这/)).toBe(true)
    expect(cutWhere(/y$/, /^y/)).toBe(true)
    expect(cutWhere(/\n\n$/, /^# install deps/)).toBe(true)
    for (const piece of pieces) expect(piece.content.length).toBeLessThanOrEqual(200)
  })

  it('rebuilds the page byte for byte, heading levels included', () => {
    expect(joinChunks(pieces)).toBe(normalizeMarkdown(page))
  })

  it('rebuilds it whatever order the chunks arrive in', () => {
    expect(joinChunks([...pieces].reverse())).toBe(normalizeMarkdown(page))
  })

  // A cut right before `# ` glued to the text in front of it (`C# is`, `reads.# is`) leaves a piece
  // that opens with what reads as a heading line after one that ends in no whitespace, and the join
  // took it for a section boundary and put a blank line into the page.
  it('never cuts a piece so that it opens with a heading-like line', () => {
    const glued = [
      '## Languages',
      '',
      // A hard slice: 197 characters, then the `C` at 197 and the `#` at 198, the budget of 198.
      `${'x'.repeat(196)} C# is ${'y'.repeat(100)}`,
      '',
      // A sentence cut: a full stop with no whitespace after it, then a `# `.
      `${'z'.repeat(150)}.# is ${'w'.repeat(100)}`,
    ].join('\n')
    const split = boundChunkSize(chunkByHeading(glued), 350)
    expect(split.length).toBeGreaterThan(2)
    for (const piece of split) expect(piece.content.length).toBeLessThanOrEqual(200)
    expect(joinChunks(split)).toBe(glued)
  })
})
