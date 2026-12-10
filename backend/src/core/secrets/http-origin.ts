// Pure helper, split out of secret-store.ts (re-exported there) so the integration settings
// catalogue can validate URLs without importing the secret store.
// The origin (`scheme://host[:port]`) of an http(s) URL, lower-cased the way URL normalises it, or
// undefined for anything else: an ssh or scp-style remote, a local path, garbage. The unit both the
// binding above and a git credential scope are written in.
export function httpOrigin(url: string | undefined): string | undefined {
  if (url === undefined) {
    return undefined
  }
  try {
    const parsed = new URL(url.trim())
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}
