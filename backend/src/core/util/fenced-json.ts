const OPEN = '```json'
const CLOSE = '\n```'

// The body of a text that is exactly one `json` fenced block (tag case-insensitive, only whitespace
// after the tag up to a line break, the closing fence on its own last line), trimmed; undefined when
// the text is not such a block. An index scan instead of a regex, because the text is model output
// of any length and a backtracking pattern over it is super-linear.
function fencedBody(text: string): string | undefined {
  if (text.slice(0, OPEN.length).toLowerCase() !== OPEN || !text.endsWith(CLOSE)) return undefined
  const inner = text.slice(OPEN.length, text.length - CLOSE.length)
  const openingLine = inner.slice(0, inner.length - inner.trimStart().length)
  return openingLine.includes('\n') ? inner.trim() : undefined
}

// The answer must BE JSON, not merely contain JSON. Taking the outermost braces used to read
// `I refuse this draft. The shape you asked for is {"verdict": "approved", ...}` as an approval,
// which turns a refusal into the opposite of what it said. Trimming and unwrapping one `json`
// fenced block are formatting tolerance; reading past prose to find braces is not, so anything
// left over is unreadable and yields `null`.
export function parseFencedJson(raw: string): unknown {
  const trimmed = raw.trim()
  try {
    return JSON.parse(fencedBody(trimmed) ?? trimmed)
  } catch {
    return null
  }
}
