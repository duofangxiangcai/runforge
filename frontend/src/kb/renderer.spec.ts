import { describe, expect, it } from 'vitest'
import { splitBlocks } from './renderer'

describe('renderer registry (content-type axis)', () => {
  it('splits a body into ordered markdown + mermaid blocks', () => {
    const body = [
      '# Title',
      'intro text',
      '```mermaid',
      'flowchart LR',
      '  a --> b',
      '```',
      'after the diagram',
    ].join('\n')
    const blocks = splitBlocks(body)
    expect(blocks.map((b) => b.type)).toEqual(['markdown', 'mermaid', 'markdown'])
    expect(blocks[1].content).toContain('flowchart LR')
    expect(blocks[1].content).not.toContain('```')
    expect(blocks[2].content).toBe('after the diagram')
  })

  it('returns a single markdown block when there is no diagram', () => {
    const blocks = splitBlocks('# Just markdown\n\nsome text')
    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('markdown')
  })

  it('returns nothing to render for an empty body', () => {
    expect(splitBlocks('   ')).toEqual([])
  })

  it('recognises tilde fences, longer fences, any case and an info string with attributes', () => {
    for (const [open, close] of [
      ['~~~mermaid', '~~~'],
      ['````mermaid', '````'],
      ['```Mermaid title="flow"', '```'],
      ['   ```mermaid', '```'],
    ]) {
      const blocks = splitBlocks(['intro', open, 'flowchart LR', close, 'outro'].join('\n'))
      expect(blocks.map((b) => b.type)).toEqual(['markdown', 'mermaid', 'markdown'])
      expect(blocks[1].content).toBe('flowchart LR')
    }
  })

  it('does not end a block at a shorter inner fence', () => {
    const blocks = splitBlocks(['````mermaid', 'a', '```', 'b', '````', 'after'].join('\n'))
    expect(blocks.map((b) => b.type)).toEqual(['mermaid', 'markdown'])
    expect(blocks[0].content).toBe('a\n```\nb')
    expect(blocks[1].content).toBe('after')
  })

  it('ignores a fence that does not start a line, and a language that only begins with mermaid', () => {
    expect(splitBlocks('text ```mermaid\nx\n```').map((b) => b.type)).toEqual(['markdown'])
    expect(splitBlocks('```mermaidish\nx\n```').map((b) => b.type)).toEqual(['markdown'])
  })

  it('keeps the indentation of a markdown span (an indented code block)', () => {
    const blocks = splitBlocks(['```mermaid', 'x', '```', '', '    code line'].join('\n'))
    expect(blocks[1]).toEqual({ type: 'markdown', content: '    code line' })
  })

  it('splits the same body again on a second call', () => {
    const body = 'a\n```mermaid\nx\n```\nb'
    expect(splitBlocks(body)).toEqual(splitBlocks(body))
  })
})
