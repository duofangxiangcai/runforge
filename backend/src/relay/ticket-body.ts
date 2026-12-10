// REQ-0038. HD Ticket "Detailed Explanation" is rich-text HTML as ERPNext's editor stored it. The
// harness mounts it as the agent's `.harness/ticket.md`, and a wall of `<div>` soup there costs
// tokens and reads worse than the text inside it — so the HTML is flattened here, once, at the read
// side. Pure: no DOM, no dependency. This is a *display* flattening, not sanitisation — the mounter
// still runs `escapeStructuralMarkdown` over the result (context-mounter.ts:51).

// Ends of a paragraph-level block: a blank line, the way the document reads. Anything not listed
// here or below is inline and simply disappears, so `<b>fast</b>er` stays one word.
const PARAGRAPH_END = /<\/(p|div|h[1-6]|blockquote|pre)\s*>/gi

// A single line break: list/table rows are lines within one block, not blocks of their own.
const LINE_END = /<br\s*\/?>|<\/(li|tr)\s*>/gi

// `<script>`/`<style>` bodies are not text — dropping only their tags would paste CSS and JS into
// the prompt.
const DROPPED_BLOCKS = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
}

// Every `<...>` tag removed: the same result as `.replace(/<[^>]*>/g, '')`, written as a scan
// because that regex is quadratic on a long run of `<` without a closing `>`.
function stripTags(text: string): string {
  let out = ''
  let pos = 0
  for (let open = text.indexOf('<'); open !== -1; open = text.indexOf('<', pos)) {
    const close = text.indexOf('>', open)
    if (close === -1) break
    out += text.slice(pos, open)
    pos = close + 1
  }
  return out + text.slice(pos)
}

// Spaces and tabs before every line break removed: the same result as `.replace(/[ \t]+\n/g, '\n')`,
// written as a scan because that regex is quadratic on a long run of spaces without a line break.
function trimLineEnds(text: string): string {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]
    let end = line.length
    while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--
    lines[i] = line.slice(0, end)
  }
  return lines.join('\n')
}

export function renderTicketBody(subject: string, descriptionHtml: string): string {
  const tagless = stripTags(
    (descriptionHtml ?? '')
      .replace(DROPPED_BLOCKS, '')
      .replace(PARAGRAPH_END, '\n\n')
      .replace(LINE_END, '\n'),
  )
  const decoded = tagless
    // `&amp;` last would double-decode (`&amp;lt;` -> `<`); it is decoded in the same pass as the
    // rest, so each entity is read exactly once.
    // proto-lookup-safe: `m` can only ever be one of the seven literal alternatives the enclosing
    // regex names (`&amp;`, `&lt;`, ...), which are exactly `ENTITIES`'s own keys — no other string,
    // let alone an `Object.prototype` name, can reach this lookup.
    .replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/gi, (m) => ENTITIES[m.toLowerCase()] ?? m)
  const text = trimLineEnds(decoded)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text ? `${subject}\n\n${text}` : subject
}
