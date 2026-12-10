import { HttpException } from '@nestjs/common'
import { KbModule } from './kb/kb.module'
import { HealthController } from '../health/health.controller'
import { RequirementModule } from '../requirement/requirement.module'
import { NotificationDrainService } from '../notification/notification-drain.service'
import { ownsWorkerRoutes, parseAppRole, runsWorkerDrivers, WorkerRoutesGuard } from './app-role'

describe('APP_ROLE', () => {
  const saved = process.env.APP_ROLE
  afterEach(() => {
    if (saved === undefined) delete process.env.APP_ROLE
    else process.env.APP_ROLE = saved
    jest.useRealTimers()
  })

  it('treats unset and empty as all', () => {
    expect(parseAppRole(undefined)).toBe('all')
    expect(parseAppRole('')).toBe('all')
  })

  it.each(['all', 'api', 'worker'])('accepts %s', (role) => {
    expect(parseAppRole(role)).toBe(role)
  })

  it.each(['API', 'Worker', ' api', 'workers', 'none'])('rejects %j with a clear message', (v) => {
    expect(() => parseAppRole(v)).toThrow(`APP_ROLE must be one of all, api, worker; got "${v}"`)
  })

  it('runs worker drivers in all and worker, not in api', () => {
    expect(runsWorkerDrivers({})).toBe(true)
    expect(runsWorkerDrivers({ APP_ROLE: 'worker' })).toBe(true)
    expect(runsWorkerDrivers({ APP_ROLE: 'api' })).toBe(false)
    expect(ownsWorkerRoutes({ APP_ROLE: 'api' })).toBe(false)
    expect(ownsWorkerRoutes({ APP_ROLE: 'worker' })).toBe(true)
  })

  it('guard answers 503 wrong_role in api and passes otherwise', () => {
    const guard = new WorkerRoutesGuard()
    process.env.APP_ROLE = 'api'
    let thrown: HttpException | undefined
    try {
      guard.canActivate({} as never)
    } catch (e) {
      thrown = e as HttpException
    }
    expect(thrown?.getStatus()).toBe(503)
    expect(thrown?.getResponse()).toEqual({ code: 'wrong_role', owner: 'worker' })
    for (const role of [undefined, 'all', 'worker']) {
      if (role === undefined) delete process.env.APP_ROLE
      else process.env.APP_ROLE = role
      expect(guard.canActivate({} as never)).toBe(true)
    }
  })

  it('health reports the role', () => {
    const health = new HealthController({} as never)
    delete process.env.APP_ROLE
    expect(health.check()).toEqual({
      status: 'ok',
      service: 'example-workbench-backend',
      role: 'all',
    })
    process.env.APP_ROLE = 'worker'
    expect(health.check().role).toBe('worker')
  })

  describe('timers', () => {
    const started = (): jest.SpyInstance => jest.spyOn(global, 'setInterval')

    it.each([
      [
        'requirement sweep',
        () =>
          new RequirementModule({
            sweepExpired: () => Promise.resolve(0),
          } as never).onApplicationBootstrap(),
      ],
    ])('%s: api starts none, all and worker start it', (_name, boot) => {
      const spy = started()
      try {
        process.env.APP_ROLE = 'api'
        boot()
        expect(spy).not.toHaveBeenCalled()
        for (const role of ['all', 'worker']) {
          spy.mockClear()
          process.env.APP_ROLE = role
          boot()
          expect(spy).toHaveBeenCalledTimes(1)
        }
      } finally {
        spy.mockRestore()
      }
    })

    it('KB ingest: api neither triggers nor schedules', async () => {
      const trigger = jest.fn()
      const make = () =>
        Object.assign(Object.create(KbModule.prototype), {
          translations: { ensureTable: jest.fn() },
          queue: { trigger, stop: jest.fn() },
          config: { get: () => '60' },
        }) as { onApplicationBootstrap(): Promise<void>; onModuleDestroy(): void }
      const spy = started()
      try {
        process.env.APP_ROLE = 'api'
        await make().onApplicationBootstrap()
        expect(trigger).not.toHaveBeenCalled()
        expect(spy).not.toHaveBeenCalled()
        process.env.APP_ROLE = 'worker'
        const m = make()
        await m.onApplicationBootstrap()
        m.onModuleDestroy()
        expect(trigger).toHaveBeenCalledTimes(1)
        expect(spy).toHaveBeenCalledTimes(1)
      } finally {
        spy.mockRestore()
      }
    })

    it('notification drainSoon: api does not drain', () => {
      jest.useFakeTimers()
      const svc = new NotificationDrainService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      )
      const drain = jest.spyOn(svc, 'drain').mockResolvedValue(undefined as never)
      process.env.APP_ROLE = 'api'
      svc.drainSoon()
      jest.runOnlyPendingTimers()
      expect(drain).not.toHaveBeenCalled()
      process.env.APP_ROLE = 'all'
      svc.drainSoon()
      jest.runOnlyPendingTimers()
      expect(drain).toHaveBeenCalled()
    })
  })
})
