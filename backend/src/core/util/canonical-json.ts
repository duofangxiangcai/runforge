/**
 * Canonical JSON: object keys sorted recursively, `undefined` members dropped, no whitespace.
 * The one implementation behind Finding refs, plugin/Agent fingerprints and verdict keys
 * (re-exported by the plugin SDK, visit/ph/sdk.ts). A top-level non-JSON value encodes as `null`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}
