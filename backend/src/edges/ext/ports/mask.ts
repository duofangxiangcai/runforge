// Every string that crosses the EXT boundary (evidence, logs, connection tests) passes mask() first
// (EXT §4.1 inv 14, K-393). Two layers: the token shapes EXT knows (the credentialShapes content
// patterns plus header forms), and the literal secret values the ports were configured with.

const SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /glpat-[0-9A-Za-z_-]{20,}/g,
  /gldt-[0-9A-Za-z_-]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /xox[bpas]-[0-9A-Za-z-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /(authorization|private-token|x-gitlab-token)\s*[:=]\s*("?)(bearer\s+|basic\s+|token\s+)?[^\s",]+/gi,
  /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /([?&](?:private_token|access_token|token|password)=)[^&\s]+/gi,
  /(\/\/[^/\s:@]+:)[^@/\s]+@/g,
]

const literals = new Set<string>()

// A configured secret value (bot token, Argo token, registry password). Short values are not
// registered: masking every occurrence of a four-character string would shred ordinary text.
export function registerSecret(value: string | undefined | null): void {
  const v = value?.trim()
  if (v && v.length >= 8) literals.add(v)
}

export function mask(text: string): string {
  let out = text
  for (const secret of literals) out = out.split(secret).join('***')
  for (const re of SHAPES) {
    out = out.replace(re, (m, ...groups: unknown[]) => {
      const g1 = groups[0]
      // Keep the key / scheme prefix so a reader still sees WHAT was masked.
      if (typeof g1 === 'string' && m.startsWith(g1) && g1.length < m.length) return `${g1}***`
      return '***'
    })
  }
  return out
}
