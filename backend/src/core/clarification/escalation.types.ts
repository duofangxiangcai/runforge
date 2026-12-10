// The level says which artifact is at fault, so it also says who can fix it. 1: a written source
// covers the question and nobody has ruled. 2: the plan or the spec contract is wrong. 3: the spec
// has a gap. 4: the ticket contradicts itself, or the answer is a business decision.
export const ESCALATION_LEVELS = [1, 2, 3, 4] as const
export type EscalationLevel = (typeof ESCALATION_LEVELS)[number]

// The steps of the search order an agent claims to have exhausted. This is the agent's CLAIM and not
// evidence; nothing here proves the agent kept the order. The sensor for that is UC-CLAR-9's
// retrieval eval, whose symptom is a rising escalation count.
export const SEARCH_STEPS = ['supplied', 'knowledge-base', 'code'] as const
export type SearchStep = (typeof SEARCH_STEPS)[number]

// There is deliberately NO field an assumed value could occupy — no `assumedValue`, no `fallback`,
// no `default`. "The escalation carries no assumed value for the missing fact" is therefore a
// property of the type rather than a check somebody has to remember to run. ESCALATION_KEYS exists
// so a spec can assert the key set and fail the day a field is added.
export interface Escalation {
  level: EscalationLevel
  question: string
  searched: SearchStep[]
  // 'by-agent': the agent named this level. 'unclassified-defaulted': it named none, or named one
  // outside the four, and the harness levelled it. Keeping the two apart is the whole point of the
  // field — see the same distinction in core/text-clarify/clarify.service.ts, where a failed parse
  // records `consistencyCheck: null` so "never checked" can never display as "checked, all clear".
  //
  // 're-levelled' (WP-40.17): the agent raised a level 1 and the harness moved it after asking the
  // judges -- up to 2 on a disagreement, to 4 on a refused verdict or a judge that could not be
  // asked. 'by-agent' would claim the agent chose the new level, which it did not.
  classified: 'by-agent' | 'unclassified-defaulted' | 're-levelled'
  // The spec this finding is about, when the agent named one. Optional because only a level 3 goes
  // to station 0, and only station 0's `ReEntry` needs it: `{question, namesSpec}` is the
  // purpose-built shape for "a question came back and it names a spec", and without a source for
  // this field that shape can never be filled, which leaves the finding travelling as prose.
  namesSpec?: string
  // Set only on an escalation the HARNESS raised, never on one parsed from an agent's output
  // (`escalation-protocol.ts` builds each field explicitly, so an agent cannot write it). Today the
  // one such escalation is `ClarificationService.escalationsFrom`'s degraded-search level 4. It is
  // logged like any other, but it spends no clarification round: nobody asked it, and charging it
  // made every module run spend a round, so a work order reached its ceiling without a single
  // question from an Agent (observed live; ruled the same day).
  raisedBy?: 'harness'
  // What a level 1 question asks, and whether it touches a user-facing surface (WP-40.17). A level 1
  // goes to the Product Owner Agent, whose `Question` needs both (judge.port.ts): a how-question can
  // never cite a spec, and a user-facing one needs a second judge. Only the agent that asked knows
  // either, so the protocol carries them. Optional because an agent may name neither; the reader of
  // a level 1 then assumes the stricter reading of each (`ClarificationService.ruleOn`).
  kind?: 'what' | 'how'
  userFacing?: boolean
  // 'environment' (job run 62, 2026-11-11): the agent says the fault lies in the harness, its brief's
  // mandated obligations, or the CI/runtime environment, not in the plan, the spec or the ticket. No
  // station of the pipeline owns those, so no level can name them: the harness suspends the work
  // order for the platform operator instead of routing by level (`SuspensionService.escalate`).
  // Its own field, not a value of `kind`: `kind` is the level-1 question kind the judge reads with
  // a strict default, and one field must not mean two things by level. Absent for every other ask.
  fault?: 'environment'
  // True when the knowledge-base search that preceded this escalation returned no hits AND was
  // trustworthy (not degraded). An escalation raised over an empty result and one raised over ten
  // irrelevant hits are different findings: the first is a gap in what was written, the second a
  // failure to find it. Set by the harness from the search it ran, never parsed from agent text.
  searchEmpty?: true
}

export const ESCALATION_KEYS = ['level', 'question', 'searched', 'classified'] as const

// Split, rather than adding `namesSpec` to ESCALATION_KEYS. The list above is what an escalation
// ALWAYS carries and is asserted with `toEqual` (uc-clar-2.spec.ts) to prove no field an assumed
// value could occupy has crept in; adding an optional key to it would redden that assertion for
// every escalation that legitimately carries none. The guarantee is preserved by asserting
// containment in ALL_KEYS plus presence of KEYS, so a new field still has to be declared here by a
// person before any spec goes green with it.
export const ESCALATION_OPTIONAL_KEYS = [
  'namesSpec',
  'raisedBy',
  'kind',
  'userFacing',
  'searchEmpty',
  'fault',
] as const
/** @public test-support: imported by uc-clar-2.spec.ts, station2-scheduler.service.spec.ts */
export const ESCALATION_ALL_KEYS = [...ESCALATION_KEYS, ...ESCALATION_OPTIONAL_KEYS] as const
