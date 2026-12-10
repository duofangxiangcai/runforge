import { Logger } from '@nestjs/common'
import { IntegrationSettings } from './integration-settings'
import {
  FeatureUnavailableError,
  isLive,
  pinned,
  pinnedIfLive,
  reloadable,
  reloadableState,
  reloadableStates,
  unavailableInstance,
  withPinnedReloadables,
  type Built,
} from './reloadable'

interface Svc {
  id: number
  slow(gate: Promise<void>): Promise<number>
}

const KEY = 'GITLAB_BASE_URL' as const
const OTHER = 'ERPNEXT_BASE_URL' as const

function setup(
  build?: (env: NodeJS.ProcessEnv) => Built<Svc>,
  settings = new IntegrationSettings([], {}),
) {
  let n = 0
  const builder =
    build ??
    ((): Built<Svc> => {
      const id = ++n
      return { instance: { id, slow: async (g) => (await g, id) }, variant: 'real' }
    })
  const calls = jest.fn(builder)
  const svc = reloadable<Svc>({
    settings,
    keys: [KEY],
    label: 'Test',
    build: calls,
    fallback: (reason) => ({
      instance: { id: -1, slow: async () => -1 },
      variant: 'unavailable',
      reason,
    }),
  })
  return { settings, svc, calls }
}

const row = (key: typeof KEY | typeof OTHER | 'GITLAB_TOKEN', value: string) => ({
  key,
  value,
  updatedAt: '',
  updatedBy: 'x',
})

describe('reloadable', () => {
  // Builds log on purpose (variant chosen, build failed); keep the focused run's output pristine.
  beforeEach(() => {
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    }
  })
  afterEach(() => jest.restoreAllMocks())

  it('builds once and reuses while its keys are unchanged', () => {
    const { svc, calls } = setup()
    expect(calls).not.toHaveBeenCalled()
    expect(svc.id).toBe(1)
    expect(svc.id).toBe(1)
    expect(calls).toHaveBeenCalledTimes(1)
  })

  // Every property access resolves; at an unchanged settings version it must not even re-read the
  // keys (no hashing on the hot path).
  it('reads no setting again while the settings version is unchanged', () => {
    const { svc, settings, calls } = setup()
    const get = jest.spyOn(settings, 'get')
    expect(svc.id).toBe(1)
    const reads = get.mock.calls.length
    for (let i = 0; i < 100; i++) expect(svc.id).toBe(1)
    expect(get).toHaveBeenCalledTimes(reads)
    expect(calls).toHaveBeenCalledTimes(1)
  })

  it('rebuilds after one of its keys changes and not after an unrelated key changes', () => {
    const { svc, settings, calls } = setup()
    expect(svc.id).toBe(1)
    settings.apply(row(OTHER, 'http://other.example'))
    expect(svc.id).toBe(1)
    settings.apply(row(KEY, 'http://gl.example'))
    expect(svc.id).toBe(2)
    expect(calls).toHaveBeenCalledTimes(2)
  })

  it('a call in flight on the old instance completes on it', async () => {
    const { svc, settings } = setup()
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    const pending = svc.slow(gate)
    settings.apply(row(KEY, 'http://gl.example'))
    open()
    expect(await pending).toBe(1)
    expect(svc.id).toBe(2)
  })

  it('build throwing yields the fallback with the reason, and the next valid change recovers', () => {
    let fail = true
    const { svc, settings } = setup(() => {
      if (fail) throw new Error('bad url secret-token-123')
      return { instance: { id: 7, slow: async () => 7 }, variant: 'real' }
    })
    expect(svc.id).toBe(-1)
    expect(reloadableState(svc)).toMatchObject({
      variant: 'unavailable',
      reason: 'bad url secret-token-123',
    })
    fail = false
    expect(svc.id).toBe(-1) // no key change yet, fallback stays
    settings.apply(row(KEY, 'http://gl.example'))
    expect(svc.id).toBe(7)
  })

  it('reloadableState reports label, variant and keys, even before any access', () => {
    const { svc, settings } = setup()
    expect(reloadableState(svc)).toEqual({ label: 'Test', variant: 'real', keys: [KEY] })
    expect(reloadableStates(settings)).toEqual([{ label: 'Test', variant: 'real', keys: [KEY] }])
    expect(reloadableState({})).toBeUndefined()
  })

  it('holds the list per settings instance, so two apps never see each other', () => {
    const a = setup()
    const b = setup()
    expect(reloadableStates(a.settings)).toHaveLength(1)
    expect(reloadableStates(b.settings)).toHaveLength(1)
    expect(reloadableStates(new IntegrationSettings([], {}))).toEqual([])
  })

  it('listed: false stays off the page list but isLive and pinned still follow it', () => {
    const settings = new IntegrationSettings([], {})
    const hidden = reloadable<{ id: number }>({
      settings,
      keys: [KEY],
      label: 'Hidden',
      build: () => ({ instance: { id: 3 }, variant: 'unavailable', reason: 'off' }),
      fallback: (reason) => ({ instance: { id: -1 }, variant: 'unavailable', reason }),
      listed: false,
    })
    expect(reloadableStates(settings)).toEqual([])
    expect(isLive(hidden)).toBe(false)
    expect(reloadableState(hidden)).toMatchObject({ label: 'Hidden', variant: 'unavailable' })
    expect(pinned(hidden)).toEqual({ id: 3 })
  })

  it('redacts a secret and URL userinfo out of a build message before logging or showing it', () => {
    const settings = new IntegrationSettings([row('GITLAB_TOKEN', 'glpat-sekret')], {})
    const { svc } = setup(() => {
      throw new Error('cannot use glpat-sekret at https://u:pw@gl.example/x')
    }, settings)
    const error = jest.spyOn(Logger.prototype, 'error')
    expect(svc.id).toBe(-1)
    const reason = reloadableState(svc)?.reason ?? ''
    expect(reason).toBe('cannot use *** at https://***@gl.example/x')
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/sekret|pw@/)
  })

  it('pinned: a unit of work keeps the instance it pinned across a settings change', async () => {
    const { svc, settings } = setup()
    const pass = pinned(svc)
    expect(pass.id).toBe(1)
    settings.apply(row(KEY, 'http://gl.example'))
    expect(await pass.slow(Promise.resolve())).toBe(1)
    expect(pass.id).toBe(1)
    expect(svc.id).toBe(2)
    const plain = { id: 9 }
    expect(pinned(plain)).toBe(plain)
  })

  it('withPinnedReloadables: every reloadable reached keeps one instance until the unit ends', async () => {
    const settings = new IntegrationSettings([], {})
    const a = setup(undefined, settings)
    const b = setup(undefined, settings)
    let leftBehind: (() => number) | undefined
    const seen = await withPinnedReloadables(async () => {
      const first = [a.svc.id, b.svc.id]
      settings.apply(row(KEY, 'http://gl.example'))
      await Promise.resolve()
      leftBehind = () => b.svc.id
      // Both were pinned at the start; neither moves.
      return [...first, a.svc.id, b.svc.id, pinned(a.svc).id, reloadableState(b.svc)?.variant]
    })
    expect(seen).toEqual([1, 1, 1, 1, 1, 'real'])
    // Outside, and in a callback the unit left behind, the save applies.
    expect([a.svc.id, b.svc.id, leftBehind?.()]).toEqual([2, 2, 2])
  })

  it('withPinnedReloadables: a nested unit starts fresh and pins the configuration it starts with', async () => {
    const { svc, settings } = setup()
    const ids = await withPinnedReloadables(async () => {
      settings.apply(row(KEY, 'http://gl.example'))
      const inner = await withPinnedReloadables(async () => svc.id)
      return [svc.id, inner]
    })
    expect(ids).toEqual([1, 2])
  })

  // N6: the unit pins every reloadable at its start, so one first reached after a mid-unit save (a
  // collaborator's port the unit had not touched yet) still answers the configuration it started on.
  it('withPinnedReloadables: a reloadable first reached after a save answers the start configuration', async () => {
    const settings = new IntegrationSettings([], {})
    const untouched = setup(undefined, settings)
    const listedOff = reloadable<Svc>({
      settings,
      keys: [KEY],
      label: 'Derived',
      listed: false,
      build: (env) => ({
        instance: { id: env[KEY] ? 20 : 10, slow: async () => 0 },
        variant: 'real',
      }),
      fallback: () => ({ instance: { id: -1, slow: async () => -1 }, variant: 'real' }),
    })
    const seen = await withPinnedReloadables(async () => {
      settings.apply(row(KEY, 'http://gl.example'))
      await Promise.resolve()
      return [untouched.svc.id, listedOff.id]
    })
    expect(seen).toEqual([1, 10])
    expect([untouched.svc.id, listedOff.id]).toEqual([2, 20])
  })

  // A build at a unit's start runs outside it, so a build that reads another reloadable caches what
  // is live, not that unit's pin: inside, the derived one holds what it was built on at the start;
  // after the unit, its next read rebuilds on the live configuration.
  it('withPinnedReloadables: a build reading another reloadable never caches its pin', async () => {
    const settings = new IntegrationSettings([], {})
    const base = setup(undefined, settings)
    const derived = setup(
      () => ({ instance: { id: 100 + base.svc.id, slow: async () => 0 }, variant: 'real' }),
      settings,
    )
    await withPinnedReloadables(async () => {
      settings.apply(row(KEY, 'http://gl.example'))
      expect(base.svc.id).toBe(1)
      expect(derived.svc.id).toBe(101)
    })
    expect(derived.svc.id).toBe(102)
  })

  it('pinnedIfLive: the real instance held now, or null for null, mock and unavailable', () => {
    const { svc, settings } = setup((env) =>
      env[KEY]
        ? { instance: { id: 1, slow: async () => 1 }, variant: 'real' }
        : { instance: { id: 0, slow: async () => 0 }, variant: 'mock' },
    )
    expect(pinnedIfLive(null)).toBeNull()
    expect(pinnedIfLive(svc)).toBeNull()
    settings.apply(row(KEY, 'http://gl.example'))
    const live = pinnedIfLive(svc)
    expect(live).not.toBe(svc)
    expect(live?.id).toBe(1)
    const plain = { id: 9 }
    expect(pinnedIfLive(plain)).toBe(plain)
  })

  it('unavailableInstance: every method throws the named error, and it is not a thenable', async () => {
    const port = unavailableInstance<{ fetch(): Promise<number> }>(
      'GitLab port',
      'GITLAB_TOKEN unset',
    )
    expect(() => port.fetch()).toThrow(FeatureUnavailableError)
    expect(() => port.fetch()).toThrow('GitLab port is unavailable: GITLAB_TOKEN unset')
    expect(await Promise.resolve(port)).toBe(port)
    // Nest calls every lifecycle hook a provider has, at boot and at shutdown.
    const hooks = port as unknown as Record<string, unknown>
    expect(hooks.onModuleDestroy).toBeUndefined()
    expect(hooks.onApplicationBootstrap).toBeUndefined()
    expect(JSON.stringify({ port })).toBe('{"port":{}}')
  })

  it('spreads and JSON-encodes as the instance it holds', () => {
    const { svc } = setup(() => ({
      instance: { id: 5, slow: async () => 5 },
      variant: 'real',
    }))
    expect({ ...svc }.id).toBe(5)
    expect(JSON.parse(JSON.stringify(svc))).toEqual({ id: 5 })
    expect(Object.keys(svc)).toEqual(['id', 'slow'])
  })

  it('does not look like a thenable and binds functions to the instance', async () => {
    const { svc } = setup()
    expect((svc as unknown as { then?: unknown }).then).toBeUndefined()
    expect(await Promise.resolve(svc)).toBe(svc)
    const slow = svc.slow
    expect(await slow(Promise.resolve())).toBe(1)
  })

  it('isLive: null is off, a reloadable follows its variant, a plain object is live', () => {
    const { svc, settings } = setup((env) =>
      env[KEY]
        ? { instance: { id: 1, slow: async () => 1 }, variant: 'real' }
        : { instance: { id: 0, slow: async () => 0 }, variant: 'mock' },
    )
    expect(isLive(null)).toBe(false)
    expect(isLive({})).toBe(true)
    expect(isLive(svc)).toBe(false)
    settings.apply(row(KEY, 'http://gl.example'))
    expect(isLive(svc)).toBe(true)
  })

  it('instanceof answers for the instance currently held', () => {
    class Real {
      id = 1
      slow = async () => 1
    }
    const { svc, settings } = setup((env) =>
      env[KEY]
        ? { instance: new Real(), variant: 'real' }
        : { instance: { id: 0, slow: async () => 0 }, variant: 'mock' },
    )
    expect(svc).not.toBeInstanceOf(Real)
    settings.apply(row(KEY, 'http://gl.example'))
    expect(svc).toBeInstanceOf(Real)
  })
})
