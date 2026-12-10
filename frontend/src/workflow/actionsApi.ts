import { ApiError, apiFetch } from '@/api'
import type { ActionRequest, ActionResponse } from './contract'
import { newRequestId } from '@/logs/requestId'

// The one write endpoint of the new engine: POST /api/actions (HAC §2.1). Every human action goes
// through here with a non-blank `reason` and an `Idempotency-Key`. A refusal is an answer, not an
// error: the backend sends it as 409 / 403 / 422 with `{ result: 'refused', kind, text }` (or
// `deferred`), and this returns that body so the page can show the RefusalKind and its text.
// Anything else (400 for a malformed request, 401, network) still throws.

// crypto.randomUUID needs a secure context; the dev server may be served over plain http://localhost:5173.
export function newIdempotencyKey(): string {
  return newRequestId()
}

function isActionResponse(body: unknown): body is ActionResponse {
  const r = (body as { result?: unknown } | null)?.result
  return r === 'applied' || r === 'recorded' || r === 'refused' || r === 'deferred'
}

// `idempotencyKey`: pass the same key to repeat a request (a retry after a timeout returns the
// first answer); a fresh one is made otherwise.
export async function postAction(
  request: ActionRequest,
  idempotencyKey: string = newIdempotencyKey(),
): Promise<ActionResponse> {
  if (request.reason.trim() === '') throw new Error('A reason is required for every action')
  try {
    return await apiFetch<ActionResponse>('/api/actions', {
      method: 'POST',
      body: request,
      headers: { 'Idempotency-Key': idempotencyKey },
    })
  } catch (e) {
    if (e instanceof ApiError && isActionResponse(e.body)) return e.body
    throw e
  }
}
