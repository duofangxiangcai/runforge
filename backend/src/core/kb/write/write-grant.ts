import { createHmac, timingSafeEqual } from 'node:crypto'
import type { WriteGrantPayload } from './write-shapes'

// The per-write grant (D5) and the public receipt it leaves behind (plan decision 3).
//
// `UC-KNOW-9` asks for a credential that covers one write and that the session does not hold
// afterwards (`know-knowledge-and-context-architecture.md:238-243`). The shape is copied from
// `harness/artifact/attempt-token.ts` rather than invented: a base64url payload plus a hex
// HMAC-SHA256, so the signature carries its own payload and **no table is created**. The server
// holds the wiki secret (plan decision 1) and the grant is an internal signed capability over it;
// what a session or a hook gets is one grant for one draft, minted at authorize and spent inside
// the writer.
//
// TWO different signed things live in this file, and keeping them apart is the security property,
// not a tidiness preference:
//
//   * the GRANT is internal, single use and expiring, and is never written anywhere a reader of the
//     wiki can see it;
//   * the RECEIPT is public. It goes into the wiki commit message so that a landed commit carrying
//     none of them is visible as a bypass, which is the open question the corpus records at
//     `know-knowledge-and-context-architecture.md:970-972` ("nothing in the store shows which
//     pages skipped it") and the backstop the corpus calls the backstop and not the gate
//     (`:644-645`).
//
// Because the receipt is public it must never be replayable into a second write. So it is a
// different signature over different material with its own domain tag, and the writer never accepts
// a receipt where a grant belongs. The specs assert both directions.

// The grant's purpose tag, as one constant. Purpose separation is what stops any other signed thing
// this server mints under the same secret from being handed to the writer.
const GRANT_PURPOSE: WriteGrantPayload['purpose'] = 'wiki-write'

// The receipt's domain tag. It is deliberately NOT the grant's purpose: two signatures under one
// secret that cover overlapping material are one signature with two names.
const RECEIPT_DOMAIN = 'wiki-write-receipt'

// 64 lowercase hexadecimal characters. Two jobs, and the second one is the reason it runs BEFORE
// timingSafeEqual: it tightens the input, and it guarantees that the UTF-8 byte length of
// Buffer.from(sig) matches the expected digest's. A character like 'e' with an acute accent is 1
// UTF-16 code unit but 2 UTF-8 bytes, so without the guard a forged signature of equal string
// length makes timingSafeEqual throw a RangeError. This is the same reasoning
// `attempt-token.ts:60-64` gives, and it applies here for the same reason: the caller is an HTTP
// path, and malformed input must turn into a refusal rather than a 500.
const SIGNATURE = /^[0-9a-f]{64}$/

export function signWriteGrant(payload: WriteGrantPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${body}.${hmac(body, secret)}`
}

// Returns null instead of throwing, for the reason `attempt-token.ts:51-52` gives: every caller is
// a request path, and any malformed input should only ever become a refusal.
export function verifyWriteGrant(
  token: string,
  secret: string,
  nowMs: number,
): WriteGrantPayload | null {
  // An empty secret verifies nothing. HMAC with an empty key is a perfectly valid HMAC, so without
  // this line a deployment whose wiki secret failed to resolve would accept grants signed against
  // its own emptiness, and the gate would pass everything while looking healthy. The writer is
  // bound only when its secret resolves and refuses by name otherwise (D6); this is the second lock
  // on the same door, because that binding is one line of module wiring away from being wrong.
  // Signing under an empty secret is left to succeed on purpose: it produces a token nothing here
  // accepts, so the failure lands at the write and not silently at the authorize.
  if (!secret) return null
  // Exactly two segments. `keyOf` below keys the single-use spend by the segment after the LAST
  // dot, so a token carrying a third segment used to verify here (this parse took only the first
  // two) while spending under a key nobody else's presentation of the same grant would ever
  // produce, letting `<body>.<sig>.junk` and the canonical `<body>.<sig>` each authorize their own
  // write. Rejecting any count other than two makes this parse and `keyOf` agree by construction,
  // which is stronger than making them agree by convention.
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [body, sig] = parts
  if (!body || !sig) return null
  if (!SIGNATURE.test(sig)) return null
  const expected = hmac(body, secret)
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  // JSON.parse also succeeds for a top-level null, array or primitive, and typeof null is 'object',
  // so both halves are needed before any field is read.
  if (parsed === null || typeof parsed !== 'object') return null
  const candidate = parsed as WriteGrantPayload
  // The chain and the draft id are checked for type AND for emptiness. A draft is addressed as
  // `(chain, id)` and the id alone is never a store key (plan 5.1 point 2), so a grant that names
  // neither half is not a weaker grant, it is one that no comparison downstream can be trusted to
  // reject on its own.
  if (typeof candidate.chain !== 'string' || candidate.chain.length === 0) return null
  if (typeof candidate.draftId !== 'string' || candidate.draftId.length === 0) return null
  // Typed rather than valued: '9999' > 2000 is a string comparison in JavaScript, so a string exp
  // would sail past the expiry check below and produce a grant that never dies.
  if (typeof candidate.exp !== 'number') return null
  if (candidate.purpose !== GRANT_PURPOSE) return null
  if (nowMs > candidate.exp) return null
  return candidate
}

// The receipt: what the writer puts in the wiki commit message so an authorized write is
// recognizable afterwards (plan decision 3). It is self-evidencing, survives a database reset and
// creates no table, which is the same argument `attempt-token.ts:3-6` makes for its own shape.
//
// `<draftId>.<hex sig>`. The draft id travels in the clear because it is the content hash over
// `(wiki, base, patch)` (plan 5.1 point 2), so it identifies the write without describing it, and
// because the event check has to be able to line a landed commit up against a draft. The signature
// is over the wiki AND THE PAGE as well as the draft, which is what plan decision 3 settled ("an
// opaque id and a signature over the draft and page"): a receipt lifted out of one wiki's history
// and pasted into another wiki's commit does not verify there, because a chain is bound to one wiki
// (plan 5.1 point 4), and a receipt lifted out of one page's commit does not verify on another page
// of the SAME wiki either. A commit therefore carries one receipt per page it touches
// (`gitlab-wiki-writer.ts`), and a page is the unit the backstop of D7 judges.
//
// The chain is deliberately absent from both the material and the string. It is the unit the
// feedback budget and the confirmations hang on, it is not the wiki reader's business, and leaving
// it out is also what lets the event check recompute the receipt from what it can see.
export function writeReceipt(wiki: string, page: string, draftId: string, secret: string): string {
  return `${draftId}.${hmac(receiptMaterial(wiki, page, draftId), secret)}`
}

// Returns the draft the receipt names, or null. Null is the bypass finding of `UC-KNOW-22`: a
// landed commit whose message carries no receipt for THIS page, or one whose signature does not
// verify, is reported (plan decision 3). Note what this function is NOT: it is not an authorization
// step. A verified receipt says a write was authorized once, never that this caller may write now.
export function verifyWriteReceipt(
  receipt: string,
  wiki: string,
  page: string,
  secret: string,
): { draftId: string } | null {
  if (!secret) return null
  // Split at the LAST separator rather than the first. The draft id is a hash today and carries no
  // dot, but the parse must not depend on that, and the tail is unambiguous because a signature is
  // fixed-shape hex. `cut <= 0` covers both a receipt with no separator and one with an empty id.
  const cut = receipt.lastIndexOf('.')
  if (cut <= 0) return null
  const draftId = receipt.slice(0, cut)
  const sig = receipt.slice(cut + 1)
  if (!SIGNATURE.test(sig)) return null
  const expected = hmac(receiptMaterial(wiki, page, draftId), secret)
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null
  return { draftId }
}

// The trailer key, as one constant, because the writer (D6) and the event check (D7) must not be
// able to spell it differently. Two call sites with two spellings is the drift `WP-37.5` avoided by
// sharing one rendering function (`agent-register/gate.ts:31-48`), and here it would be worse than
// a wording difference: the event check would report every authorized write as a bypass.
export const GRANT_TRAILER = 'Kb-Write-Grant'

export function grantTrailerLine(receipt: string): string {
  return `${GRANT_TRAILER}: ${receipt}`
}

// Reads EVERY receipt out of a commit message, in the order the message carries them, and an empty
// array when it carries none.
//
// It used to answer with one receipt, the LAST one, and the argument for that was: git appends
// trailers to the end of a message, so the last one is the one this writer wrote, while an earlier
// one is what a pasted or amended older message left behind. What replaced it: a draft is a diff and
// a diff can touch several pages (plan 5.1 point 5), so ONE commit legitimately carries one receipt
// per page it touches, and every one of them is a receipt this writer wrote. "The last one wins" is
// then not a tie-break, it is a rule that throws away the receipts of every page but one, and the
// backstop of D7 would report a bypass for the other pages of an authorized multi-page write.
//
// What is left of the old argument is that "some line in the message verifies" must stay a weak
// statement, and it does: a receipt is signed over the page as well as the wiki, so a stale receipt
// pasted in from an older commit verifies for its own page and for no other. The caller asks whether
// any of these verifies for the page the event names, which no amount of pasted lines can answer.
export function readGrantTrailers(message: string): string[] {
  const receipts: string[] = []
  for (const line of message.split(/\r?\n/)) {
    // Column 0 only. Prose that quotes the key is not a trailer, and reading one out of the middle
    // of a line would let a raw wiki edit be counted as authorized by writing a sentence about it.
    if (!line.startsWith(`${GRANT_TRAILER}:`)) continue
    const value = line.slice(GRANT_TRAILER.length + 1).trim()
    // An empty value is a trailer with no receipt in it, so it is dropped rather than returned: an
    // empty string verifies for nothing, and keeping it would only make the caller's list longer.
    if (value.length > 0) receipts.push(value)
  }
  return receipts
}

// Single use, without a table. A commit message is readable by anyone with the wiki, and the grant
// covers one write (`know-knowledge-and-context-architecture.md:242`), so a second presentation of
// the same grant has to be refused mechanically rather than by anybody's discipline.
//
// In memory on purpose. It holds only what is unspendable-again inside a window measured in minutes
// (`WRITE_GRANT_TTL_MS`), so a restart loses nothing that matters: every grant it was remembering
// has expired or is about to, and the grant's own expiry check refuses those anyway. A Postgres
// table would be a second store to migrate and clean for a fact with a five-minute lifetime. The
// price, recorded rather than argued: several backend processes do not share this map, so a replay
// racing across two instances inside the window is not caught here. If the deployment ever becomes
// multi-instance, this is the one piece of the write path that needs a shared store.
export class SingleUseGrants {
  private readonly spent = new Map<string, number>()

  // The clock is injectable so the specs can hold time still. Default is the wall clock, so no
  // caller has to pass one to get the correct behaviour.
  constructor(private readonly now: () => number = Date.now) {}

  // True the first time this grant is presented, false every time after. The caller passes the
  // grant's own exp, which is the only thing that bounds how long the spend has to be remembered.
  consume(token: string, expMs: number): boolean {
    this.prune()
    const key = keyOf(token)
    if (this.spent.has(key)) return false
    this.spent.set(key, expMs)
    return true
  }

  // Diagnostic, and it does not prune: it reports what is actually held, which is what a test or an
  // operator asking about growth wants to know.
  get size(): number {
    return this.spent.size
  }

  // On every consume, so the map cannot grow without bound over the life of the process. The
  // condition is `now > exp`, exactly the grant's own expiry condition, so a spend is never
  // forgotten while the grant it belongs to is still acceptable: a looser bound here would open a
  // replay window in the last millisecond of a grant's life. Deleting during iteration of a Map is
  // well defined and visits every remaining entry once.
  private prune(): void {
    const now = this.now()
    for (const [key, exp] of this.spent) {
      if (now > exp) this.spent.delete(key)
    }
  }
}

// The signature part is the token's identity: it is an HMAC over the body, so nothing without the
// secret can produce it and the body adds no information. Keying by it means the remembered key has
// a fixed length whatever the payload, and it means the same signature dressed in another body is
// the same spent grant rather than a new one. The fallback to the whole token only matters for a
// shape verification would already have refused, and it must not collapse two unrelated inputs onto
// one key, so it keeps them whole.
function keyOf(token: string): string {
  const cut = token.lastIndexOf('.')
  return cut > 0 ? token.slice(cut + 1) : token
}

// The material the public receipt is signed over. The page is in it because plan decision 3 says so
// ("a signature over the draft and page"), and the code signed the wiki alone until this was fixed:
// one trailer line copied out of any earlier gate commit then verified for EVERY page of that wiki,
// and the bypass check of D7 (`event-checks.ts`), which is the only sensor this package has for a
// raw edit, reported nothing. The actor that hole was open to is the one plan decision 2 names, "a
// Maintainer editing raw, a permission that silently reverts, and the migration itself", and the
// trailer is public to exactly that actor: it sits in the wiki's git history
// (`know-knowledge-and-context-architecture.md:970-972`).
//
// WHAT THIS DOES NOT CLOSE, stated plainly rather than left to be rediscovered: a receipt copied
// from an earlier gate commit FOR THE SAME PAGE still verifies. A raw edit of a page the gate has
// written before can therefore still be laundered by pasting that page's own old trailer, and the
// backstop stays silent about it. The fix narrows the hole from "any page in the wiki" to "a page
// this gate has written before"; it does not remove it. Closing it needs something only the landed
// commit knows, its own sha or the content hash of what landed, and neither exists at the moment
// the receipt is signed: the receipt goes INTO the message the commit is made from.
//
// The four fields are joined with a separator that cannot make two different tuples read as one. A
// wiki is a GitLab project path and a draft id is a hex hash, so neither can contain a `|`; a page
// path is content an agent chose and could, but it sits between two fields that cannot, so the split
// stays unambiguous from both ends.
function receiptMaterial(wiki: string, page: string, draftId: string): string {
  return `${RECEIPT_DOMAIN}|${wiki}|${page}|${draftId}`
}

function hmac(material: string, secret: string): string {
  return createHmac('sha256', secret).update(material).digest('hex')
}
