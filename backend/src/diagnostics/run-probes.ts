import { redactSecrets } from '../core/kb/write/git-run'
import { errorMessage } from '../core/util/error-message'
import type { DiagnosticCheck, Probe } from './diagnostics.types'

export const PROBE_TIMEOUT_MS = 5000

function redact(c: DiagnosticCheck, secrets: readonly (string | undefined)[]): DiagnosticCheck {
  return {
    ...c,
    ...(c.reason !== undefined ? { reason: redactSecrets(c.reason, secrets) } : {}),
    ...(c.hint !== undefined ? { hint: redactSecrets(c.hint, secrets) } : {}),
  }
}

// Runs every probe concurrently, each under its own timeout; a throw or a timeout becomes a fail row.
export function runProbes(
  probes: Probe[],
  secrets: readonly (string | undefined)[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<DiagnosticCheck[]> {
  const one = async (p: Probe): Promise<DiagnosticCheck[]> => {
    const head = { id: p.id, category: p.category, label: p.label }
    const ctl = new AbortController()
    const started = Date.now()
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`timeout after ${timeoutMs} ms`)) // first, so the reason never loses to an abort
        ctl.abort()
      }, timeoutMs)
    })
    try {
      const out = await Promise.race([p.run(ctl.signal), timeout])
      if (Array.isArray(out)) return out.map((c) => redact(c, secrets))
      return [redact({ ...head, ...out, latencyMs: Date.now() - started }, secrets)]
    } catch (err) {
      return [
        redact(
          { ...head, status: 'fail', reason: errorMessage(err), latencyMs: Date.now() - started },
          secrets,
        ),
      ]
    } finally {
      clearTimeout(timer)
    }
  }
  return Promise.all(probes.map(one)).then((rows) => rows.flat())
}
