// Small text helpers the harness modules each used to carry their own copy of.

/** Every whitespace run becomes one space; the ends are trimmed. */
export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

export const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'string')

/** Right-pads with spaces to `width`; a longer string is returned whole. */
export const pad = (s: string, width: number): string => s.padEnd(width, ' ')

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
