import { DOC_AGENT_CALLER_KINDS } from './agent-shapes'
import type { Admission, AdmittedCaller, DocAgentCaller } from './agent-shapes'

// The whole of `UC-DOCAG-1`, plus the one fact no use-case states: who opens the chain.
//
// Pure, and that is what makes it the boundary. A refusal here returns BEFORE a run record exists,
// so a refused call opens no chain, takes no workspace, forms no draft and makes no model call, and
// the scenario's "the call starts no run / And the call produces no draft" is a property of
// reachability rather than a spy on a service.

// The actor the page lane's chain is opened under. A constant and not a person, because of what
// opening a chain COSTS the opener: `judgeConfirmation` refuses a confirmation offered by the party
// that opened the chain (`kb/write/write-gate.service.ts`), and every removal and every change to
// L1, L2 or L3 is a forced class. On the page of the agent the caller IS the person
// (`UC-KNOW-10`), so the service actor opens and the requesting person stays free to confirm.
//
// That used to leave a second consequence: while the gate's only rule was "not the opener", ANY
// second authenticated human was an acceptable confirmer here, because the opener is this constant
// and never the person. It was measured rather than argued: a second user received the single-use
// write grant for somebody else's draft. The developer ruled on 2026-09-18 that only the person who
// asked may confirm, so the chain now records WHO it was opened for (`ChainRecord.requestedBy`) and
// the gate reads the pair. This actor still opens, so the four eyes of `UC-KNOW-12` are unchanged:
// the opener and the confirmer are still two parties.
export const DOC_AGENT_ACTOR = 'documentation-agent'

// Whether a caller kind is one of the declared three. Dead code to the compiler and the only thing
// that matters at runtime: the value crosses HTTP, where nothing typed it. `CallContext.callerKind`
// is optional and `POST /api/gateway/invoke` carries none at all, which is a third door the corpus
// does not describe and the reason this check exists rather than a `default` branch.
function isDeclaredKind(kind: unknown): kind is DocAgentCaller['kind'] {
  return (DOC_AGENT_CALLER_KINDS as readonly string[]).includes(kind as string)
}

// Admit or refuse a caller. There is NO default-accept branch, and the switch has no `default` at
// all: the undeclared population is answered above, before the switch, and the three declared kinds
// are each named. A fourth member added to `DocAgentCaller` without a case here is a compile error
// at the return type rather than a caller that quietly gets in.
export function admit(caller: DocAgentCaller | undefined): Admission {
  if (caller === undefined || !isDeclaredKind(caller.kind)) {
    return { kind: 'refused', reason: 'undeclared-caller' }
  }
  switch (caller.kind) {
    case 'page':
    case 'session':
      return { kind: 'admitted', caller }
    case 'pipeline-agent':
      // Station 6 documents what the pipeline completed, and it has its own gate. A pipeline agent
      // asking this agent for a documentation change is asking the wrong half of the system.
      return { kind: 'refused', reason: 'pipeline-agent' }
  }
}

// The whole boundary: the caller, then the request. This is the function the service calls.
//
// Two functions rather than one, because the two refusals name two different things to fix, and
// because `admit` has to be answerable about a caller ALONE, with no prompt fixture in the way.
//
// The caller is answered FIRST. A pipeline agent told about its wording would read as though better
// wording would get it in.
//
// A blank prompt is refused rather than normalized, and it is not fussiness. `userPrompt ===
// undefined` is the caller test in three places on the write path, so an empty string presents as
// the documentation agent AND trips the removals-only auto-approval: a blank request would take the
// one path where no reviewer reads the draft at all. The `undefined` check below is deliberate
// despite the `string` parameter, because the value reaches this function off an HTTP body.
export function admitRequest(caller: DocAgentCaller | undefined, prompt: string): Admission {
  const admission = admit(caller)
  if (admission.kind === 'refused') {
    return admission
  }
  return prompt === undefined || prompt.trim() === ''
    ? { kind: 'refused', reason: 'blank-prompt' }
    : admission
}

// Who opens this caller's chain. Two branches, and it takes an `AdmittedCaller` so the question
// cannot be asked about a caller that was refused.
//
// Session lane: the caller's own username, which over MCP is the frozen `mcp-service` principal. A
// caller cannot be a second party to itself, and the alternative (one constant opener for both
// lanes) would make every session-lane forced draft self-confirmable.
export function chainOpenerFor(caller: AdmittedCaller): string {
  return caller.kind === 'page' ? DOC_AGENT_ACTOR : caller.username
}
