import { AuthorCoverageModule } from './author-coverage.module'

describe('AuthorCoverageModule refresh schedule by APP_ROLE', () => {
  const saved = process.env.APP_ROLE
  afterEach(() => {
    if (saved === undefined) delete process.env.APP_ROLE
    else process.env.APP_ROLE = saved
  })

  async function boot(role: string): Promise<{ registered: jest.Mock; start: jest.Mock }> {
    process.env.APP_ROLE = role
    const registered = jest.fn()
    const mod = new AuthorCoverageModule(
      { registerWrite: registered } as never,
      {} as never,
      {} as never,
      { get: () => undefined } as never,
    )
    const start = jest.fn().mockResolvedValue(undefined)
    ;(mod as unknown as { schedule: { start: jest.Mock } }).schedule = { start }
    await mod.onApplicationBootstrap()
    return { registered, start }
  }

  it('api registers the write but does not start the schedule', async () => {
    const { registered, start } = await boot('api')
    expect(registered).toHaveBeenCalledWith('ai_ops.coverage.refresh')
    expect(start).not.toHaveBeenCalled()
  })

  it.each(['all', 'worker'])('%s starts the schedule', async (role) => {
    const { start } = await boot(role)
    expect(start).toHaveBeenCalledTimes(1)
  })
})
