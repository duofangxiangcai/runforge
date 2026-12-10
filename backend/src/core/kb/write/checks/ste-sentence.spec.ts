import type { CorpusPage } from '../write-shapes'
import { checkSteSentence, MAX_SENTENCE_WORDS } from './ste-sentence'

const page = (content: string): CorpusPage => ({ wiki: 'w', path: 'p.md', layer: 'L5', content })

describe('checkSteSentence', () => {
  it('passes short, plain prose', () => {
    expect(checkSteSentence([page('The parser reads the file. It returns a tree.')])).toEqual([])
  })

  it('flags a sentence past the word limit and quotes its opening', () => {
    const long = `The ${'very '.repeat(MAX_SENTENCE_WORDS)} long sentence ends here.`
    const [finding] = checkSteSentence([page(long)])
    expect(finding).toMatchObject({ check: 'ste-sentence', page: 'p.md' })
    expect(finding.detail).toContain('The very very')
  })

  it('flags a semicolon', () => {
    const [finding] = checkSteSentence([page('It reads; it returns.')])
    expect(finding.detail).toContain('semicolon')
  })

  it('flags an em dash', () => {
    const [finding] = checkSteSentence([page('It reads the file — then it stops.')])
    expect(finding.detail).toContain('em dash')
  })

  it('flags a contraction and names its expansion', () => {
    const [finding] = checkSteSentence([page("It doesn't read the file.")])
    expect(finding.detail).toContain("doesn't")
  })

  it('does not flag a possessive', () => {
    expect(checkSteSentence([page("The parser's output is a tree.")])).toEqual([])
  })

  it('flags "it\'s" as a closed-list contraction', () => {
    const [finding] = checkSteSentence([page("It's the parser.")])
    expect(finding.detail).toContain("It's")
  })

  it('reads no code, so a fenced block with semicolons passes', () => {
    expect(checkSteSentence([page('Text.\n```ts\nconst a = 1;\n```\nMore text.')])).toEqual([])
  })

  it('applies inside a table cell, because STE does', () => {
    const [finding] = checkSteSentence([
      page('| a | b |\n| --- | --- |\n| It reads; it stops. | x |'),
    ])
    expect(finding.detail).toContain('semicolon')
  })

  // C1: a table row and a fragment list carry no `.`, `!` or `?`, so the whole row or the whole
  // list used to read as one un-terminated "sentence" and get flagged for length even though every
  // cell, read on its own, is short.
  it('does not flag a table row for length merely because it carries no terminator', () => {
    const cell =
      'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november'
    const row = `| ${cell} | ${cell} |`
    expect(checkSteSentence([page(row)])).toEqual([])
  })

  it('still flags a single table cell that is itself over the word limit', () => {
    const cell = `${'very '.repeat(MAX_SENTENCE_WORDS)}long`
    const [finding] = checkSteSentence([page(`| ${cell} |`)])
    expect(finding.detail).toContain('past the')
  })

  it('does not flag a fragment list for length merely because its items carry no terminator', () => {
    const item = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike'
    const list = `- ${item}\n- ${item}\n- ${item}`
    expect(checkSteSentence([page(list)])).toEqual([])
  })

  // The C1 fix's own regression, caught in re-review: a first attempt made a line break a
  // structural boundary, which also split a hard-wrapped sentence into one under-length fragment
  // per physical line and never reported it. This repository hard-wraps its prose, so that version
  // caught 55 of `write-gate.ts`'s real over-length sentences before the fix and 0 after — a false
  // negative that emptied the rule out. A wrapped sentence has to be read as ONE sentence.
  it('flags a sentence that wraps across two lines as one over-length sentence, not two short ones', () => {
    const wrapped =
      'The gate refuses this draft because the draft carries a finding that the\n' +
      'mechanical checks produced before any reviewer was asked to read it at all.'
    const [finding] = checkSteSentence([page(wrapped)])
    expect(finding.detail).toContain('past the')
  })
})
