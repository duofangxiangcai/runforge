import { assembleDraft } from './draft'
import {
  ChainHasNoDraftError,
  ChainIdCollisionError,
  ChainPromptError,
  ChainRequesterError,
  ChainWikiError,
  InMemoryDraftStore,
  UnknownChainError,
} from './draft-store'
import { DEFAULT_FEEDBACK_CAP, type Draft } from './write-shapes'

// D1's store half (WP-39.6). Two properties are what this file is really about, and both of them are
// security properties rather than bookkeeping.
//
// The key is the PAIR (chain, id), because two chains can legitimately hold a byte-identical draft
// (plan 5.1 point 2). So a confirmation naming an id in one chain must not reach the draft of that
// id in another, and the round counts of the two must not be one count.
//
// The feedback counter lives on the CHAIN and not on the draft, because a round creates a new draft
// and a per-draft counter would sit at one forever (plan decision 4). At the cap the harness ends
// the rounds and the flagged draft goes to the user: "Given feedback rounds that reach the
// configured cap / When the caller sends more feedback / Then the harness ends the rounds / And the
// draft goes to the user / And the draft carries the flag that it reached the cap"
// (know-knowledge-and-context-architecture.md:857-874). Exactly `cap` rounds are allowed.
//
// The third property is the party the chain was opened by. `UC-KNOW-29` says that over the
// workbench interface "the caller and the deciding person are two parties, which is the case the
// forced classes exist for" (:833-835), so the gate has to be able to tell one from the other.
// Without the opener on the record a caller could assert its own human confirmation and the forced
// class of `UC-KNOW-12` would be decorative.

const WIKI = 'general-wiki'
const OTHER_WIKI = 'ai-workbench'
// The party that opens the chain, which over the workbench interface is the CALLER and not the
// deciding person.
const OPENER = 'documentation-agent'
const BASE = '9f1c0d4e2b6a8c7d5e3f1a0b9c8d7e6f5a4b3c2d'
const OPENED_AT = '2026-09-09T08:00:00.000Z'
const CREATED_AT = '2026-09-09T08:05:00.000Z'

function modifyPatch(path: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,2 +1,2 @@',
    ' # Heading',
    '-old line',
    '+new line',
    '',
  ].join('\n')
}

// Real drafts rather than literals, so the ids under test are the content hashes the store is
// keyed by and two identical materials really do collide on the id.
function draftFor(chain: string, path = 'memory.md', wiki = WIKI): Draft {
  return assembleDraft({
    chain,
    material: {
      wiki,
      base: BASE,
      patch: modifyPatch(path),
      pages: [{ path, content: '# Heading\nnew line\n' }],
    },
    class: { kind: 'free' },
    checks: [],
    rounds: 0,
    reviewRounds: 0,
    capped: false,
    createdAt: CREATED_AT,
  })
}

// Deterministic chain ids, so an assertion can name one. The production default is randomUUID.
function chainIds(): () => string {
  let issued = 0
  return () => {
    issued += 1
    return `chain-${issued}`
  }
}

function newStore(opts: { cap?: number } = {}): InMemoryDraftStore {
  return new InMemoryDraftStore({ ...opts, now: () => OPENED_AT, newChainId: chainIds() })
}

describe('InMemoryDraftStore chains', () => {
  it('opens a chain with a fresh id, the wiki and the opener, no rounds and no cap flag', async () => {
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    expect(chain).toEqual({
      chain: 'chain-1',
      wiki: WIKI,
      openedBy: OPENER,
      rounds: 0,
      capped: false,
      createdAt: OPENED_AT,
    })
  })

  it('records the opener per chain, so one chain opener is never read for another', async () => {
    // The gate compares a confirmation against the opener of THAT chain: a confirmation by the
    // party that opened the chain is one party twice and not the two parties `UC-KNOW-29` needs
    // (:833-835). One opener held for the whole store, or the last one to open a chain winning,
    // would make that comparison answer about somebody else's chain.
    const store = newStore()
    const mine = await store.openChain(WIKI, OPENER)
    const yours = await store.openChain(WIKI, 'ines')
    expect((await store.chain(mine.chain))?.openedBy).toBe(OPENER)
    expect((await store.chain(yours.chain))?.openedBy).toBe('ines')
  })

  it('keeps the opener whatever happens to the chain afterwards', async () => {
    // The opener is written once and read at every authorize, including after the cap has ended the
    // rounds and re-put the flagged draft. A field that a later write dropped would leave the gate
    // comparing a confirmation against nothing, and an empty opener is a confirmation that looks
    // like a second party (the gate treats it as unconfirmed for exactly that reason).
    const store = newStore({ cap: 1 })
    const chain = await store.openChain(WIKI, OPENER)
    await store.put(draftFor(chain.chain))
    await store.spendRound(chain.chain)
    await store.spendRound(chain.chain)
    expect((await store.chain(chain.chain))?.openedBy).toBe(OPENER)
  })

  it('records the party a chain was opened FOR, and holds no key when it was opened for nobody', async () => {
    // The fact the gate's requester rule reads (`write-gate.service.ts`'s `requireRequester`), and
    // the reason it is a stored fact rather than a map in the process: a redeploy between the draft
    // and its authorization is the ordinary case, and a security rule a restart switches off is not
    // a rule. The ABSENCE is a state of its own and has to stay one, because it is what says the
    // chain was opened by its caller for itself, where the older two-party rule is the only one
    // that works.
    const store = newStore()
    const forSomebody = await store.openChain(WIKI, OPENER, undefined, 'malte')
    const forItself = await store.openChain(WIKI, OPENER)

    expect((await store.chain(forSomebody.chain))?.requestedBy).toBe('malte')
    expect(await store.chain(forItself.chain)).not.toHaveProperty('requestedBy')
  })

  it('records the ticket a chain was opened with, and holds no key when it was opened without one', async () => {
    // Station 6's oracle for removals. It is recorded on the chain for the reason the prompt is:
    // the reviewer of every later draft has to be handed it, and those drafts arrive in other
    // calls. The absence is the documentation agent's chain, whose oracle is the prompt.
    const store = newStore()
    const ticket = {
      ref: 'WO-1',
      details: 'the ticket as written',
      agreedSpecs: [],
      mergeRequestComments: [],
      implementationSummary: 'the station reads the release record',
      commits: [{ hash: 'abc1234', repository: 'ai-workbench' }],
    }
    const withTicket = await store.openChain(WIKI, OPENER, undefined, undefined, ticket)
    const without = await store.openChain(WIKI, OPENER)

    expect((await store.chain(withTicket.chain))?.ticket).toEqual(ticket)
    expect(await store.chain(without.chain)).not.toHaveProperty('ticket')
  })

  it('refuses to open a chain for a requester whose name is blank', async () => {
    // Refused rather than normalized to absent, because absent means "the older, weaker rule
    // applies": a blank name would turn the requester rule OFF on the one input that looks like it
    // turned it on. Same reasoning as the blank prompt below, which trips the auto-approval.
    const store = newStore()
    await expect(store.openChain(WIKI, OPENER, undefined, '')).rejects.toThrow(ChainRequesterError)
    await expect(store.openChain(WIKI, OPENER, undefined, '   ')).rejects.toThrow(
      ChainRequesterError,
    )
  })

  it('answers a different chain id on every call', async () => {
    const store = newStore()
    const first = await store.openChain(WIKI, OPENER)
    const second = await store.openChain(WIKI, OPENER)
    expect(second.chain).not.toBe(first.chain)
  })

  it('refuses to open a second chain under an id that is already taken', async () => {
    // Impossible from randomUUID and injected here on purpose. A collision that was accepted would
    // merge two chains into one budget and one draft history, which is the pair key of plan 5.1
    // point 2 defeated by an id clash.
    const store = new InMemoryDraftStore({ now: () => OPENED_AT, newChainId: () => 'chain-fixed' })
    await store.openChain(WIKI, OPENER)
    await expect(store.openChain(WIKI, OPENER)).rejects.toThrow(ChainIdCollisionError)
  })

  it('reads a chain back by its id, and answers undefined for one nobody opened', async () => {
    const store = newStore()
    const opened = await store.openChain(WIKI, OPENER)
    expect(await store.chain(opened.chain)).toEqual(opened)
    expect(await store.chain('chain-nobody-opened')).toBeUndefined()
  })

  it('refuses to open a chain that names no wiki', async () => {
    // A chain is bound to ONE wiki (plan 5.1 point 4), and the binding is what the mismatch check
    // below compares against. A chain bound to nothing would make that check vacuous for exactly
    // the caller that lost the wiki name.
    const store = newStore()
    await expect(store.openChain('', OPENER)).rejects.toThrow(ChainWikiError)
    await expect(store.openChain('   ', OPENER)).rejects.toThrow(ChainWikiError)
  })

  it('refuses a draft for a wiki other than the one the chain is bound to', async () => {
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    await expect(store.put(draftFor(chain.chain, 'memory.md', OTHER_WIKI))).rejects.toThrow(
      ChainWikiError,
    )
    expect(await store.drafts(chain.chain)).toEqual([])
  })

  it('refuses a draft for a chain nobody opened, rather than opening one', async () => {
    // An invented chain would come with a fresh feedback budget, which is the loophole the counter
    // on the chain exists to close.
    const store = newStore()
    await expect(store.put(draftFor('chain-invented'))).rejects.toThrow(UnknownChainError)
    expect(await store.chain('chain-invented')).toBeUndefined()
  })
})

describe('InMemoryDraftStore chainsOpenedBefore', () => {
  // The retention of held station 6 chains reads this: every chain one party opened before a
  // cut-off, and nothing else.
  it('answers the chains one party opened before the cut-off, and no other', async () => {
    let now = '2026-09-01T00:00:00.000Z'
    const store = new InMemoryDraftStore({ now: () => now, newChainId: chainIds() })
    const old = await store.openChain(WIKI, 'station-6')
    await store.openChain(WIKI, OPENER)
    now = '2026-10-05T00:00:00.000Z'
    await store.openChain(WIKI, 'station-6')

    const found = await store.chainsOpenedBefore('station-6', '2026-10-01T00:00:00.000Z')

    expect(found.map((c) => c.chain)).toEqual([old.chain])
  })
})

describe('InMemoryDraftStore drafts', () => {
  it('answers a draft that was put, by its chain and its id', async () => {
    // `UC-KNOW-10`: "the draft carries an identity that survives between the two calls / And the
    // second call authorizes the write by that identity" (:270-274).
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    const draft = draftFor(chain.chain)
    await store.put(draft)
    expect(await store.get(chain.chain, draft.id)).toEqual(draft)
  })

  it('answers undefined for a known id in the wrong chain', async () => {
    // The security half of the pair key: this is what stops a confirmation given in one chain from
    // naming a draft in another.
    const store = newStore()
    const mine = await store.openChain(WIKI, OPENER)
    const yours = await store.openChain(WIKI, OPENER)
    const draft = draftFor(mine.chain, 'memory.md')
    await store.put(draft)
    expect(await store.get(yours.chain, draft.id)).toBeUndefined()
    expect(await store.get('chain-invented', draft.id)).toBeUndefined()
  })

  it('answers undefined for an unknown id in a known chain', async () => {
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    await store.put(draftFor(chain.chain))
    expect(await store.get(chain.chain, 'f'.repeat(64))).toBeUndefined()
  })

  it('holds two chains of one identical draft as two entries with independent counts', async () => {
    // The id alone is never a store key (plan 5.1 point 2): two people fixing the same typo produce
    // the same id, and they have different round counts, reviews and confirmations.
    const store = newStore({ cap: 3 })
    const mine = await store.openChain(WIKI, OPENER)
    const yours = await store.openChain(WIKI, OPENER)
    const here = draftFor(mine.chain)
    const there = draftFor(yours.chain)
    expect(there.id).toBe(here.id)
    await store.put(here)
    await store.put(there)

    expect((await store.get(mine.chain, here.id))?.chain).toBe(mine.chain)
    expect((await store.get(yours.chain, here.id))?.chain).toBe(yours.chain)

    await store.spendRound(mine.chain)
    expect((await store.chain(mine.chain))?.rounds).toBe(1)
    expect((await store.chain(yours.chain))?.rounds).toBe(0)
  })

  it('answers the most recently put draft as the latest, and every draft in put order', async () => {
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    const first = draftFor(chain.chain, 'memory.md')
    const second = draftFor(chain.chain, 'guidelines/node.md')
    await store.put(first)
    await store.put(second)
    expect((await store.latest(chain.chain))?.id).toBe(second.id)
    expect((await store.drafts(chain.chain)).map((draft) => draft.id)).toEqual([
      first.id,
      second.id,
    ])
  })

  it('keeps one chain drafts out of another, and answers empty for an unopened chain', async () => {
    // A read of an unknown chain is answered rather than refused: it hands out nothing and
    // authorizes nothing, while the WRITE paths refuse, because only a write can be given a budget
    // that was never granted.
    const store = newStore()
    const mine = await store.openChain(WIKI, OPENER)
    const yours = await store.openChain(WIKI, OPENER)
    await store.put(draftFor(mine.chain))
    expect(await store.drafts(yours.chain)).toEqual([])
    expect(await store.latest(yours.chain)).toBeUndefined()
    expect(await store.drafts('chain-invented')).toEqual([])
    expect(await store.latest('chain-invented')).toBeUndefined()
  })

  it('moves a draft that is produced again to the end, so the latest is the last one produced', async () => {
    // THE HOLE THIS CLOSES. `order` is the sequence in which drafts were PRODUCED, and a round
    // that falls back to earlier content produces that content again: the id is the content hash,
    // so the draft comes back under the id it already had. While a second put only replaced the
    // entry in place, `latest` went on answering the draft BEFORE it, and the caller waiting at
    // the capped exit was handed the wrong one, against `UC-KNOW-30` ("the flagged draft waits for
    // the user"). The history gains no entry either way: the id moves, it is not added.
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    const first = draftFor(chain.chain, 'memory.md')
    const second = draftFor(chain.chain, 'guidelines/node.md')
    await store.put(first)
    await store.put(second)
    await store.put(first)

    expect((await store.latest(chain.chain))?.id).toBe(first.id)
    expect((await store.drafts(chain.chain)).map((draft) => draft.id)).toEqual([
      second.id,
      first.id,
    ])
  })

  it('replaces a draft put twice under its own id rather than listing it twice', async () => {
    // The cap re-puts the latest draft with the flag on it, so a second put of one id has to be the
    // same draft in the same place and not a second entry in the chain history.
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    const draft = draftFor(chain.chain)
    await store.put(draft)
    await store.put({ ...draft, reviewRounds: 2 })
    expect(await store.drafts(chain.chain)).toHaveLength(1)
    expect((await store.get(chain.chain, draft.id))?.reviewRounds).toBe(2)
  })
})

describe('InMemoryDraftStore copies', () => {
  it('does not hand out the objects it holds', async () => {
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    const draft = draftFor(chain.chain)
    await store.put(draft)

    const handed = await store.get(chain.chain, draft.id)
    handed!.rounds = 99
    handed!.pages[0].content = 'tampered'
    handed!.files.pop()
    expect(await store.get(chain.chain, draft.id)).toEqual(draft)

    const listed = await store.drafts(chain.chain)
    listed.pop()
    expect(await store.drafts(chain.chain)).toHaveLength(1)

    const record = await store.chain(chain.chain)
    record!.rounds = 99
    expect((await store.chain(chain.chain))?.rounds).toBe(0)
  })

  it('does not keep a reference to the draft it was handed', async () => {
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    const draft = draftFor(chain.chain)
    await store.put(draft)
    const mutated = draft
    mutated.rounds = 99
    mutated.pages[0].content = 'tampered'
    expect((await store.get(chain.chain, draft.id))?.rounds).toBe(0)
    expect((await store.get(chain.chain, draft.id))?.pages[0].content).toBe('# Heading\nnew line\n')
  })
})

describe('InMemoryDraftStore cap', () => {
  it('defaults to the cap the shape file declares', () => {
    expect(new InMemoryDraftStore().cap).toBe(DEFAULT_FEEDBACK_CAP)
    expect(DEFAULT_FEEDBACK_CAP).toBe(10)
  })

  it('takes the cap from its constructor and reads no environment variable', () => {
    // `KB_WRITE_FEEDBACK_CAP` is the route layer's to read (plan decision 4). A store that read it
    // itself would answer one cap in a test and another in a deployment, and the number in the flag
    // the user gets would depend on which of the two was right.
    const before = process.env.KB_WRITE_FEEDBACK_CAP
    process.env.KB_WRITE_FEEDBACK_CAP = '1'
    try {
      expect(new InMemoryDraftStore().cap).toBe(DEFAULT_FEEDBACK_CAP)
      expect(new InMemoryDraftStore({ cap: 4 }).cap).toBe(4)
    } finally {
      if (before === undefined) {
        delete process.env.KB_WRITE_FEEDBACK_CAP
      } else {
        process.env.KB_WRITE_FEEDBACK_CAP = before
      }
    }
  })

  it('spends exactly cap rounds and then caps without counting any further', async () => {
    const store = newStore({ cap: 2 })
    const chain = await store.openChain(WIKI, OPENER)
    const draft = draftFor(chain.chain)
    await store.put(draft)

    expect(await store.spendRound(chain.chain)).toEqual({ kind: 'spent', rounds: 1 })
    expect(await store.spendRound(chain.chain)).toEqual({ kind: 'spent', rounds: 2 })
    expect(await store.spendRound(chain.chain)).toEqual({
      kind: 'capped',
      rounds: 2,
      cap: 2,
      draft: { ...draft, capped: true },
    })
    // Asking again neither counts nor changes the answer: the rounds have ended.
    expect(await store.spendRound(chain.chain)).toEqual({
      kind: 'capped',
      rounds: 2,
      cap: 2,
      draft: { ...draft, capped: true },
    })
    expect((await store.chain(chain.chain))?.rounds).toBe(2)
  })

  it('flags the chain and the latest draft the user gets back', async () => {
    const store = newStore({ cap: 1 })
    const chain = await store.openChain(WIKI, OPENER)
    const draft = draftFor(chain.chain)
    await store.put(draft)

    await store.spendRound(chain.chain)
    expect((await store.latest(chain.chain))?.capped).toBe(false)
    expect((await store.chain(chain.chain))?.capped).toBe(false)

    await store.spendRound(chain.chain)
    expect((await store.latest(chain.chain))?.capped).toBe(true)
    expect((await store.get(chain.chain, draft.id))?.capped).toBe(true)
    expect((await store.chain(chain.chain))?.capped).toBe(true)
  })

  it('reads a cap of zero as no rounds at all rather than as no cap', async () => {
    const store = newStore({ cap: 0 })
    const chain = await store.openChain(WIKI, OPENER)
    await store.put(draftFor(chain.chain))
    const outcome = await store.spendRound(chain.chain)
    expect(outcome.kind).toBe('capped')
    expect((await store.chain(chain.chain))?.rounds).toBe(0)
  })

  it('keeps the count on the chain, so a new draft does not hand out a fresh budget', async () => {
    // A round CREATES a new draft, which is why the counter cannot live on the draft (plan decision
    // 4): a per-draft counter would sit at one forever and never reach the cap.
    const store = newStore({ cap: 2 })
    const chain = await store.openChain(WIKI, OPENER)
    await store.put(draftFor(chain.chain, 'memory.md'))
    await store.spendRound(chain.chain)
    await store.spendRound(chain.chain)

    const revised = draftFor(chain.chain, 'guidelines/node.md')
    await store.put(revised)
    expect((await store.chain(chain.chain))?.rounds).toBe(2)
    const outcome = await store.spendRound(chain.chain)
    expect(outcome).toEqual({
      kind: 'capped',
      rounds: 2,
      cap: 2,
      draft: { ...revised, capped: true },
    })
  })

  it('refuses to spend a round on a chain nobody opened', async () => {
    // Silently opening one here would hand every caller a fresh budget by naming a chain that does
    // not exist, which is the whole cap defeated by a typo.
    const store = newStore({ cap: 2 })
    await expect(store.spendRound('chain-invented')).rejects.toThrow(UnknownChainError)
    expect(await store.chain('chain-invented')).toBeUndefined()
  })

  it('refuses to cap a chain that holds no draft rather than inventing one', async () => {
    // The capped outcome carries the draft that goes to the user, and there is none. Answering with
    // anything here would be the store authoring a draft.
    const store = newStore({ cap: 0 })
    const chain = await store.openChain(WIKI, OPENER)
    await expect(store.spendRound(chain.chain)).rejects.toThrow(ChainHasNoDraftError)
  })
})

describe('InMemoryDraftStore close', () => {
  it('ends the chain: the record and every draft of it are gone', async () => {
    // The hole this closes: the gate's `dispose` ended the WORKSPACE and nothing else, so the chain
    // record and every draft of it stayed here for the life of the process. A draft needs no
    // workspace to be authorized and written, so a chain whose life had been ended could still
    // produce a page. `UC-KNOW-10` ends the life of the DRAFT, not only of the tree it came out of:
    // "When the harness ends the life of that draft ... And the knowledge base holds no record of
    // the change" (know-knowledge-and-context-architecture.md:276-281). It is also the one thing in
    // this store that grew without bound, because nothing else ever removed a chain.
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    const draft = draftFor(chain.chain)
    await store.put(draft)

    await store.close(chain.chain)

    expect(await store.chain(chain.chain)).toBeUndefined()
    expect(await store.get(chain.chain, draft.id)).toBeUndefined()
    expect(await store.latest(chain.chain)).toBeUndefined()
    expect(await store.drafts(chain.chain)).toEqual([])
  })

  it('refuses every later write on a closed chain the way it refuses one nobody opened', async () => {
    // A closed chain is not a chain with an empty history, and the difference is the budget: a write
    // path that answered here would hand a chain whose rounds have ended a FRESH feedback budget,
    // which is the loophole the counter on the chain exists to close, reached through the exit
    // rather than through an invented id.
    const store = newStore({ cap: 2 })
    const chain = await store.openChain(WIKI, OPENER)
    await store.put(draftFor(chain.chain))
    await store.spendRound(chain.chain)

    await store.close(chain.chain)

    await expect(store.put(draftFor(chain.chain))).rejects.toThrow(UnknownChainError)
    await expect(store.spendRound(chain.chain)).rejects.toThrow(UnknownChainError)
    // And the refused write opened nothing, so the spent round did not come back with it.
    expect(await store.chain(chain.chain)).toBeUndefined()
  })

  it('closes one chain without touching another', async () => {
    // Two chains are two budgets and two histories (plan 5.1 point 2), and ending one is not a
    // reason to lose the other: the two can hold a byte-identical draft under one id, so a close
    // that reached for the id rather than for the pair would empty a chain nobody ended.
    const store = newStore({ cap: 3 })
    const mine = await store.openChain(WIKI, OPENER)
    const yours = await store.openChain(WIKI, 'ines')
    const here = draftFor(mine.chain)
    const there = draftFor(yours.chain)
    expect(there.id).toBe(here.id)
    await store.put(here)
    await store.put(there)
    await store.spendRound(yours.chain)

    await store.close(mine.chain)

    expect(await store.chain(mine.chain)).toBeUndefined()
    expect((await store.chain(yours.chain))?.rounds).toBe(1)
    expect((await store.get(yours.chain, there.id))?.chain).toBe(yours.chain)
    expect(await store.drafts(yours.chain)).toHaveLength(1)
  })

  it('closes twice, and closes a chain nobody opened, without complaining', async () => {
    // Idempotent because the party that decides WHEN a chain ends is not this store (`WP-40.5`), and
    // a caller that cannot know whether it already ran must not be punished for asking twice. It
    // answers rather than refuses for the same reason a read of an unknown chain does: closing hands
    // out nothing and grants nothing, so there is no budget for an invented id to be given.
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    await store.put(draftFor(chain.chain))

    await expect(store.close(chain.chain)).resolves.toBeUndefined()
    await expect(store.close(chain.chain)).resolves.toBeUndefined()
    await expect(store.close('chain-invented')).resolves.toBeUndefined()
    expect(await store.chain('chain-invented')).toBeUndefined()
  })
})

describe('the user prompt the chain descends from', () => {
  it('records the prompt, so the doc-review agent can tell its two callers apart', async () => {
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER, 'drop the stale deploy note')
    expect(chain.userPrompt).toBe('drop the stale deploy note')
    expect((await store.chain(chain.chain))?.userPrompt).toBe('drop the stale deploy note')
  })

  it('leaves the field off a chain nobody prompted, which is Station 6', async () => {
    const store = newStore()
    const chain = await store.openChain(WIKI, OPENER)
    // Absent and not present-with-undefined: the presence of the key is the caller signal, and
    // every assertion in this file that compares a whole record depends on it staying off.
    expect('userPrompt' in chain).toBe(false)
  })

  it('refuses a prompt that is present and blank, the way it refuses a blank wiki', async () => {
    const store = newStore()
    await expect(store.openChain(WIKI, OPENER, '')).rejects.toThrow(ChainPromptError)
    await expect(store.openChain(WIKI, OPENER, '   ')).rejects.toThrow(ChainPromptError)
  })
})
