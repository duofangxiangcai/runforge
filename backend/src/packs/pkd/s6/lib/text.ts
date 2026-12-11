import { escapeRegExp } from '../../../lib/util'
// The mechanical documentation checks, copied from core/kb/write/checks (prose, document-shape,
// banned-words, term-variants, word-lists) and the credential shapes of core/security/redaction and
// EXT credential-scan. Each returns sentences about one page; the PKD Checks turn them into Findings.

const blank = (match: string): string => ' '.repeat(match.length)
const FRONT_MATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/
const FENCED = /```[\s\S]*?```/g
const INLINE = /`[^`\n]*`/g
const LINK_OPENING = /\[[^[\]]*\]\(/g
const BARE_URL = /https?:\/\/\S+/g

/** The page's prose: front matter, code and link targets blanked (offsets kept). */
export function proseOf(content: string): string {
  const withoutCode = content
    .replace(FRONT_MATTER, blank)
    .replace(FENCED, blank)
    .replace(INLINE, blank)
  let out = ''
  let kept = 0
  LINK_OPENING.lastIndex = 0
  for (let m = LINK_OPENING.exec(withoutCode); m !== null; m = LINK_OPENING.exec(withoutCode)) {
    const open = m.index + m[0].length - 1
    const close = withoutCode.indexOf(')', open + 1)
    if (close === -1) break
    out += withoutCode.slice(kept, open) + blank(withoutCode.slice(open, close + 1))
    kept = close + 1
    LINK_OPENING.lastIndex = kept
  }
  return (out + withoutCode.slice(kept)).replace(BARE_URL, blank)
}

/** Code blanked, link targets kept (the link check reads them). */
export const codeBlankedOf = (content: string): string =>
  content.replace(FENCED, blank).replace(INLINE, blank)

const SENTENCE_END = /(?<=[.!?])(?=\s|$)/
export function blockSentencesOf(text: string): string[] {
  const blocks: string[] = []
  let para: string[] = []
  const flush = () => {
    if (para.length) blocks.push(para.join(' '))
    para = []
  }
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (t === '') flush()
    else if (t.startsWith('|')) {
      flush()
      blocks.push(...t.split('|'))
    } else if (/^(?:[-*+]|\d+\.)\s/.test(t) || /^#{1,6}\s/.test(t)) {
      flush()
      blocks.push(t)
    } else para.push(t)
  }
  flush()
  return blocks
    .flatMap((b) => b.split(SENTENCE_END))
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

// ---------------- doc-template (old document-shape: length and filename)
export const MAX_PAGE_CHARACTERS = 12_000
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function templateProblems(slug: string, content: string): string[] {
  const out: string[] = []
  if (content.length > MAX_PAGE_CHARACTERS) {
    out.push(
      `the page is ${content.length} characters, past the ${MAX_PAGE_CHARACTERS} the guidelines set; split it by topic rather than condensing it`,
    )
  }
  const name = (slug.split('/').pop() ?? slug).replace(/\.md$/, '')
  if (!KEBAB.test(name)) out.push(`the page name "${name}" is not kebab-case`)
  const body = content.replace(FRONT_MATTER, '').trimStart()
  if (!/^#\s+\S/.test(body)) out.push('the page does not start with a level-1 title')
  return out
}

// ---------------- doc-links (old document-shape: links between pages)
const MARKDOWN_LINK = /(?<!!)\[[^[\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

function resolveTarget(fromSlug: string, target: string): string | null {
  const dir = fromSlug.includes('/') ? fromSlug.slice(0, fromSlug.lastIndexOf('/')) : ''
  const out: string[] = []
  for (const s of [...dir.split('/'), ...target.split('/')].filter((x) => x !== '' && x !== '.')) {
    if (s === '..') {
      if (out.length === 0) return null
      out.pop()
    } else out.push(s)
  }
  return out.join('/').replace(/\.md$/, '')
}

/** Links that are absolute, climb above the wiki root, or point at a page this change removes. */
export function linkProblems(
  slug: string,
  content: string,
  removed: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  for (const m of codeBlankedOf(content).matchAll(MARKDOWN_LINK)) {
    const target = m[1]
    if (target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue
    if (target.startsWith('/')) {
      out.push(`the link to "${target}" is an absolute path; a link inside one wiki is relative`)
      continue
    }
    const resolved = resolveTarget(slug, target.split('#')[0])
    if (resolved === null)
      out.push(`the link to "${target}" climbs above the wiki root, so it names no page`)
    else if (removed.has(resolved))
      out.push(`the link to "${target}" points at "${resolved}", which this change removes`)
  }
  return out
}

// ---------------- doc-terminology (old banned-words + term-variants)
export const BANNED_WORDS = [
  'seamless',
  'robust',
  'powerful',
  'cutting-edge',
  'effortless',
  'world-class',
  'next-generation',
  'revolutionary',
] as const
export const BRITISH_SPELLINGS: ReadonlyMap<string, string> = new Map([
  ['colour', 'color'],
  ['behaviour', 'behavior'],
  ['favour', 'favor'],
  ['organise', 'organize'],
  ['organisation', 'organization'],
  ['optimise', 'optimize'],
  ['analyse', 'analyze'],
  ['recognise', 'recognize'],
  ['centre', 'center'],
  ['metre', 'meter'],
  ['defence', 'defense'],
  ['licence', 'license'],
  ['catalogue', 'catalog'],
  ['dialogue', 'dialog'],
  ['cancelled', 'canceled'],
  ['travelling', 'traveling'],
])
const WORD = /[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*/g
const keyOf = (s: string): string => s.toLowerCase().replace(/[\s-]/g, '')

function reportable(forms: Set<string>): boolean {
  if (forms.size < 2) return false
  const [a, b] = [...forms]
  // Only the first letter's case differs: sentence-initial capitalisation, not a variant.
  if (forms.size === 2 && a.length === b.length && a.slice(1) === b.slice(1)) return false
  return [...forms].some((f) => f.includes('-'))
}

export function terminologyProblems(content: string): string[] {
  const prose = proseOf(content)
  const out: string[] = []
  for (const w of BANNED_WORDS) {
    if (new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(w)}(?![A-Za-z0-9-])`, 'i').test(prose)) {
      out.push(`the page uses the marketing adjective "${w}"; say what the thing does instead`)
    }
  }
  // One token under several surface forms ("work-order", "work order", "workorder").
  const byKey = new Map<string, Set<string>>()
  for (const sentence of blockSentencesOf(prose)) {
    const ms = [...sentence.matchAll(WORD)]
    const surfaces = ms.map((m) => m[0])
    for (let i = 0; i + 1 < ms.length; i++) {
      const gap = sentence.slice((ms[i].index ?? 0) + ms[i][0].length, ms[i + 1].index ?? 0)
      if (/^\s*$/.test(gap)) surfaces.push(`${ms[i][0]} ${ms[i + 1][0]}`)
    }
    for (const s of surfaces) {
      const set = byKey.get(keyOf(s)) ?? new Set<string>()
      set.add(s)
      byKey.set(keyOf(s), set)
    }
  }
  for (const forms of byKey.values()) {
    if (reportable(forms))
      out.push(
        `the page writes one token under ${forms.size} forms: ${[...forms].map((f) => `"${f}"`).join(', ')}; pick one`,
      )
  }
  const lowered = prose.toLowerCase()
  for (const [british, american] of BRITISH_SPELLINGS) {
    if (new RegExp(`(?<![a-z])${british}(?![a-z])`).test(lowered))
      out.push(`the page writes "${british}"; the writing standard asks for "${american}"`)
  }
  return out
}

// ---------------- doc-secrets (redaction patterns + EXT credential shapes)
const SECRET_SHAPES: Record<string, RegExp> = {
  'private-key': /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  'gitlab-pat': /glpat-[0-9A-Za-z_-]{20}/,
  'provider-key': /\bsk-(?:ant-)?[A-Za-z0-9-]{20,}/,
  'slack-token': /xox[bpas]-[0-9A-Za-z-]{10,}/,
  'aws-key-id': /AKIA[0-9A-Z]{16}/,
  'gateway-token': /aiw1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}/,
  bearer: /bearer [A-Za-z0-9._~+/=-]{16,}/i,
  'secret-assignment':
    /(?<![A-Za-z0-9])(?:(?:access|refresh|id|csrf|auth)[_-]?token|token|(?:api|secret)[_-]?key|secret|password|passwd)["']?\s*[:=]\s*["']?(?!<|\$\{|changeme|example|dummy|x{3,}|\*{3,})[A-Za-z0-9._~+/=-]{16,}/i,
}

/** The credential shapes a page carries, code blocks included (a token in a code block still leaks). */
export function secretProblems(content: string): string[] {
  return Object.entries(SECRET_SHAPES)
    .filter(([, re]) => re.test(content))
    .map(
      ([name]) =>
        `the page carries a ${name} shaped credential; documentation never holds secret material`,
    )
}

// ---------------- doc-claims
const CODE_PATH = /`([A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+\.[A-Za-z0-9]+)`/g

/** Repository paths the page cites in inline code (`src/a/b.ts`). */
export const citedPaths = (content: string): string[] => [
  ...new Set([...content.matchAll(CODE_PATH)].map((m) => m[1])),
]
