import { describe, expect, it } from 'vitest'
import { applyKey, PROMPT, renderOutput } from './lineEdit'

describe('applyKey', () => {
  it('buffers and echoes printable input', () => {
    const r = applyKey('l', 's')
    expect(r.buffer).toBe('ls')
    expect(r.echo).toBe('s')
    expect(r.submit).toBeUndefined()
  })

  it('submits the line on Enter and clears the buffer', () => {
    const r = applyKey('ls -la', '\r')
    expect(r.submit).toBe('ls -la')
    expect(r.buffer).toBe('')
    expect(r.echo).toBe('\r\n')
  })

  it('backspace erases the last char (and is a no-op on empty)', () => {
    expect(applyKey('ls', '\x7f')).toMatchObject({ buffer: 'l', echo: '\b \b' })
    expect(applyKey('', '\x7f')).toMatchObject({ buffer: '', echo: '' })
  })

  it('Ctrl-C discards the line', () => {
    expect(applyKey('half', '\x03')).toMatchObject({ buffer: '', echo: '^C\r\n' })
  })

  it('ignores other control bytes', () => {
    expect(applyKey('x', '\x1b')).toMatchObject({ buffer: 'x', echo: '' })
  })

  it('backspace erases a whole astral character, not half a surrogate pair', () => {
    expect(applyKey('a\u{1F600}', '\x7f').buffer).toBe('a')
  })

  it('drops a multi-character key that carries a control byte instead of echoing it', () => {
    expect(applyKey('x', 'a\x1b[2J')).toMatchObject({ buffer: 'x', echo: '' })
    expect(applyKey('x', 'ls\r')).toMatchObject({ buffer: 'x', echo: '' })
    expect(applyKey('x', 'a\tb')).toMatchObject({ buffer: 'xa\tb', echo: 'a\tb' })
  })
})

describe('renderOutput', () => {
  it('appends a prompt and CRLF-normalises output', () => {
    expect(renderOutput('a\nb')).toBe('a\r\nb\r\n' + PROMPT)
  })
  it('does not double the CR of output that is already CRLF', () => {
    expect(renderOutput('a\r\nb')).toBe('a\r\nb\r\n' + PROMPT)
  })
  it('shows only a prompt for empty output', () => {
    expect(renderOutput('')).toBe(PROMPT)
  })
  it('passes the clear sentinel through then prompts', () => {
    expect(renderOutput('\x1b[2J\x1b[H')).toBe('\x1b[2J\x1b[H' + PROMPT)
  })
})
