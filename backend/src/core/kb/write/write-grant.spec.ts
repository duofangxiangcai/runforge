import { createHmac } from 'node:crypto'
import type { WriteGrantPayload } from './write-shapes'
import {
  GRANT_TRAILER,
  SingleUseGrants,
  grantTrailerLine,
  readGrantTrailers,
  signWriteGrant,
  verifyWriteGrant,
  verifyWriteReceipt,
  writeReceipt,
} from './write-grant'

const SECRET = 'kb-write-test-secret'
// The receipt is signed over the page as well as the wiki and the draft (plan decision 3), so every
// case below names a page, and two of them name a second page in the same wiki: that pair is what
// the binding is for.
const PAGE = 'guidelines/node.md'
const OTHER_PAGE = 'guidelines/security.md'

const payload: WriteGrantPayload = {
  chain: 'chain-7',
  draftId: '9f2c1b',
  purpose: 'wiki-write',
  exp: 2_000,
}

// Signs an arbitrary body with the grant's own material, so a test can reach the parsing steps that
// sit BEHIND the signature check. Without it every malformed-payload case would be indistinguishable
// from a bad signature, and the test would pass for the wrong reason.
function signBody(body: string, secret: string): string {
  return `${body}.${createHmac('sha256', secret).update(body).digest('hex')}`
}

function bodyOf(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

// A payload with one field simply absent, which is what an old or a hand-rolled token looks like.
// Absent rather than undefined: JSON.stringify drops an undefined value anyway, so the two arrive
// at the verifier as the same bytes, and this says which case is meant.
function bodyWithout(field: keyof WriteGrantPayload): string {
  const partial: Record<string, unknown> = { ...payload }
  delete partial[field]
  return bodyOf(partial)
}

describe('the write grant', () => {
  it('round-trips a payload it signed itself', () => {
    expect(verifyWriteGrant(signWriteGrant(payload, SECRET), SECRET, 1_000)).toEqual(payload)
  })

  it('rejects a token with a missing part instead of throwing', () => {
    const [body, sig] = signWriteGrant(payload, SECRET).split('.')
    for (const broken of ['', 'no-dot-at-all', `.${sig}`, `${body}.`]) {
      expect(() => verifyWriteGrant(broken, SECRET, 1_000)).not.toThrow()
      expect(verifyWriteGrant(broken, SECRET, 1_000)).toBeNull()
    }
  })

  it('rejects a signature that is not 64 lowercase hex characters', () => {
    const [body, sig] = signWriteGrant(payload, SECRET).split('.')
    // Uppercase hex is the same digest in a different spelling, and it is refused on purpose: the
    // guard is what makes the byte lengths equal before timingSafeEqual, so it has to be exact
    // rather than forgiving.
    expect(verifyWriteGrant(`${body}.${sig.toUpperCase()}`, SECRET, 1_000)).toBeNull()
    expect(verifyWriteGrant(`${body}.${sig.slice(0, 63)}`, SECRET, 1_000)).toBeNull()
    expect(verifyWriteGrant(`${body}.${sig}00`, SECRET, 1_000)).toBeNull()
  })

  it('rejects a sig segment with a non-ASCII character of the same string length, without throwing', () => {
    const [body, sig] = signWriteGrant(payload, SECRET).split('.')
    // The same trap `attempt-token.ts` guards: 'e' with an acute accent is 1 UTF-16 code unit but 2
    // UTF-8 bytes, so a length check on the string passes while Buffer.from produces a different
    // byte length and timingSafeEqual throws a RangeError. A 500 out of a forged credential would
    // be an information leak on top of a crash.
    const forged = `é${sig.slice(1)}`
    expect(forged).toHaveLength(sig.length)
    expect(() => verifyWriteGrant(`${body}.${forged}`, SECRET, 1_000)).not.toThrow()
    expect(verifyWriteGrant(`${body}.${forged}`, SECRET, 1_000)).toBeNull()
  })

  it('rejects a token signed with another secret', () => {
    expect(verifyWriteGrant(signWriteGrant(payload, 'other-secret'), SECRET, 1_000)).toBeNull()
  })

  it('rejects a tampered payload carrying the original signature', () => {
    const [, sig] = signWriteGrant(payload, SECRET).split('.')
    // Raising the expiry is the interesting tamper: it is what a holder of an expired grant would
    // try, and it must fail on the signature rather than on the clock.
    const forged = bodyOf({ ...payload, exp: 9_999_999 })
    expect(verifyWriteGrant(`${forged}.${sig}`, SECRET, 1_000)).toBeNull()
  })

  it('rejects a validly signed body that is not parseable JSON, without throwing', () => {
    // Buffer.from(..., 'base64url') never throws, it drops what it cannot decode, so unparseable
    // base64 and unparseable JSON arrive at the same place and both have to end as null.
    for (const body of [
      Buffer.from('{ not json', 'utf8').toString('base64url'),
      '!!!not-base64!!!',
    ]) {
      const token = signBody(body, SECRET)
      expect(() => verifyWriteGrant(token, SECRET, 1_000)).not.toThrow()
      expect(verifyWriteGrant(token, SECRET, 1_000)).toBeNull()
    }
  })

  it('rejects a validly signed payload that is not an object', () => {
    // JSON.parse also succeeds for null, for an array and for a primitive, and typeof null is
    // 'object', so both halves of the guard are asserted here.
    for (const value of [null, [1, 2, 3], 'just-a-string', 42, true]) {
      const token = signBody(bodyOf(value), SECRET)
      expect(() => verifyWriteGrant(token, SECRET, 1_000)).not.toThrow()
      expect(verifyWriteGrant(token, SECRET, 1_000)).toBeNull()
    }
  })

  it('rejects a payload with a missing or non-string chain', () => {
    expect(verifyWriteGrant(signBody(bodyWithout('chain'), SECRET), SECRET, 1_000)).toBeNull()
    expect(
      verifyWriteGrant(signBody(bodyOf({ ...payload, chain: 7 }), SECRET), SECRET, 1_000),
    ).toBeNull()
  })

  it('rejects a payload with a missing or non-string draftId', () => {
    expect(verifyWriteGrant(signBody(bodyWithout('draftId'), SECRET), SECRET, 1_000)).toBeNull()
    expect(
      verifyWriteGrant(
        signBody(bodyOf({ ...payload, draftId: { id: 'x' } }), SECRET),
        SECRET,
        1_000,
      ),
    ).toBeNull()
  })

  it('rejects a payload whose exp is not a number', () => {
    // A string exp is the dangerous shape: '9999' > 2000 is a string comparison in JavaScript and
    // would silently make an unexpiring grant, so it has to be refused by type and not by value.
    expect(
      verifyWriteGrant(signBody(bodyOf({ ...payload, exp: '9999' }), SECRET), SECRET, 1_000),
    ).toBeNull()
    expect(verifyWriteGrant(signBody(bodyWithout('exp'), SECRET), SECRET, 1_000)).toBeNull()
  })

  it('rejects a payload with any purpose other than wiki-write', () => {
    // Purpose separation is the reason the writer cannot be handed some other signed thing this
    // server mints with the same secret.
    for (const purpose of ['artifact-upload', 'wiki-write-receipt', '', undefined]) {
      const token = signBody(bodyOf({ ...payload, purpose }), SECRET)
      expect(verifyWriteGrant(token, SECRET, 1_000)).toBeNull()
    }
  })

  it('rejects an expired grant and accepts one at the very last millisecond', () => {
    const token = signWriteGrant(payload, SECRET)
    expect(verifyWriteGrant(token, SECRET, payload.exp)).toEqual(payload)
    expect(verifyWriteGrant(token, SECRET, payload.exp + 1)).toBeNull()
  })

  it('refuses a token carrying a third segment', () => {
    // The defect this closes: `verifyWriteGrant` used to split on the FIRST dot and read only the
    // first two segments, so `<body>.<sig>.junk` verified anyway (the extra segment was silently
    // dropped) while `keyOf` below keys the spend by the segment after the LAST dot. A token is
    // exactly two segments; a third is refused outright rather than tolerated by the parse.
    const token = signWriteGrant(payload, SECRET)
    expect(verifyWriteGrant(`${token}.junk`, SECRET, 1_000)).toBeNull()
  })

  it('verifies nothing when the secret is empty, so an unresolved secret cannot authorize a write', () => {
    // HMAC with an empty key is a perfectly valid HMAC, so without this guard a deployment whose
    // wiki secret failed to resolve would mint grants that verify against its own emptiness. The
    // whole gate would then pass everything, which is the one failure this file must not have
    // (know-knowledge-and-context-architecture.md:238-243).
    expect(verifyWriteGrant(signWriteGrant(payload, ''), '', 1_000)).toBeNull()
    expect(verifyWriteGrant(signWriteGrant(payload, SECRET), '', 1_000)).toBeNull()
  })
})

describe('the public receipt', () => {
  it('verifies a receipt it produced and names the draft it authorized', () => {
    const receipt = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    expect(verifyWriteReceipt(receipt, 'general-wiki', PAGE, SECRET)).toEqual({
      draftId: payload.draftId,
    })
  })

  it('is stable across calls, so the event check can recompute it from what landed', () => {
    // The backstop of UC-KNOW-22 sees a commit message and nothing else, and it has no table to look
    // the receipt up in (plan decision 3). Recomputation is therefore the only way it can tell an
    // authorized write from a bypass, and that needs a deterministic signature.
    const first = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    const second = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    expect(second).toBe(first)
    expect(writeReceipt('general-wiki', PAGE, 'another-draft', SECRET)).not.toBe(first)
    expect(writeReceipt('general-wiki', OTHER_PAGE, payload.draftId, SECRET)).not.toBe(first)
  })

  it('does not verify against another wiki', () => {
    // A chain is bound to one wiki (plan 5.1 point 4), so a receipt lifted out of one wiki's history
    // and pasted into another wiki's commit must read as a bypass there.
    const receipt = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    expect(verifyWriteReceipt(receipt, 'project-wiki', PAGE, SECRET)).toBeNull()
  })

  // THE HOLE THIS CLOSES: the material used to be `wiki-write-receipt|<wiki>|<draftId>`, so one
  // trailer line copied out of ANY earlier gate commit of this wiki verified for every page in it,
  // and the bypass check of D7 reported nothing for a page somebody edited raw. The receipt is public
  // by design: it sits in the wiki's git history, which is exactly what the actor plan decision 2
  // names ("a Maintainer editing raw, a permission that silently reverts, and the migration itself")
  // can read. Plan decision 3 settled the material as "an opaque id and a signature over the draft
  // and page"; this test is that sentence.
  //
  // What it does NOT assert, because it is not true: a receipt copied from an earlier gate commit for
  // the SAME page still verifies (`write-grant.ts`, `receiptMaterial`). The binding narrows the hole
  // from "any page in the wiki" to "a page this gate has written before".
  it('does not verify against another page of the same wiki', () => {
    const receipt = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    expect(verifyWriteReceipt(receipt, 'general-wiki', OTHER_PAGE, SECRET)).toBeNull()
    // And the page has to match exactly. A prefix of a real page path is a different page, so a
    // receipt for a section page must not verify for the directory it sits in.
    expect(verifyWriteReceipt(receipt, 'general-wiki', 'guidelines', SECRET)).toBeNull()
  })

  // The separator argument of `receiptMaterial`, as a test rather than as a comment. A page path is
  // the one field of the material an agent chooses, so it is the one that could carry the separator:
  // if `(page, draftId)` could be re-cut, a receipt for one pair would verify for another.
  it('cannot have a page path containing the separator verify for another draft', () => {
    const receipt = writeReceipt('general-wiki', `${PAGE}|deadbeef`, payload.draftId, SECRET)
    expect(verifyWriteReceipt(receipt, 'general-wiki', PAGE, SECRET)).toBeNull()
    expect(verifyWriteReceipt(receipt, 'general-wiki', `${PAGE}|deadbeef`, SECRET)).toEqual({
      draftId: payload.draftId,
    })
  })

  it('rejects a receipt under another secret, a tampered draft id and malformed input', () => {
    const receipt = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    const [, sig] = receipt.split('.')
    expect(verifyWriteReceipt(receipt, 'general-wiki', PAGE, 'other-secret')).toBeNull()
    expect(verifyWriteReceipt(`forged.${sig}`, 'general-wiki', PAGE, SECRET)).toBeNull()
    for (const broken of [
      '',
      'no-dot',
      `.${sig}`,
      `${payload.draftId}.`,
      `${payload.draftId}.zz`,
    ]) {
      expect(() => verifyWriteReceipt(broken, 'general-wiki', PAGE, SECRET)).not.toThrow()
      expect(verifyWriteReceipt(broken, 'general-wiki', PAGE, SECRET)).toBeNull()
    }
  })

  it('verifies nothing when the secret is empty', () => {
    expect(
      verifyWriteReceipt(writeReceipt('general-wiki', PAGE, 'd1', ''), 'general-wiki', PAGE, ''),
    ).toBeNull()
  })

  it('carries nothing about the chain, because it is public', () => {
    // Everyone who can read the wiki's git history can read this string (plan decision 3), so it may
    // reveal the draft it names and nothing else. The chain is the unit the feedback budget and the
    // confirmations hang on, and it is not the wiki reader's business.
    const receipt = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    expect(receipt).not.toContain(payload.chain)
    expect(receipt).not.toContain(SECRET)
  })
})

describe('a receipt and a grant are not the same credential', () => {
  it('does not accept a receipt as a grant', () => {
    // This is the property that makes the public trailer safe. If the writer accepted it, the audit
    // trail would BE the credential, and anybody who can read the wiki could spend it a second time
    // (plan decision 3).
    const receipt = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    expect(verifyWriteGrant(receipt, SECRET, 1_000)).toBeNull()
  })

  it('does not accept a grant as a receipt', () => {
    // The other direction matters for the backstop rather than for the write: a grant leaked into a
    // commit message must not read as a valid receipt, or a bypass could be papered over with one.
    const grant = signWriteGrant(payload, SECRET)
    expect(verifyWriteReceipt(grant, 'general-wiki', PAGE, SECRET)).toBeNull()
  })

  it('signs the two over different material even for one draft under one secret', () => {
    const grant = signWriteGrant(payload, SECRET)
    const receipt = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    const [, grantSig] = grant.split('.')
    const [, receiptSig] = receipt.split('.')
    expect(receiptSig).not.toBe(grantSig)
  })
})

describe('the commit trailers', () => {
  it('renders one line with the agreed key', () => {
    expect(grantTrailerLine('r1.abc')).toBe(`${GRANT_TRAILER}: r1.abc`)
  })

  it('reads back a receipt it wrote, and the receipt still verifies', () => {
    const receipt = writeReceipt('general-wiki', PAGE, payload.draftId, SECRET)
    const message = ['docs: record the SEPA export rule', '', grantTrailerLine(receipt)].join('\n')
    expect(readGrantTrailers(message)).toEqual([receipt])
    expect(verifyWriteReceipt(receipt, 'general-wiki', PAGE, SECRET)).toEqual({
      draftId: payload.draftId,
    })
  })

  it('reads a message with CRLF line endings', () => {
    const message = `docs: a change\r\n\r\n${grantTrailerLine('r2.def')}\r\n`
    expect(readGrantTrailers(message)).toEqual(['r2.def'])
  })

  // This test used to assert that the LAST trailer wins, and that expectation was wrong: a draft is a
  // diff and a diff can touch several pages (plan 5.1 point 5), so ONE authorized commit carries one
  // receipt per page, and every one of them is a receipt this writer wrote. Keeping only the last one
  // threw away the receipts of every page but one, and the backstop of D7 then reported a bypass for
  // those pages. Every trailer is returned, in the order the message carries them, and the caller
  // asks whether ANY of them verifies for the page it is judging.
  it('returns every trailer in the order the message carries them', () => {
    const message = [
      'docs: a change over three pages',
      '',
      grantTrailerLine('first.aaa'),
      grantTrailerLine('second.bbb'),
      grantTrailerLine('third.ccc'),
    ].join('\n')
    expect(readGrantTrailers(message)).toEqual(['first.aaa', 'second.bbb', 'third.ccc'])
  })

  it('ignores a trailer that is not at the start of its line', () => {
    // Prose that quotes the key is not a trailer. Reading one out of the middle of a line would let
    // a raw editor paste a sentence and have it counted as an authorized write.
    const message = `docs: a change\n\nsee also ${GRANT_TRAILER}: quoted.aaa in the older commit\n`
    expect(readGrantTrailers(message)).toEqual([])
  })

  it('returns only the real trailers when another line merely mentions the key', () => {
    const message = [
      'docs: a change',
      '',
      grantTrailerLine('real.aaa'),
      `  ${GRANT_TRAILER}: indented.bbb`,
    ].join('\n')
    expect(readGrantTrailers(message)).toEqual(['real.aaa'])
  })

  it('returns nothing for a message with no trailer, an empty message and an empty value', () => {
    expect(readGrantTrailers('docs: a raw edit nobody authorized')).toEqual([])
    expect(readGrantTrailers('')).toEqual([])
    expect(readGrantTrailers(`docs: a change\n\n${GRANT_TRAILER}:\n`)).toEqual([])
    expect(readGrantTrailers(`docs: a change\n\n${GRANT_TRAILER}:   \n`)).toEqual([])
  })

  // An empty value is dropped rather than returned as an empty string, and it is dropped even when
  // the message carries a real trailer as well: an empty string verifies for nothing, so keeping it
  // would only make the caller's list longer.
  it('drops an empty trailer value next to a real one', () => {
    const message = [
      'docs: a change',
      '',
      `${GRANT_TRAILER}:`,
      grantTrailerLine('real.aaa'),
      `${GRANT_TRAILER}:   `,
    ].join('\n')
    expect(readGrantTrailers(message)).toEqual(['real.aaa'])
  })

  it('does not match a differently spelled key', () => {
    // One constant, one spelling, so the writer and the event check cannot drift (plan decision 3).
    // Refusing a mangled spelling errs towards reporting a write as a bypass, which is a finding a
    // person reads, while accepting one would err towards silence.
    expect(readGrantTrailers('docs: a change\n\nkb-write-grant: lower.aaa')).toEqual([])
    expect(readGrantTrailers('docs: a change\n\nX-Kb-Write-Grant: prefixed.aaa')).toEqual([])
  })
})

describe('single use', () => {
  const grantOf = (draftId: string, exp: number): string =>
    signWriteGrant({ ...payload, draftId, exp }, SECRET)

  it('accepts a token once and refuses every later presentation', () => {
    // UC-KNOW-9 grants the credential "for that write only"
    // (know-knowledge-and-context-architecture.md:242), and a commit message is readable, so a
    // second spend has to be refused here and not by anybody's discipline.
    const grants = new SingleUseGrants(() => 1_000)
    const token = grantOf('d1', 5_000)
    expect(grants.consume(token, 5_000)).toBe(true)
    expect(grants.consume(token, 5_000)).toBe(false)
    expect(grants.consume(token, 5_000)).toBe(false)
  })

  it('keeps two different tokens independent', () => {
    const grants = new SingleUseGrants(() => 1_000)
    expect(grants.consume(grantOf('d1', 5_000), 5_000)).toBe(true)
    expect(grants.consume(grantOf('d2', 5_000), 5_000)).toBe(true)
    expect(grants.size).toBe(2)
  })

  it('refuses a second token that shares the spent signature', () => {
    // The spend is keyed by the signature, which is the token's identity: the body is derivable
    // from it and nothing else can produce it without the secret. So dressing the same signature in
    // another body is the same spent grant, not a new one.
    const grants = new SingleUseGrants(() => 1_000)
    const token = grantOf('d1', 5_000)
    const [, sig] = token.split('.')
    expect(grants.consume(token, 5_000)).toBe(true)
    expect(grants.consume(`${bodyOf({ ...payload, draftId: 'd9' })}.${sig}`, 5_000)).toBe(false)
  })

  it('keys a token without a signature part by the whole token', () => {
    // consume runs after verification, so this shape never arrives in production. It is asserted
    // because the fallback must not collapse two unrelated inputs onto one key.
    const grants = new SingleUseGrants(() => 1_000)
    expect(grants.consume('no-dot-at-all', 5_000)).toBe(true)
    expect(grants.consume('no-dot-at-all', 5_000)).toBe(false)
    expect(grants.consume('a-different-one', 5_000)).toBe(true)
  })

  it('prunes spent tokens once their own expiry has passed, so it cannot grow without bound', () => {
    // No table (plan decision 3), so the only bound on this map is the grant's own lifetime. Once a
    // token is expired the grant's expiry check refuses it anyway, and remembering the spend adds
    // nothing.
    let now = 1_000
    const grants = new SingleUseGrants(() => now)
    expect(grants.consume(grantOf('d1', 1_500), 1_500)).toBe(true)
    expect(grants.size).toBe(1)
    now = 1_501
    expect(grants.consume(grantOf('d2', 3_000), 3_000)).toBe(true)
    expect(grants.size).toBe(1)
  })

  it('does not resurrect a live token while pruning an expired neighbour', () => {
    let now = 1_000
    const grants = new SingleUseGrants(() => now)
    const live = grantOf('live', 9_000)
    expect(grants.consume(live, 9_000)).toBe(true)
    expect(grants.consume(grantOf('short', 1_200), 1_200)).toBe(true)
    now = 1_300
    expect(grants.consume(grantOf('other', 9_000), 9_000)).toBe(true)
    expect(grants.size).toBe(2)
    expect(grants.consume(live, 9_000)).toBe(false)
  })

  it('keeps a spend at the exact millisecond of its expiry, matching the grant check', () => {
    // The grant refuses on nowMs > exp, so exp itself is still a valid moment. Pruning one
    // millisecond earlier than that would open a one-millisecond replay window.
    let now = 1_000
    const grants = new SingleUseGrants(() => now)
    const token = grantOf('d1', 2_000)
    expect(grants.consume(token, 2_000)).toBe(true)
    now = 2_000
    expect(grants.consume(token, 2_000)).toBe(false)
  })

  it('uses the wall clock when no clock is injected', () => {
    const grants = new SingleUseGrants()
    const exp = Date.now() + 60_000
    const token = grantOf('d1', exp)
    expect(grants.consume(token, exp)).toBe(true)
    expect(grants.consume(token, exp)).toBe(false)
  })

  it('refuses to spend the same grant twice, however it is spelled', () => {
    // The replay this closes: a token spelled `<body>.<sig>.junk` used to verify (body and sig
    // check out, the extra segment was silently dropped by the old first-two-segments parse) and
    // spend its grant under the key `junk`, because `keyOf` reads the segment after the LAST dot.
    // The canonical `<body>.<sig>` was then still unspent, and the real caller
    // (`gitlab-wiki-writer.ts`'s `write`) verifies and consumes the same string, one gating the
    // other, so this models that gate rather than calling `consume` on its own.
    const grants = new SingleUseGrants(() => 1_000)
    const token = grantOf('d1', 5_000)
    const junkSuffixed = `${token}.junk`
    const spend = (candidate: string): boolean => {
      const grantPayload = verifyWriteGrant(candidate, SECRET, 1_000)
      return grantPayload !== null && grants.consume(candidate, grantPayload.exp)
    }

    // The junk-suffixed form must never authorize a write: it has to fail verification and so
    // never reach `consume` at all.
    expect(spend(junkSuffixed)).toBe(false)
    // The canonical form is the only spelling that verifies, and it is spendable exactly once.
    expect(spend(token)).toBe(true)
    expect(spend(token)).toBe(false)
  })
})
