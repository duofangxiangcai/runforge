import { registerPlugin } from '../../visit/ph'
import type { PluginId, RulePlugin } from '../../visit/ph/sdk'
import { REPEAT_DONE_RULE, REPEAT_HAS_NEXT_RULE } from '../wfr/expand'

// Engine-owned core Rules of WFR's generated Repeat Transitions (WFR §5.14). ENG puts the Repeat
// progress into `core.run@1` (`repeats[id].remaining` = instances left after the one finishing now).

const remaining = (facts: Parameters<RulePlugin['test']>[0], params: unknown): number => {
  const f = facts.get<{ repeats?: Record<string, { remaining: number }> }>('core.run@1')
  const id = (params as { repeat?: string })?.repeat ?? ''
  return f.state === 'content' ? (f.value.repeats?.[id]?.remaining ?? 0) : 0
}
const manifest = (id: string, describe: string): RulePlugin['manifest'] => ({
  id: id as PluginId,
  slot: 'Rule',
  contractMajor: 1,
  owner: 'engine',
  describe,
  failureReasons: [],
  factsIn: ['core.run@1'],
  paramsSchema: {
    type: 'object',
    required: ['repeat'],
    properties: { repeat: { type: 'string', minLength: 1 } },
  },
})

export const REPEAT_HAS_NEXT: RulePlugin = registerPlugin({
  manifest: manifest(
    REPEAT_HAS_NEXT_RULE,
    'True iff the Repeat has another instance after the current one',
  ),
  test: (facts, params) => remaining(facts, params) > 0,
})
export const REPEAT_DONE: RulePlugin = registerPlugin({
  manifest: manifest(REPEAT_DONE_RULE, 'True iff the current Repeat instance is the last one'),
  test: (facts, params) => remaining(facts, params) <= 0,
})
