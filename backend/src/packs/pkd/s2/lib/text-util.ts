// Small pure helpers copied from the old harness/acceptance (step-source unescapeLiteral,
// clarification/marker-line endOfObject).

const ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
  '0': '\0',
}

// The JavaScript value of a quoted literal's body, which is what the step definition registers.
// Exported for the spec-title reader (`spec-titles.ts`), which reads test titles the same way.
export const unescapeLiteral = (body: string): string =>
  body.replace(/\\([^\n])/g, (escape, ch: string) =>
    ch === 'x' || ch === 'u' ? escape : (ESCAPES[ch] ?? ch),
  )

export function endOfObject(raw: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return i + 1
  }
  return -1
}
