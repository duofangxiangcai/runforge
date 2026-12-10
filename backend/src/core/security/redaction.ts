import { escapeRegExp } from '../util/escape-regexp'
// REQ-0037: configured secret material must be wiped from **every single** captured output, tool
// result and journal entry. A single attempt persists large amounts of command output verbatim, and
// that is the easiest place to write credentials into the database and the audit log — which is why
// redaction is a single pure function that runs once **before** the write to the database, and is
// unit-testable.
//
// Two layers: the literal secret values known from the configuration (the most reliable ones), plus
// gitleaks-style patterns (the ones it did not tell us about, but whose shape is recognizable).

export const REDACTED = '[REDACTED]'

// The character class a credential value is drawn from: base64url AND standard base64, so a token
// whose first sixteen characters happen to contain `+`, `/` or `=` is not silently skipped. That was
// most of them — `[A-Za-z0-9._-]` matched only up to the first base64 symbol, fell short of the
// `{16,}` bound, and the whole token was then persisted verbatim.
const SECRET_CHARS = '[A-Za-z0-9._~+/=-]'

// Keys whose VALUE is a credential by convention. Only the value is replaced (see the lookbehind
// below), never the key: the audit timeline is the main consumer of these patterns
// (`core/audit/audit-detail.ts` builds its redactor with no literal secrets at all), and
// `api_key=[REDACTED]` is diagnosable where a bare `[REDACTED]` is not.
//
// The `…[_-]?…` spellings are spelled out because a bare `token` alternative alone cannot reach
// `accesstoken` or `apikey`, and a bare `key` alternative would be far too broad to add.
//
// KNOWN, and the reason this list keeps growing: it is a denylist. `client_secret` and
// `private_token` fall out of the `secret` / `token` alternatives for free, but every genuinely new
// word has to be added by hand. The structural fix is a generic
// `[A-Za-z_-]*(?:token|key|secret|password)` key; that is a behaviour change of its own size — it
// would start redacting `mysecret:`, which these rules deliberately leave intact — and belongs in
// its own task, not in a widening done alongside something else.
const SECRET_KEYS =
  '(?:(?:access|refresh|id|csrf|auth)[_-]?token|token|(?:api|secret)[_-]?key|secret|password|passwd)'

// Guards the LEFT edge of the key. Not `\b`: `_` is a word character, so a word boundary never sits
// between `refresh` and `token`, and `refresh_token=` / `csrf_token=` / `id_token=` were therefore
// unreachable for the bare `token` alternative — an OAuth refresh token outliving the access token
// the rule did cover, landing verbatim in the audit timeline. A non-alphanumeric lookbehind admits
// `_` and `-` as separators while still refusing `mysecret:`, where the key is only the tail of an
// ordinary word.
const KEY_LEFT_EDGE = '(?<![A-Za-z0-9])'

const PATTERNS: RegExp[] = [
  // Private key blocks (multi-line, ahead of the other rules so that line-by-line rules do not chop
  // them up). Case-insensitive: `-----BEGIN private key-----` is the same credential, and openssl
  // and several client libraries emit exactly that.
  //
  // KNOWN GAP, deliberate: a BEGIN header whose END marker was clipped off (truncated tool output)
  // still goes unredacted. Matching to end-of-text instead would redact the rest of the journal
  // entry, which on a log whose only redaction is these patterns costs more than it buys.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi,
  // Bearer headers. Case-insensitive, because `bearer ` from a hand-written curl is the same token.
  new RegExp(`(?<=bearer )${SECRET_CHARS}{16,}`, 'gi'),
  // Key/value credentials: `token=…`, `api_key: …`, `"access_token": "…"`, `secret: …`, quoted or
  // not. The key, its quotes and the separator sit in a lookbehind so the replacement covers the
  // secret alone.
  //
  // KNOWN GAP, deliberate: the value has to be one unbroken run of 16+ credential characters. That
  // is what keeps `The secret: do not tell anyone` intact, and the price is that a `secret:`
  // followed by a single long unbroken word is redacted whether or not it was a credential.
  new RegExp(`(?<=${KEY_LEFT_EDGE}${SECRET_KEYS}["']?\\s*[:=]\\s*["']?)${SECRET_CHARS}{16,}`, 'gi'),
  // Common credential prefixes: GitLab PAT, AWS access key, Anthropic key
  /glpat-[A-Za-z0-9_-]{16,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /sk-ant-[A-Za-z0-9-]{16,}/g,
  // Model gateway tokens (core/ai-provider/tokens.ts, I-19): `aiw1.<base64url payload>.<hex hmac>`.
  // By shape rather than by value, so every token is covered, minted here or not, live or expired.
  /aiw1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}/g,
]

export function buildRedactor(secrets: string[]): (text: string) => string {
  // ONE alternation, not one pass per secret. A pass per secret re-reads what the previous pass
  // wrote, and the placeholder is ordinary text: `[REDACTED]` contains `RED`, `ACT` and `ED`, so a
  // configured secret spelled like any of those rewrote an earlier replacement into
  // `[RE[REDACTED]ED]` — and the corrupted line is what reaches the journal and the audit timeline,
  // which is the record of the run rather than a cosmetic problem. A single pass never revisits its
  // own output, so no secret can reach inside a placeholder.
  //
  // NO minimum-length filter, deliberately, and it was the obvious alternative. Skipping a short
  // secret does stop it matching everywhere — but it stops by NOT REDACTING something an operator
  // configured as secret material, which is the one failure this module exists to prevent, and it
  // fails silently. A one- or two-character secret is a misconfiguration, and redacting everything
  // is how an operator finds out about it within one run; leaking it is how nobody does.
  //
  // Longest first, so that where two configured secrets overlap the longer one wins the position:
  // the regex engine tries alternatives left to right at each index.
  const literals = [...new Set(secrets.map((s) => s.trim()).filter((s) => s.length > 0))].sort(
    (a, b) => b.length - a.length,
  )
  const literalPattern = literals.length
    ? new RegExp(literals.map(escapeRegExp).join('|'), 'g')
    : null

  return (text: string): string => {
    let out = literalPattern === null ? text : text.replace(literalPattern, REDACTED)
    for (const re of PATTERNS) out = out.replace(re, REDACTED)
    return out
  }
}
