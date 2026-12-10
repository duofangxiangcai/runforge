import { describe, expect, it } from 'vitest'
import { groupProjects, resolveSelection } from './projectRail'

type P = { key: string; name: string; status: 'active' | 'archived' }
const p = (key: string, name: string, status: P['status'] = 'active'): P => ({ key, name, status })

describe('groupProjects', () => {
  const all = [p('zeta', 'Zeta'), p('old', 'Old one', 'archived'), p('alpha', 'alpha')]

  it('splits active from archived and sorts each by name, ignoring case', () => {
    const g = groupProjects(all, '')
    expect(g.active.map((x) => x.key)).toEqual(['alpha', 'zeta'])
    expect(g.archived.map((x) => x.key)).toEqual(['old'])
  })

  it('matches the query against the name and the key, ignoring case and outer blanks', () => {
    expect(groupProjects(all, '  ZET ').active.map((x) => x.key)).toEqual(['zeta'])
    expect(groupProjects(all, 'one').archived.map((x) => x.key)).toEqual(['old'])
    expect(groupProjects(all, 'old').archived.map((x) => x.key)).toEqual(['old'])
  })

  it('returns empty groups when nothing matches', () => {
    expect(groupProjects(all, 'nothing')).toEqual({ active: [], archived: [] })
  })
})

describe('resolveSelection', () => {
  it('keeps a requested key that exists, archived ones included', () => {
    expect(resolveSelection([p('a', 'A'), p('b', 'B', 'archived')], 'b')).toBe('b')
  })

  it('falls back to the first active project by name when the key is missing or unknown', () => {
    const list = [p('z', 'Zed'), p('x', 'Old', 'archived'), p('m', 'Mid')]
    expect(resolveSelection(list, undefined)).toBe('m')
    expect(resolveSelection(list, 'gone')).toBe('m')
  })

  it('falls back to an archived project when none is active, and to null when there is none', () => {
    expect(resolveSelection([p('x', 'Old', 'archived')], undefined)).toBe('x')
    expect(resolveSelection([], 'a')).toBeNull()
  })
})
