import { ucScenario } from '../../testing/uc-scenario'
import { judgeRequest, type GuidelineAsk } from './guideline-gate'

// `UC-DOCAG-4`: the user override runs in one direction only. Both scenarios land on
// `judgeRequest`, which is the whole of that rule.
//
// The anchors below were read from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5
// --stubs` and must be read from it again if either scenario line is ever edited.

// The model call, recorded. Written out here rather than shared with the other claim files, for
// the reason `uc-know-31.spec.ts` gives: what a fake answers is the INPUT of a case, and a shared
// fake hides which answer a case depends on.
const spy = (answer: string) => {
  const asked: { system: string; userText: string }[] = []
  const ask: GuidelineAsk = async (system, userText) => {
    asked.push({ system, userText })
    return answer
  }
  return { asked, ask }
}

ucScenario(
  {
    uc: 'UC-DOCAG-4',
    anchor: '9cabc744',
    scenario: 'An addition that the guidelines forbid is never proposed',
  },
  async () => {
    // "Given information that the guidelines exclude from the knowledge base / When the guideline
    // gate evaluates the addition / Then the agent does not propose the addition / And the agent
    // refuses to add the information."
    const { asked, ask } = spy(
      '{"verdict": "refused", "detail": "this is a copy of an external style guide"}',
    )
    const verdict = await judgeRequest(
      {
        text: 'paste the external Java style guide into the guidelines wiki',
        direction: 'add',
        moment: 'request',
      },
      ask,
    )

    expect(verdict).toEqual({
      kind: 'refused',
      detail: 'this is a copy of an external style guide',
    })
    // The gate was asked about the caller's own words and about the excluded categories, which is
    // what makes this a refusal by the guidelines rather than by the fixture.
    expect(asked[0].userText).toContain('paste the external Java style guide')
    expect(asked[0].system).toContain('a copy of an external style guide')

    // "Then the agent does not propose the addition." This function holds no chain, no workspace
    // and no write gate, so there is nothing here it COULD propose; the ordering, that the verdict
    // is read before `WriteGateService` is called at all, is asserted where the sequencing lives.
    // Said plainly, because a reader of this claim alone would otherwise take the refusal for the
    // whole sentence.
  },
)

ucScenario(
  {
    uc: 'UC-DOCAG-4',
    anchor: 'db39b637',
    scenario: 'The user may drop what the guidelines would document',
  },
  async () => {
    // "Given information that the guidelines would document / When the user asks the agent to
    // remove or to omit the information / Then the agent accepts the request / And the guidelines
    // do not block the removal."
    //
    // The answer below would refuse, and it is never read. The empty call list is the second half
    // of the scenario: "the guidelines do not block the removal" is not "a model weighed them and
    // let it through", it is that no guideline is consulted at all. That is the only reading under
    // which the override cannot be argued away by one revision of a prompt.
    const { asked, ask } = spy('{"verdict": "refused", "detail": "this page is worth keeping"}')
    const verdict = await judgeRequest(
      {
        text: 'drop the section about the retry, we do not retry any more',
        direction: 'remove',
        moment: 'request',
      },
      ask,
    )

    expect(verdict).toEqual({ kind: 'allowed' })
    expect(asked).toEqual([])
  },
)
