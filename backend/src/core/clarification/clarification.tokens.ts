// DI tokens, because Judge and Confirmer are interfaces and Nest cannot resolve one by type — the
// same reason harness/agent-register uses a token for its ReadonlyMap alias.
export const DECIDING_JUDGE = Symbol('DECIDING_JUDGE')
// Resolves a `Confirmer`, not a `Judge`: the confirming judge is shown the verdict it confirms and
// answers with a decision, which is a different port. The token name stays as it is because it is
// what the module and its spec already bind.
export const CONFIRMING_JUDGE = Symbol('CONFIRMING_JUDGE')
