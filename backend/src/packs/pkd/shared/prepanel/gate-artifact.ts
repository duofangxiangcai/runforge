// The projection the shared pre-panel checks read. Each field exists for exactly one check, and
// nothing here names a station type: station 0 holds an ArtifactSet, station 1 a PlanArtifact and
// a ContractArtifact, and each writes a small adapter into this shape instead.
//
// `GateSpecRef` rather than `SpecRef`: station 1's contract-artifact.ts already exports a
// `SpecRef` with this exact shape. This package exists partly because `PrePanelResult` is already
// two different exported types, so a third same-name-different-file type is the one thing not to
// add here.

export interface GateDocument {
  readonly id: string
  readonly text: string
}

export interface GateSpecRef {
  readonly id: string
  readonly version: number | null
}

// `name: null` means "any scenario for this spec", which is how a traceability hop is expressed
// when the artifact names no particular scenario. Station 1's contract names scenarios outright.
export interface ScenarioRef {
  readonly specId: string
  readonly name: string | null
}

/**
 * NULL IS NOT EMPTY. A `null` field is the positive claim that the caller had nothing to resolve
 * against, which makes the rules that need it UNRUNNABLE — red under its own cause, per the design
 * record §3. An empty array is a caller that had the material and it was empty, which is a rule
 * that ran and found nothing wrong. Station 1 reaches the gate with `specs: AcceptedSpecs | null`,
 * so this distinction is load-bearing rather than theoretical.
 */
export interface GateArtifact {
  readonly documents: readonly GateDocument[]
  readonly declaredSpecIds: readonly string[] | null
  readonly referencedSpecIds: readonly GateSpecRef[]
  readonly availableScenarios: readonly ScenarioRef[] | null
  readonly referencedScenarios: readonly ScenarioRef[]
}
