import { ucScenario } from '../../testing/uc-scenario'
import { autoApprove } from './auto-approve'
import type { DiffFile, Draft } from '../../kb/write/write-shapes'

const draftWith = (files: DiffFile[]): Draft => ({
  chain: 'c',
  id: 'd',
  wiki: 'w',
  base: 'b',
  patch: '',
  files,
  pages: [],
  rounds: 0,
  reviewRounds: 0,
  class: { kind: 'free' },
  checks: [],
  capped: false,
  createdAt: '2026-09-11T00:00:00.000Z',
})

ucScenario(
  {
    uc: 'UC-DOCGL-3',
    anchor: 'f42da2a1',
    scenario: 'The harness approves a draft that has nothing to modify',
  },
  () => {
    expect(autoApprove({ draft: draftWith([]) })).toEqual({ kind: 'approved' })
  },
)

ucScenario(
  {
    uc: 'UC-DOCGL-3',
    anchor: '99dba6f6',
    scenario: 'The harness approves a removals-only draft with a human in the loop',
  },
  () => {
    const files: DiffFile[] = [
      { path: 'a.md', kind: 'removed', addedLines: 0, removedLines: 4 },
      { path: 'b.md', kind: 'modified', addedLines: 0, removedLines: 2 },
    ]
    // Approved by the harness, and no review run starts: the scenario asserts both halves, and the
    // second is what `null` would have meant.
    expect(autoApprove({ draft: draftWith(files), userPrompt: 'drop the stale note' })).toEqual({
      kind: 'approved',
    })
  },
)
