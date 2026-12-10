/** 8-4-4-4-12 hex, any version. Case-sensitive source (lower-case hex) for callers that need the pattern text. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A UUID in canonical 8-4-4-4-12 form, hex in either case. The one check before a `::uuid` cast. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.toLowerCase())
}
