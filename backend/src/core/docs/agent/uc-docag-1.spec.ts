import { ucScenario } from '../../testing/uc-scenario'
import { DOC_AGENT_ACTOR, admit, admitRequest, chainOpenerFor } from './admission'
import type { DocAgentCaller } from './agent-shapes'

// The anchors in this file come from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5
// --stubs` and have to be re-read from it if a scenario line of `UC-DOCAG-1` is ever edited.

const PAGE: DocAgentCaller = { kind: 'page', username: 'wang' }
const SESSION: DocAgentCaller = { kind: 'session', username: 'mcp-service' }
const PIPELINE_AGENT: DocAgentCaller = { kind: 'pipeline-agent', username: 'station-4' }

ucScenario(
  {
    uc: 'UC-DOCAG-1',
    anchor: '90e39467',
    scenario: 'A call from a main pipeline agent is refused',
  },
  () => {
    const admission = admit(PIPELINE_AGENT)
    // Exact, not `toMatchObject`: the refusal carries a reason and NO caller, and the missing
    // caller is what the rest of this case rests on.
    expect(admission).toEqual({ kind: 'refused', reason: 'pipeline-agent' })

    // Better wording buys nothing. `admitRequest` is the boundary `DocAgentService.request`
    // actually calls, and it answers the caller before it looks at the words, so every request
    // this caller could phrase meets the same refusal.
    expect(admitRequest(PIPELINE_AGENT, 'document the deploy step')).toEqual(admission)

    // "Then the call starts no run / And the call produces no draft", as far as this level carries
    // it, and it is carried by the production modules rather than by anything this file computes.
    // `chainOpenerFor` takes an `AdmittedCaller` and nothing else, `admit` hands a refused caller
    // back without one, and no chain means no workspace and therefore no diff a draft could be
    // taken out of. ts-jest type-checks this file, so the `@ts-expect-error` below is the
    // assertion: it fails the spec on the day the opener is widened to take any declared caller
    // and a refused one becomes able to open a chain.
    const page = admit(PAGE)
    expect(page.kind === 'admitted' && chainOpenerFor(page.caller)).toBe(DOC_AGENT_ACTOR)
    // @ts-expect-error a pipeline agent is not an `AdmittedCaller`, so nothing opens its chain
    chainOpenerFor(PIPELINE_AGENT)

    // What this case does NOT prove: that the SERVICE stops at this boundary. Reachability is a
    // property of the caller that calls it, and the caller is `doc-agent.service.ts`, which this
    // file never loads. That `request` returns `refused-caller` before a run record exists (no
    // chain, no knowledge-base search, no live run) is proved over the wired service in
    // `doc-agent.service.spec.ts` ('refuses a pipeline agent before a run record exists'), and
    // over the HTTP front end in `../../../doc-agent-api/doc-agent.controller.spec.ts`.
  },
)

ucScenario(
  {
    uc: 'UC-DOCAG-1',
    anchor: 'a1bc6892',
    scenario: 'A human call on the page of the agent is accepted',
  },
  () => {
    expect(admit(PAGE)).toEqual({ kind: 'admitted', caller: PAGE })
  },
)

ucScenario(
  {
    uc: 'UC-DOCAG-1',
    anchor: '71a51a6e',
    scenario: 'A developer session over the MCP interface is accepted',
  },
  () => {
    expect(admit(SESSION)).toEqual({ kind: 'admitted', caller: SESSION })
  },
)
