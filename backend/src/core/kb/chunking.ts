// Normalize → chunk → hash, the pure middle of the ingestion pipeline (DESIGN-0014-C §Ingestion).
// `normalizeMarkdown` makes content comparable (so the content-hash is stable across cosmetic source
// churn); `chunkByHeading` splits a document at headings, giving each chunk a **stable citation
// anchor** (the heading path) and an ordinal; `contentHash` is the skip-unchanged key. All pure.

export interface RawChunk {
  anchor: string // stable heading path, e.g. 'Export#Nightly run'
  ordinal: number
  content: string
}

// Collapse trailing whitespace, normalize line endings, and drop blank-line runs to one — so two
// renders of the same source that differ only in whitespace hash identically (skip-unchanged).
export function normalizeMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(trimTrailingBlanks)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// `line.replace(/[ \t]+$/, '')` as a scan from the end: the regex is quadratic on a long blank run
// in the middle of a line, and the lines come from source documents.
export function trimTrailingBlanks(line: string): string {
  let end = line.length
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--
  return end === line.length ? line : line.slice(0, end)
}

// `s.replace(/^-+|-+$/g, '')` as two scans, for the same reason as `trimTrailingBlanks`.
function trimDashes(s: string): string {
  let start = 0
  let end = s.length
  while (start < end && s[start] === '-') start++
  while (end > start && s[end - 1] === '-') end--
  return s.slice(start, end)
}

// Stable, dependency-free content hash (FNV-1a, hex). Same normalized content → same hash, so the
// ingestor skips an unchanged document without re-embedding it. Not cryptographic — it only needs to
// detect change, matching the design's "skip-unchanged by content-hash".
export function contentHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

// The heading path, made citation-safe. Unicode letters and digits SURVIVE: `[^a-z0-9]` was an
// ASCII filter on a trilingual corpus, so `\u00dcbersicht` slugged to `bersicht` — a citation that
// points at a heading the source system does not have, which clicks through to nowhere without ever
// looking wrong — and a CJK or symbol-only heading collapsed to '', leaving the citation ending in
// a bare `#` that downstream readers take to mean "no anchor".
//
// NFC rather than NFKD: decomposing would split `\u00dc` into a letter and a combining mark, and the
// mark is \p{M}, so it would become a separator and produce `u-bersicht`.
// Exported (also via search-hit.ts) for `findAnchor` (kb-read.ts) and the lanes' KB material
// (`harness/station0/round/kb-material.ts`, `citedSection`), which find the section a citation
// names by this same rule.
export function slug(anchor: string): string {
  const dashed = anchor
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
  const slugged = trimDashes(dashed)
  // An anchor made only of symbols still has to name itself. Percent-encoding is non-empty and
  // reversible, which a bare '#' is neither of.
  return slugged || encodeURIComponent(anchor)
}

interface Heading {
  level: number
  text: string
}

// An ATX heading line: one to six `#`, whitespace, then the text. The same result as the former
// `/^(#{1,6})\s+(.*\S)\s*$/` (level = the `#` run, text = the rest trimmed, and no line terminator
// inside the text, which `.` would not cross), as a scan: the regex backtracked quadratically on a
// long whitespace run inside a source line.
function parseHeading(line: string): Heading | null {
  let level = 0
  while (line[level] === '#') level++
  if (level < 1 || level > 6 || !/\s/.test(line.charAt(level))) {
    return null
  }
  const text = line.slice(level).trim()
  return text && !/[\n\r\u2028\u2029]/.test(text) ? { level, text } : null
}

// Same shape as `write/checks/literal-duplicate.ts`'s CODE_FENCE, and for the same reason: a `#` at
// the start of a line inside a fence is a shell/Python/TS comment, not heading syntax.
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})/

// Split normalized Markdown into chunks at ATX headings. Each chunk's anchor is the heading path from
// the document root to that heading (joined by '#'), so a citation points at a section, not a line
// number, and survives edits that don't move the heading. Content before the first heading becomes a
// leading chunk anchored '(intro)'. A heading with no body still yields a chunk (its heading line is
// content) so the section is citable.
//
// The chunk opens with the heading LINE as the source wrote it, markers included (`## Export`), not
// with its bare text. The anchor is a heading path whose depth counts ancestors, so it cannot carry a
// heading's level, and a page rebuilt from chunks that dropped the markers came back with every
// heading at one level: the backstop then judged a page nobody wrote (L-0074). `joinChunks` relies on
// the line being there.
export function chunkByHeading(markdown: string): RawChunk[] {
  const normalized = normalizeMarkdown(markdown)
  if (!normalized) {
    return []
  }
  const lines = normalized.split('\n')

  const chunks: RawChunk[] = []
  const path: Heading[] = []
  let current: { anchor: string; lines: string[] } | null = null
  let ordinal = 0

  const flush = (): void => {
    if (current?.lines.join('\n').trim()) {
      chunks.push({
        anchor: current.anchor,
        ordinal: ordinal++,
        content: current.lines.join('\n').trim(),
      })
    }
  }

  // Heading detection has to be fence-aware. Without it `# install deps` inside a ```bash block
  // split the section, seeded the new chunk with `m[2]` (so the line lost its leading `#` and the
  // code no longer ran), pushed onto `path`, and every REAL heading after the fence then carried
  // `install deps#` in front of its anchor — a citation pointing at a section that does not exist.
  // An unclosed fence swallows the rest of the document, which is the same direction
  // literal-duplicate.ts chose: unread text produces no bogus anchors.
  let openFence: string | null = null
  for (const line of lines) {
    const fenced = fenceAfter(line, openFence)
    openFence = fenced.open
    const heading = fenced.code ? null : parseHeading(line)
    if (heading) {
      flush()
      // Levels are 1..6, so an empty path (level 0) never pops.
      while ((path.at(-1)?.level ?? 0) >= heading.level) {
        path.pop()
      }
      path.push(heading)
      const anchor = path.map((p) => p.text).join('#')
      current = { anchor, lines: [line] }
    } else {
      current ??= { anchor: '(intro)', lines: [] }
      current.lines.push(line)
    }
  }
  flush()
  return uniqueAnchors(chunks)
}

// The fence state after `line`: whether the line is code (inside a fence, or a fence line itself)
// and which fence is open afterwards. A fence closes on a run of the same character at least as long
// as the one that opened it.
function fenceAfter(
  line: string,
  openFence: string | null,
): { code: boolean; open: string | null } {
  const fence = CODE_FENCE.exec(line)
  if (openFence) {
    const closes = fence?.[1].startsWith(openFence[0]) && fence[1].length >= openFence.length
    return { code: true, open: closes ? null : openFence }
  }
  if (fence) {
    return { code: true, open: fence[1] }
  }
  return { code: false, open: null }
}

// Makes every chunk's anchor unique by SLUG within the document (L-0157). A citation carries the slug
// of the anchor (`toHit`), and two sections can share one: identical sibling headings share a path,
// and two different paths can slug alike (`A B#C` and `A#B C`). Resolution
// takes the first match, so every later section was unreachable by its own citation.
//
// The first section keeps its anchor untouched, so every citation made before this existed still
// resolves to the section it resolved to. Each later one gets `-1`, `-2`, ... appended in document
// order, GitHub style, and the suffix is chosen so that the new slug collides neither with a slug
// already given out nor with the slug of ANY heading of the document (a real heading `Foo-1` must not
// be displaced by a generated one). Pure and deterministic: the same markdown always gives the same
// anchors, which `citedSection` (re-chunking a body) relies on to agree with the stored chunks.
function uniqueAnchors(chunks: RawChunk[]): RawChunk[] {
  const reserved = new Set(chunks.map((c) => slug(c.anchor)))
  const used = new Set<string>()
  return chunks.map((chunk) => {
    const own = slug(chunk.anchor)
    if (!used.has(own)) {
      used.add(own)
      return chunk
    }
    for (let n = 1; ; n++) {
      const anchor = `${chunk.anchor}-${n}`
      const candidate = slug(anchor)
      if (!used.has(candidate) && !reserved.has(candidate)) {
        used.add(candidate)
        return { ...chunk, anchor }
      }
    }
  })
}

// TEI's multilingual-e5-large model hard-caps at 512 tokens per input (auto_truncate=false — an
// over-limit request 413s rather than being silently truncated), and TeiEmbedder's outage fallback
// (a zero vector on ANY non-2xx) can't tell that apart from a real network failure — so a heading
// section that's simply long gets a permanently zero embedding on *every* ingest, not an intermittent
// one (real corpus bug: 944/3279 chunks, found & fixed 2026-07-17). This char budget targets the worst
// realistic case, not the observed corpus average: dense CJK text under XLM-RoBERTa (the e5-large
// tokenizer) can approach ~1.0 chars/token, so 480 stays under the 512-token limit even there, with
// margin. (The caller reserves the "passage: "/"query: " instruction prefix + title line on top of
// this budget — see KbIngestor.buildDocument — so this bounds *content* alone.)
export const MAX_CHUNK_INPUT_CHARS = 480

// Post-processes chunkByHeading's output so no chunk's content, combined with the caller-reserved
// prefix (the title line prepended at embed time — see KbIngestor.buildDocument), can trip the token
// limit above. An oversized section is split on paragraph breaks, then sentences, then a hard
// character slice as a last resort — never silently truncated or dropped. Ordinals are renumbered
// sequentially across the whole document; a split section's pieces all keep its original anchor (same
// heading, several chunks — a legitimate one-to-many, not an anchor collision).
//
// The pieces of one section concatenate with '' back into the section, byte for byte: a piece cut at
// a paragraph break carries that break (`\n\n`) at its end, and a piece cut inside a paragraph
// carries the whitespace after its last sentence (`splitLongText`). That is what lets `joinChunks`
// rebuild a page exactly. The pieces used to drop the paragraph break, every reader re-inserted one
// at every join, and a sentence cut therefore came back as a paragraph break the page never had:
// 6 of the 60 general-wiki pages at 1c806da1 gained STE prose findings on the backstop's rebuild
// that their source does not have (L-0074).
export function boundChunkSize(chunks: RawChunk[], reserveChars: number): RawChunk[] {
  // The 200-char floor keeps the budget from collapsing to zero/negative for a huge reserveChars, but
  // it only bounds *content* — this function has no way to also shrink an oversized reserveChars (e.g.
  // a pathologically long concatenated-trilingual title). Titles are assumed short in practice; if that
  // ever stops holding, the reserved prefix itself needs bounding, not this floor.
  const budget = Math.max(200, MAX_CHUNK_INPUT_CHARS - reserveChars)
  const result: RawChunk[] = []
  let ordinal = 0
  for (const chunk of chunks) {
    for (const piece of splitToBudget(chunk.content, budget)) {
      result.push({ anchor: chunk.anchor, ordinal: ordinal++, content: piece })
    }
  }
  return result
}

// The break between two paragraphs of normalized Markdown: `normalizeMarkdown` collapses every
// blank-line run to exactly this, so it is the one separator a split has to keep.
const PARAGRAPH_BREAK = '\n\n'

// The chunk fields a rebuild reads.
type ChunkFields = Pick<RawChunk, 'anchor' | 'ordinal' | 'content'>

function splitToBudget(content: string, budget: number): string[] {
  if (content.length <= budget) {
    return [content]
  }
  // A piece cut at a paragraph break carries the break, so it is packed against a budget that leaves
  // room for it and the piece stays within `budget` once it has it.
  const packing = budget - PARAGRAPH_BREAK.length
  const pieces: string[] = []
  let buf = ''
  content.split(PARAGRAPH_BREAK).forEach((paragraph, index) => {
    // The previous paragraph was too long for one piece and went out as sentence pieces: the last of
    // them is where this break sits.
    if (index > 0 && !buf && pieces.length > 0) {
      pieces[pieces.length - 1] += PARAGRAPH_BREAK
    }
    const candidate = buf ? `${buf}${PARAGRAPH_BREAK}${paragraph}` : paragraph
    if (candidate.length <= packing) {
      buf = candidate
      return
    }
    if (buf) {
      pieces.push(`${buf}${PARAGRAPH_BREAK}`)
      buf = ''
    }
    if (paragraph.length <= packing) {
      buf = paragraph
    } else {
      pieces.push(...splitLongText(paragraph, packing))
    }
  })
  if (buf) {
    pieces.push(buf)
  }
  return pieces
}

// Rebuilds a document's body from its chunks, the inverse of `chunkByHeading` + `boundChunkSize`:
// for a document ingested from normalized Markdown it answers that Markdown byte for byte. Every
// reader that turns chunks back into a page goes through here (`kb-read.ts` for the reader and the
// citation route, `write/event-checks.ts` for the write backstop), so the page one of them shows is
// the page the others judge.
//
// Two chunks are pieces of ONE section when the second carries the same anchor and follows at the
// next ordinal, and either the first ends in whitespace or the second does not open with a heading
// line. They join with '' because a piece keeps its own separator (see `boundChunkSize`). Any other
// pair is a section boundary, which is one blank line.
//
// The heading test matters: two sibling headings with the same text give two sections with the same
// anchor, adjacent when the first has no subsections, and only the second one's heading line tells
// them apart. It is not enough on its own, because a code fence can hold a paragraph that opens with
// `# a comment`; a piece cut before such a paragraph ends in the break it carries, and a section's
// last chunk never ends in whitespace (the section is trimmed), so the whitespace settles that case.
// A cut inside a paragraph never leaves a piece opening with a heading-like line after one that ends
// in no whitespace (`splitLongText`), so a heading line after no whitespace is always a new section.
//
// Chunks of the old format (`isLegacyChunkFormat`) dropped the break a piece was cut at, so between
// two of their pieces the break is put back unless the first piece ends in whitespace: that rebuilds
// a paragraph cut, and a cut after a sentence and its space, as the page had them. A cut with no
// whitespace on either side (CJK, a hard slice) still gets the blank line every old rebuild gave it,
// because nothing in the old chunks tells it from a paragraph cut. The caller that has the whole
// document passes `legacy` for a subset of it (`findAnchor`) or for chunks it rewrote first.
export function joinChunks(
  chunks: readonly ChunkFields[],
  legacy = isLegacyChunkFormat(chunks),
): string {
  const ordered = [...chunks].sort((a, b) => a.ordinal - b.ordinal)
  return ordered
    .map((chunk, index) => {
      const previous = ordered[index - 1]
      if (!previous) return chunk.content
      return continuesSection(previous, chunk) && (!legacy || /\s$/.test(previous.content))
        ? chunk.content
        : `${PARAGRAPH_BREAK}${chunk.content}`
    })
    .join('')
}

// True for chunks stored before chunk format 2 (`kb-ingestor.ts`'s CHUNK_FORMAT), which opened a
// section with the heading's bare text instead of its heading line. The first chunk past the intro
// always opens a section, so its first line settles it: a heading line in the current format, the
// bare text in the old one. A document with no heading at all reads as the current format; its old
// pieces cut at a paragraph break then run together until the first refresh rewrites them (the skip
// key carries the format, so that refresh rewrites every document once).
export function isLegacyChunkFormat(chunks: readonly ChunkFields[]): boolean {
  const opener = [...chunks]
    .sort((a, b) => a.ordinal - b.ordinal)
    .find((chunk) => chunk.anchor !== '(intro)')
  return opener !== undefined && !opensWithHeading(opener.content)
}

function opensWithHeading(text: string): boolean {
  return parseHeading(text.split('\n', 1)[0]) !== null
}

// True when `next` is the following piece of the section `previous` belongs to (`joinChunks`).
export function continuesSection(previous: ChunkFields, next: ChunkFields): boolean {
  return (
    next.anchor === previous.anchor &&
    next.ordinal === previous.ordinal + 1 &&
    (/\s$/.test(previous.content) || !opensWithHeading(next.content))
  )
}

// A single paragraph too long on its own: fall back to sentence boundaries (Latin + CJK terminators),
// then to a hard character slice for pathological input (one giant line, a table row, a long URL).
// Each token below carries its own trailing whitespace (if any) baked in — Latin '.'/'!'/'?' are
// almost always followed by a space, the CJK full stop, exclamation and question marks (U+3002,
// U+FF01, U+FF1F) almost never are — so pieces concatenate with '' and reproduce the original
// exactly, with no space invented at a join point that had none.
const SENTENCE_TERMINATORS: ReadonlySet<string> = new Set([
  '.',
  '!',
  '?',
  '\u3002',
  '\uff01',
  '\uff1f',
])

// The tokens of the former `/(?:[^T]*[T]+\s*)|(?:[^T]+$)/g` (T = a terminator), as a scan: a run of
// non-terminators, the terminator run after it and the whitespace after that, or the non-terminator
// rest at the end. The tokens concatenate to `text`; the regex re-scanned the rest of a long
// terminator-free paragraph from every start position.
function sentenceTokens(text: string): string[] {
  const tokens: string[] = []
  let start = 0
  while (start < text.length) {
    let i = start
    while (i < text.length && !SENTENCE_TERMINATORS.has(text[i])) i++
    if (i === text.length) {
      tokens.push(text.slice(start))
      break
    }
    while (i < text.length && SENTENCE_TERMINATORS.has(text[i])) i++
    while (i < text.length && /\s/.test(text[i])) i++
    tokens.push(text.slice(start, i))
    start = i
  }
  return tokens
}

// A fixed numeric stride can land between a UTF-16 surrogate pair (any astral-plane character, e.g. an
// emoji) — slicing there produces two lone, invalid surrogates. Node's UTF-8 encoding (pg wire protocol,
// JSON.stringify + fetch body) silently mangles those into U+FFFD on both sides of the cut, and because
// the split point is deterministic, the SAME chunk keeps corrupting on every re-ingest — found via 4
// documents whose 2026-07-20 zero-norm repair kept failing on the identical chunk every single run.
// Nudge the boundary back by one so a pair is
// never split across two pieces.
function safeSliceEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) {
    return end
  }
  const before = text.charCodeAt(end - 1)
  const at = text.charCodeAt(end)
  const isHighSurrogate = before >= 0xd800 && before <= 0xdbff
  const isLowSurrogate = at >= 0xdc00 && at <= 0xdfff
  return isHighSurrogate && isLowSurrogate ? end - 1 : end
}

// The end of a hard slice: `safeSliceEnd`, moved left while the rest would open with a heading-like
// line glued to the text in front of it (`C# is` cut after the `C`). `continuesSection` reads a piece
// that opens with a heading line after one that ends in no whitespace as a new section, and the
// rebuild would put a blank line into the page. It moves past at most the `#` run and one character,
// and the piece only gets shorter, so the budget holds.
function sliceEnd(text: string, start: number, end: number): number {
  let cut = safeSliceEnd(text, end)
  while (
    cut - 1 > start &&
    cut < text.length &&
    !/\s/.test(text[cut - 1]) &&
    opensWithHeading(text.slice(cut))
  ) {
    cut = safeSliceEnd(text, cut - 1)
  }
  return cut
}

// The sentences of a paragraph. A sentence that opens with a heading-like line and follows one that
// ends in no whitespace (`reads.# is`) is glued to it, for the same reason as `sliceEnd`: a cut
// between the two would read as a section boundary.
function sentencesOf(text: string): string[] {
  const sentences: string[] = []
  const tokens = sentenceTokens(text)
  for (const sentence of tokens.length > 0 ? tokens : [text]) {
    const last = sentences.length - 1
    if (last >= 0 && !/\s$/.test(sentences[last]) && opensWithHeading(sentence)) {
      sentences[last] += sentence
    } else {
      sentences.push(sentence)
    }
  }
  return sentences
}

function splitLongText(text: string, budget: number): string[] {
  const pieces: string[] = []
  let buf = ''
  const flush = (): void => {
    if (buf) {
      pieces.push(buf)
      buf = ''
    }
  }
  for (const sentence of sentencesOf(text)) {
    const candidate = buf + sentence
    if (candidate.length <= budget) {
      buf = candidate
      continue
    }
    flush()
    if (sentence.length <= budget) {
      buf = sentence
    } else {
      let i = 0
      while (i < sentence.length) {
        const end = sliceEnd(sentence, i, Math.min(i + budget, sentence.length))
        pieces.push(sentence.slice(i, end))
        i = end
      }
    }
  }
  flush()
  return pieces
}

// The characters `.` does not match and multiline `^`/`$` break at.
const LINE_TERMINATORS: ReadonlySet<string> = new Set(['\n', '\r', '\u2028', '\u2029'])

// The capture of the former `/^#\s+(.+?)\s*$/m.exec(markdown)?.[1]`, as a scan: the regex
// backtracked quadratically on long whitespace runs in a source file. The first line start
// that yields a match wins, as with the regex. The title rule of the GitLab, GitLab wiki and plugin
// readers.
export function firstH1(markdown: string): string | undefined {
  let p = 0
  while (p < markdown.length) {
    const text = h1At(markdown, p)
    if (text !== undefined) return text
    while (p < markdown.length && !LINE_TERMINATORS.has(markdown[p])) p++
    p++
  }
  return undefined
}

// The H1 text whose `#` sits at line start `p`. `\s+` may cross line breaks, so the text can sit on
// a later line; when only whitespace follows, the regex backtracked into it and captured its last
// non-line-terminator character, which this keeps.
function h1At(s: string, p: number): string | undefined {
  if (s[p] !== '#') return undefined
  let q = p + 1
  while (q < s.length && /\s/.test(s[q])) q++
  if (q === p + 1) return undefined
  if (q < s.length) {
    let eol = q
    while (eol < s.length && !LINE_TERMINATORS.has(s[eol])) eol++
    return s.slice(q, eol).trimEnd()
  }
  for (let r = s.length - 1; r >= p + 2; r--) {
    if (!LINE_TERMINATORS.has(s[r])) return s[r]
  }
  return undefined
}
