import type { DiffFile, DocReviewRequest, Draft } from '../../kb/write/write-shapes'
import { autoApprove } from './auto-approve'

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

const removal = (path: string): DiffFile => ({
  path,
  kind: 'removed',
  addedLines: 0,
  removedLines: 3,
})
const addition = (path: string): DiffFile => ({
  path,
  kind: 'added',
  addedLines: 5,
  removedLines: 0,
})

describe('autoApprove', () => {
  it('approves a draft with nothing to modify', () => {
    expect(autoApprove({ draft: draftWith([]) })).toEqual({ kind: 'approved' })
  })

  it('approves a removals-only draft when a person is in the loop', () => {
    const request: DocReviewRequest = { draft: draftWith([removal('a.md')]), userPrompt: 'drop it' }
    expect(autoApprove(request)).toEqual({ kind: 'approved' })
  })

  it('sends a removals-only draft with no prompt to the reviewer', () => {
    expect(autoApprove({ draft: draftWith([removal('a.md')]) })).toBeNull()
  })

  it('sends a draft that adds anything to the reviewer, prompt or not', () => {
    const files = [removal('a.md'), addition('b.md')]
    expect(autoApprove({ draft: draftWith(files), userPrompt: 'drop it' })).toBeNull()
  })
})
