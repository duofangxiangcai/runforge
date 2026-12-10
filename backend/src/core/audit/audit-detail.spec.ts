import {
  AUDIT_MESSAGE_MAX,
  AUDIT_TRUNCATION_MARK,
  REDACTED_EMAIL,
  sanitizeAuditMessage,
  sanitizeErrorDetail,
  sanitizeStoredDetail,
} from './audit-detail'
import { REDACTED } from '../security/redaction'

describe('sanitizeAuditMessage', () => {
  it('redacts a credential embedded in a clone URL but keeps the rest readable', () => {
    const { message } = sanitizeAuditMessage(
      'git clone failed: https://oauth2:glpat-AAAABBBBCCCCDDDDEEEE@gitlab.example.internal/workbench-demo/x.git exited 128',
    )
    expect(message).not.toContain('glpat-AAAABBBBCCCCDDDDEEEE')
    expect(message).toContain(REDACTED)
    // Redaction must not cost the operator the part that says what actually happened.
    expect(message).toContain('git clone failed')
    expect(message).toContain('exited 128')
  })

  it('scrubs an email address without mangling the secret marker next to it', () => {
    // The `[REDACTED]@host` shape is what a redacted URL userinfo leaves behind; a naive email pass
    // would eat into the marker and produce `[[REDACTED-EMAIL]`.
    expect(sanitizeAuditMessage('assigned to zhang.wei@example.de already').message).toBe(
      `assigned to ${REDACTED_EMAIL} already`,
    )
    expect(
      sanitizeAuditMessage('https://oauth2:glpat-AAAABBBBCCCCDDDDEEEE@gitlab.example.internal/x')
        .message,
    ).toBe(`https://oauth2:${REDACTED}@gitlab.example.internal/x`)
  })

  it('bounds an upstream body echo and says so instead of silently clipping', () => {
    const raw = 'ERPNext 500: ' + 'customer record line; '.repeat(200)
    const out = sanitizeAuditMessage(raw)
    expect(out.truncated).toBe(true)
    expect(out.originalLength).toBe(raw.length)
    expect(out.message).toHaveLength(AUDIT_MESSAGE_MAX + AUDIT_TRUNCATION_MARK.length)
    expect(out.message.endsWith(AUDIT_TRUNCATION_MARK)).toBe(true)
    // The head — where the operator's diagnosis lives — survives.
    expect(out.message.startsWith('ERPNext 500: ')).toBe(true)
  })

  it('leaves a short authored refusal exactly as written', () => {
    const raw = 'kb.ask: unknown plugin KB "nope" — CLI mode is available for: pk'
    expect(sanitizeAuditMessage(raw)).toEqual({
      message: raw,
      truncated: false,
      originalLength: raw.length,
    })
  })

  it('strips NUL and never ends a truncation on a lone surrogate', () => {
    // Both would make `JSON.stringify` emit something Postgres refuses in jsonb; `persist()` would
    // throw and `enqueue()` would swallow it — the audit row would disappear without a trace.
    expect(sanitizeAuditMessage('bad\u0000byte').message).toBe('badbyte')

    // Land an astral character (a surrogate PAIR) exactly across the cut.
    const raw = 'x'.repeat(AUDIT_MESSAGE_MAX - 1) + '😀tail'
    const { message } = sanitizeAuditMessage(raw)
    const body = message.slice(0, -AUDIT_TRUNCATION_MARK.length)
    const lastCode = body.charCodeAt(body.length - 1)
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)
    expect(JSON.parse(JSON.stringify({ m: message })).m).toBe(message)
  })
})

describe('sanitizeErrorDetail', () => {
  class RelayConflictError extends Error {}

  it('records the error class so a redacted/clipped row is still classifiable', () => {
    expect(sanitizeErrorDetail(new RelayConflictError('nope'))).toEqual({
      message: 'nope',
      errorClass: 'RelayConflictError',
    })
  })

  it('handles a thrown non-Error without pretending it was one', () => {
    expect(sanitizeErrorDetail('plain string')).toEqual({
      message: 'plain string',
      errorClass: 'non-error:string',
    })
  })

  it('omits the truncation bookkeeping when nothing was truncated', () => {
    const detail = sanitizeErrorDetail(new Error('short'))
    expect(detail).not.toHaveProperty('truncated')
    expect(detail).not.toHaveProperty('originalLength')
  })

  // The only caller is `GovernanceService.govern`, and it calls this INSIDE its own catch block. A
  // sanitiser that throws there replaces the original error on the way out AND loses the
  // `outcome: 'error'` row entirely — the one row that records the failure. So stringifying a thrown
  // value must itself never throw, the guarantee `write-gate.service.ts`'s `describeThrow` already
  // states for the same reason.
  it('survives a thrown value whose toString throws', () => {
    const hostile = {
      toString() {
        throw new Error('gotcha')
      },
    }
    expect(() => sanitizeErrorDetail(hostile)).not.toThrow()
    expect(sanitizeErrorDetail(hostile)).toEqual({
      message: 'unstringifiable error',
      errorClass: 'non-error:object',
    })
  })

  it('survives a thrown value whose Symbol.toPrimitive throws', () => {
    const hostile = {
      [Symbol.toPrimitive]() {
        throw new Error('gotcha')
      },
    }
    expect(() => sanitizeErrorDetail(hostile)).not.toThrow()
  })

  it('survives an Error subclass whose message getter throws', () => {
    class HostileError extends Error {
      override get message(): string {
        throw new Error('gotcha')
      }
    }
    const detail = sanitizeErrorDetail(new HostileError())
    expect(detail).toEqual({ message: 'unstringifiable error', errorClass: 'HostileError' })
  })

  // A thrown plain object carrying a `message` is flattened to `[object Object]` by `String()`,
  // losing the only diagnostic text the row would have had.
  it('prefers a thrown non-Error object own message over [object Object]', () => {
    expect(sanitizeErrorDetail({ message: 'upstream said no' })).toEqual({
      message: 'upstream said no',
      errorClass: 'non-error:object',
    })
  })
})

// §3.1 of the branch handoff, and the largest gap the final review left open. The write-side
// sanitiser above only ever runs on rows this build appends. Every row already in the Postgres
// `audit` table was written before it existed, and `AuditStore.hydrate()` loads all of them into the
// in-memory mirror at bootstrap, from where `activity.ts` serves them as `ActivityRecord.reason` over
// `GET /api/activity/record/:id` and `/trace/:id`. A human ruling on 2026-08-05 chose READ-SIDE
// ERASURE over a backfill: the production database is not touched.
//
// Idempotence is the crux, not a nicety. A row written by the CURRENT build is already sanitised and
// already carries `…[truncated]`; scrubbing it a second time must not truncate the truncation marker
// or double it, because on the read path there is no way to tell the two vintages apart.
describe('sanitizeStoredDetail', () => {
  it('scrubs a credential a pre-existing row persisted verbatim', () => {
    const out = sanitizeStoredDetail({
      message: 'Frappe said: token glpat-AAAABBBBCCCCDDDDEEEE rejected',
      errorClass: 'HttpError',
    })
    expect(out?.message).not.toContain('glpat-AAAABBBBCCCCDDDDEEEE')
    expect(out?.message).toContain(REDACTED)
    expect(out?.errorClass).toBe('HttpError')
  })

  it('scrubs an email address a pre-existing row persisted verbatim', () => {
    const out = sanitizeStoredDetail({ message: 'user lorin.luo@example.com not permitted' })
    expect(out?.message).not.toContain('lorin.luo@example.com')
    expect(out?.message).toContain(REDACTED_EMAIL)
  })

  it('bounds a pre-existing row that persisted an entire document body', () => {
    const raw = 'x'.repeat(5000)
    const out = sanitizeStoredDetail({ message: raw })
    expect(out?.message).toHaveLength(AUDIT_MESSAGE_MAX + AUDIT_TRUNCATION_MARK.length)
    // The bookkeeping the write side adds, so a clipped message is never mistaken for a whole one.
    expect(out?.truncated).toBe(true)
    expect(out?.originalLength).toBe(5000)
  })

  // The bound must key off the message, not off `detail.truncated`: that flag is data from a row this
  // build did not write, so a wrong one would wave a whole document body straight through.
  it('bounds a long message even when the row claims it was already truncated', () => {
    const out = sanitizeStoredDetail({ message: 'w'.repeat(5000), truncated: true })
    expect(out?.message).toHaveLength(AUDIT_MESSAGE_MAX + AUDIT_TRUNCATION_MARK.length)
    expect(out?.originalLength).toBe(5000)
  })

  it('is idempotent: re-scrubbing an already-sanitised row changes nothing', () => {
    const once = sanitizeStoredDetail({ message: 'y'.repeat(5000) })
    const twice = sanitizeStoredDetail(once)
    expect(twice).toEqual(once)
    // Specifically: exactly one marker, and the length did not creep.
    expect(String(twice?.message).match(/…\[truncated\]/g)).toHaveLength(1)
  })

  // The adversarial shape the marker allowance opens up: a stored message that ALREADY ends in the
  // marker and is still far too long. Re-bounding must strip the existing marker rather than stack a
  // second one — otherwise every read appends another and the field grows without bound.
  it('does not stack a second marker when re-bounding an already-marked long message', () => {
    const out = sanitizeStoredDetail({ message: 'v'.repeat(5000) + AUDIT_TRUNCATION_MARK })
    expect(out?.message).toHaveLength(AUDIT_MESSAGE_MAX + AUDIT_TRUNCATION_MARK.length)
    expect(String(out?.message).match(/…\[truncated\]/g)).toHaveLength(1)
    expect(sanitizeStoredDetail(out)).toEqual(out)
  })

  it('agrees with the write side on a message that needs no change', () => {
    const written = sanitizeErrorDetail(new Error('gate refused: 0 commits'))
    expect(sanitizeStoredDetail(written)).toEqual(written)
  })

  it('agrees with the write side on a message that gets truncated', () => {
    const long = 'boundary probe ' + 'z'.repeat(5000)
    expect(sanitizeStoredDetail({ message: long })).toEqual({
      ...sanitizeErrorDetail(new Error(long)),
      errorClass: undefined,
    })
  })

  it('leaves a detail that carries no message alone, rather than inventing one', () => {
    const detail = { refusals: 2, sources: ['ai-first'] }
    expect(sanitizeStoredDetail(detail)).toEqual(detail)
  })

  // An agent's `kb.search` row keeps the QUERY on its detail, not a message, and the query is
  // text the agent wrote from whatever it had read: the same read-side controls apply to it.
  it('scrubs and bounds a stored search query the way it does a message', () => {
    const out = sanitizeStoredDetail({
      query: `token glpat-AAAABBBBCCCCDDDDEEEE of lorin.luo@example.com ${'q'.repeat(5000)}`,
      hits: ['confluence://a#x'],
    })
    expect(out?.query).not.toContain('glpat-AAAABBBBCCCCDDDDEEEE')
    expect(out?.query).not.toContain('lorin.luo@example.com')
    expect(out?.query).toHaveLength(AUDIT_MESSAGE_MAX + AUDIT_TRUNCATION_MARK.length)
    expect(out?.truncated).toBe(true)
    expect(out?.hits).toEqual(['confluence://a#x'])
    expect(sanitizeStoredDetail(out)).toEqual(out)
  })

  it('leaves a clean stored search query and its row exactly as they were', () => {
    const detail = { query: 'counter reset', hits: ['confluence://a#x'] }
    expect(sanitizeStoredDetail(detail)).toBe(detail)
  })

  it('passes through undefined, and never throws on a hostile stored shape', () => {
    expect(sanitizeStoredDetail(undefined)).toBeUndefined()
    // `null` is not in the parameter type, but it IS what node-pg hands back for an empty jsonb
    // column, and this function is exported — a caller reading the column directly rather than
    // through `toEntry` (which coalesces) would pass one. Reaching `null.message` would crash a read
    // path, so the guard is deliberate and pinned here rather than left unreachable.
    expect(sanitizeStoredDetail(null as unknown as undefined)).toBeUndefined()
    for (const bad of [
      { message: 42 },
      { message: null },
      { message: { nested: 'object' } },
      { message: ['a', 'b'] },
      { message: 'ok', truncated: 'not-a-boolean' },
    ]) {
      expect(() => sanitizeStoredDetail(bad as Record<string, unknown>)).not.toThrow()
    }
  })
})

// In `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}` the `.` sits both inside the character class
// and in the literal `\.` that follows it, so the two overlap: a run of `a.a.a…` that never
// completes a match makes the engine re-try every split, at a cost quadratic in the input length.
// And `raw` is an arbitrary thrown message - it can carry an HTTP response body or a subprocess's
// stderr - so its length is not ours to assume.
//
// These two pin the fix: the input is clamped BEFORE the content controls run (so length no longer
// drives cost), and `originalLength` still reports the truth - that field exists to say "the
// original was much bigger than what you are reading", and a clamp must not shrink that signal.
describe('sanitizeAuditMessage - the input is bounded before scrubbing', () => {
  const adversarial = (n: number) => 'x@' + 'a.'.repeat(n)

  it('completes in reasonable time on a very long adversarial input', () => {
    const raw = adversarial(60_000) // ~120k characters
    const started = Date.now()
    const out = sanitizeAuditMessage(raw)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(out.truncated).toBe(true)
  })

  it('still reports the true original length once the input is clamped', () => {
    const raw = 'y'.repeat(50_000)
    expect(sanitizeAuditMessage(raw).originalLength).toBe(50_000)
  })
})
