/**
 * The one way to turn a caught value into display text.
 *
 * `Error` instances yield their `message`; anything else is stringified. Stringifying can itself
 * throw (an object whose `toString` throws, a null-prototype object), and a helper used inside a
 * `catch` block must never raise a second error, so that case falls back to a fixed marker.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  try {
    return String(err)
  } catch {
    return 'unstringifiable error'
  }
}
