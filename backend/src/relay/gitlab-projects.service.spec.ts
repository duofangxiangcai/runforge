import { IntegrationSettings } from '../core/settings/integration-settings'
import { GitLabProjectsService, readGitLabProjectsConfig } from './gitlab-projects.service'

const ENV = {
  GITLAB_BASE_URL: 'http://gitlab.test',
  GITLAB_TOKEN: 'glpat-secret',
  GITLAB_GROUP: 'example',
}
const settingsOf = (env: NodeJS.ProcessEnv = ENV) => new IntegrationSettings([], env)
const NOW = '2026-06-10T00:00:00.000Z'

function fakeFetch(handler: (url: string) => unknown) {
  const calls: string[] = []
  const f = async (url: string) => {
    calls.push(String(url))
    const body = handler(String(url))
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
    } as unknown as Response
  }
  return { f: f as unknown as typeof fetch, calls }
}

const PROJECTS = [
  {
    path_with_namespace: 'workbench-demo/ai-workbench',
    name_with_namespace: 'Workbench / AI Workbench',
  },
  {
    path_with_namespace: 'workbench-demo/tools/cli',
    name_with_namespace: 'Workbench / Tools / CLI',
  },
]

describe('readGitLabProjectsConfig', () => {
  it('reads the shared GitLab credentials', () => {
    expect(
      readGitLabProjectsConfig({
        GITLAB_BASE_URL: 'http://gitlab.test/',
        GITLAB_TOKEN: 't',
        GITLAB_GROUP: 'example',
      } as NodeJS.ProcessEnv),
    ).toMatchObject({ baseUrl: 'http://gitlab.test', token: 't', group: 'example' })
  })

  // Unconfigured is a legitimate deployment, not an error: the picker degrades to a plain text box
  // and the ticket can still name a repo by hand.
  it('is null when the base URL or token is missing', () => {
    expect(readGitLabProjectsConfig({ GITLAB_TOKEN: 't' } as NodeJS.ProcessEnv)).toBeNull()
    expect(
      readGitLabProjectsConfig({ GITLAB_BASE_URL: 'http://gitlab.test' } as NodeJS.ProcessEnv),
    ).toBeNull()
  })
})

describe('GitLabProjectsService', () => {
  it('reports itself unconfigured, with no projects, when there is no GitLab config', async () => {
    const svc = new GitLabProjectsService(settingsOf({}))
    expect(await svc.search('any')).toEqual({ configured: false, projects: [] })
  })

  // `path_with_namespace` is exactly the string `custom_repo` has to hold and `HARNESS_REPO_URL_
  // TEMPLATE` substitutes; the display name is only what the dropdown shows.
  it('returns each project as the path the harness clones plus a display name', async () => {
    const { f } = fakeFetch(() => PROJECTS)
    const svc = new GitLabProjectsService(settingsOf(), f)

    expect(await svc.search('work')).toEqual({
      configured: true,
      projects: [
        { path: 'workbench-demo/ai-workbench', name: 'Workbench / AI Workbench' },
        { path: 'workbench-demo/tools/cli', name: 'Workbench / Tools / CLI' },
      ],
    })
  })

  // Scoped to the configured group, and subgroups included — nested groups are the normal shape and
  // a picker that cannot see them silently hides half the projects.
  it('searches inside the configured group, subgroups included', async () => {
    const { f, calls } = fakeFetch(() => PROJECTS)
    await new GitLabProjectsService(settingsOf(), f).search('work bench')

    expect(calls[0]).toContain('/groups/example/projects')
    expect(calls[0]).toContain('include_subgroups=true')
    expect(calls[0]).toContain('search=work+bench')
  })

  // No group configured means "everything this token can see" rather than "nothing": the endpoint
  // that lists a group's projects 404s without one, which would read as an outage.
  it('falls back to the token’s own projects when no group is configured', async () => {
    const { f, calls } = fakeFetch(() => PROJECTS)
    await new GitLabProjectsService(settingsOf({ ...ENV, GITLAB_GROUP: '' }), f).search('x')

    expect(calls[0]).toContain('/projects?')
    expect(calls[0]).not.toContain('/groups/')
  })

  // The picker fires a request per keystroke. Without this the group read goes to GitLab on every
  // one of them, from every open dialog.
  it('serves a repeated query from cache instead of asking GitLab again', async () => {
    const { f, calls } = fakeFetch(() => PROJECTS)
    const svc = new GitLabProjectsService(settingsOf(), f)

    await svc.search('work')
    await svc.search('work')

    expect(calls).toHaveLength(1)
  })

  it('asks again once the cache entry has aged out', async () => {
    const { f, calls } = fakeFetch(() => PROJECTS)
    let now = 1_000
    const svc = new GitLabProjectsService(settingsOf(), f, () => now)

    await svc.search('work')
    now += 61_000
    await svc.search('work')

    expect(calls).toHaveLength(2)
  })

  it('drops expired entries when it stores a new one, so the cache cannot grow without bound', async () => {
    const { f } = fakeFetch(() => PROJECTS)
    let now = 1_000
    const svc = new GitLabProjectsService(settingsOf(), f, () => now)

    for (const q of ['a', 'ab', 'abc']) await svc.search(q)
    now += 61_000
    await svc.search('fresh')

    expect([...svc['cache'].keys()]).toEqual(['fresh'])
  })

  // The error text reaches a browser and a log. A PRIVATE-TOKEN in either is a credential leak, and
  // this is the one place that knows the token at all.
  it('never lets the token into the error it raises', async () => {
    const f = (async () => {
      throw new Error(`connect ECONNREFUSED using glpat-secret`)
    }) as unknown as typeof fetch

    await expect(new GitLabProjectsService(settingsOf(), f).search('x')).rejects.toThrow(/\*\*\*/)
    await expect(new GitLabProjectsService(settingsOf(), f).search('x')).rejects.not.toThrow(
      /glpat-secret/,
    )
  })

  // A deployment's own projects can live outside GITLAB_GROUP (a mirrored Bitbucket repo); the
  // group search never returns them, so without this no ticket for them could be filed on the page.
  it('offers the WORKFLOW_REPOS projects that match the query, ahead of the group search', async () => {
    const { f } = fakeFetch(() => PROJECTS)
    const svc = new GitLabProjectsService(
      settingsOf({
        ...ENV,
        WORKFLOW_REPOS: 'bitbucket/PPA/webapp, workbench-demo/ai-workbench, other/x',
      }),
      f,
    )

    expect((await svc.search('WEB')).projects.map((p) => p.path)).toEqual([
      'bitbucket/PPA/webapp',
      'workbench-demo/ai-workbench',
      'workbench-demo/tools/cli',
    ])
  })

  it('does not serve a cached list after GITLAB_TOKEN changes', async () => {
    const { f, calls } = fakeFetch(() => PROJECTS)
    const settings = settingsOf()
    const svc = new GitLabProjectsService(settings, f)
    await svc.search('work')
    await svc.search('work')
    expect(calls).toHaveLength(1)
    settings.apply({ key: 'GITLAB_TOKEN', value: 'glpat-new', updatedAt: NOW, updatedBy: 'admin' })
    await svc.search('work')
    expect(calls).toHaveLength(2)
  })

  // E24: a search that straddles a save must not store the old configuration's list.
  it('does not cache a list read across a settings save', async () => {
    const settings = settingsOf()
    let first = true
    const { f, calls } = fakeFetch(() => {
      if (first) {
        first = false
        settings.apply({ key: 'GITLAB_GROUP', value: 'other', updatedAt: NOW, updatedBy: 'admin' })
      }
      return PROJECTS
    })
    const svc = new GitLabProjectsService(settings, f)
    await svc.search('work')
    await svc.search('work')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain('/groups/other/')
  })

  it('reads WORKFLOW_REPOS into the scope list', () => {
    expect(
      readGitLabProjectsConfig({
        GITLAB_BASE_URL: 'http://gitlab.test',
        GITLAB_TOKEN: 't',
        WORKFLOW_REPOS: 'workbench-demo/tv, bitbucket/PPA/sampleapp',
      } as NodeJS.ProcessEnv)?.scopeRepos,
    ).toEqual(['workbench-demo/tv', 'bitbucket/PPA/sampleapp'])
  })
})
