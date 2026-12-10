import { stripTerminalEscapes } from './terminal-escapes'

describe('stripTerminalEscapes: every CSI sequence, not only the colours', () => {
  it('removes cursor movement, line erasure, private modes and colours alike', () => {
    expect(
      stripTerminalEscapes(
        '\u001b[1A\u001b[2Kline \u001b[31mred\u001b[39m \u001b[?25lhidden\u001b[2;5H \u009b0Kend',
      ),
    ).toBe('line red hidden end')
  })

  it('leaves text without escapes as it is', () => {
    expect(stripTerminalEscapes('Executed 40 of 40 (2 FAILED)\n[x] {y}')).toBe(
      'Executed 40 of 40 (2 FAILED)\n[x] {y}',
    )
  })
})
