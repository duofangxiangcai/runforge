// Test support: claim one scenario of a use-case as an ordinary Jest test. The claim/corpus
// consistency runner (old harness/uc-runner) is deferred (PLAN §1); only the test wrapper the
// KB / docs use-case specs need is kept, so their bodies still run.

export interface Claim {
  /** A use-case id exactly as the corpus writes it, e.g. 'UC-KNOW-7'. */
  uc: string
  /** The scenario heading, word for word, without the `Scenario: ` prefix. */
  scenario: string
  /** The corpus anchor of the scenario at the time the claim was written. */
  anchor: string
}

export function claimTitle(claim: Claim): string {
  return `${claim.uc} · ${claim.scenario}`
}

export function ucScenario(claim: Claim, fn: () => void | Promise<void>): void {
  it(claimTitle(claim), () => Promise.resolve(fn()))
}

ucScenario.pending = (claim: Claim): void => {
  it.todo(claimTitle(claim))
}
