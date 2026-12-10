/**
 * The longest prefix of `text` whose UTF-8 encoding fits `limit` bytes, never ending inside a
 * surrogate pair (a character outside the Basic Multilingual Plane is kept whole or dropped whole).
 * `text` itself when it fits; the empty string for a limit of zero or less.
 *
 * For the places that cut stored or served text at a byte budget: the run page's history entries
 * (`workflow/bff/run-timeline.ts`) and an attempt's inputs record (`harness/attempt/attempt-inputs.ts`).
 */
export function utf8Prefix(text: string, limit: number): string {
  if (limit <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= limit) return text
  // A UTF-8 character takes at least one byte per UTF-16 unit, so the prefix has at most `limit`
  // units; from there, step back by a quarter of the excess (a unit takes at most 3 bytes, a pair 4).
  let end = Math.min(text.length, limit)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > limit) {
    end -= Math.max(1, Math.floor((Buffer.byteLength(text.slice(0, end), 'utf8') - limit) / 4))
  }
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, end)
}
