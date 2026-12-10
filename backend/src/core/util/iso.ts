// pg returns timestamptz as a Date or a string depending on the parser; collapse either to ISO-8601.
// A value that is no instant (an absent one included) throws a RangeError naming the value: a
// timestamp read wrong must not become a silently wrong instant.
export function isoFromDb(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value))
  if (value === null || value === undefined || Number.isNaN(date.getTime())) {
    throw new RangeError(`not a timestamp: ${JSON.stringify(value) ?? String(value)}`)
  }
  return date.toISOString()
}

// Nullable column: null/undefined stay null; a string is passed through, a number or boolean as its
// string form. Any other value (a non-Date object) is no instant either and gives null, rather than
// its default string form '[object Object]' passed off as a timestamp.
export function isoOrNull(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  return null
}
