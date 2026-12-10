import { describe, expect, it } from 'vitest'
import type { TicketProject } from '@/relay/contract'
import {
  isCompleteTarget,
  linesOf,
  modeOf,
  projectChoices,
  targetOf,
  targetPatch,
  withLine,
  withMode,
  withProject,
} from './ticketTarget'

const WEB: TicketProject = {
  key: 'WEB',
  name: 'SampleApp',
  intake: true,
  lines: [
    { line: 'default', label: 'Default' },
    { line: 'version/5.0', label: '5.0' },
  ],
}
const ONE: TicketProject = {
  key: 'ONE',
  name: 'One',
  intake: true,
  lines: [{ line: 'default', label: 'Default' }],
}
const PROJECTS = [WEB, ONE]
const NONE = { repo: '', project: '', line: '' }

// Where a ticket's work goes (design record 2026-11-04, §5.1): a repository, or a workbench project
// with one of its lines, never both.
describe('ticket target', () => {
  it('reads a ticket as a repository target unless it names a project', () => {
    expect(modeOf({ ...NONE, repo: 'example/a' })).toBe('repo')
    expect(modeOf(NONE)).toBe('repo')
    expect(modeOf({ ...NONE, project: 'WEB' })).toBe('project')
    expect(targetOf({ repo: 'example/a' })).toEqual({ repo: 'example/a', project: '', line: '' })
  })

  it('clears the other side when the mode switches', () => {
    expect(withMode({ ...NONE, repo: 'example/a' }, 'project')).toEqual(NONE)
    expect(withMode({ ...NONE, project: 'WEB', line: 'v' }, 'repo')).toEqual(NONE)
    const same = { ...NONE, repo: 'example/a' }
    expect(withMode(same, 'repo')).toBe(same)
  })

  it('keeps a line the new project has, and drops one it lacks', () => {
    const on = withLine(withProject(NONE, 'WEB', PROJECTS), 'version/5.0')
    expect(on).toEqual({ repo: '', project: 'WEB', line: 'version/5.0' })
    expect(withProject(on, 'ONE', PROJECTS)).toEqual({ repo: '', project: 'ONE', line: '' })
  })

  it('needs a line only where the project has more than one', () => {
    expect(linesOf(PROJECTS, 'WEB')).toHaveLength(2)
    expect(linesOf(PROJECTS, 'NOPE')).toEqual([])
    expect(isCompleteTarget({ ...NONE, project: 'WEB' }, PROJECTS)).toBe(false)
    expect(isCompleteTarget({ ...NONE, project: 'WEB', line: 'version/5.0' }, PROJECTS)).toBe(true)
    expect(isCompleteTarget({ ...NONE, project: 'ONE' }, PROJECTS)).toBe(true)
    expect(isCompleteTarget({ ...NONE, repo: 'example/a' }, PROJECTS)).toBe(true)
  })

  it('offers each project by name and key, and the held one even when it is not offered', () => {
    expect(projectChoices(PROJECTS, '')).toEqual([
      { label: 'SampleApp (WEB)', value: 'WEB' },
      { label: 'One (ONE)', value: 'ONE' },
    ])
    expect(projectChoices(PROJECTS, 'OLD')[0]).toEqual({ label: 'OLD', value: 'OLD' })
  })

  it('patches only the fields that change, so a repo-named edit stays a repo write', () => {
    const stored = { ...NONE, repo: 'example/a' }
    expect(targetPatch(stored, { ...NONE, repo: 'example/b' })).toEqual({ repo: 'example/b' })
    expect(targetPatch(stored, { ...NONE, project: 'ONE' })).toEqual({ repo: '', project: 'ONE' })
    expect(targetPatch(stored, stored)).toEqual({})
  })
})
