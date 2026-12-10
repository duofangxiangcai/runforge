import { buildRedactor } from '../security/redaction'
import { errorMessage } from '../util/error-message'

// What an `outcome: 'error'` audit row is allowed to carry.
//
// The audit `detail` is NOT a log line. It is (1) persisted verbatim into a Postgres `jsonb` column
// by `audit.store.ts` (durable, unbounded retention) and (2) surfaced as `ActivityRecord.reason` by
// `activity.ts`, served over HTTP by `GET /api/activity/record/:id` and `/trace/:id` — scoped only by
// actor. So whatever an arbitrary `Error.message` happens to contain becomes durable and readable.
//
// `govern()` is the shared envelope for projects, handoff, mr-review, terminal, diagram, commit-tag,
// relay and activity (~80 call sites), and at least one of those paths carries genuinely untrusted
// text: `http-frappe-rest-client.ts` interpolates the remote Frappe exception into its message, and
// Frappe routinely echoes document field values (ticket bodies, person names, addresses) back.
//
// This is the ONE place that decides what survives into the row. Three content-agnostic controls,
// because the choke point cannot tell an authored message from an upstream-derived one:
//
//   1. Secret redaction — delegated to the repo's single redactor (`core/security/redaction`),
//      the same gitleaks-style patterns already applied on the runner, collector and sweep paths.
//      Not re-implemented here: there is one redactor.
//   2. Email scrub — the one PII shape that is reliably pattern-matchable, and the shape Frappe
//      leaks most (its `User` doctype is keyed by address). Deliberately NOT part of the shared
//      secret redactor: an address is not a credential, and the runner paths want it left alone.
//   3. A hard length bound — caps a Frappe/stack-trace echo that would otherwise persist an entire
//      document body. This bounds VOLUME; it does not make prose safe (see the honest limit below).
//
// HONEST LIMIT: none of this covers ordinary prose PII — a person's name is not a pattern. A short
// upstream message whose first 200 characters name a person still lands in the row. Closing that
// needs a provenance signal at the call sites (mark which operations may surface upstream text, and
// reduce those to `errorClass` + `runId`), which is a cross-module change, not a choke-point one.
//
// What is given back for the debuggability the bound removes: `errorClass`, plus an explicit
// `truncated` marker and the original length so nobody mistakes a clipped message for a whole one.
// The full text is deliberately recorded NOWHERE ELSE — no shadow log sink — because a second copy
// would just move the durable leak rather than remove it. The thrown error itself is re-thrown
// untouched, so the caller that made the call still sees the raw message synchronously.

export const AUDIT_MESSAGE_MAX = 200
export const AUDIT_TRUNCATION_MARK = '…[truncated]'
export const REDACTED_EMAIL = '[REDACTED-EMAIL]'

// Pattern-only: `govern` has no secret inventory injected, so this catches credential SHAPES
// (glpat-, AKIA, sk-ant-, `Bearer …`, PEM blocks), not configured literal values. If a secret source
// is ever wired into core, pass it here — `buildRedactor` already takes the literals.
const redactSecrets = buildRedactor([])

// Runs AFTER redactSecrets on purpose: by then a URL userinfo credential is already `[REDACTED]`,
// and `]` cannot be part of an email local-part, so this can no longer chew into the marker.
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

// Postgres rejects U+0000 inside jsonb. A NUL arriving from binary stderr would make `persist()`
// throw, and `enqueue()` swallows write-behind failures — i.e. the audit row would vanish silently.
// An audit that loses rows on adversarial input is worse than one that loses a byte.
// (split/join, not a regex literal: `no-control-regex` rightly objects to a literal NUL.)
const NUL = '\u0000'

// Never end a slice on a lone high surrogate: `JSON.stringify` would emit an unpaired `\ud8xx`,
// which Postgres also refuses in jsonb — the same silent-row-loss failure as the NUL above.
function sliceWithoutSplittingSurrogate(text: string, max: number): string {
  const last = text.charCodeAt(max - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max
  return text.slice(0, end)
}

// How much text the content controls are allowed to see. NOT the output bound — that is
// AUDIT_MESSAGE_MAX below, and it stays where it is.
//
// EMAIL's character class `[A-Za-z0-9.-]` contains `.` and is immediately followed by the literal
// `\.`, so the two overlap: on a run of `a.a.a…` that never completes a match the engine re-tries
// every split, at a cost quadratic in the length. `raw` here is an arbitrary thrown message — it can
// carry an HTTP response body or a subprocess's stderr — so its length is not ours to assume.
//
// Bounding here rather than hardening the pattern is deliberate: the pattern is not wrong, the
// unbounded input is. And nothing downstream keeps more than AUDIT_MESSAGE_MAX characters anyway, so
// scrubbing a megabyte in order to throw all but 200 characters away was already pure cost with an
// adversarial worst case attached to it.
//
// The 20x headroom over AUDIT_MESSAGE_MAX is not arbitrary: redaction REPLACES matches, and a marker
// like `[REDACTED]` can be longer than what it replaces, so clamping too close to the output bound
// could drop text that scrubbing would have shifted back inside it.
const SCRUB_INPUT_MAX = AUDIT_MESSAGE_MAX * 20

// The content controls (1 and 2 above, plus the NUL strip), separated from the length bound because
// the read path needs them WITHOUT it — see sanitizeStoredDetail.
function scrubContent(raw: string): string {
  const bounded =
    raw.length > SCRUB_INPUT_MAX ? sliceWithoutSplittingSurrogate(raw, SCRUB_INPUT_MAX) : raw
  return redactSecrets(bounded).replace(EMAIL, REDACTED_EMAIL).split(NUL).join('')
}

// What `originalLength` should report. Normally that is the scrubbed length (redaction changes it,
// and the scrubbed text is what the bound was applied to). But when the input was clamped before
// scrubbing, the scrubbed length IS the clamp rather than the truth — and this field exists to say
// "the original was much bigger than what you are reading", so a clamp must not shrink that signal.
function originalLengthOf(raw: string, scrubbed: string): number {
  return raw.length > SCRUB_INPUT_MAX ? raw.length : scrubbed.length
}

export function sanitizeAuditMessage(raw: string): {
  message: string
  truncated: boolean
  originalLength: number
} {
  const scrubbed = scrubContent(raw)
  if (scrubbed.length <= AUDIT_MESSAGE_MAX) {
    return { message: scrubbed, truncated: false, originalLength: scrubbed.length }
  }
  return {
    message: sliceWithoutSplittingSurrogate(scrubbed, AUDIT_MESSAGE_MAX) + AUDIT_TRUNCATION_MARK,
    truncated: true,
    originalLength: originalLengthOf(raw, scrubbed),
  }
}

// The READ-side twin of sanitizeErrorDetail, applied to a `detail` object coming back OUT of the
// durable table.
//
// Why it has to exist: everything above only runs when THIS build writes a row. Every row already in
// the Postgres `audit` table predates it, `AuditStore.hydrate()` loads all of them into the in-memory
// mirror at bootstrap, and `activity.ts` serves `detail.message` from that mirror as
// `ActivityRecord.reason` over `GET /api/activity/record/:id` and `/trace/:id`. A human ruling on
// 2026-08-05 chose read-side erasure over a backfill, so the column keeps the bytes and the HTTP
// surface stops emitting them.
//
// HONEST LIMIT, and it is the same one the write side has plus one more: the durable column is
// UNCHANGED. Anything that reads the `audit` table by another route — psql, a BI tool, a future
// service, a database backup — still sees the original text. This closes the application's read
// surface, not the data at rest. The ordinary-prose-PII limit above applies here identically.
//
// IDEMPOTENT BY CONSTRUCTION, which is the hard part. A row written by the current build is already
// sanitised and may already end in `…[truncated]`, and on the read path there is nothing that
// distinguishes it from a pre-existing raw row. So the length bound keys off the message itself: a
// message that already carries the marker is allowed the marker's own length on top of the maximum,
// and re-bounding strips the existing marker instead of stacking a second one. Existing `truncated` /
// `originalLength` bookkeeping is preserved rather than recomputed — recomputing would overwrite the
// TRUE original length with the clipped one on every read.
export function sanitizeStoredDetail(
  detail?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (detail === undefined || detail === null) return undefined
  let out = detail
  // The error message, and an agent search's query (`gateway/kb-search-audit.ts`): both are free text
  // that reached the row from outside this build's control, and both are served back over HTTP.
  for (const field of STORED_TEXT_FIELDS) {
    const bounded = boundStoredText(detail[field])
    if (bounded === undefined) continue
    out = { ...out, [field]: bounded.text }
    // `originalLength` stays the MESSAGE's bookkeeping, as the write side writes it; a cut query
    // says so through the shared flag alone.
    if (bounded.originalLength !== undefined) {
      out =
        field === 'message'
          ? { ...out, truncated: true, originalLength: bounded.originalLength }
          : { ...out, truncated: true }
    }
  }
  return out
}

// The detail fields the read side scrubs. A detail with none of them as a string is returned as it
// is: inventing a key here would change the shape of every row that does not carry one.
const STORED_TEXT_FIELDS = ['message', 'query'] as const

// One stored text field through the content controls and the bound, or `undefined` when it needs no
// change (or is not a string at all). `originalLength` is set only when the bound cut it.
function boundStoredText(raw: unknown): { text: string; originalLength?: number } | undefined {
  if (typeof raw !== 'string') return undefined
  const scrubbed = scrubContent(raw)
  const marked = scrubbed.endsWith(AUDIT_TRUNCATION_MARK)
  // The bound is applied on the text's own evidence, NOT on `detail.truncated`: that flag is
  // caller-supplied data from a row this build did not write, so trusting it would let a wrong flag
  // wave a 5000-character body straight through.
  if (scrubbed.length <= AUDIT_MESSAGE_MAX + (marked ? AUDIT_TRUNCATION_MARK.length : 0)) {
    return scrubbed === raw ? undefined : { text: scrubbed }
  }
  // No need to strip an existing marker before slicing, and this was measured rather than assumed:
  // reaching this branch requires `length > AUDIT_MESSAGE_MAX + AUDIT_TRUNCATION_MARK.length`, so a
  // trailing marker always starts past `AUDIT_MESSAGE_MAX` and the slice drops it. Exactly one
  // marker is the property the spec pins, not the way of getting there.
  return {
    text: sliceWithoutSplittingSurrogate(scrubbed, AUDIT_MESSAGE_MAX) + AUDIT_TRUNCATION_MARK,
    originalLength: originalLengthOf(raw, scrubbed),
  }
}

// `errorMessage` guards `String(err)` but reads `err.message` bare, so an Error subclass with a
// throwing `message` getter still threw. This runs INSIDE `GovernanceService.govern`'s catch block: a
// throw here replaces the original error and loses the `outcome: 'error'` row, the one row that
// records the failure. A thrown plain object carrying a `message` is preferred over the
// `[object Object]` that `String()` flattens it to.
function describeThrow(err: unknown): string {
  try {
    if (err && typeof err === 'object' && !(err instanceof Error)) {
      const message = (err as { message?: unknown }).message
      if (typeof message === 'string' && message !== '') return message
    }
    return errorMessage(err)
  } catch {
    return 'unstringifiable error'
  }
}

// Build the `detail` of an `outcome: 'error'` audit row from a thrown value.
export function sanitizeErrorDetail(err: unknown): Record<string, unknown> {
  const raw = describeThrow(err)
  const errorClass =
    err instanceof Error ? (err.constructor?.name ?? 'Error') : `non-error:${typeof err}`
  const { message, truncated, originalLength } = sanitizeAuditMessage(raw)
  return truncated ? { message, errorClass, truncated, originalLength } : { message, errorClass }
}
