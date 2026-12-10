import { ucScenario } from '../../testing/uc-scenario'
import { UnknownDraftError } from '../../kb/write/write-gate.service'
import {
  DOC_AGENT_CORPUS,
  docAgentGateSpy,
  expand,
  MCP_SERVICE,
  pageOf,
  PERSON,
  PROJECT_WIKI,
  SUPPLIED,
} from '../../testing/doc-agent-gate'
import type { DocAgentCaller } from './agent-shapes'

const inSession: DocAgentCaller = { kind: 'session', username: MCP_SERVICE }

ucScenario(
  { uc: 'UC-KNOW-10', anchor: '0f42c106', scenario: 'The first call returns a draft' },
  async () => {
    const spy = docAgentGateSpy(DOC_AGENT_CORPUS)
    try {
      // "Given a session that asks the documentation agent for a change". An L5 page, so the class
      // is free and the second call below can authorize without a second party; the forced classes
      // are `UC-KNOW-12`'s and are asserted in full by `uc-know-8.spec.ts`'s table.
      const outcome = await expand(spy, pageOf(PROJECT_WIKI, 'notes/retry.md'), inSession)
      expect(outcome.kind).toBe('drafted')
      if (outcome.kind !== 'drafted') throw new Error('unreachable')

      expect(outcome.draft.pieces.map((piece) => piece.path)).toEqual(['notes/retry.md'])
      // The supplied text really reached the page: the patch is the gate's, taken from the tree the
      // agent authored into, so this is the round trip and not the fixture read back.
      expect(spy.review.requests[0].draft.patch).toContain(SUPPLIED)
      // "And the call writes nothing." Not an absence of assertions: the writer is the only thing in
      // this harness that can reach a wiki, and it was never handed anything.
      expect(spy.writer.requests).toEqual([])
      expect(spy.gate.authorize).not.toHaveBeenCalled()
    } finally {
      spy.dispose()
    }
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-10',
    anchor: '865de358',
    scenario: 'The draft keeps its identity until the second call',
  },
  async () => {
    const spy = docAgentGateSpy(DOC_AGENT_CORPUS)
    try {
      const outcome = await expand(spy, pageOf(PROJECT_WIKI, 'notes/retry.md'), inSession)
      if (outcome.kind !== 'drafted') throw new Error('unreachable')

      // The identity is the pair, never the id alone: two chains can hold a byte-identical draft.
      const identity = { chain: outcome.draft.chain, id: outcome.draft.draftId }
      expect(outcome.draft.draftId).toHaveLength(64)

      // "And the second call authorizes the write by that identity." The second call is made by a
      // PERSON over the authenticated route, which is the only place a write can be authorized: the
      // session lane ran as the service principal and is not a party to the decision.
      const authorized = await spy.gate.authorize({ ...identity, actor: PERSON })
      expect(authorized.kind).toBe('authorized')

      // And it is the identity that carries it, not the call: the same second call against an id
      // this chain never produced names nothing. A test that only asserted the happy path would pass
      // against a gate that authorized whatever it was handed.
      await expect(
        spy.gate.authorize({ chain: outcome.draft.chain, id: 'd'.repeat(64), actor: PERSON }),
      ).rejects.toThrow(UnknownDraftError)
    } finally {
      spy.dispose()
    }
  },
)
