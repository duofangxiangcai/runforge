// The manual-tasks locale module's own wording rule, moved here (rather than living inside
// ManualTasksView.spec.ts, where the same check lived right after it was written) because it
// asserts actual translated content, including Chinese: `ManualTasksView.spec.ts` mocks `useI18n` so
// `t()` there only ever returns the key, and this repo's English-only guard exempts `i18n/` message
// catalogues (and their specs) from its Chinese check precisely so wording tests like this one can
// assert the zh string directly rather than working around it.
import { describe, expect, it } from 'vitest'
import manualTasksLocale from './manualTasks'

function strings(node: unknown, path = ''): [string, string][] {
  if (typeof node === 'string') return [[path, node]]
  if (!node || typeof node !== 'object') return []
  return Object.entries(node).flatMap(([k, v]) => strings(v, path ? `${path}.${k}` : k))
}

describe('manualTasks locale', () => {
  // Fix round 1 (Task 14 review): this guard existed as MyApprovalsView.spec.ts's own key-parity
  // check and was lost when that file was deleted -- nothing else in the tree runs it for this
  // module (ManualTaskContext.spec.ts only resolves `manualTasksLocale.en` as a `t()` stand-in, it
  // never compares it against de/zh). Restored here in the same shape
  // FormDefinitionsView.spec.ts / WorkflowDescriptorsView.spec.ts / ApprovalConfigsView.spec.ts /
  // StationApprovalPanel.spec.ts use for their own locale modules, so the next key added to this one
  // without its de/zh siblings fails here rather than shipping silently.
  it('has every key in all three languages', () => {
    const keys = (lang: 'en' | 'de' | 'zh') => strings(manualTasksLocale[lang]).map(([p]) => p)
    expect(keys('de')).toEqual(keys('en'))
    expect(keys('zh')).toEqual(keys('en'))
  })
})
