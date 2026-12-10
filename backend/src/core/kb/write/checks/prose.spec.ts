import { codeBlankedOf, proseOf, sentencesOf } from './prose'

describe('proseOf', () => {
  it('blanks a fenced code block and keeps the offsets', () => {
    const page = 'Text one.\n```ts\nconst a = 1;\n```\nText two.'
    const prose = proseOf(page)
    expect(prose).toHaveLength(page.length)
    expect(prose).toContain('Text one.')
    expect(prose).toContain('Text two.')
    expect(prose).not.toContain('const a = 1;')
  })

  it('blanks an inline code span', () => {
    // 'Use ' (4) + the 6-character span '`a; b`' blanked + ' here.' (6) = 16 characters in, 16 out.
    expect(proseOf('Use `a; b` here.')).toBe('Use ' + ' '.repeat(6) + ' here.')
  })

  it('blanks a link target but keeps the link text', () => {
    const prose = proseOf('See [the page](./other-page.md) now.')
    expect(prose).toContain('the page')
    expect(prose).not.toContain('other-page.md')
  })

  it('blanks a YAML front-matter block at the start of the page, and keeps the offsets', () => {
    const page = "---\ncode-paths:\n  - 'ai-workbench:backend/**'\n---\n# Retro\n\nBody text.\n"
    const prose = proseOf(page)
    expect(prose).toHaveLength(page.length)
    expect(prose).not.toContain('code-paths')
    expect(prose).not.toContain('ai-workbench')
    expect(prose).toContain('# Retro')
    expect(prose).toContain('Body text.')
  })

  // The opening fence has to be the first line, mirroring `../../front-matter.ts`'s own reading of
  // its input: a `---` that shows up later in the body is an ordinary thematic break, and a page
  // whose prose happens to start with three dashes must not have its whole body swallowed as if it
  // were a record.
  it('does not blank a thematic break that is not at the very start of the page', () => {
    const page = 'Intro line.\n\n---\n\nMore prose after the break.\n'
    const prose = proseOf(page)
    expect(prose).toBe(page)
  })

  // `../../front-matter.ts`'s own `locateBlock` skips a leading byte-order mark before it ever looks
  // for the fence; a page saved by an editor that writes one must not have its front matter read as
  // prose just because the fence sits one character later than the anchor expects.
  it('tolerates a leading byte-order mark before the front-matter fence', () => {
    const bom = '﻿'
    const page = `${bom}---\ncode-paths:\n  - 'ai-workbench:backend/**'\n---\n# Retro\n\nBody text.\n`
    const prose = proseOf(page)
    expect(prose).toHaveLength(page.length)
    expect(prose).not.toContain('code-paths')
    expect(prose).toContain('# Retro')
    expect(prose).toContain('Body text.')
  })

  it('blanks a bare URL but keeps the surrounding prose, and keeps the offsets', () => {
    const page = 'Mirrored from https://example.invalid/display/ENG/coding-style for reference.'
    const prose = proseOf(page)
    expect(prose).toHaveLength(page.length)
    expect(prose).toContain('Mirrored from')
    expect(prose).toContain('for reference.')
    expect(prose).not.toContain('example.invalid')
    expect(prose).not.toContain('coding-style')
  })

  // The consequence, not just the blanking: a period swallowed along with the URL erases the
  // sentence boundary `sentencesOf` looks for, merging two short sentences into one long enough to
  // trip `ste-sentence`'s word limit for a reason invisible in the rendered page.
  it('leaves the sentence terminator after a URL, so sentences still split', () => {
    const prose = proseOf('See https://example.invalid/a. The next sentence is short.')
    expect(sentencesOf(prose)).toHaveLength(2)
  })

  it('keeps a bracket pair inside a bare URL that closes within the same match', () => {
    const page = 'See https://example.invalid/foo(bar) for context.'
    const prose = proseOf(page)
    expect(prose).toHaveLength(page.length)
    expect(prose).not.toContain('example.invalid/foo(bar)')
    expect(prose).toContain('for context.')
  })

  // The opening half never entered the match at all here: the writer's own parenthesis sits before
  // "https", so only the closing half is inside what the URL regex captured, and it belongs to the
  // writer rather than the address.
  it('drops a closing bracket after a bare URL when its opening partner is outside the match', () => {
    const page = 'See (https://example.invalid/foo) for context.'
    const prose = proseOf(page)
    expect(prose).toHaveLength(page.length)
    expect(prose).toContain('(')
    expect(prose).toContain(') for context.')
    expect(prose).not.toContain('example.invalid/foo')
  })
})

describe('sentencesOf', () => {
  it('splits on terminators and drops empty fragments', () => {
    expect(sentencesOf('One two. Three four! Five?  ')).toEqual([
      'One two.',
      'Three four!',
      'Five?',
    ])
  })

  it('does not split on a decimal point', () => {
    expect(sentencesOf('The cap is 12.000 characters.')).toEqual(['The cap is 12.000 characters.'])
  })

  // C1: a Markdown table row carries no `.`, `!` or `?`, so reading it as one un-terminated run
  // made a whole row one "sentence" and reported it for length. A table row is its own BLOCK, and
  // splits further on its cell delimiters.
  it('splits a table row on its cell delimiters instead of reading the whole row as one sentence', () => {
    const row = '| Actor | Verified by | Version | Anchor | Status | Plan source |'
    expect(sentencesOf(row)).toEqual([
      'Actor',
      'Verified by',
      'Version',
      'Anchor',
      'Status',
      'Plan source',
    ])
  })

  it('does not let one table row spill into the next', () => {
    const rows = '| a | b |\n| c | d |'
    expect(sentencesOf(rows)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('reads a list item as its own block, not merged with its neighbour', () => {
    const list = '- Fact one\n- Fact two\n- Fact three'
    expect(sentencesOf(list)).toEqual(['- Fact one', '- Fact two', '- Fact three'])
  })

  it('reads a heading as its own block', () => {
    expect(sentencesOf('## A heading\nBody text.')).toEqual(['## A heading', 'Body text.'])
  })

  it('still splits multiple sentences within one block at their terminators', () => {
    expect(sentencesOf('One two. Three four.')).toEqual(['One two.', 'Three four.'])
  })

  // The C1 fix's own regression: a first attempt treated a LINE break as the structural boundary,
  // which also split a plain hard-wrapped sentence into one fragment per physical line and never
  // reported it as over-length. A paragraph — a run of lines with no blank line, no table row, no
  // list item and no heading between them — is rejoined into one run of text before the
  // sentence-terminator split runs, exactly the way a Markdown renderer treats a hard-wrapped
  // paragraph as one block.
  it('joins a hard-wrapped paragraph back into one run of text before splitting on terminators', () => {
    expect(sentencesOf('One two\nthree four.')).toEqual(['One two three four.'])
  })

  it('joins three wrapped lines into one sentence, not three fragments', () => {
    const wrapped =
      'The parser reads every\ntoken in the file before it\nreturns the finished tree.'
    expect(sentencesOf(wrapped)).toEqual([
      'The parser reads every token in the file before it returns the finished tree.',
    ])
  })

  // A paragraph does not reach into the block that follows it, even with no blank line between them
  // — the table-row/list-item/heading line itself is what ends the paragraph, not only a blank line.
  it('ends a paragraph at a table row that follows it with no blank line between them', () => {
    const text = 'Some intro text.\n| a | b |'
    expect(sentencesOf(text)).toEqual(['Some intro text.', 'a', 'b'])
  })

  it('starts a new paragraph after a table row with no blank line between them', () => {
    const text = '| a | b |\nMore text after it.'
    expect(sentencesOf(text)).toEqual(['a', 'b', 'More text after it.'])
  })
})

describe('codeBlankedOf', () => {
  it('blanks a fenced code block and an inline code span, and keeps the offsets', () => {
    const page = 'Text one.\n```ts\nconst a = 1;\n```\nUse `x` here.'
    const blanked = codeBlankedOf(page)
    expect(blanked).toHaveLength(page.length)
    expect(blanked).toContain('Text one.')
    expect(blanked).toContain('Use ')
    expect(blanked).toContain('here.')
    expect(blanked).not.toContain('const a = 1;')
    expect(blanked).not.toContain('`x`')
  })

  // I3: `document-shape`'s link scan needs the target `proseOf` deliberately blanks, so it cannot
  // reuse `proseOf`. This is the function it uses instead.
  it('does NOT blank a link target, unlike proseOf', () => {
    const page = 'See [the page](./other-page.md) now.'
    expect(codeBlankedOf(page)).toBe(page)
  })

  it('does not blank front matter or a bare URL, unlike proseOf', () => {
    const page = "---\ncode-paths:\n  - 'x'\n---\nSee https://example.invalid/p now.\n"
    expect(codeBlankedOf(page)).toBe(page)
  })
})
