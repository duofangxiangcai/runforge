import { DiagnosticsService } from './diagnostics.service'
import type { Probe } from './diagnostics.types'

const TOKEN = 'confluence-token-0123456789'
const identity = { username: 'a', role: 'Admin' } as never
const signal = new AbortController().signal

class Testable extends DiagnosticsService {
  constructor(
    env: Record<string, string>,
    private readonly extra: Probe[],
    header: string | null = null,
  ) {
    super(
      { govern: async (_o: unknown, fn: () => unknown) => fn() } as never,
      { env: () => env, seenSecrets: () => [] } as never,
      { jiraAuthHeader: async () => header } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    )
  }
  protected override probes(): Probe[] {
    return this.extra
  }
  jiraProbe(): Probe {
    return this.jira(identity)
  }
}

describe('DiagnosticsService', () => {
  it('masks an env secret a probe echoes back', async () => {
    const leaky: Probe = {
      id: 'x',
      category: 'config',
      label: 'x',
      run: async () => ({ status: 'fail', reason: `rejected ${TOKEN}`, hint: TOKEN }),
    }
    const report = await new Testable({ KB_CONFLUENCE_TOKEN: TOKEN }, [leaky]).run(identity)
    expect(JSON.stringify(report)).not.toContain(TOKEN)
    expect(report.checks[0].reason).toBe('rejected ***')
  })

  it('warns when no Jira token is stored', async () => {
    const env = { JIRA_BASE_URL: 'https://x.atlassian.net', JIRA_PROJECT_KEYS: 'WB' }
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{}'))
    try {
      const out = await new Testable(env, []).jiraProbe().run(signal)
      expect(out).toMatchObject({ status: 'warn' })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('proves a stored Jira token through /myself', async () => {
    const env = { JIRA_BASE_URL: 'https://x.atlassian.net', JIRA_PROJECT_KEYS: 'WB' }
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify({ displayName: 'Jane' })))
    try {
      const out = await new Testable(env, [], 'Basic abc').jiraProbe().run(signal)
      expect(out).toMatchObject({ status: 'ok', reason: 'authenticated as Jane' })
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
