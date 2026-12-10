import type { DiagnosticCheck } from './diagnostics.types'

const SHA = /^[0-9a-f]{7,40}$/i

// Backend and frontend must be built from the same commit; a short sha is a prefix of the full one.
export function versionCheck(
  backendCommit: string | undefined,
  frontendCommit: string | undefined,
): DiagnosticCheck {
  const head = { id: 'version', category: 'version', label: 'Backend and frontend build' } as const
  if (!backendCommit || !frontendCommit || !SHA.test(backendCommit) || !SHA.test(frontendCommit)) {
    return {
      ...head,
      status: 'warn',
      reason: 'cannot compare: backend or frontend commit is missing or not a commit sha',
      hint: 'Build both with the commit sha (APP_COMMIT).',
    }
  }
  const b = backendCommit.toLowerCase()
  const f = frontendCommit.toLowerCase()
  if (b.startsWith(f) || f.startsWith(b)) return { ...head, status: 'ok' }
  return {
    ...head,
    status: 'fail',
    reason: `backend is ${backendCommit}, frontend is ${frontendCommit}`,
    hint: 'Deploy backend and frontend from the same commit.',
  }
}
