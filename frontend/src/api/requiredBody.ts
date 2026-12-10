import { ApiError } from './ApiError'

// For a call that declares a non-optional result type: use with `apiFetch(..., { parse: 'response' })`.
// 204/205 are the only statuses that genuinely carry no body (they resolve `undefined`); an empty
// body on any other 2xx is exactly as much a failure as a malformed one, and throws a `parse`
// ApiError instead of casting `undefined` to the result type.
export async function readRequiredJson<T>(res: Response): Promise<T> {
  if (res.status === 204 || res.status === 205) return undefined as T
  const text = await res.text()
  try {
    if (!text) throw new SyntaxError('empty response body')
    return JSON.parse(text) as T
  } catch {
    throw new ApiError({
      kind: 'parse',
      status: res.status,
      message: `${res.status} ${res.statusText}: malformed response body`,
      body: text,
    })
  }
}
