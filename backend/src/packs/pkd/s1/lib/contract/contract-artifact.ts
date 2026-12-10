/** A spec reference as it appears in a contract's `Fulfills` cell: an id and its cited version. */
export interface SpecRef {
  id: string
  version: number | null
}

/** One row of the contract's module table. */
export interface ModuleEntry {
  name: string
  fulfills: SpecRef[]
  exposes: string[]
  verifiedBy: string[]
  dependsOn: string[]
  extra: Record<string, string>
}

/**
 * One spec the cut leaves uncovered on purpose, from the contract's `## Deferred` section.
 *
 * `UC-S1-11`: "a spec that the plan does not cover on purpose has to say so", because no check can
 * separate a forgotten spec from a deferred one. The declaration is what separates them: an
 * uncovered spec named here is a fact for the panel, one named nowhere is red. `reason` is the
 * Agent's own sentence. The parser reads a missing one as empty and `checkContract` reds it
 * (`deferred-without-reason`); whether a stated reason is a good one is the panel's judgement.
 */
export interface DeferredSpec {
  id: string
  reason: string
}

/**
 * One work order of the contract's `## Work orders` section: its position and the modules in it.
 * The optional fields are the multi-repo cells, read only under a header that names them
 * (`Repo | After | Edge | Merge order | Alone-safe | Confirm | Handoff`); absent when the cell is
 * empty or the table has two columns. A `No change` row is a group with no modules and `noChange`
 * set: a confirmed member of the repository set that needs no MR.
 */
export interface WorkOrderGroup {
  order: number
  modules: string[]
  repo?: string
  after?: number[]
  edge?: 'together' | 'released'
  mergeOrder?: 'provider-first' | 'any'
  aloneSafe?: string
  confirm?: string
  handoff?: string
  noChange?: { reason: string }
}

/**
 * What a `contract.md` file parses to. Every field is present whether or not the file supplied it: a
 * missing section is an empty value here and a named red in a later check, never an absent key — the
 * same reasoning `plan-artifact.ts` states for `PlanArtifact`, so that "the column was missing" and
 * "the column was empty" cannot become indistinguishable.
 */
export interface ContractArtifact {
  declared: boolean
  workOrder: string | null
  version: number | null
  cutFrom: { plan: string; version: number } | null
  modules: ModuleEntry[]
  /**
   * The specs the contract declares deferred. The one field that may be absent, and absent means
   * the file has no `## Deferred` section. That is not the ambiguity the rule above guards against:
   * "no section" and "an empty section" both declare nothing deferred, and no check reds a missing
   * section, so the two readings cannot lead anywhere different. Optional rather than required so
   * the many contract literals that predate the section stay what they were.
   */
  deferred?: DeferredSpec[]
  /**
   * The non-blank lines of the `## Deferred` section that are not a `- <SPEC-ID>: <reason>` bullet,
   * trimmed, in file order. They defer nothing, and `checkContract` states each as a fact rather
   * than dropping it in silence. Absent when there is none, for the reason `deferred` is optional.
   */
  deferredUnread?: string[]
  /**
   * The groups of the `## Work orders` section, in file order. Absent means no such section, which
   * is one work order, exactly as before; optional for the reason `deferred` is.
   */
  workOrders?: WorkOrderGroup[]
  /** The section's lines that are no group row (`workOrdersOf`); stated as facts by `checkContract`. */
  workOrdersUnread?: string[]
  /**
   * The `## Shared test state` section: one entry per bullet, the field the shared acceptance steps
   * set or read and what it means, in the acceptance binding's terms. Station 2 hands it to every
   * module's brief, so modules running side by side build one shape of that state. Absent when the
   * file has no such section, which `checkContract` reds only where a shared step needs an owner
   * (`shared-test-state-missing`); optional for the reason `deferred` is.
   */
  sharedTestState?: string[]
  /**
   * The `## Interfaces` section (`interfaces.ts`): one block per interface a cross-repository
   * `Handoff` names, with the request and one JSON response example per outcome. Absent when the
   * file has no such section; optional for the reason `deferred` is.
   */
  interfaces?: InterfaceBlock[]
  /** The section's lines outside any block; stated as facts by `checkContract`. */
  interfacesUnread?: string[]
}

/**
 * One block of the contract's `## Interfaces` section. A field the block does not state is `null`
 * (or empty), and `checkContract` reds it (`interface-malformed`); `unread` holds the block's lines
 * that are no field, response heading or example.
 */
export interface InterfaceBlock {
  id: string
  providerModule: string | null
  consumerModules: string[]
  method: string | null
  path: string | null
  parameters: string | null
  /** One example per outcome, the fenced text as written. */
  responses: { outcome: string; json: string }[]
  unread: string[]
}

export const EMPTY_CONTRACT: ContractArtifact = {
  declared: false,
  workOrder: null,
  version: null,
  cutFrom: null,
  modules: [],
}
