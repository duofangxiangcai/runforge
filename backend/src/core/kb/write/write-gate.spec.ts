import { UnavailableWikiWriter } from './wiki-writer.port'
import { decideWrite, renderRefusal, type WriteGateInput } from './write-gate'
import type {
  ConfirmationOffer,
  Draft,
  ForcedReason,
  MechanicalFinding,
  WriteRefusal,
} from './write-shapes'

// Every test here starts from a draft that WOULD be written and breaks exactly one thing. A fixture
// that already refused for a second reason would let an ordering test pass while the order was
// wrong, which is the one bug a gate's own suite has to be built not to hide.
const BASE = '1f0c8b7a6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f10'
const MOVED_HEAD = 'aa11bb22cc33dd44ee55ff6677889900aabbccdd'

// The en dash and the em dash, by code point. Both are forbidden in anything this repository
// writes, so the rendered messages are checked for them.
const DASH_CHARACTERS = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`)

// Both shapes a removal takes, because the rendered sentence differs between them and a fixture
// that only ever deleted whole pages would let the commoner of the two go unrendered.
const REMOVAL: ForcedReason = {
  kind: 'removal',
  path: 'guidelines/testing.md',
  removes: 'page',
}
const TRIMMED: ForcedReason = {
  kind: 'removal',
  path: 'guidelines/testing.md',
  removes: 'text',
}
const RULE_L3: ForcedReason = { kind: 'rule-layer', path: 'guidelines/node.md', layer: 'L3' }
const RULE_L1: ForcedReason = { kind: 'rule-layer', path: 'memory.md', layer: 'L1' }

const RECORD_FINDING: MechanicalFinding = {
  check: 'code-path-record',
  page: 'projects/sampleapp/notes.md',
  detail: 'the front matter names no code path',
}
const COPY_FINDING: MechanicalFinding = {
  check: 'copy-state',
  page: 'projects/sampleapp/mirror.md',
  detail: 'the page declares no copy state',
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    chain: 'chain-7',
    id: '4d1e0a9c8b7f6e5d',
    wiki: 'general-wiki',
    base: BASE,
    patch: '--- a/projects/sampleapp/notes.md\n+++ b/projects/sampleapp/notes.md\n',
    files: [
      { path: 'projects/sampleapp/notes.md', kind: 'modified', addedLines: 3, removedLines: 0 },
    ],
    pages: [{ path: 'projects/sampleapp/notes.md', content: 'Notes.\n' }],
    rounds: 0,
    reviewRounds: 1,
    class: { kind: 'free' },
    checks: [],
    capped: false,
    createdAt: '2026-09-09T10:00:00.000Z',
    ...overrides,
  }
}

// `humanConfirmed` defaults to false on purpose: a free draft has to be allowed without anybody
// confirming anything (`know-knowledge-and-context-architecture.md:331-335`), so the default input
// is also the scenario that would break first if the gate started forcing everything.
function input(overrides: Partial<WriteGateInput> = {}): WriteGateInput {
  return {
    draft: draft(),
    review: { kind: 'approved' },
    humanConfirmed: false,
    hasGrant: true,
    ...overrides,
  }
}

const forcedDraft = (reasons: ForcedReason[]): Draft =>
  draft({ class: { kind: 'forced', reasons } })

describe('decideWrite', () => {
  describe('what it allows, which is UC-KNOW-12 read forwards', () => {
    // Three scenarios of `UC-KNOW-12` in one test, because they are one rule seen from three sides:
    // a removal and a rule-layer change wait for a person (:319-329), and an addition to L5 does not
    // (:331-335). Splitting them into three tests would let two of them pass while the rule that
    // connects them was gone.
    it('allows a free draft unconfirmed, and a forced draft once a person confirmed it', () => {
      expect(decideWrite(input())).toEqual({ kind: 'allowed' })
      expect(decideWrite(input({ draft: forcedDraft([REMOVAL]), humanConfirmed: true }))).toEqual({
        kind: 'allowed',
      })
      expect(decideWrite(input({ draft: forcedDraft([RULE_L3]), humanConfirmed: true }))).toEqual({
        kind: 'allowed',
      })
    })

    // The gate has six reasons and no seventh. Whether a diff with no files becomes a draft at all
    // is decided where the draft is built, not here, so an empty draft is not an input this
    // function may invent a refusal for: doing so would make the same draft refusable for a reason
    // that no other caller of the gate could see.
    it('has no opinion on an empty draft beyond its six reasons', () => {
      const empty = draft({ patch: '', files: [], pages: [] })
      expect(decideWrite(input({ draft: empty }))).toEqual({ kind: 'allowed' })
    })

    // Plan 5.1 point 3: the push in D6 is a compare-and-swap against the head, so a head the caller
    // never read cannot be turned into a refusal here without refusing every caller that does not
    // fetch. The distinction this test protects is that `undefined` means "not read" and not "it
    // matches", and the guarantee for the not-read case lives in the writer, not in this function.
    it('does not refuse when the remote head was not read at all', () => {
      expect(decideWrite(input({ remoteHead: undefined }))).toEqual({ kind: 'allowed' })
      expect(decideWrite(input({ remoteHead: BASE }))).toEqual({ kind: 'allowed' })
    })
  })

  describe('the order of the refusals, first one wins', () => {
    // `completion-gate.ts:6-9`: evaluation stops at the first failure so that a failure has one
    // nameable author. Each of these tests sets up two refusals at once and asserts which one is
    // reported, because that is the only way the order is observable from outside.
    it('reports the cap and not a check, because a capped draft is a request that ended', () => {
      const decision = decideWrite(
        input({ draft: draft({ capped: true, rounds: 10, checks: [RECORD_FINDING] }) }),
      )
      expect(decision).toEqual({ kind: 'refused', refusal: { kind: 'cap-reached', rounds: 10 } })
    })

    it('reports the cap and not the missing grant', () => {
      const decision = decideWrite(
        input({ draft: draft({ capped: true, rounds: 4 }), hasGrant: false }),
      )
      expect(decision).toEqual({ kind: 'refused', refusal: { kind: 'cap-reached', rounds: 4 } })
    })

    it('reports the first mechanical finding and not the second', () => {
      const decision = decideWrite(
        input({ draft: draft({ checks: [COPY_FINDING, RECORD_FINDING] }) }),
      )
      expect(decision).toEqual({
        kind: 'refused',
        refusal: {
          kind: 'mechanical-check',
          check: 'copy-state',
          detail: expect.stringContaining('projects/sampleapp/mirror.md'),
          of: 2,
        },
      })
    })

    it('reports the mechanical check and not the review refusal', () => {
      const decision = decideWrite(
        input({
          draft: draft({ checks: [RECORD_FINDING] }),
          review: { kind: 'refused', detail: 'the page reads like a rule' },
        }),
      )
      expect(decision).toEqual({
        kind: 'refused',
        refusal: {
          kind: 'mechanical-check',
          check: 'code-path-record',
          detail: expect.stringContaining('the front matter names no code path'),
          of: 1,
        },
      })
    })

    // The one ordering choice worth arguing: a person must never be asked to confirm a draft the
    // reviewer already rejected. Plan decision 2 made a successful review the precondition of an
    // edit rather than an advisory step, so the review is answered before the confirmation is asked
    // for.
    it('reports the review refusal and not the missing human confirmation', () => {
      const decision = decideWrite(
        input({
          draft: forcedDraft([REMOVAL]),
          humanConfirmed: false,
          review: { kind: 'refused', detail: 'the removal loses the only account of the retry' },
        }),
      )
      expect(decision).toEqual({
        kind: 'refused',
        refusal: {
          kind: 'review-refused',
          detail: 'the removal loses the only account of the retry',
        },
      })
    })

    it('reports the missing human confirmation and not the stale base', () => {
      const decision = decideWrite(input({ draft: forcedDraft([RULE_L1]), remoteHead: MOVED_HEAD }))
      expect(decision).toEqual({
        kind: 'refused',
        refusal: { kind: 'needs-human-confirmation', reasons: [RULE_L1] },
      })
    })

    it('reports the stale base and not the missing grant', () => {
      const decision = decideWrite(input({ remoteHead: MOVED_HEAD, hasGrant: false }))
      expect(decision).toEqual({
        kind: 'refused',
        refusal: { kind: 'stale-base', base: BASE, head: MOVED_HEAD },
      })
    })
  })

  describe('what each refusal carries', () => {
    it('takes the round count of a capped draft from the draft', () => {
      const decision = decideWrite(input({ draft: draft({ capped: true, rounds: 10 }) }))
      expect(decision).toEqual({ kind: 'refused', refusal: { kind: 'cap-reached', rounds: 10 } })
    })

    // `WriteRefusal`'s `mechanical-check` has no page field (`write-shapes.ts`), so the page has
    // to travel inside the detail or it is lost between the check and the operator reading the
    // message. This test is what says the fold happens here, at the one place holding both.
    it('folds the page of a finding into the detail, since the refusal has no page field', () => {
      const decision = decideWrite(input({ draft: draft({ checks: [RECORD_FINDING] }) }))
      expect(decision.kind).toBe('refused')
      if (decision.kind !== 'refused') return
      expect(decision.refusal).toEqual({
        kind: 'mechanical-check',
        check: 'code-path-record',
        detail: expect.stringContaining('projects/sampleapp/notes.md'),
        of: 1,
      })
      expect(renderRefusal(decision.refusal)).toContain('projects/sampleapp/notes.md')
    })

    // The refusal names ONE finding, and until now it said nothing about how many were behind it,
    // so a reader could not tell whether the fix in front of them ends the refusal or is the first
    // of five. The count is the draft's whole finding list, which is the list the agent already
    // holds (`write-shapes.ts`'s `Draft.checks`).
    it('says how many mechanical findings the named one is out of', () => {
      const one = decideWrite(input({ draft: draft({ checks: [RECORD_FINDING] }) }))
      const two = decideWrite(input({ draft: draft({ checks: [RECORD_FINDING, COPY_FINDING] }) }))
      expect(one.kind === 'refused' ? one.refusal : undefined).toMatchObject({ of: 1 })
      expect(two.kind === 'refused' ? two.refusal : undefined).toMatchObject({ of: 2 })
    })

    // The cause of the missing confirmation travels with it, because the same sentence used to be
    // produced for four different situations and none of them was named: nothing was sent, the
    // name was not the caller, the caller was the party that opened the chain, or the caller acted
    // through an agent run. A single-account operator reading the old text had no way to find out
    // which of the four it was in.
    it('carries the cause of the missing confirmation onto the refusal', () => {
      const decision = decideWrite(input({ draft: forcedDraft([REMOVAL]), offered: 'the-opener' }))
      expect(decision).toEqual({
        kind: 'refused',
        refusal: {
          kind: 'needs-human-confirmation',
          reasons: [REMOVAL],
          offered: 'the-opener',
        },
      })
    })

    // Absent is a caller that did not establish the cause, not a fifth cause. The gate hands
    // through what it was given and invents nothing, so a caller that cannot say why gets the
    // refusal without the extra sentence rather than a guess about its own inputs.
    it('leaves the cause off when the caller did not establish one', () => {
      const decision = decideWrite(input({ draft: forcedDraft([REMOVAL]) }))
      expect(decision).toEqual({
        kind: 'refused',
        refusal: { kind: 'needs-human-confirmation', reasons: [REMOVAL] },
      })
    })

    it('carries every forced reason, not only the first', () => {
      const decision = decideWrite(input({ draft: forcedDraft([REMOVAL, RULE_L3, RULE_L1]) }))
      expect(decision).toEqual({
        kind: 'refused',
        refusal: { kind: 'needs-human-confirmation', reasons: [REMOVAL, RULE_L3, RULE_L1] },
      })
    })

    it('names both commits in a stale-base refusal', () => {
      const decision = decideWrite(input({ remoteHead: MOVED_HEAD }))
      expect(decision).toEqual({
        kind: 'refused',
        refusal: { kind: 'stale-base', base: BASE, head: MOVED_HEAD },
      })
    })
  })

  describe('fail-closed', () => {
    // `UC-KNOW-12` (:319-329) is only true if there is NO combination of the other inputs that gets
    // a forced draft past the confirmation. The loop is the assertion: a single happy-path test
    // would prove nothing about a gate.
    it('never allows a forced draft that no person confirmed, whatever else is set', () => {
      const forced = forcedDraft([REMOVAL, RULE_L3])
      const variants: WriteGateInput[] = [
        input({ draft: forced }),
        input({ draft: forced, remoteHead: BASE }),
        input({ draft: forced, review: { kind: 'approved' }, hasGrant: true, remoteHead: BASE }),
        input({ draft: { ...forced, rounds: 3, reviewRounds: 2 } }),
      ]
      for (const variant of variants) {
        expect(decideWrite(variant)).toEqual({
          kind: 'refused',
          refusal: { kind: 'needs-human-confirmation', reasons: [REMOVAL, RULE_L3] },
        })
      }
    })

    // A forced class with an empty reasons list should not exist. If it ever does, it must not be
    // the one input that walks through: an implementation asking `reasons.length > 0` would fail
    // OPEN on exactly the malformed draft it has the least reason to trust.
    it('refuses a forced draft whose reasons list is empty, because the class is what forces', () => {
      const decision = decideWrite(input({ draft: forcedDraft([]) }))
      expect(decision).toEqual({
        kind: 'refused',
        refusal: { kind: 'needs-human-confirmation', reasons: [] },
      })
    })

    // `UC-KNOW-9` (:238-243): the credential is granted for one write. A decision that allowed a
    // write without a grant would make the grant decorative.
    it('never allows a write without a grant, whatever else about the draft is clean', () => {
      const variants: WriteGateInput[] = [
        input({ hasGrant: false }),
        input({ hasGrant: false, remoteHead: BASE }),
        input({
          hasGrant: false,
          draft: forcedDraft([RULE_L1]),
          humanConfirmed: true,
          remoteHead: BASE,
        }),
      ]
      for (const variant of variants) {
        expect(decideWrite(variant)).toEqual({ kind: 'refused', refusal: { kind: 'no-grant' } })
      }
    })

    // A review verdict that is neither approved nor refused cannot exist in the type, so the
    // fail-closed question for the review channel is the other one: an approval must not be able to
    // buy a draft out of a check that code ran. The corpus puts the mechanical check ahead of any
    // judgement for the same reason: "A check that code can run never goes to an agent" (:808-811).
    it('does not let an approved review rescue a draft that fails a mechanical check', () => {
      const decision = decideWrite(
        input({
          draft: draft({ checks: [COPY_FINDING] }),
          review: { kind: 'approved' },
          humanConfirmed: true,
          remoteHead: BASE,
        }),
      )
      expect(decision).toEqual({
        kind: 'refused',
        refusal: {
          kind: 'mechanical-check',
          check: 'copy-state',
          detail: expect.stringContaining('the page declares no copy state'),
          of: 1,
        },
      })
    })

    // The other half of that question, and the one the review became able to be asked at all on
    // 2026-09-10: the verdict is now PRODUCED WITH THE DRAFT and read back here, so it can be
    // absent (`write-shapes.ts`'s `Draft.review`). An absent verdict refuses.
    //
    // The branch is unreachable while the service holds its side of the bargain, and it is written
    // anyway. The reviewer is skipped for exactly one reason, a mechanical finding
    // (`write-gate.service.ts`), and that finding refuses one step earlier, so the draft handed
    // over here has no checks either: nothing else in the input can produce this refusal. What
    // would fail OPEN without it is the day either of those two moves, and a gate that wrote a
    // draft nobody read because a FIELD WAS MISSING is the failure this whole package exists to
    // prevent.
    it('refuses a draft that carries no review verdict at all', () => {
      const decision = decideWrite({
        draft: draft({ checks: [] }),
        humanConfirmed: true,
        hasGrant: true,
      })
      expect(decision).toEqual({
        kind: 'refused',
        refusal: { kind: 'review-refused', detail: expect.stringContaining('no review verdict') },
      })
      // Rendered as the one review refusal there is, so the reader is not shown a second vocabulary
      // for a draft that was not read.
      if (decision.kind !== 'refused') return
      expect(renderRefusal(decision.refusal)).toContain('doc-review agent')
    })

    // An empty string is a head that WAS read, and it differs from the base, so it is stale. An
    // implementation written as `if (remoteHead && ...)` would treat it as "not read" and allow the
    // write, which is the falsy-value hole this test exists for.
    it('treats an empty remote head as read and stale, not as unread', () => {
      expect(decideWrite(input({ remoteHead: '' }))).toEqual({
        kind: 'refused',
        refusal: { kind: 'stale-base', base: BASE, head: '' },
      })
    })

    // Purity, asserted rather than trusted: the gate takes no clock and no store, so the same input
    // twice is the same decision twice, and calling it must not mutate the draft it was handed.
    it('is pure: it neither mutates its input nor answers differently the second time', () => {
      const given = input({ draft: forcedDraft([REMOVAL]), remoteHead: MOVED_HEAD })
      const snapshot = JSON.stringify(given)
      expect(decideWrite(given)).toEqual(decideWrite(given))
      expect(JSON.stringify(given)).toBe(snapshot)
    })
  })
})

describe('renderRefusal', () => {
  // One rendering function for every call site, for the reason `agent-register/gate.ts:31-48`
  // gives: two call sites with two texts drift, and then the two halves of one rule read as two
  // rules. Each test below asserts that the message names the thing whoever reads it has to change.
  it('names the rounds spent and the cap for cap-reached', () => {
    const message = renderRefusal({ kind: 'cap-reached', rounds: 10 })
    expect(message).toContain('10')
    expect(message).toContain('feedback cap')
  })

  it('names the check and the page for mechanical-check', () => {
    const message = renderRefusal({
      kind: 'mechanical-check',
      check: 'code-path-record',
      detail: 'projects/sampleapp/notes.md: the front matter names no code path',
    })
    expect(message).toContain('code-path-record')
    expect(message).toContain('projects/sampleapp/notes.md')
    expect(message).toContain('the front matter names no code path')
  })

  it('still names the check when a finding carries an empty detail', () => {
    expect(renderRefusal({ kind: 'mechanical-check', check: 'copy-state', detail: '' })).toContain(
      'copy-state',
    )
  })

  it('names the reviewer and its reason for review-refused', () => {
    const message = renderRefusal({ kind: 'review-refused', detail: 'the page states a rule' })
    expect(message).toContain('review')
    expect(message).toContain('the page states a rule')
  })

  // The kind is used for two different facts and one of them made the sentence contradict itself:
  // "the doc-review agent refused this draft: the draft carries no review verdict, so nobody has
  // read it" claims an actor in the same breath as it says nobody acted. The prefix has to be true
  // of both, so it states the absence of an approval rather than an act of refusing.
  it('claims no actor for a draft the reviewer never read', () => {
    const unread = renderRefusal({
      kind: 'review-refused',
      detail: 'the draft carries no review verdict, so nobody has read it',
    })
    expect(unread).toContain('no approval from the doc-review agent')
    expect(unread).not.toContain('refused this draft')
    // And the same prefix carries a real refusal, so there is still one text for the one kind.
    const refused = renderRefusal({ kind: 'review-refused', detail: 'the page states a rule' })
    expect(refused).toContain('no approval from the doc-review agent')
    expect(refused).toContain('the page states a rule')
  })

  it('says how many findings the named one is out of', () => {
    // "The mechanical check X refused this draft" alone leaves the reader guessing whether their
    // one fix ends the refusal. The count says it.
    const only = renderRefusal({
      kind: 'mechanical-check',
      check: 'copy-state',
      detail: 'a: b',
      of: 1,
    })
    const first = renderRefusal({
      kind: 'mechanical-check',
      check: 'copy-state',
      detail: 'a: b',
      of: 4,
    })
    expect(only).toContain('only')
    expect(first).toContain('4')
    expect(first).not.toBe(only)
  })

  it('names the path and the layer of a forced reason', () => {
    const message = renderRefusal({ kind: 'needs-human-confirmation', reasons: [RULE_L3] })
    expect(message).toContain('guidelines/node.md')
    expect(message).toContain('L3')
  })

  // A message naming one of three forced pages sends the person to look at a third of the draft,
  // which is worse than no message: they would confirm what they read and not what they authorize.
  it('renders every reason of a needs-human-confirmation, not just the first', () => {
    const message = renderRefusal({
      kind: 'needs-human-confirmation',
      reasons: [REMOVAL, RULE_L3, RULE_L1],
    })
    expect(message).toContain('guidelines/testing.md')
    expect(message).toContain('guidelines/node.md')
    expect(message).toContain('memory.md')
    expect(message).toContain('L3')
    expect(message).toContain('L1')
  })

  // A removal is two different decisions for the person confirming it: a page that goes, and a
  // page that stays and loses a line. The second is the commoner of the two, and it used to render
  // as "it removes X", which reads as the first.
  it('tells a deleted page from lost text in a forced reason', () => {
    expect(renderRefusal({ kind: 'needs-human-confirmation', reasons: [REMOVAL] })).toContain(
      'it deletes the page "guidelines/testing.md"',
    )
    expect(renderRefusal({ kind: 'needs-human-confirmation', reasons: [TRIMMED] })).toContain(
      'it deletes text from "guidelines/testing.md"',
    )
  })

  // The four causes of a rejected confirmation, each with its own remedy. The refusal is where a
  // single-account operator dead-ends, so a message that says only "a human confirmation is
  // needed" leaves them nothing to do; what they have to change differs per cause, which is why
  // one sentence for all four was the bug.
  const OFFERS = [
    'none',
    'not-the-caller',
    'the-opener',
    'agent-run',
  ] as const satisfies readonly ConfirmationOffer[]

  it('renders a different remedy for every cause of a missing confirmation', () => {
    const messages = OFFERS.map((offered) =>
      renderRefusal({ kind: 'needs-human-confirmation', reasons: [REMOVAL], offered }),
    )
    // Distinct, or two causes send their reader to the same fix and one of them is wrong.
    expect(new Set(messages).size).toBe(OFFERS.length)
    for (const message of messages) {
      // The reasons list stays in every one of them: the remedy is added, never substituted for
      // what the person is being asked to confirm.
      expect(message).toContain('guidelines/testing.md')
      expect(message.length).toBeGreaterThan(60)
    }
    const [none, notTheCaller, theOpener, agentRun] = messages
    expect(none).toContain('no confirmation')
    expect(notTheCaller).toContain('confirmedBy')
    expect(theOpener).toContain('opened this chain')
    expect(agentRun).toContain('agent run')
  })

  it('renders the plain sentence when no cause was established', () => {
    const message = renderRefusal({ kind: 'needs-human-confirmation', reasons: [REMOVAL] })
    expect(message).toContain('guidelines/testing.md')
    expect(message).toContain('human confirmation')
  })

  // **This case asserted a different remedy until 2026-09-17**, that the chain be disposed and a new
  // one opened, which was the only thing a reader could actually do while nothing called
  // `WriteWorkspace.refresh()`. The developer ruled the recovery in (ruling 3 of the doc-agent
  // campaign), `WriteGateService.refresh` is the caller, and a message that still sent people to
  // throw the chain away would cost them the drafting the ruling exists to save. What the case keeps
  // asserting is the part that did not change: both commits are named, and the remedy named is one
  // that exists.
  it('names both commits for stale-base, the refresh route, and the new authorization it needs', () => {
    const message = renderRefusal({ kind: 'stale-base', base: BASE, head: MOVED_HEAD })
    expect(message).toContain(BASE)
    expect(message).toContain(MOVED_HEAD)
    expect(message).not.toContain('absorb')
    expect(message).toContain('refresh')
    // The refreshed draft is a new draft, so the authorization this refusal came back from does not
    // reach it. A message that stopped at "refresh" would send its reader back here one call later.
    expect(message).toContain('different draft')
  })

  it('says that the grant is what is missing for no-grant', () => {
    expect(renderRefusal({ kind: 'no-grant' })).toContain('grant')
  })

  // Also the writer's (D6), and the one refusal whose remedy is neither a merge nor a
  // confirmation: the base still matches the wiki, so the patch itself cannot be trusted and the
  // draft has to be produced again. The message has to say that, or its reader retries the same
  // draft against the same base and gets the same refusal.
  it('names the detail and asks for a new draft for patch-refused', () => {
    const message = renderRefusal({
      kind: 'patch-refused',
      detail: 'error: guidelines/node.md: patch does not apply',
    })
    expect(message).toContain('guidelines/node.md')
    expect(message).toContain('patch does not apply')
    expect(message).toContain('produced again')
  })

  // `writer-unavailable` is produced by the writer (D6), never by `decideWrite`, and is rendered
  // here anyway: one rendering function means the chain does not grow a second text for the one
  // refusal the gate does not decide.
  it('says that this deployment has no wiki write channel bound for writer-unavailable', () => {
    const message = renderRefusal({ kind: 'writer-unavailable' })
    expect(message).toContain('no wiki write channel')
    expect(message).toContain('deployment')
  })

  // The one kind has TWO producers and they are missing two different things: the writer says no
  // write channel is bound, and the service says it cannot mint a grant because
  // `KB_WRITE_GRANT_SECRET` is unset. One text for both sent the operator of the second case to
  // the wiki credential, which is not the setting that is missing.
  it('names KB_WRITE_GRANT_SECRET when the grant secret is what is missing', () => {
    const message = renderRefusal({ kind: 'writer-unavailable', missing: 'grant-secret' })
    expect(message).toContain('KB_WRITE_GRANT_SECRET')
    expect(message).not.toContain('no wiki write channel')
  })

  it('keeps the write channel text when the channel is what is missing', () => {
    const message = renderRefusal({ kind: 'writer-unavailable', missing: 'write-channel' })
    expect(message).toContain('no wiki write channel')
    expect(message).not.toContain('KB_WRITE_GRANT_SECRET')
  })

  // The producer half of the same fix, asserted here because the port has no spec of its own and
  // because the field is worth nothing unless the two producers set it differently. The other
  // producer is the service, and its own case is in `write-gate.service.spec.ts`.
  it('is what UnavailableWikiWriter says about itself', async () => {
    await expect(
      new UnavailableWikiWriter().write({
        draft: draft(),
        grant: 'irrelevant, the writer never gets as far as verifying it',
      }),
    ).resolves.toEqual({
      kind: 'refused',
      refusal: { kind: 'writer-unavailable', missing: 'write-channel' },
    })
  })

  // Every kind `WriteRefusal` carries, written out ONCE and in one place. The table below is
  // checked against THIS list rather than against its own length, which is the hole that let
  // `patch-refused` sit outside the loop below: the kind was rendered and its message was never put
  // through the tone and the dash rules, and nothing failed because the only statement of what
  // "every kind" means was the table itself. `satisfies` ties each entry to the union, so a typo is
  // a compile error rather than a silently skipped kind.
  const REFUSAL_KINDS = [
    'cap-reached',
    'mechanical-check',
    'review-refused',
    'needs-human-confirmation',
    'stale-base',
    'no-grant',
    'writer-unavailable',
    'patch-refused',
  ] as const satisfies readonly WriteRefusal['kind'][]

  // The compiler is what enforces exhaustiveness (a switch with no default clause over the union).
  // This is the runtime half: a kind that fell through would render `undefined` here.
  const EVERY_KIND: WriteRefusal[] = [
    { kind: 'cap-reached', rounds: 10 },
    { kind: 'mechanical-check', check: 'literal-duplicate', detail: 'a: b' },
    { kind: 'review-refused', detail: 'the draft repeats an L3 rule' },
    { kind: 'needs-human-confirmation', reasons: [REMOVAL] },
    { kind: 'stale-base', base: BASE, head: MOVED_HEAD },
    { kind: 'no-grant' },
    { kind: 'writer-unavailable' },
    // The detail is a real one, taken from the shape `git apply` actually fails with, because this
    // message interpolates it: an entry with an empty detail would put the loop's tone and dash
    // rules over a sentence no caller ever reads.
    { kind: 'patch-refused', detail: 'error: guidelines/node.md: patch does not apply' },
  ]

  // The guard on the table, so a kind cannot escape the rules the loop below enforces. A ninth kind
  // added to `WriteRefusal` turns `renderRefusal` red in the compiler, is then added to
  // `REFUSAL_KINDS` because `satisfies` accepts nothing else, and fails HERE until the table
  // exercises it too.
  it('holds one example of every refusal kind, so none escapes the rules below', () => {
    expect(EVERY_KIND.map((refusal) => refusal.kind).sort()).toEqual([...REFUSAL_KINDS].sort())
    expect(EVERY_KIND).toHaveLength(REFUSAL_KINDS.length)
  })

  // The optional fields of three of those kinds each add a sentence, and a sentence that skipped
  // the tone and dash rules below would be a sentence nobody checked. The table above holds one
  // example per KIND; this one holds the variants, so both go through the same loop.
  const EVERY_VARIANT: WriteRefusal[] = [
    { kind: 'mechanical-check', check: 'copy-state', detail: 'a: b', of: 1 },
    { kind: 'mechanical-check', check: 'copy-state', detail: 'a: b', of: 3 },
    { kind: 'needs-human-confirmation', reasons: [TRIMMED] },
    ...OFFERS.map(
      (offered): WriteRefusal => ({
        kind: 'needs-human-confirmation',
        reasons: [REMOVAL],
        offered,
      }),
    ),
    { kind: 'writer-unavailable', missing: 'write-channel' },
    { kind: 'writer-unavailable', missing: 'grant-secret' },
  ]

  it.each([...EVERY_KIND, ...EVERY_VARIANT].map((refusal) => [refusal.kind, refusal] as const))(
    'renders a specific message for %s',
    (_kind, refusal) => {
      const message = renderRefusal(refusal)
      expect(typeof message).toBe('string')
      expect(message.length).toBeGreaterThan(20)
      // `registerRefusal`'s tone: plain and specific. A refusal is a normal outcome here, not an
      // incident, and it is read by the person who has to fix something.
      expect(message).not.toContain('!')
      // The repository forbids both dash characters in everything it writes, and these strings
      // reach responses and logs, so it is checked rather than assumed. The pattern is built from
      // code points because the same rule applies to this file.
      expect(message).not.toMatch(DASH_CHARACTERS)
    },
  )
})
