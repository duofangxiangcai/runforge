import { Logger, type Provider } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Test } from '@nestjs/testing'
import { IntegrationSettings } from '../settings/integration-settings'
import type { SettingKey } from '../settings/integration-settings.catalogue'
import { reloadableState } from '../settings/reloadable'
import { ErpNextArticleSourceReader } from './erpnext-article-source-reader'
import { GitLabSourceReader } from './gitlab-source-reader'
import { KB_SOURCE_READERS, KbModule } from './kb.module'
import { MockSourceReader, type SourceReader } from './source-reader'

// The KB source readers follow the integration settings at runtime: the reader list is rebuilt when
// one of its keys changes, and a reader whose source did not change keeps the ingest state of the
// one it replaces. Exercised through KbModule's own KB_SOURCE_READERS factory.

const ENV: Record<string, string> = {
  GITLAB_BASE_URL: 'http://gitlab.invalid',
  KB_GITLAB_TOKEN: 'kb-token',
  KB_GITLAB_PROJECTS: 'workbench-demo/handbook',
  KB_ERPNEXT_BASE_URL: 'http://erpnext.invalid',
  KB_ERPNEXT_API_KEY: 'api-key',
  KB_ERPNEXT_API_SECRET: 'api-secret',
}

type Readers = { readers(): SourceReader[] }

const row = (key: SettingKey, value: string) => ({ key, value, updatedAt: '', updatedBy: 'admin' })

async function bind(settings: IntegrationSettings, env: Record<string, string> = ENV) {
  const all = (Reflect.getMetadata('providers', KbModule) ?? []) as (Provider & {
    provide?: unknown
  })[]
  const ref = await Test.createTestingModule({
    providers: [
      { provide: IntegrationSettings, useValue: settings },
      { provide: ConfigService, useValue: new ConfigService(env) },
      all.find((p) => p.provide === KB_SOURCE_READERS)!,
    ],
  }).compile()
  return ref.get<Readers>(KB_SOURCE_READERS)
}

function pick(readers: SourceReader[]) {
  return {
    gitlab: readers.find((r) => r instanceof GitLabSourceReader)!,
    erpnext: readers.find((r) => r instanceof ErpNextArticleSourceReader)!,
  }
}

// The two calls a pull makes before it decides between `unchanged` and `full`: the GitLab head
// probe and the Frappe article listing. Nothing in the listing is consumed.
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

async function pullAndCommit(reader: SourceReader): Promise<void> {
  ;(await reader.pull()).commit()
}

describe('KB_SOURCE_READERS follows the integration settings', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) =>
        String(input as string).includes('/repository/commits')
          ? json([{ id: 'head-1' }])
          : json({ data: [{ name: 'a-1', title: 'A', modified: '2026-10-01 10:00:00' }] }),
      )
  })
  afterEach(() => jest.restoreAllMocks())

  it('changing KB_GITLAB_BRANCH rebuilds the readers; an untouched ERPNext reader keeps its state', async () => {
    const settings = new IntegrationSettings([], ENV)
    const sources = await bind(settings)
    const before = pick(sources.readers())
    await pullAndCommit(before.gitlab)
    await pullAndCommit(before.erpnext)
    expect((await before.gitlab.pull()).mode).toBe('unchanged')
    expect((await before.erpnext.pull()).mode).toBe('unchanged')

    settings.apply(row('KB_GITLAB_BRANCH', 'develop'))

    const after = pick(sources.readers())
    expect(after.gitlab).not.toBe(before.gitlab)
    expect(after.erpnext).not.toBe(before.erpnext)
    expect((await after.gitlab.pull()).mode).toBe('full')
    expect((await after.erpnext.pull()).mode).toBe('unchanged')
  })

  it.each([
    [
      'a rotated KB_GITLAB_TOKEN keeps the GitLab reader state: same project, same branch',
      'gitlab',
      'KB_GITLAB_TOKEN',
      'rotated',
      'unchanged',
    ],
    [
      'a changed KB_ERPNEXT_LANG starts the ERPNext reader afresh, since it changes every document',
      'erpnext',
      'KB_ERPNEXT_LANG',
      'de',
      'full',
    ],
    [
      'GITLAB_BASE_URL moved: the GitLab reader starts afresh',
      'gitlab',
      'GITLAB_BASE_URL',
      'http://gitlab-new.invalid',
      'full',
    ],
  ] as const)('%s', async (_title, reader, key, value, mode) => {
    const settings = new IntegrationSettings([], ENV)
    const sources = await bind(settings)
    await pullAndCommit(pick(sources.readers())[reader])

    settings.apply(row(key, value))

    expect((await pick(sources.readers())[reader].pull()).mode).toBe(mode)
  })

  it('the global ERPNext key set on the page binds the ERPNext reader', async () => {
    const { KB_ERPNEXT_API_KEY: _key, KB_ERPNEXT_API_SECRET: _secret, ...rest } = ENV
    // The KB source is opted into by its base URL; the global key alone does not switch it on.
    const env = { ...rest, ERPNEXT_BASE_URL: 'http://erpnext.invalid' }
    const settings = new IntegrationSettings([], env)
    const sources = await bind(settings, env)
    expect(pick(sources.readers()).erpnext).toBeUndefined()

    settings.apply(row('ERPNEXT_API_KEY', 'global-key'))
    settings.apply(row('ERPNEXT_API_SECRET', 'global-secret'))

    expect(pick(sources.readers()).erpnext).toBeInstanceOf(ErpNextArticleSourceReader)
  })

  it('KB_GITLAB_PROJECTS changed: the GitLab reader starts afresh', async () => {
    const settings = new IntegrationSettings([], ENV)
    const sources = await bind(settings)
    await pullAndCommit(pick(sources.readers()).gitlab)

    settings.apply(row('KB_GITLAB_PROJECTS', 'workbench-demo/handbook,workbench-demo/other'))

    expect((await pick(sources.readers()).gitlab.pull()).mode).toBe('full')
  })

  // E28: a source that fails for a while keeps its last reader as the one to hand over from, so
  // repairing the setting does not pull that source again in full.
  it('a GitLab source repaired after a failed build takes over its earlier state', async () => {
    const env = {
      ...ENV,
      KB_GITLAB_PROJECTS: 'workbench-demo/handbook,workbench-demo/other',
      KB_GITLAB_PROJECT_SETTINGS: '{"workbench-demo/other":{"lang":"de"}}',
    }
    const settings = new IntegrationSettings([], env)
    const sources = await bind(settings, env)
    await pullAndCommit(pick(sources.readers()).gitlab)

    settings.apply(row('KB_GITLAB_PROJECTS', 'workbench-demo/handbook'))
    expect(sources.readers().some((r) => r instanceof GitLabSourceReader)).toBe(false)
    settings.apply(row('KB_GITLAB_PROJECTS', 'workbench-demo/handbook,workbench-demo/other'))

    expect((await pick(sources.readers()).gitlab.pull()).mode).toBe('unchanged')
  })

  it('ERPNEXT_BASE_URL moved: the ERPNext reader starts afresh', async () => {
    const { KB_ERPNEXT_BASE_URL: _unused, ...rest } = ENV
    const env = { ...rest, ERPNEXT_BASE_URL: 'http://erpnext.invalid' }
    const settings = new IntegrationSettings([], env)
    const sources = await bind(settings, env)
    await pullAndCommit(pick(sources.readers()).erpnext)

    settings.apply(row('ERPNEXT_BASE_URL', 'http://erpnext-new.invalid'))

    expect((await pick(sources.readers()).erpnext.pull()).mode).toBe('full')
  })

  // Both saves pass the page's validators (each checks its own value), yet the reader parser
  // cross-checks KB_GITLAB_PROJECT_SETTINGS against KB_GITLAB_PROJECTS. Only the GitLab source may
  // drop out: the other sources keep refreshing, and no demo corpus is bound in their place.
  it('a GitLab key that no longer parses drops only the GitLab reader; ERPNext keeps its state', async () => {
    const env = {
      ...ENV,
      KB_GITLAB_PROJECTS: 'workbench-demo/handbook,workbench-demo/other',
      KB_GITLAB_PROJECT_SETTINGS: '{"workbench-demo/other":{"lang":"de"}}',
    }
    const settings = new IntegrationSettings([], env)
    const sources = await bind(settings, env)
    await pullAndCommit(pick(sources.readers()).erpnext)

    settings.apply(row('KB_GITLAB_PROJECTS', 'workbench-demo/handbook'))

    const readers = sources.readers()
    expect(readers.some((r) => r instanceof GitLabSourceReader)).toBe(false)
    expect(readers.some((r) => r instanceof MockSourceReader)).toBe(false)
    expect((await pick(readers).erpnext.pull()).mode).toBe('unchanged')
    const state = reloadableState(sources)!
    expect(state.variant).toBe('real')
    expect(state.reason).toContain('KB_GITLAB_PROJECT_SETTINGS')
    expect(state.reason).not.toContain('workbench-demo/other')
  })

  it('every source failed: no reader at all, unavailable, the reason names the key and not the value', async () => {
    const env = {
      GITLAB_BASE_URL: ENV.GITLAB_BASE_URL,
      KB_GITLAB_TOKEN: ENV.KB_GITLAB_TOKEN,
      KB_GITLAB_PROJECTS: ENV.KB_GITLAB_PROJECTS,
    }
    const settings = new IntegrationSettings([], env)
    const sources = await bind(settings, env)
    expect(reloadableState(sources)?.variant).toBe('real')

    settings.apply(row('KB_GITLAB_LANG', 'klingon'))

    expect(sources.readers()).toEqual([])
    const state = reloadableState(sources)!
    expect(state.variant).toBe('unavailable')
    expect(state.reason).toContain('KB_GITLAB_LANG')
    expect(state.reason).not.toContain('klingon')
  })

  it('nothing configured at boot still binds the offline demo corpus', async () => {
    const sources = await bind(new IntegrationSettings([], {}), {})
    expect(sources.readers()).toEqual([expect.any(MockSourceReader)])
    expect(reloadableState(sources)?.variant).toBe('mock')
  })

  it('an environment value that does not parse still stops the boot', async () => {
    const env = { ...ENV, KB_GITLAB_LANG: 'klingon' }
    await expect(bind(new IntegrationSettings([], env), env)).rejects.toThrow(/KB_GITLAB_LANG/)
  })
})
