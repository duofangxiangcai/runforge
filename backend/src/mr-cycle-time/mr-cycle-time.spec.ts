import { IntegrationSettings } from '../core/settings/integration-settings'
import { mrCycleTimeConfig } from './mr-cycle-time.module'
import { durationDays, meanDays, mrCycleTimeView, type RawMr } from './mr-cycle-time'

const SINCE = Date.parse('2026-01-01T00:00:00Z')

const mr = (created: string, merged: string | null): RawMr => ({
  createdAt: created,
  mergedAt: merged,
})

describe('durationDays', () => {
  it('is the created→merged span in days, one decimal', () => {
    expect(durationDays(mr('2026-05-25T08:00:00Z', '2026-05-27T08:00:00Z'))).toBe(2)
    expect(durationDays(mr('2026-05-25T08:00:00Z', '2026-05-26T20:00:00Z'))).toBe(1.5)
  })

  it('is null for an unmerged MR', () => {
    expect(durationDays(mr('2026-05-25T08:00:00Z', null))).toBeNull()
  })
})

describe('meanDays', () => {
  it('averages the merged-in-window durations (mean, not median), one decimal', () => {
    const mrs = [
      mr('2026-05-25T08:00:00Z', '2026-05-27T08:00:00Z'), // 2.0
      mr('2026-05-25T08:00:00Z', '2026-05-26T20:00:00Z'), // 1.5
      mr('2026-05-20T08:00:00Z', '2026-05-25T08:00:00Z'), // 5.0
    ]
    expect(meanDays(mrs, SINCE)).toBe(2.8) // (2+1.5+5)/3, not median 2
  })

  it('ignores unmerged MRs and MRs merged before the window', () => {
    const mrs = [
      mr('2026-05-25T08:00:00Z', '2026-05-27T08:00:00Z'), // 2.0, in window
      mr('2026-05-25T08:00:00Z', null), // unmerged
      mr('2025-12-01T00:00:00Z', '2025-12-10T00:00:00Z'), // merged before SINCE
    ]
    expect(meanDays(mrs, SINCE)).toBe(2)
  })

  it('is null when nothing qualifies', () => {
    expect(meanDays([mr('2026-05-25T08:00:00Z', null)], SINCE)).toBeNull()
  })
})

describe('mrCycleTimeView', () => {
  const merged = [
    mr('2026-05-25T08:00:00Z', '2026-05-27T08:00:00Z'), // 2.0
    mr('2026-05-25T08:00:00Z', '2026-05-26T20:00:00Z'), // 1.5
  ]

  it('admin → org scope, mean over all merged, RAG vs target (lower-is-better)', () => {
    const v = mrCycleTimeView(merged, true, '2026-06-23T06:00:00Z', 4, SINCE)
    expect(v).toMatchObject({ scope: 'org', avgDays: 1.8, count: 2, target: 4, rag: 'green' })
    expect(v.matched).toBeUndefined()
  })

  it('developer → self scope with matched=true when they have merged MRs', () => {
    const v = mrCycleTimeView(merged, false, '2026-06-23T06:00:00Z', 4, SINCE)
    expect(v).toMatchObject({ scope: 'self', avgDays: 1.8, count: 2, matched: true })
  })

  it('developer with no MRs → empty self view (null avg, matched=false)', () => {
    const v = mrCycleTimeView([], false, '2026-06-23T06:00:00Z', 4, SINCE)
    expect(v).toMatchObject({ scope: 'self', avgDays: null, count: 0, matched: false, rag: 'na' })
  })
})

describe('mrCycleTimeConfig', () => {
  it('reads the base URL in effect at call time', () => {
    const settings = new IntegrationSettings([], { GITLAB_KPI_SINCE_DAYS: 'x' })
    const cfg = mrCycleTimeConfig(settings)
    expect(cfg.gitlabBaseUrl).toBe('')
    expect(cfg.sinceDays).toBe(90)
    expect(cfg.kw).toBe(4)
    settings.apply({
      key: 'GITLAB_BASE_URL',
      value: 'https://gl.example/',
      updatedAt: '2026-06-10T00:00:00.000Z',
      updatedBy: 'admin',
    })
    expect(cfg.gitlabBaseUrl).toBe('https://gl.example')
  })
})
