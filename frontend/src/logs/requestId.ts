// One id per outgoing API call, sent as `x-request-id` so a browser error report and the backend
// log lines of the same request can be matched.
//
// `crypto.randomUUID` exists only in secure contexts (HTTPS, localhost); the app may be served over
// plain http, where it is undefined and calling it would break every API call. `getRandomValues`
// works everywhere, so the fallback builds the RFC 4122 v4 string from it.
export function newRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40 // version 4
  b[8] = (b[8] & 0x3f) | 0x80 // variant 10xx
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
