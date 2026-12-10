import { DOC_AGENT_CALLER_KINDS } from './agent-shapes'
import type {
  Admission,
  AdmittedCaller,
  DocAgentCaller,
  DocAgentOutcome,
  DocAgentRequest,
} from './agent-shapes'

// A shape file holds no logic, so the value of this file is the COMPILE and not the count. Two
// assertions can move at runtime, because one runtime value lives here: the caller-kind array. The
// rest of the file is fixtures the compiler has to accept, which is what pins the part of a types
// file that rots silently, a union member that disappears or a discriminant that is renamed.
//
// Nothing here asserts a literal back at itself. A round trip over a value the test just wrote is a
// finding rather than a test, and a shape file offers no other kind of runtime evidence.

const CALLERS: Record<DocAgentCaller['kind'], DocAgentCaller> = {
  page: { kind: 'page', username: 'wang' },
  session: { kind: 'session', username: 'mcp-service' },
  'pipeline-agent': { kind: 'pipeline-agent', username: 'station-4' },
}

describe('DocAgentCaller', () => {
  it('is closed over exactly the three callers UC-DOCAG-1 names', () => {
    expect([...DOC_AGENT_CALLER_KINDS].sort()).toEqual(['page', 'pipeline-agent', 'session'])
  })

  it('has a runtime list that matches the union, member for member', () => {
    // A `Record` over the union, so a fourth member added to the type is a compile error here, and
    // a fourth member added to the array without a fixture reddens this assertion.
    expect(Object.keys(CALLERS).sort()).toEqual([...DOC_AGENT_CALLER_KINDS].sort())
  })
})

// Compile-level fixtures. They assert nothing at runtime on purpose: their job is to make the
// narrowing a compiler statement, so `AdmittedCaller` losing a member or `Admission` losing its
// discriminant fails the build rather than a test.
const ADMITTED: AdmittedCaller[] = [
  { kind: 'page', username: 'wang' },
  { kind: 'session', username: 'mcp-service' },
]
const ADMISSION: Admission[] = [
  { kind: 'admitted', caller: ADMITTED[0] },
  { kind: 'refused', reason: 'pipeline-agent' },
  { kind: 'refused', reason: 'undeclared-caller' },
  { kind: 'refused', reason: 'blank-prompt' },
]
void ADMISSION

// The refusal that carries no run id, beside one that does. A `runId` added to `refused-caller` or
// dropped from any other member fails the build here, which is the only place that fact is written
// down apart from the union itself.
const REQUEST: DocAgentRequest = {
  caller: { kind: 'page', username: 'wang' },
  prompt: 'document the SEPA export',
}
const OUTCOMES: DocAgentOutcome[] = [
  {
    kind: 'refused-caller',
    reason: 'pipeline-agent',
    detail: 'Station 6 documents pipeline work.',
  },
  // THE THREE "NOTHING WAS WRITTEN" MEMBERS, one fixture each. They were one member until
  // 2026-09-18 and they carry the same two fields, which is exactly why they are all here: a member
  // silently dropped back into the others would compile everywhere else in the tree, since every
  // consumer that handles one handles the others' shape too.
  { kind: 'unavailable', runId: 'r-1', detail: 'no workspace is available' },
  { kind: 'model-gave-up', runId: 'r-2', detail: 'the model did not finish writing the change' },
  { kind: 'nothing-to-write', runId: 'r-3', detail: 'the change set names no piece' },
]
void REQUEST
void OUTCOMES
