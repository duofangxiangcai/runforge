import type { AppRole } from '../core/app-role'

export type DiagnosticStatus = 'ok' | 'warn' | 'fail' | 'not-configured'
export type DiagnosticCategory =
  | 'database'
  | 'identity'
  | 'source'
  | 'model'
  | 'runtime'
  | 'observability'
  | 'config'
  | 'version'
  | 'access'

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

export type ProbeOutcome = Pick<DiagnosticCheck, 'status' | 'reason' | 'hint'>

export interface Probe {
  id: string
  category: DiagnosticCategory
  label: string
  run(signal: AbortSignal): Promise<ProbeOutcome | DiagnosticCheck[]>
}

// The answer of POST /api/diagnostics/me: the caller's own sign-in and ERPNext access.
export interface AccessReport {
  ranAt: string
  checks: DiagnosticCheck[]
}
