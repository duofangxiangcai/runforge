// Which configured provider's key occurs in a text (design P§3.1 `keyMatcher`, I-25): the tripwire
// on k8s objects and warm-Pod answers. It names the provider, never the key.

/** Shorter values would match unrelated text; such credentials are not checked. */
const KEY_MATCH_MIN_LENGTH = 12

export function buildKeyMatcher(
  entries: readonly { providerId: string; value: string }[],
): (text: string) => string | null {
  const needles: { providerId: string; needle: string }[] = []
  for (const { providerId, value } of entries) {
    if (value.length < KEY_MATCH_MIN_LENGTH) continue
    // ponytail: aligned base64 only; a key embedded mid-blob shifts the encoding (Pod key scan, slice 2)
    const b64 = Buffer.from(value, 'utf8')
      .toString('base64')
      .replace(/={1,2}$/, '')
    needles.push({ providerId, needle: value }, { providerId, needle: b64 })
  }
  return (text) => needles.find((n) => text.includes(n.needle))?.providerId ?? null
}
