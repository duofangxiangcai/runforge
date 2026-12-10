import { describe, expect, it } from 'vitest'
import type { ProjectRepositorySetView } from '@/stores/projects'
import {
  DEFAULT_HISTORY_DAYS,
  cloneInputOf,
  cloneModeKey,
  formatBytes,
  mibOf,
  pathsFromText,
  researchRows,
} from './projectClones'

// The pure half of the research clone section (design record 2026-11-04, §6.2 and §6.3).

function view(): ProjectRepositorySetView {
  const repo = (r: string, role: 'write' | 'read', clone: unknown = null) => ({
    repo: r,
    role,
    anchor: false,
    clone: clone as never,
    note: '',
    addedBy: 'admin',
    addedAt: '',
    bound: role === 'write',
  })
  const repositories = [
    repo('example/api', 'write'),
    repo('example/legacy', 'read', { strategy: 'partial', paths: ['src', 'db'], historyDays: 90 }),
    repo('example/lib', 'read'),
  ]
  return {
    set: {
      projectId: 4,
      key: 'sampleapp',
      name: 'SampleApp',
      status: 'active',
      settings: { repoCap: 3, intake: false, repoTickets: true, cloneBudgetBytes: null },
      repositories,
      lines: [],
    },
    anchor: null,
    repositories,
    anchorFreeze: { held: false, runs: [] },
    cloneSizes: [
      {
        repo: 'example/legacy',
        mode: 'partial:90:db,src',
        bytes: 3_145_728,
        measuredAt: '2026-11-04T09:00:00.000Z',
      },
      {
        repo: 'example/legacy',
        mode: 'full',
        bytes: 9_000_000_000,
        measuredAt: '2026-11-01T09:00:00.000Z',
      },
    ],
    researchBytes: 3_145_728,
    limits: { scratchSizeLimit: '10Gi', ephemeralStorageLimit: '20Gi' },
  }
}

describe('cloneModeKey', () => {
  it("is the backend's key: strategy, and for partial the window and the sorted paths", () => {
    expect(cloneModeKey(null)).toBe('shallow')
    expect(cloneModeKey({ strategy: 'full' })).toBe('full')
    expect(cloneModeKey({ strategy: 'partial', paths: ['src', 'db'] })).toBe(
      `partial:${DEFAULT_HISTORY_DAYS}:db,src`,
    )
  })
})

describe('researchRows', () => {
  it('lists each read repository with its clone and the size measured for that clone', () => {
    expect(researchRows(view())).toEqual([
      {
        repo: 'example/legacy',
        clone: { strategy: 'partial', paths: ['src', 'db'], historyDays: 90 },
        measured: { bytes: 3_145_728, measuredAt: '2026-11-04T09:00:00.000Z' },
      },
      { repo: 'example/lib', clone: { strategy: 'shallow' }, measured: null },
    ])
  })
})

describe('formatBytes and mibOf', () => {
  it('writes a size in binary units, the way the Pod limits are written', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(3_145_728)).toBe('3.0 MiB')
    expect(formatBytes(10 * 2 ** 30)).toBe('10.0 GiB')
    expect(mibOf(3_145_728)).toBe(3)
    expect(mibOf(null)).toBeNull()
  })
})

describe('pathsFromText and cloneInputOf', () => {
  it('reads one path per line or comma, blanks dropped', () => {
    expect(pathsFromText(' src/main \n\n db, docs/ ')).toEqual(['src/main', 'db', 'docs/'])
  })

  it('sends paths and a window for partial only', () => {
    expect(cloneInputOf({ strategy: 'partial', pathsText: 'src\ndb', historyDays: 30 })).toEqual({
      strategy: 'partial',
      paths: ['src', 'db'],
      historyDays: 30,
    })
    expect(cloneInputOf({ strategy: 'partial', pathsText: 'src', historyDays: null })).toEqual({
      strategy: 'partial',
      paths: ['src'],
    })
    expect(cloneInputOf({ strategy: 'full', pathsText: 'src', historyDays: 30 })).toEqual({
      strategy: 'full',
    })
  })
})
