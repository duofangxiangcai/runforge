import {
  STRATEGY_NAMES,
  type PlanArtifact,
  type SanityQuestion,
  type WeighedOption,
} from '../compile/plan-artifact'
// A spec states what must happen and not how, so it cannot answer a strategy question. Imported
// rather than copied: a local re-declaration of station 0's id shape is a second place that has to
// be kept in step by hand, and the only way to notice a drift there is to remember to look.
import { SPEC_ID } from '../../../shared/spec/parse'
import type { WorkspaceFile } from '../../../shared/spec/artifact-set'
import { planDeclarationsOf } from '../compile/parse'
import { contractDeclarationsOf } from '../contract/parse'

/**
 * What the harness decides about a plan before any model is asked anything.
 *
 * `red` is a list of sentences and not an enum, and every check appends independently: a plan can be
 * short an option AND cite a spec as its strategy source, and a round that reported only the first
 * would send the agent back twice for one submission. See `defensive-patterns.md` §1.
 *
 * `facts` is what the panel is told about this run regardless of the verdict — the panel refuses to
 * review a round whose mechanical checks it cannot see ran.
 */
export interface PlanCheckVerdict {
  passed: boolean
  red: string[]
  facts: string[]
}

const AXES: ReadonlyArray<[keyof WeighedOption, string]> = [
  ['complexity', 'complexity'],
  ['performance', 'performance'],
  ['changeCost', 'change cost'],
  ['learnability', 'learnability'],
]

const SANITY_LABEL: Record<SanityQuestion, string> = {
  'fulfills-every-spec': 'fulfills-every-spec',
  'follows-conventions': 'follows-conventions',
  'benefits-justify-cost': 'benefits-justify-cost',
}

// `options-count` and `axis-missing`: how many options the plan weighs, and on which axes.
function optionReds(artifact: PlanArtifact): string[] {
  const red: string[] = []
  if (artifact.options.length < 2 || artifact.options.length > 3) {
    red.push(
      `options-count: a plan weighs two or three options, this one names ${artifact.options.length}`,
    )
  }
  for (const option of artifact.options) {
    for (const [key, label] of AXES) {
      if (option[key].trim() === '') {
        red.push(`axis-missing: option "${option.name}" has no entry for ${label}`)
      }
    }
  }
  return red
}

export function checkPlan(artifact: PlanArtifact): PlanCheckVerdict {
  const red: string[] = []

  if (!artifact.declared) {
    return {
      passed: false,
      red: ['plan-not-declared: no file in the workspace declares itself a plan'],
      facts: ['plan-not-declared'],
    }
  }

  red.push(...optionReds(artifact))

  const names = artifact.options.map((o) => o.name)
  if (artifact.chosen === null || !names.includes(artifact.chosen)) {
    red.push(
      `chosen-not-in-options: "${artifact.chosen ?? '(none)'}" is not one of ${
        names.length > 0 ? names.map((n) => `"${n}"`).join(', ') : '(no options)'
      }`,
    )
  }

  if (artifact.because.trim() === '') {
    red.push('reason-empty: the plan states no reason for the option it picked')
  }

  // Catches an empty verdict or an empty prose too, not only `!answered`: the guide states a
  // question "answered with a verdict and no prose behind it" is incomplete the same as a skipped
  // one, and with the parser's line-crossing fixed (parse.ts), a bare verdict now parses to
  // `answered: true, prose: ''` rather than failing to match at all — this is what still catches it.
  const unanswered = artifact.sanity
    .filter((s) => !s.answered || s.verdict.trim() === '' || s.prose.trim() === '')
    .map((s) => SANITY_LABEL[s.question])
  if (artifact.sanity.length < 3 || unanswered.length > 0) {
    red.push(`sanity-incomplete: unanswered ${unanswered.join(', ') || '(section missing)'}`)
  }

  const strategy = artifact.strategy.name
  if (strategy === null || !(STRATEGY_NAMES as readonly string[]).includes(strategy)) {
    red.push(
      `strategy-not-one-of-four: "${strategy ?? '(none)'}" is not ${STRATEGY_NAMES.join(', ')}`,
    )
  }

  const source = artifact.strategy.source?.trim() ?? ''
  if (source === '') {
    red.push(
      'strategy-source-missing: the plan names no source for its strategy — a standard, a ' +
        'convention or a decision record has to answer the strategy instead',
    )
  } else if (SPEC_ID.test(source)) {
    red.push(
      `strategy-source-is-spec: "${source}" is a spec, which states what and not how — a standard, ` +
        'a convention or a decision record has to answer the strategy instead',
    )
  }

  return {
    passed: red.length === 0,
    red,
    facts: [
      `options: ${artifact.options.length}`,
      `chosen: ${artifact.chosen ?? '(none)'}`,
      `strategy: ${strategy ?? '(none)'}`,
      `open facts: ${artifact.openFacts.length}`,
    ],
  }
}

/**
 * The red a tree earns by declaring one work order's plan, or its contract, in more than one file.
 * The round reads exactly one of each (`planFileOf`, `contractFileOf`), and which one is then walk
 * order: a fix round's attempt that writes its revision beside the judged file it was handed,
 * rather than over it, leaves both in the commit, and the round could judge the stale one. Refused
 * before review rather than guessed. Plans and contracts of other work orders are not counted.
 */
export function checkArtifactFiles(files: readonly WorkspaceFile[]): string[] {
  const ambiguous = (
    kind: 'plan' | 'contract',
    declarations: readonly { path: string; workOrder: string }[],
  ): string[] => {
    const byWorkOrder = new Map<string, string[]>()
    for (const d of declarations) {
      byWorkOrder.set(d.workOrder, [...(byWorkOrder.get(d.workOrder) ?? []), d.path])
    }
    return [...byWorkOrder.entries()]
      .filter(([, paths]) => paths.length > 1)
      .map(
        ([workOrder, paths]) =>
          `${kind}-file-ambiguous: ${paths.length} files declare the ${kind} of ${workOrder} ` +
          `(${paths.join(', ')}); keep exactly one, revised in place`,
      )
  }
  return [
    ...ambiguous('plan', planDeclarationsOf(files)),
    ...ambiguous('contract', contractDeclarationsOf(files)),
  ]
}
