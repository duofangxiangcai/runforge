import {
  domainOf,
  isLoginAllowed,
  loadOidcConfig,
  oidcConfigProblems,
  sideFor,
  sideForEmail,
} from './oidc.config'

const ENV = {
  OIDC_ENABLED: 'true',
  OIDC_ISSUER_URL: 'http://10.0.200.61:31080/keycloak/realms/example',
  OIDC_CLIENT_ID: 'ai-workbench',
  OIDC_CLIENT_SECRET: 'secret',
  OIDC_REDIRECT_URI: 'http://localhost:5173/api/auth/oidc/callback',
  OIDC_IDP_HINT: 'entra',
  OIDC_ALLOW_INSECURE_HTTP: 'true',
  OIDC_ALLOWED_DOMAINS: 'de.example.com:DE, cn.example.com:CN',
  OIDC_SIDE_GROUPS: '/workbench-demo/side-cn:CN, /workbench-demo/side-de:DE',
}

describe('loadOidcConfig', () => {
  it('parses the Keycloak issuer, idp hint and domain:side pairs', () => {
    const c = loadOidcConfig(ENV)
    expect(c.enabled).toBe(true)
    expect(c.issuerUrl).toBe('http://10.0.200.61:31080/keycloak/realms/example')
    expect(c.idpHint).toBe('entra')
    expect(c.allowInsecureHttp).toBe(true)
    expect(c.domainSides).toEqual({ 'de.example.com': 'DE', 'cn.example.com': 'CN' })
    expect(c.groupSides).toEqual({
      '/workbench-demo/side-cn': 'CN',
      '/workbench-demo/side-de': 'DE',
    })
  })

  it('keeps group paths verbatim and drops pairs without a valid side', () => {
    const c = loadOidcConfig({
      ...ENV,
      OIDC_SIDE_GROUPS: '/workbench-demo/Side-CN:CN, /x:XX, :DE, /y',
    })
    expect(c.groupSides).toEqual({ '/workbench-demo/Side-CN': 'CN' })
  })

  it('has no side groups when OIDC_SIDE_GROUPS is unset', () => {
    expect(loadOidcConfig({ ...ENV, OIDC_SIDE_GROUPS: undefined }).groupSides).toEqual({})
  })

  it('is disabled when OIDC_ENABLED is not "true"', () => {
    expect(loadOidcConfig({ ...ENV, OIDC_ENABLED: undefined }).enabled).toBe(false)
  })

  // Production must be https: making this switch explicit prevents a silent downgrade caused by
  // the wrong protocol in the issuer.
  it('defaults allowInsecureHttp to false', () => {
    expect(loadOidcConfig({ ...ENV, OIDC_ALLOW_INSECURE_HTTP: undefined }).allowInsecureHttp).toBe(
      false,
    )
  })

  it('defaults idpHint to an empty string when unset', () => {
    expect(loadOidcConfig({ ...ENV, OIDC_IDP_HINT: undefined }).idpHint).toBe('')
  })
})

describe('domainOf', () => {
  it('returns the lowercased domain', () => {
    expect(domainOf('A.B@de.example.com')).toBe('de.example.com')
  })
  it('returns empty string for a malformed address', () => {
    expect(domainOf('not-an-email')).toBe('')
  })
})

describe('sideForEmail', () => {
  it('maps a known domain to its side', () => {
    expect(sideForEmail(loadOidcConfig(ENV), 'x@cn.example.com')).toBe('CN')
  })
  it('returns null for an unmapped domain', () => {
    expect(sideForEmail(loadOidcConfig(ENV), 'x@other.com')).toBeNull()
  })
  it('maps an upper-case domain to its side', () => {
    expect(sideForEmail(loadOidcConfig(ENV), 'x@cn.example.com')).toBe('CN')
  })

  // Same prototype-chain concern as isLoginAllowed: an inherited key must not leak an
  // Object.prototype function value out through a return type declared 'CN' | 'DE' | null.
  it('returns null for a domain that only matches an inherited Object.prototype key', () => {
    expect(sideForEmail(loadOidcConfig(ENV), 'x@constructor')).toBeNull()
    expect(sideForEmail(loadOidcConfig(ENV), 'x@__proto__')).toBeNull()
  })
})

describe('sideFor', () => {
  const cfg = loadOidcConfig(ENV)

  it('takes the side a side group names, over the domain', () => {
    expect(sideFor(cfg, 'x.extern@de.example.com', ['/workbench-demo/side-cn'])).toBe('CN')
  })

  it('falls back to the domain without a side group', () => {
    expect(sideFor(cfg, 'x@de.example.com', ['/workbench-demo/ai-workbench-admins'])).toBe('DE')
    expect(sideFor(cfg, 'x@cn.example.com', undefined)).toBe('CN')
  })

  it('answers null when the groups name both sides', () => {
    expect(
      sideFor(cfg, 'x@de.example.com', ['/workbench-demo/side-cn', '/workbench-demo/side-de']),
    ).toBeNull()
  })

  it('agrees with itself when one side is named twice', () => {
    expect(
      sideFor({ ...cfg, groupSides: { '/a': 'CN', '/b': 'CN' } }, 'x@de.example.com', ['/a', '/b']),
    ).toBe('CN')
  })

  it('matches group paths exactly and ignores inherited keys', () => {
    expect(
      sideFor(cfg, 'x@de.example.com', ['/workbench-demo/SIDE-CN', 'constructor', '__proto__']),
    ).toBe('DE')
  })
})

describe('isLoginAllowed', () => {
  // The id_token issued by Keycloak has no Entra `tid` (confirmed by an actual measurement on the
  // test system); the tenant boundary is carried by the realm itself, so the admission gate only
  // recognizes the email domain.
  it('allows a mapped domain', () => {
    expect(isLoginAllowed(loadOidcConfig(ENV), 'a@de.example.com')).toBe(true)
  })

  it('rejects even a mapped domain while OIDC is disabled', () => {
    expect(
      isLoginAllowed(loadOidcConfig({ ...ENV, OIDC_ENABLED: 'false' }), 'a@de.example.com'),
    ).toBe(false)
  })

  it('rejects an unmapped domain', () => {
    expect(isLoginAllowed(loadOidcConfig(ENV), 'a@example.com')).toBe(false)
  })

  it('rejects a malformed address', () => {
    expect(isLoginAllowed(loadOidcConfig(ENV), 'not-an-email')).toBe(false)
  })

  // domainSides is a plain object; a domain equal to an inherited Object.prototype key must not
  // walk the prototype chain and "match" something that was never in OIDC_ALLOWED_DOMAINS.
  it('rejects a domain that only matches an inherited Object.prototype key', () => {
    expect(isLoginAllowed(loadOidcConfig(ENV), 'a@constructor')).toBe(false)
    expect(isLoginAllowed(loadOidcConfig(ENV), 'a@__proto__')).toBe(false)
  })
})

// A typo in the allow-list, or a missing variable, must fail at boot with its name: silently
// dropping a domain only shows up later as an unexplained login refusal, and an empty issuer as
// `new URL('')` deep inside discovery.
describe('oidcConfigProblems', () => {
  it('finds nothing wrong with a complete configuration', () => {
    expect(oidcConfigProblems(ENV)).toEqual([])
  })

  it('names every required variable that is missing or blank', () => {
    expect(
      oidcConfigProblems({ ...ENV, OIDC_ISSUER_URL: undefined, OIDC_CLIENT_SECRET: '  ' }),
    ).toEqual(['OIDC_ISSUER_URL is not set', 'OIDC_CLIENT_SECRET is not set'])
  })

  it('refuses an allow-list that names no domain', () => {
    expect(oidcConfigProblems({ ...ENV, OIDC_ALLOWED_DOMAINS: '' })).toEqual([
      'OIDC_ALLOWED_DOMAINS names no domain, so no sign-in could ever be admitted',
    ])
  })

  it('names each malformed allow-list or side-group entry', () => {
    expect(
      oidcConfigProblems({
        ...ENV,
        OIDC_ALLOWED_DOMAINS: 'de.example.com:DE, cn.example.com, at.example.com:de',
        OIDC_SIDE_GROUPS: '/workbench-demo/side-cn:CN, :DE',
      }),
    ).toEqual([
      'OIDC_ALLOWED_DOMAINS entry "cn.example.com" is not "key:CN|DE"',
      'OIDC_ALLOWED_DOMAINS entry "at.example.com:de" is not "key:CN|DE"',
      'OIDC_SIDE_GROUPS entry ":DE" is not "key:CN|DE"',
    ])
  })

  it('never quotes the client secret', () => {
    const problems = oidcConfigProblems({ ...ENV, OIDC_ALLOWED_DOMAINS: 'bad' }).join(' ')
    expect(problems).not.toContain(ENV.OIDC_CLIENT_SECRET)
  })
})
