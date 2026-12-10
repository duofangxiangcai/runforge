import { markdownTable } from './markdown-table'

const DOC = [
  '# A document',
  '',
  '| Other | Table |',
  '| --- | --- |',
  '| x | y |',
  '',
  '| Base | Variant | Upstream commit |',
  '| --- | --- | --- |',
  '| `tdd` | `factory-tdd` | `a9eb104` |',
  '| debugging | factory-debugging | unknown: no reference |',
  '',
  'Prose after the table.',
].join('\r\n')

describe('markdownTable', () => {
  it('finds the table by a header cell, not by its position in the file', () => {
    const table = markdownTable(DOC, 'Upstream commit')
    expect(table.header).toEqual(['Base', 'Variant', 'Upstream commit'])
    expect(table.rows).toEqual([
      ['`tdd`', '`factory-tdd`', '`a9eb104`'],
      ['debugging', 'factory-debugging', 'unknown: no reference'],
    ])
  })

  it('drops backticks only when asked', () => {
    expect(markdownTable(DOC, 'Upstream commit', { dropBackticks: true }).rows[0]).toEqual([
      'tdd',
      'factory-tdd',
      'a9eb104',
    ])
  })

  it('answers no table rather than the wrong one when no header has the column', () => {
    expect(markdownTable(DOC, 'Reviewed by')).toEqual({ header: [], rows: [] })
  })

  it('keeps a pipe that is not a cell separator inside its cell', () => {
    const text = '| A | B |\n| --- | --- |\n| `x`| `y` | z |\n'
    expect(markdownTable(text, 'A').rows).toEqual([['`x`| `y`', 'z']])
  })
})
