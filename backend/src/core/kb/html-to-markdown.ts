import { trimTrailingBlanks } from './chunking'

// Pragmatic HTML→Markdown for ERPNext HD Article bodies (rich-text HTML). Maps the constructs the KB
// pipeline depends on — headings (so chunkByHeading can split), paragraphs, lists, links, code — and
// strips everything else to its text. Not a general HTML engine; tuned for typical Helpdesk markup.

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
}

// The largest code point Unicode has. String.fromCodePoint throws a RangeError above it, and for a
// lone surrogate it returns an unpaired code unit that no UTF-8 sink (Postgres included) accepts.
const MAX_CODE_POINT = 0x10ffff

// Decodes ONE numeric entity, or returns the entity verbatim when the number does not name a
// character. The bodies come from ERPNext/Confluence, so a single malformed entity such as
// `&#1114112;` or `&#99999999999999999999;` (which Number() turns into Infinity) used to throw a
// RangeError out of htmlToMarkdown and abort the whole ingestion run for that source. Leaving the
// text as written is the only lossless answer: nothing downstream can reconstruct the intent.
function decodeNumericEntity(match: string, digits: string, hex: boolean): string {
  const cp = hex ? Number.parseInt(digits, 16) : Number.parseInt(digits, 10)
  if (!Number.isInteger(cp) || cp < 0 || cp > MAX_CODE_POINT) return match
  // Surrogate halves (U+D800–U+DFFF) are not characters; fromCodePoint accepts them and yields an
  // unpaired code unit that breaks the encoding of every string it is later concatenated into.
  if (cp >= 0xd800 && cp <= 0xdfff) return match
  return String.fromCodePoint(cp)
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (m, code: string) => decodeNumericEntity(m, code, true))
    .replace(/&#(\d+);/g, (m, code: string) => decodeNumericEntity(m, code, false))
    .replace(/&[a-z]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? m)
}

// Schemes a link may carry into the markdown. The article HTML is untrusted (anyone who can write a
// Helpdesk article or a Confluence page writes it), and the markdown this produces is stored and
// rendered downstream, where `javascript:`, `vbscript:` and `data:text/html` targets become live
// links. An allow-list rather than a deny-list: a scheme nobody listed is not a scheme worth
// trusting, and dropping the target keeps the reader's text intact, which a wholesale drop does not.
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel', 'ftp'])
const SCHEME = /^([a-z][a-z0-9+.-]*):/i
const URL_ESCAPES: Record<string, string> = { '(': '%28', ')': '%29', ' ': '%20' }

function safeHref(href: string): string | null {
  const url = href.trim()
  const scheme = SCHEME.exec(url)
  if (scheme && !SAFE_SCHEMES.has(scheme[1].toLowerCase())) return null
  // `(`, `)` and whitespace end the `](…)` target early, so the rest of the href would land in the
  // document as prose — or, with a crafted href, as further markdown of the author's choosing.
  // Spelled out rather than via encodeURIComponent, which leaves `(` and `)` untouched.
  return url.replace(
    /[()\s]/g,
    (c) => URL_ESCAPES[c] ?? `%${c.codePointAt(0)!.toString(16).toUpperCase().padStart(2, '0')}`,
  )
}

// `html.replace(/<[^>]+>/g, '')` as a scan: drops every `<` with at least one character before the
// next `>`. The regex re-scanned to the end of the text from every `<` with no `>` after it, which is
// quadratic on untrusted article HTML.
function stripTags(html: string): string {
  let out = ''
  let copied = 0
  let from = 0
  for (;;) {
    const lt = html.indexOf('<', from)
    if (lt < 0) break
    const gt = html.indexOf('>', lt + 1)
    if (gt < 0) break
    if (gt > lt + 1) {
      out += html.slice(copied, lt)
      copied = gt + 1
    }
    from = gt > lt + 1 ? gt + 1 : lt + 1
  }
  return out + html.slice(copied)
}

export function htmlToMarkdown(html: string): string {
  let s = html
  // Drop script/style blocks entirely (content and tags).
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
  // Links before headings/lists so their inner text survives the later tag strip.
  s = s.replace(
    /<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_, href: string, text: string) => {
      const label = stripTags(text).trim()
      const url = safeHref(href)
      return url === null ? label : `[${label}](${url})`
    },
  )
  // Headings h1..h6 → #..###### as their own blocks.
  for (let level = 1; level <= 6; level++) {
    const re = new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)</h${level}>`, 'gi')
    s = s.replace(
      re,
      (_, inner: string) => `\n\n${'#'.repeat(level)} ${stripTags(inner).trim()}\n\n`,
    )
  }
  // Code blocks and inline code.
  s = s.replace(
    /<pre\b[^>]*>([\s\S]*?)<\/pre>/gi,
    (_, inner: string) => `\n\n\`\`\`\n${stripTags(inner).trim()}\n\`\`\`\n\n`,
  )
  s = s.replace(
    /<code\b[^>]*>([\s\S]*?)<\/code>/gi,
    (_, inner: string) => `\`${stripTags(inner).trim()}\``,
  )
  // List items.
  s = s.replace(
    /<li\b[^>]*>([\s\S]*?)<\/li>/gi,
    (_, inner: string) => `\n- ${stripTags(inner).trim()}`,
  )
  // Paragraphs and line breaks.
  s = s.replace(/<\/p\s*>/gi, '\n\n').replace(/<p\b[^>]*>/gi, '')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  // Strip any remaining tags, decode entities, collapse blank runs.
  s = decodeEntities(stripTags(s))
  // Trailing blanks go from every line, the last one included, where the former `/[ \t]+\n/g` left
  // them; `.trim()` below removes them there anyway. A scan per line, because that regex was
  // quadratic on a long blank run.
  s = s
    .split('\n')
    .map(trimTrailingBlanks)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return s
}
