import { apiFetch } from '@/api'
import type { DiagnosticsReport, DiagnosticsService } from './contract'

// run is admin-only (the read-only environment checks); runMine is open to every signed-in user.
export const diagnosticsService: DiagnosticsService = {
  run: (frontendCommit) =>
    apiFetch('/api/diagnostics/run', { method: 'POST', body: { frontendCommit } }),
  runMine: () => apiFetch('/api/diagnostics/me', { method: 'POST', body: {} }),
}

// The report as plain text, for pasting into a ticket or a chat.
export function reportText(report: DiagnosticsReport, frontendCommit: string): string {
  const head = `Frontend ${frontendCommit || 'unknown'} / Backend ${report.backendCommit ?? 'unknown'} ${report.backendVersion ?? 'unknown'} (${report.role}) at ${report.ranAt}`
  const lines = report.checks.map((c) => {
    const tag = c.status === 'not-configured' ? 'SKIP' : c.status.toUpperCase()
    const latency = c.latencyMs === undefined ? '' : ` ${c.latencyMs} ms`
    return `[${tag}] ${c.id}${latency}${c.reason ? ` - ${c.reason}` : ''}${c.hint ? ` - ${c.hint}` : ''}`
  })
  return [head, ...lines].join('\n')
}
