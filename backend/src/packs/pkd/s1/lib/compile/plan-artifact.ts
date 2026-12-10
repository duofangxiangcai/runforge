/** One row of the plan's Considered options table. */
export interface WeighedOption {
  name: string
  complexity: string
  performance: string
  changeCost: string
  learnability: string
}

/** The three questions the sanity check answers. The ids are stable; the prose is not. */
export type SanityQuestion = 'fulfills-every-spec' | 'follows-conventions' | 'benefits-justify-cost'

export interface SanityAnswer {
  question: SanityQuestion
  answered: boolean
  verdict: string
  prose: string
}

/** The four names a plan may pick from, and the source the ruling followed. */
export const STRATEGY_NAMES = ['bottom-up', 'top-down', 'outside-in', 'vertical-slice'] as const

export interface Strategy {
  name: string | null
  source: string | null
}

/**
 * What a plan file parses to. Every field is present whether or not the file supplied it: a missing
 * section is an empty value here and a named red in `prepanel/checks.ts`, never an absent key. The
 * checks read a total shape so that "the section was missing" and "the section was empty" cannot
 * become indistinguishable, which is the hole `context-mounter.ts` fell into twice.
 */
export interface PlanArtifact {
  declared: boolean
  workOrder: string | null
  version: number | null
  options: WeighedOption[]
  chosen: string | null
  because: string
  sanity: SanityAnswer[]
  strategy: Strategy
  moduleCut: string
  openFacts: string[]
}

export const EMPTY_PLAN: PlanArtifact = {
  declared: false,
  workOrder: null,
  version: null,
  options: [],
  chosen: null,
  because: '',
  sanity: [],
  strategy: { name: null, source: null },
  moduleCut: '',
  openFacts: [],
}
