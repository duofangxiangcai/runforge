// Pure line-editing for the xterm input stream (DESIGN-0022 — the composable echoes keystrokes locally
// and submits a line on Enter; mock-first the byte stream is line-buffered). Keeping the key handling
// pure means the terminal's editing behaviour is unit-testable without a DOM: `applyKey(buffer, key)`
// returns the new buffer, what to echo to the screen, and whether a line is ready to submit.

export interface KeyResult {
  buffer: string
  echo: string // bytes to write to the terminal for this key
  submit?: string // the completed line, present only on Enter
}

const ENTER = '\r'
const BACKSPACE = '\x7f'
const CTRL_C = '\x03'

const isControl = (c: string): boolean => (c < ' ' && c !== '\t') || c === '\x7f'

export function applyKey(buffer: string, key: string): KeyResult {
  switch (key) {
    case ENTER:
      return { buffer: '', echo: '\r\n', submit: buffer }
    case BACKSPACE:
      if (buffer.length === 0) return { buffer, echo: '' }
      // Drop a whole code point, so an astral character never leaves half a surrogate pair behind.
      return { buffer: Array.from(buffer).slice(0, -1).join(''), echo: '\b \b' } // erase the last cell
    case CTRL_C:
      return { buffer: '', echo: '^C\r\n' }
    default:
      // Ignore any key carrying a non-printable control byte (an escape sequence, or a paste with an
      // embedded ESC or newline would otherwise be echoed raw); echo printable input for feedback.
      if (Array.from(key).some(isControl)) return { buffer, echo: '' }
      return { buffer: buffer + key, echo: key }
  }
}

export const PROMPT = '$ '

// Render a command's output for the terminal: normalise newlines to CRLF and append a prompt. A
// screen-clear sentinel ('\x1b[2J\x1b[H') is passed through untouched (then a prompt is shown).
export function renderOutput(output: string): string {
  if (output === '\x1b[2J\x1b[H') return output + PROMPT
  const body = output ? output.replace(/\r?\n/g, '\r\n') + '\r\n' : ''
  return body + PROMPT
}
