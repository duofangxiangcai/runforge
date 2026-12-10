// Mirrors backend/src/diagnostics/diagnostics.types.ts (the report the admin-only route returns).
export type AppRole = 'all' | 'api' | 'worker'

export type DiagnosticStatus = 'ok' | 'warn' | 'fail' | 'not-configured'
export type DiagnosticCategory =
  | 'access'
  | 'database'
  | 'identity'
  | 'source'
  | 'model'
  | 'runtime'
  | 'observability'
  | 'config'
  | 'version'

export interface DiagnosticCheck {
  id: string
  category: DiagnosticCategory
  label: string
  status: DiagnosticStatus
  latencyMs?: number
  reason?: string
  hint?: string
}

export interface DiagnosticsReport {
  ranAt: string
  role: AppRole
  backendCommit: string | null
  backendVersion: string | null
  checks: DiagnosticCheck[]
}

export interface AccessReport {
  ranAt: string
  checks: DiagnosticCheck[]
}

export interface DiagnosticsService {
  run(frontendCommit: string): Promise<DiagnosticsReport>
  // Any signed-in user: the checks about their own account and credentials.
  runMine(): Promise<AccessReport>
}
