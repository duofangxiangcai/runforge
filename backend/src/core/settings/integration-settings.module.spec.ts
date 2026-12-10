import { Global, Logger, Module } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'
import { Test } from '@nestjs/testing'
import { PG_POOL } from '../db/database.module'
import { IntegrationSettings } from './integration-settings'
import { IntegrationSettingsModule } from './integration-settings.module'
import { IntegrationSettingsStore } from './integration-settings.store'

@Global()
@Module({ providers: [{ provide: PG_POOL, useValue: null }], exports: [PG_POOL] })
class NullPoolModule {}

describe('IntegrationSettingsModule', () => {
  it('with PG_POOL null, IntegrationSettings is env-only and save answers 503', async () => {
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        NullPoolModule,
        IntegrationSettingsModule,
      ],
    }).compile()
    const settings = mod.get(IntegrationSettings)
    expect(settings.source('GITLAB_BASE_URL')).not.toBe('page')
    await expect(
      mod.get(IntegrationSettingsStore).save({
        key: 'GITLAB_BASE_URL',
        value: 'https://x.example',
        updatedAt: '2026-10-21T10:00:00.000Z',
        updatedBy: 'admin',
      }),
    ).rejects.toMatchObject({ status: 503 })
  })

  // A pool whose dedicated LISTEN client works, and whose queries fail like an unreachable database.
  const failingPool = () => {
    const client = { on: jest.fn(), query: jest.fn(async () => ({})), release: jest.fn() }
    return {
      client,
      pool: {
        query: jest.fn().mockRejectedValue(new Error('no database')),
        connect: jest.fn(async () => client),
      },
    }
  }
  const compileOver = (pool: unknown) => {
    @Global()
    @Module({ providers: [{ provide: PG_POOL, useValue: pool }], exports: [PG_POOL] })
    class FakePoolModule {}
    return Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        FakePoolModule,
        IntegrationSettingsModule,
      ],
    }).compile()
  }

  it('does not query at compile; init listens, then loads the rows into the snapshot', async () => {
    const { pool } = failingPool()
    const mod = await compileOver(pool)
    expect(pool.query).not.toHaveBeenCalled()
    expect(pool.connect).not.toHaveBeenCalled()

    const store = mod.get(IntegrationSettingsStore)
    const stop = jest.fn(async () => undefined)
    const listen = jest.spyOn(store, 'listen').mockResolvedValue(stop)
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    jest.spyOn(store, 'load').mockResolvedValue({
      rows: [
        {
          key: 'GITLAB_BASE_URL',
          value: 'https://gl.example',
          updatedAt: '2026-10-21T10:00:00.000Z',
          updatedBy: 'admin',
        },
      ],
      unrestored: [{ key: 'GITLAB_TOKEN', reason: 'undecryptable' }],
      bindings: [],
    })
    await mod.init()
    const settings = mod.get(IntegrationSettings)
    expect(listen).toHaveBeenCalledWith(settings)
    expect(settings.get('GITLAB_BASE_URL')).toBe('https://gl.example')
    expect(settings.source('GITLAB_TOKEN')).toBe('unrestored')
    await mod.close()
    expect(stop).toHaveBeenCalled()
  })

  it('a load failure aborts init and releases the LISTEN connection', async () => {
    const { pool, client } = failingPool()
    const mod = await compileOver(pool)
    await expect(mod.init()).rejects.toThrow('no database')
    expect(client.query).toHaveBeenCalledWith('listen integration_setting_changed')
    expect(client.release).toHaveBeenCalled()
  })
})
