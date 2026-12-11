import { DEFAULT_SHAPES } from '../../edges/ext/ports/gitlab/credential-scan'

// MGW filter (MGW.md L3.3, D-13.7, K-308, Q-029): PII detection for pseudonymisation, redaction,
// the credential tripwire and the response-side reversal. Pure functions; the pseudonym store is
// the gateway's. ponytail: runs on the event loop, not a 2-thread worker pool; move it to
// worker_threads if FF-20 shows filter time in the API p95.

export type PiiKind = 'email' | 'phone' | 'account' | 'person'

export const DETECTOR_VERSION = 'mgw-filter-1'

const LABEL: Record<PiiKind, string> = {
  email: 'EMAIL',
  phone: 'PHONE',
  account: 'ACCOUNT',
  person: 'PERSON',
}
const KIND_OF_LABEL: Record<string, PiiKind> = {
  EMAIL: 'email',
  PHONE: 'phone',
  ACCOUNT: 'account',
  PERSON: 'person',
}

export const PSEUDONYM_RE = /<(EMAIL|PHONE|ACCOUNT|PERSON)_(\d+)>/g

export function pseudonymOf(kind: PiiKind, n: number): string {
  return `<${LABEL[kind]}_${n}>`
}

export function kindOfPseudonym(p: string): PiiKind | null {
  const m = /^<([A-Z]+)_\d+>$/.exec(p)
  return m ? (KIND_OF_LABEL[m[1]] ?? null) : null
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
const PHONE_RE = /(?<![\w+])(?:\+|0)[\d ()\-/]{7,}\d(?!\w)/g
const IBAN_RE = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g
const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g

function ibanValid(raw: string): boolean {
  const s = raw.replace(/ /g, '')
  const moved = s.slice(4) + s.slice(0, 4)
  let rem = 0
  for (const ch of moved) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55)
    for (const d of v) rem = (rem * 10 + Number(d)) % 97
  }
  return rem === 1
}

export function normalise(kind: PiiKind, original: string): string {
  if (kind === 'email') return original.toLowerCase()
  if (kind === 'phone') return original.replace(/[^\d+]/g, '')
  if (kind === 'account') return original.replace(/ /g, '').toUpperCase()
  return original.trim()
}

export interface PiiHit {
  kind: PiiKind
  original: string
  start: number
  end: number
}

/** Every PII span in `text`, non-overlapping, in order. */
export function detectPii(text: string): PiiHit[] {
  const hits: PiiHit[] = []
  const take = (re: RegExp, kind: PiiKind, ok: (s: string) => boolean = () => true): void => {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0
      const end = start + m[0].length
      if (!ok(m[0])) continue
      if (hits.some((h) => start < h.end && end > h.start)) continue
      hits.push({ kind, original: m[0], start, end })
    }
  }
  take(EMAIL_RE, 'email')
  take(IBAN_RE, 'account', ibanValid)
  take(PHONE_RE, 'phone', (s) => {
    const digits = s.replace(/\D/g, '').length
    return digits >= 9 && digits <= 15
  })
  return hits.sort((a, b) => a.start - b.start)
}

export const piiKey = (kind: PiiKind, original: string): string =>
  `${kind}\u0000${normalise(kind, original)}`

/** Replaces each detected span with its pseudonym from `map` (keyed by piiKey); returns count applied. */
export function applyPseudonyms(
  text: string,
  map: ReadonlyMap<string, string>,
): { text: string; applied: number } {
  const hits = detectPii(text)
  if (hits.length === 0) return { text, applied: 0 }
  let out = ''
  let at = 0
  let applied = 0
  for (const h of hits) {
    const p = map.get(piiKey(h.kind, h.original))
    if (!p) continue
    out += text.slice(at, h.start) + p
    at = h.end
    applied++
  }
  return { text: out + text.slice(at), applied }
}

/** Redaction (replaced, not mapped). */
export function redact(text: string): string {
  return text.replace(IPV4_RE, '<IP>')
}

// RNR's Attempt token shape (runner/rnr/server/attempt-tokens.ts: wbr_ / wbm_ + 32 bytes base64url).
export const SCOPED_TOKEN_RE = /wb[rm]_[A-Za-z0-9_-]{43}/g

const TRIPWIRES: Record<string, RegExp> = {
  ...DEFAULT_SHAPES.content,
  jwt: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  'anthropic-key': /sk-ant-[A-Za-z0-9_-]{20,}/g,
}

/**
 * The first tripwire pattern found in the final bytes, by name (never the value). `allowLoginToken`
 * skips Anthropic OAuth login tokens (the Attempt's own CLI subscription login, K-308 exception).
 */
export function tripwire(text: string, allowLoginToken = false): string | null {
  for (const [name, re] of Object.entries(TRIPWIRES)) {
    for (const m of text.matchAll(
      new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'),
    )) {
      if (allowLoginToken && m[0].startsWith('sk-ant-oat')) continue
      return name
    }
  }
  return null
}

/** Scoped tokens present in the bytes (the gateway checks which belong to another Attempt). */
export function scopedTokensIn(text: string): string[] {
  return [...new Set(text.match(SCOPED_TOKEN_RE) ?? [])]
}

export function reverse(text: string, back: ReadonlyMap<string, string>): string {
  if (back.size === 0) return text
  return text.replace(PSEUDONYM_RE, (p) => back.get(p) ?? p)
}

/** Streaming reversal: holds back a trailing `<...` that may still become a pseudonym. */
export class StreamReverser {
  private pending = ''
  constructor(private readonly back: ReadonlyMap<string, string>) {}

  push(delta: string): string {
    const s = this.pending + delta
    const lt = s.lastIndexOf('<')
    if (lt >= 0 && s.indexOf('>', lt) < 0 && s.length - lt < 24) {
      this.pending = s.slice(lt)
      return reverse(s.slice(0, lt), this.back)
    }
    this.pending = ''
    return reverse(s, this.back)
  }

  flush(): string {
    const s = this.pending
    this.pending = ''
    return reverse(s, this.back)
  }
}

/** Strict detector for the outbound sample: PII kinds still present after filtering. */
export function strictSample(text: string): Record<string, number> {
  const kinds: Record<string, number> = {}
  for (const h of detectPii(text)) kinds[h.kind] = (kinds[h.kind] ?? 0) + 1
  return kinds
}
