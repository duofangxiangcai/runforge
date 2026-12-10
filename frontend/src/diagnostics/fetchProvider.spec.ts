import { describe, expect, it, vi } from 'vitest'
import { diagnosticsService, reportText } from './fetchProvider'
import type { AccessReport, DiagnosticsReport } from './contract'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('@/api', () => ({ apiFetch }))

describe('diagnosticsService.runMine', () => {
  it('posts an empty body to the per-user route and returns the report', async () => {
    const report: AccessReport = {
      ranAt: '2026-11-02T08:00:00Z',
      checks: [{ id: 'me.account', category: 'access', label: 'Your account', status: 'ok' }],
    }
    apiFetch.mockResolvedValue(report)
    await expect(diagnosticsService.runMine()).resolves.toEqual(report)
    expect(apiFetch).toHaveBeenCalledWith('/api/diagnostics/me', { method: 'POST', body: {} })
  })
})

describe('reportText', () => {
  it('writes a header and one line per check', () => {
    const report: DiagnosticsReport = {
      ranAt: '2026-11-02T08:00:00Z',
      role: 'api',
      backendCommit: null,
      backendVersion: null,
      checks: [
        {
          id: 'k8s.harness',
          category: 'runtime',
          label: 'Harness',
          status: 'fail',
          latencyMs: 120,
          reason: 'forbidden',
          hint: 'grant the role',
        },
        { id: 'db.main', category: 'database', label: 'DB', status: 'ok' },
        { id: 'x.y', category: 'config', label: 'X', status: 'not-configured', reason: 'unset' },
      ],
    }
    expect(reportText(report, 'abc123').split('\n')).toEqual([
      'Frontend abc123 / Backend unknown unknown (api) at 2026-11-02T08:00:00Z',
      '[FAIL] k8s.harness 120 ms - forbidden - grant the role',
      '[OK] db.main',
      '[SKIP] x.y - unset',
    ])
  })
})
