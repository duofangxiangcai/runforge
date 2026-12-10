// A non-null, non-array object: the shape of a parsed JSON object or a JSONB column.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
