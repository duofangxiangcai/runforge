import { InternalServerErrorException } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { IntegrationSettings } from '../settings/integration-settings'
import { SecretStore, envBackedRefOrigin, httpOrigin } from './secret-store'

describe('SecretStore', () => {
  let secrets: SecretStore

  beforeEach(() => {
    secrets = new SecretStore()
    secrets.provide('gitlab-svc', { kind: 'bearer', value: 'super-secret-pat' })
  })

  it('resolves a provisioned credential by reference, server-side', () => {
    expect(secrets.resolve('gitlab-svc')).toEqual({ kind: 'bearer', value: 'super-secret-pat' })
  })

  it('reports whether an authRef is provisioned', () => {
    expect(secrets.has('gitlab-svc')).toBe(true)
    expect(secrets.has('unknown-svc')).toBe(false)
  })

  it('fails closed on an unknown authRef, naming only the (non-secret) ref', () => {
    let err: Error | undefined
    try {
      secrets.resolve('unknown-svc')
    } catch (e) {
      err = e as Error
    }
    expect(err).toBeInstanceOf(InternalServerErrorException)
    expect(err?.message).toContain('unknown-svc')
    expect(err?.message).not.toContain('super-secret-pat')
  })

  it('returns a copy so a caller cannot mutate the stored credential', () => {
    const resolved = secrets.resolve('gitlab-svc')
    resolved.value = 'tampered'
    expect(secrets.resolve('gitlab-svc').value).toBe('super-secret-pat')
  })

  it('revokes a provisioned secret (REQ-0030 provider delete), idempotently', () => {
    secrets.provide('aiprovider/x', { kind: 'bearer', value: 'k' })
    secrets.revoke('aiprovider/x')
    expect(secrets.has('aiprovider/x')).toBe(false)
    expect(() => secrets.revoke('aiprovider/x')).not.toThrow()
  })
})

// The docs axis clones paradise-knowledge from the company GitLab, and the developer decided that no
// additional credential is provisioned for it (design 2026-10-08-kb-pk-from-gitlab). The deployment
// already holds a read token for exactly that host in KB_GITLAB_TOKEN, so the store resolves ONE
// allow-listed reference to it. Any other `env:` reference is an ordinary unknown reference.
describe('SecretStore: environment-backed references', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  it('resolves env:KB_GITLAB_TOKEN to the token in the environment', () => {
    process.env.KB_GITLAB_TOKEN = 'glpat-read-only'
    const secrets = new SecretStore()
    expect(secrets.has('env:KB_GITLAB_TOKEN')).toBe(true)
    expect(secrets.resolve('env:KB_GITLAB_TOKEN')).toEqual({
      kind: 'token',
      value: 'glpat-read-only',
    })
  })

  it('reads the variable when it is resolved, not when the store is built', () => {
    const secrets = new SecretStore()
    process.env.KB_GITLAB_TOKEN = 'glpat-rotated'
    expect(secrets.resolve('env:KB_GITLAB_TOKEN').value).toBe('glpat-rotated')
  })

  it.each([undefined, '', '   '])('fails closed while KB_GITLAB_TOKEN is %p', (value) => {
    if (value === undefined) {
      delete process.env.KB_GITLAB_TOKEN
    } else {
      process.env.KB_GITLAB_TOKEN = value
    }
    const secrets = new SecretStore()
    expect(secrets.has('env:KB_GITLAB_TOKEN')).toBe(false)
    expect(() => secrets.resolve('env:KB_GITLAB_TOKEN')).toThrow(InternalServerErrorException)
  })

  it('never resolves an environment variable that is not on the allow-list', () => {
    process.env.DB_PASSWORD = 'db-secret'
    const secrets = new SecretStore()
    expect(secrets.has('env:DB_PASSWORD')).toBe(false)
    let err: Error | undefined
    try {
      secrets.resolve('env:DB_PASSWORD')
    } catch (e) {
      err = e as Error
    }
    expect(err).toBeInstanceOf(InternalServerErrorException)
    expect(err?.message).not.toContain('db-secret')
  })

  // Review fix R6-O: the token is the deployment's read token for ITS GitLab, and nothing else may
  // be handed it. The binding is to the origin of KB_GITLAB_BASE_URL, which the docs axis checks at
  // boot against each source's remote.
  it('binds env:KB_GITLAB_TOKEN to the origin of KB_GITLAB_BASE_URL', () => {
    const env: Record<string, string> = {
      KB_GITLAB_BASE_URL: 'https://gitlab.example.com/',
    }
    expect(envBackedRefOrigin('env:KB_GITLAB_TOKEN', (k) => env[k])).toBe(
      'https://gitlab.example.com',
    )
  })

  it.each([
    ['unset', undefined],
    ['blank', '  '],
    ['not a URL', 'gitlab.example.com'],
    ['not http(s)', 'ssh://git@gitlab.example.com'],
  ])('binds env:KB_GITLAB_TOKEN to nothing while KB_GITLAB_BASE_URL is %s', (_l, value) => {
    expect(envBackedRefOrigin('env:KB_GITLAB_TOKEN', () => value)).toBeNull()
  })

  // GITLAB_BASE_URL is the canonical key since the shared GitLab client, and KB_GITLAB_BASE_URL is
  // read only as its fallback. The token is bound to the GitLab the knowledge base actually reads,
  // so the binding resolves the base URL the way the reader does.
  it('binds env:KB_GITLAB_TOKEN to GITLAB_BASE_URL when only the canonical key is set', () => {
    const env: Record<string, string> = { GITLAB_BASE_URL: 'https://gitlab.example.com' }
    expect(envBackedRefOrigin('env:KB_GITLAB_TOKEN', (k) => env[k])).toBe(
      'https://gitlab.example.com',
    )
  })

  it('binds env:KB_GITLAB_TOKEN to GITLAB_BASE_URL over the deprecated key', () => {
    const env: Record<string, string> = {
      GITLAB_BASE_URL: 'https://gitlab.example.com',
      KB_GITLAB_BASE_URL: 'https://old.example.invalid',
    }
    expect(envBackedRefOrigin('env:KB_GITLAB_TOKEN', (k) => env[k])).toBe(
      'https://gitlab.example.com',
    )
  })

  it('says nothing about a reference that is not environment-backed', () => {
    const get = () => 'https://gitlab.example.com'
    expect(envBackedRefOrigin('vault://pk', get)).toBeUndefined()
    expect(envBackedRefOrigin('env:DB_PASSWORD', get)).toBeUndefined()
    expect(envBackedRefOrigin('toString', get)).toBeUndefined()
  })

  it('lets an explicitly provisioned credential win over the environment', () => {
    process.env.KB_GITLAB_TOKEN = 'from-env'
    const secrets = new SecretStore()
    secrets.provide('env:KB_GITLAB_TOKEN', { kind: 'bearer', value: 'provided' })
    expect(secrets.resolve('env:KB_GITLAB_TOKEN')).toEqual({ kind: 'bearer', value: 'provided' })
  })
})

// The token can be set on the integration settings page, so the store reads the effective settings
// (a stored row over the environment) when it has them, at every resolution.
describe('SecretStore: environment-backed references follow the integration settings', () => {
  const row = (value: string) => ({
    key: 'KB_GITLAB_TOKEN' as const,
    value,
    updatedAt: '',
    updatedBy: 'admin',
  })

  it('KB_GITLAB_TOKEN applied through settings resolves on the next call', () => {
    const settings = new IntegrationSettings([], { KB_GITLAB_TOKEN: 'from-env' })
    const secrets = new SecretStore(settings)
    expect(secrets.resolve('env:KB_GITLAB_TOKEN').value).toBe('from-env')

    settings.apply(row('page-token'))

    expect(secrets.resolve('env:KB_GITLAB_TOKEN')).toEqual({ kind: 'token', value: 'page-token' })
  })

  it('fails closed once the page explicitly unsets the token', () => {
    const settings = new IntegrationSettings([], { KB_GITLAB_TOKEN: 'from-env' })
    const secrets = new SecretStore(settings)

    settings.apply(row(''))

    expect(secrets.has('env:KB_GITLAB_TOKEN')).toBe(false)
    expect(() => secrets.resolve('env:KB_GITLAB_TOKEN')).toThrow(InternalServerErrorException)
  })
  // Ledger T8: the constructor parameter is @Optional, so a lost injection (a type-only import, a
  // missing provider) would fall back to the process environment without a word. Nest must hand it
  // the IntegrationSettings instance it provides.
  it('receives the IntegrationSettings instance through Nest DI', async () => {
    const settings = new IntegrationSettings([row('page-token')], {})
    const ref = await Test.createTestingModule({
      providers: [{ provide: IntegrationSettings, useValue: settings }, SecretStore],
    }).compile()
    expect(ref.get(SecretStore).resolve('env:KB_GITLAB_TOKEN').value).toBe('page-token')
  })
})

describe('httpOrigin', () => {
  it.each([
    ['https://gitlab.example.com/bitbucket/PARUT/pk.git', 'https://gitlab.example.com'],
    ['https://Host.Example:8443/x.git', 'https://host.example:8443'],
    ['http://127.0.0.1:3000/repo.git', 'http://127.0.0.1:3000'],
  ])('reads the origin of %s', (url, origin) => {
    expect(httpOrigin(url)).toBe(origin)
  })

  it.each([
    ['an scp-style ssh remote', 'git@gitlab.example.com:group/x.git'],
    ['an ssh URL', 'ssh://git@gitlab.example.com/group/x.git'],
    ['a local path', '/srv/origin.git'],
    ['nothing', undefined],
  ])('has none for %s', (_l, url) => {
    expect(httpOrigin(url)).toBeUndefined()
  })
})
