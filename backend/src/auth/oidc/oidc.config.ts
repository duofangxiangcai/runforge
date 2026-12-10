// Pure OIDC configuration + the security-critical gate/side helpers (no I/O, fully unit-tested).
// The domain allow-list is the boundary: Keycloak-issued id_tokens carry no Entra `tid`, so the
// tenant check that used to live here is gone — realm membership carries it now.
export interface OidcConfig {
  enabled: boolean
  issuerUrl: string
  clientId: string
  clientSecret: string
  redirectUri: string
  idpHint: string
  // openid-client v6 refuses http:// endpoints unless explicitly told otherwise. Keeping this an
  // EXPLICIT opt-in (rather than sniffing the issuer's protocol) means a production issuer that is
  // mistyped as http fails loudly instead of silently downgrading.
  allowInsecureHttp: boolean
  domainSides: Record<string, 'CN' | 'DE'>
  // Keycloak group path -> side. A side group outranks the domain, which then only admits: the
  // tracked China-side people sign in as `*.extern@de.example.com`, so the domain alone puts them on DE.
  groupSides: Record<string, 'CN' | 'DE'>
}

function list(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

// One `key:CN` / `key:DE` pair, or null when it does not parse. Split on the LAST colon, so a key
// containing one still parses.
function sidePair(pair: string, normalize: (key: string) => string): [string, 'CN' | 'DE'] | null {
  const at = pair.lastIndexOf(':')
  const key = normalize(pair.slice(0, at).trim())
  const side = pair.slice(at + 1).trim()
  return at > 0 && key && (side === 'CN' || side === 'DE') ? [key, side] : null
}

function sidePairs(raw: string | undefined, normalize: (key: string) => string) {
  const out: Record<string, 'CN' | 'DE'> = {}
  for (const pair of list(raw)) {
    const parsed = sidePair(pair, normalize)
    if (parsed) out[parsed[0]] = parsed[1]
  }
  return out
}

const REQUIRED_WHEN_ENABLED = [
  'OIDC_ISSUER_URL',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_REDIRECT_URI',
] as const

// What is wrong with an ENABLED configuration, one line per problem (empty when nothing is).
// `loadOidcConfig` stays lenient (other readers take single fields from it); OidcService refuses to
// start on any problem, so a missing variable or a mistyped allow-list entry fails at boot with its
// name instead of surfacing later as `new URL('')` or as an unexplained login refusal. No line
// quotes a value except allow-list entries, which are not secret.
export function oidcConfigProblems(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = REQUIRED_WHEN_ENABLED.filter((name) => !env[name]?.trim()).map(
    (name) => `${name} is not set`,
  )
  if (list(env.OIDC_ALLOWED_DOMAINS).length === 0) {
    problems.push('OIDC_ALLOWED_DOMAINS names no domain, so no sign-in could ever be admitted')
  }
  for (const name of ['OIDC_ALLOWED_DOMAINS', 'OIDC_SIDE_GROUPS'] as const) {
    for (const pair of list(env[name])) {
      if (!sidePair(pair, (k) => k)) problems.push(`${name} entry "${pair}" is not "key:CN|DE"`)
    }
  }
  return problems
}

export function loadOidcConfig(env: NodeJS.ProcessEnv): OidcConfig {
  return {
    enabled: env.OIDC_ENABLED === 'true',
    issuerUrl: env.OIDC_ISSUER_URL ?? '',
    clientId: env.OIDC_CLIENT_ID ?? '',
    clientSecret: env.OIDC_CLIENT_SECRET ?? '',
    redirectUri: env.OIDC_REDIRECT_URI ?? '',
    idpHint: env.OIDC_IDP_HINT ?? '',
    allowInsecureHttp: env.OIDC_ALLOW_INSECURE_HTTP === 'true',
    domainSides: sidePairs(env.OIDC_ALLOWED_DOMAINS, (d) => d.toLowerCase()),
    // Group paths are matched exactly, as `roleForGroups` matches them: Keycloak paths are
    // case-sensitive.
    groupSides: sidePairs(env.OIDC_SIDE_GROUPS, (g) => g),
  }
}

export function domainOf(email: string): string {
  const at = email.lastIndexOf('@')
  return at === -1 ? '' : email.slice(at + 1).toLowerCase()
}

export function sideForEmail(config: OidcConfig, email: string): 'CN' | 'DE' | null {
  const domain = domainOf(email)
  return Object.hasOwn(config.domainSides, domain) ? config.domainSides[domain] : null
}

// The side of an SSO sign-in: the one side its groups name, else the email domain's. Groups naming
// both sides answer null, which refuses the sign-in: a person on the wrong side misroutes every
// handoff silently, so a contradiction in the directory must surface rather than be tie-broken.
export function sideFor(
  config: OidcConfig,
  email: string,
  groups: string[] | undefined,
): 'CN' | 'DE' | null {
  const sides = new Set(
    (groups ?? [])
      .filter((g) => Object.hasOwn(config.groupSides, g))
      .map((g) => config.groupSides[g]),
  )
  if (sides.size > 1) return null
  const [fromGroups] = sides
  return fromGroups ?? sideForEmail(config, email)
}

// The admission gate. It answers false while OIDC is disabled, so a caller that forgets to check
// `enabled()` first still cannot admit anyone.
export function isLoginAllowed(config: OidcConfig, email: string): boolean {
  return config.enabled && sideForEmail(config, email) !== null
}
