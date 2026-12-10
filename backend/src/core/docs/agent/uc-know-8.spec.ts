import { ucScenario } from '../../testing/uc-scenario'
import { GENERAL_WIKI } from '../../kb/write/layer'
import {
  DOC_AGENT_CORPUS,
  docAgentGateSpy,
  expand,
  MCP_SERVICE,
  pageOf,
  PERSON,
  PROJECT_WIKI,
} from '../../testing/doc-agent-gate'
import { DOC_AGENT_ACTOR } from './admission'
import type { DocAgentCaller } from './agent-shapes'
import type { Layer } from '../../kb/write/write-shapes'

const onPage: DocAgentCaller = { kind: 'page', username: PERSON }
const inSession: DocAgentCaller = { kind: 'session', username: MCP_SERVICE }

ucScenario(
  {
    uc: 'UC-KNOW-8',
    anchor: '9632ffd3',
    scenario: 'A person on the page of the documentation agent gets the doc-review agent',
  },
  async () => {
    const spy = docAgentGateSpy(DOC_AGENT_CORPUS)
    try {
      const outcome = await expand(spy, pageOf(PROJECT_WIKI, 'notes/retry.md'), onPage)
      expect(outcome.kind).toBe('drafted')
      if (outcome.kind !== 'drafted') throw new Error('unreachable')

      // The page lane opens the chain as the DOCUMENTATION AGENT and not as the person, which is
      // what leaves the person free to confirm their own forced draft afterwards. The prompt travels
      // with the open, because it is recorded on the chain and is the field that tells the reviewer
      // which caller it is serving; an assertion without it would pass against a service that
      // dropped the prompt and left every review blind.
      expect(spy.gate.openChain).toHaveBeenCalledWith({
        wiki: PROJECT_WIKI,
        actor: DOC_AGENT_ACTOR,
        // The person the chain is FOR, which is a different party from the opener and is what the
        // gate later reads to refuse anybody else's authorize and confirm (the ruling of
        // 2026-09-18). Asserted here rather than only in the gate's own spec, because this is the
        // lane where the two differ: dropping the field would silently hand the draft back to the
        // old rule, where any second authenticated human could confirm it.
        requestedBy: PERSON,
        userPrompt: expect.stringContaining('too thin'),
      })
      // "Then the doc-review agent runs on the draft". The reviewer really ran: the gate asked the
      // port while producing this draft, and the same prompt arrived there.
      expect(spy.review.requests).toHaveLength(1)
      expect(spy.review.requests[0].draft.id).toBe(outcome.draft.draftId)
      expect(spy.review.requests[0].userPrompt).toContain('too thin')
      expect(spy.review.requests[0].draft.reviewRounds).toBe(0)
      expect(outcome.draft.review).toEqual({ kind: 'approved' })
    } finally {
      spy.dispose()
    }
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-8',
    anchor: 'f53f82cb',
    scenario: 'A session over the workbench interface gets the same doc-review agent',
  },
  async () => {
    // ONE spy for both lanes, which is the assertion: "both reach one agent and one gate". Two
    // harnesses would have proved that each lane reaches A reviewer, which is not what the scenario
    // says.
    const spy = docAgentGateSpy(DOC_AGENT_CORPUS)
    try {
      const page = pageOf(PROJECT_WIKI, 'notes/retry.md')
      const byPerson = await expand(spy, page, onPage)
      const bySession = await expand(spy, page, inSession)
      expect(byPerson.kind).toBe('drafted')
      expect(bySession.kind).toBe('drafted')
      if (byPerson.kind !== 'drafted' || bySession.kind !== 'drafted') {
        throw new Error('unreachable')
      }

      // The session lane opens its chain under its OWN username, because a caller cannot be a second
      // party to itself. Over MCP that name is the frozen service principal, so this chain has no
      // person behind it and a person authorizes it later over the authenticated route.
      expect(spy.gate.openChain).toHaveBeenCalledWith({
        wiki: PROJECT_WIKI,
        actor: MCP_SERVICE,
        // Opener and requester are the SAME party here, and that is the session lane's whole shape:
        // the gate reads such a chain as nobody's in particular and keeps the older rule, that any
        // human but the opener may confirm it. So this line is what stops the ruling of 2026-09-18
        // from reaching a lane it was never about, where it would have let the agent confirm its own
        // draft and made the forced class of UC-KNOW-12 decorative.
        requestedBy: MCP_SERVICE,
        userPrompt: expect.stringContaining('too thin'),
      })

      // "And no lane skips the review": the same reviewer instance read both drafts, each with the
      // prompt of its own request.
      expect(spy.review.requests.map((request) => request.draft.id)).toEqual([
        byPerson.draft.draftId,
        bySession.draft.draftId,
      ])
      expect(spy.review.requests.map((request) => request.userPrompt)).toEqual([
        expect.stringContaining('too thin'),
        expect.stringContaining('too thin'),
      ])
      // Two chains, one gate. A second gate would be a second draft store and a second round budget.
      expect(byPerson.draft.chain).not.toBe(bySession.draft.chain)
    } finally {
      spy.dispose()
    }
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-8',
    anchor: '37f24497',
    scenario: 'Every write to a memory, guideline or knowledge layer takes the one path',
  },
  async () => {
    // "Given a change to L1, L2, L3 or L5 / When a person or a session asks for it / Then the change
    // goes through the documentation agent / And the draft chain gates it." Four layers crossed with
    // both callers, and each cell asserts the change reached the gate on the expected wiki and came
    // back with the class that layer forces. The class is computed by the real `classifyDraft` over
    // the page the agent actually staged, so a cell whose text landed on the wrong path fails here
    // rather than in production, where nothing notices until a forced confirmation never appears.
    const cells: [Layer, string, string][] = [
      ['L1', GENERAL_WIKI, 'memory.md'],
      ['L2', PROJECT_WIKI, 'memory.md'],
      ['L3', PROJECT_WIKI, 'guidelines/node.md'],
      ['L5', PROJECT_WIKI, 'notes/retry.md'],
    ]
    const callers: [DocAgentCaller, string][] = [
      [onPage, DOC_AGENT_ACTOR],
      [inSession, MCP_SERVICE],
    ]

    for (const [layer, wiki, path] of cells) {
      for (const [caller, opener] of callers) {
        const spy = docAgentGateSpy(DOC_AGENT_CORPUS)
        try {
          const outcome = await expand(spy, pageOf(wiki, path), caller)
          const where = `${layer} via ${caller.kind}`
          expect([where, outcome.kind]).toEqual([where, 'drafted'])
          if (outcome.kind !== 'drafted') throw new Error('unreachable')

          expect(spy.gate.openChain).toHaveBeenCalledWith({
            wiki,
            actor: opener,
            // The requester is the caller on BOTH lanes, and only the opener differs. That is the
            // whole of the ruling of 2026-09-18 in one line: the page lane opens as somebody else
            // FOR this person, so the gate holds the draft for them alone, while the session lane
            // opens as itself and stays under the older "any human but the opener" rule.
            requestedBy: caller.username,
            userPrompt: expect.stringContaining('too thin'),
          })
          expect(spy.gate.draft).toHaveBeenCalledWith({ chain: outcome.draft.chain, actor: opener })
          expect([where, outcome.draft.wiki]).toEqual([where, wiki])
          expect([where, outcome.draft.pieces.map((piece) => piece.path)]).toEqual([where, [path]])

          // The class off the draft the REVIEWER was handed, which is the gate's own draft rather
          // than the view the service returns. L1, L2 and L3 are rule layers and their change is
          // forced to a human confirmation. L5 is the one free class, and without it "where
          // required" would collapse into "never".
          expect([where, spy.review.requests[0].draft.class]).toEqual([
            where,
            layer === 'L5'
              ? { kind: 'free' }
              : { kind: 'forced', reasons: [{ kind: 'rule-layer', path, layer }] },
          ])
          // The chain gates it either way: nothing was written by any of the eight cells.
          expect([where, spy.writer.requests]).toEqual([where, []])
        } finally {
          spy.dispose()
        }
      }
    }
  },
)
