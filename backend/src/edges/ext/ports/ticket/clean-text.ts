// PostgreSQL `text` can never store or transmit a NUL byte: the first call that reaches a live
// connection with one throws `invalid byte sequence for encoding "UTF8": 0x00`, naming only the
// parameter's ordinal. The text here is agent-authored, so it is rejected at the boundary where
// the field name is still known. A repository-mocking test would not reach this.
export function clean(field: string, value: string): string {
  if (value.includes('\u0000')) {
    throw new Error(`${field} carries a NUL byte and cannot be stored`)
  }
  return value
}
