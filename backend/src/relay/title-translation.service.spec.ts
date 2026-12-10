import type { TextGenerationService } from '../core/textgen/textgen.service'
import { RelayTitleTranslationStore } from './relay-title-translation.store'
import { TitleTranslationService } from './title-translation.service'

function memStore() {
  const m = new Map<string, { de: string; en: string; zh: string }>()
  return {
    get: async (h: string) => m.get(h) ?? null,
    put: async (h: string, t: { de: string; en: string; zh: string }) => void m.set(h, t),
    getMany: async (hs: string[]) =>
      new Map(hs.flatMap((h) => (m.has(h) ? [[h, m.get(h)!] as const] : []))),
  } as unknown as RelayTitleTranslationStore
}

describe('TitleTranslationService', () => {
  it('falls back to the original for all langs when the model is unavailable', async () => {
    const textgen = {
      available: () => false,
      generate: jest.fn(),
    } as unknown as TextGenerationService
    const svc = new TitleTranslationService(memStore(), textgen)
    expect(await svc.translate('Login bug')).toEqual({
      de: 'Login bug',
      en: 'Login bug',
      zh: 'Login bug',
    })
    expect((textgen as unknown as { generate: jest.Mock }).generate).not.toHaveBeenCalled()
  })

  it('says once that no model route is configured, not once per title', async () => {
    const textgen = {
      available: () => false,
      generate: jest.fn(),
    } as unknown as TextGenerationService
    const svc = new TitleTranslationService(memStore(), textgen)
    const warn = jest.spyOn(
      (svc as unknown as { logger: { warn: (message: string) => void } }).logger,
      'warn',
    )
    warn.mockImplementation(() => undefined)
    await svc.translate('A')
    await svc.translate('B')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('textgen:relay')
  })

  it('calls the model on a miss, parses JSON, then serves from cache', async () => {
    const generate = jest
      .fn()
      .mockResolvedValue('{"de":"Anmeldefehler","en":"Login bug","zh":"Ошибка входа"}')
    const textgen = { available: () => true, generate } as unknown as TextGenerationService
    const svc = new TitleTranslationService(memStore(), textgen)
    expect(await svc.translate('Login bug')).toEqual({
      de: 'Anmeldefehler',
      en: 'Login bug',
      zh: 'Ошибка входа',
    })
    await svc.translate('Login bug') // cached
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('falls back to the original when the model output is not valid JSON', async () => {
    const generate = jest.fn().mockResolvedValue('sorry I cannot')
    const textgen = { available: () => true, generate } as unknown as TextGenerationService
    const svc = new TitleTranslationService(memStore(), textgen)
    expect(await svc.translate('X')).toEqual({ de: 'X', en: 'X', zh: 'X' })
  })

  // The ticket list must never wait on the model. Every uncached title used to cost the list one
  // model call (four at a time), so a page of fresh tickets took about a minute to appear.
  describe('cached (the list path)', () => {
    function deferred() {
      let resolve!: (v: string) => void
      const promise = new Promise<string>((r) => (resolve = r))
      return { promise, resolve }
    }
    const flush = () => new Promise((r) => setImmediate(r))

    it('answers hits from the cache and misses with nothing, without waiting on the model', async () => {
      const pending = deferred()
      const generate = jest.fn().mockReturnValue(pending.promise)
      const textgen = { available: () => true, generate } as unknown as TextGenerationService
      const store = memStore()
      const svc = new TitleTranslationService(store, textgen)
      generate.mockResolvedValueOnce('{"de":"Anmeldefehler","en":"Login bug","zh":"Z"}')
      await svc.translate('Login bug')
      generate.mockReturnValue(pending.promise)

      const hits = await svc.cached(['Login bug', 'Crash on save'])

      expect(hits.get('Login bug')).toEqual({ de: 'Anmeldefehler', en: 'Login bug', zh: 'Z' })
      expect(hits.has('Crash on save')).toBe(false)
      pending.resolve('{"de":"Absturz","en":"Crash on save","zh":"Z2"}')
    })

    it('translates the misses in the background, so the next read has them', async () => {
      const generate = jest.fn().mockResolvedValue('{"de":"Absturz","en":"Crash","zh":"Z"}')
      const textgen = { available: () => true, generate } as unknown as TextGenerationService
      const svc = new TitleTranslationService(memStore(), textgen)

      expect((await svc.cached(['Crash'])).has('Crash')).toBe(false)
      await flush()

      expect((await svc.cached(['Crash'])).get('Crash')).toEqual({
        de: 'Absturz',
        en: 'Crash',
        zh: 'Z',
      })
      expect(generate).toHaveBeenCalledTimes(1)
    })

    it('bounds the background model calls and asks once per subject', async () => {
      const pending = deferred()
      const generate = jest.fn().mockReturnValue(pending.promise)
      const textgen = { available: () => true, generate } as unknown as TextGenerationService
      const svc = new TitleTranslationService(memStore(), textgen)
      const subjects = Array.from({ length: 10 }, (_, i) => `T${i}`)

      await svc.cached(subjects)
      await svc.cached(subjects)
      await flush()

      expect(generate.mock.calls.length).toBeLessThanOrEqual(2)
      pending.resolve('not json')
      await flush()
      await flush()
      // Every subject is asked for exactly once, even though two list reads asked for all of them.
      expect(generate).toHaveBeenCalledTimes(10)
    })

    it('starts no background work when no model is available', async () => {
      const generate = jest.fn()
      const textgen = { available: () => false, generate } as unknown as TextGenerationService
      const svc = new TitleTranslationService(memStore(), textgen)
      await svc.cached(['X'])
      await flush()
      expect(generate).not.toHaveBeenCalled()
    })

    it('survives a model that throws in the background', async () => {
      const generate = jest.fn().mockRejectedValue(new Error('boom'))
      const textgen = { available: () => true, generate } as unknown as TextGenerationService
      const svc = new TitleTranslationService(memStore(), textgen)
      await svc.cached(['X'])
      await flush()
      expect((await svc.cached(['X'])).has('X')).toBe(false)
    })

    // A subject the model failed on is never cached, so without a pause every list load queued it
    // again and paid another background model call for the same failure.
    describe('cooldown after a failed background translation', () => {
      const MIN = 60_000
      let now = 1_000_000
      beforeEach(() => {
        now = 1_000_000
        jest.spyOn(Date, 'now').mockImplementation(() => now)
      })
      afterEach(() => jest.restoreAllMocks())

      async function failedOnce(generate: jest.Mock) {
        const textgen = { available: () => true, generate } as unknown as TextGenerationService
        const svc = new TitleTranslationService(memStore(), textgen)
        await svc.cached(['X'])
        await flush()
        expect(generate).toHaveBeenCalledTimes(1)
        return svc
      }

      it('does not queue an unparsable subject again within the cooldown', async () => {
        const generate = jest.fn().mockResolvedValue('not json')
        const svc = await failedOnce(generate)
        now += 29 * MIN
        await svc.cached(['X'])
        await flush()
        expect(generate).toHaveBeenCalledTimes(1)
      })

      it('does not queue a subject the model threw on again within the cooldown', async () => {
        const generate = jest.fn().mockRejectedValue(new Error('boom'))
        const svc = await failedOnce(generate)
        await svc.cached(['X'])
        await flush()
        expect(generate).toHaveBeenCalledTimes(1)
      })

      it('queues it again once the cooldown has passed', async () => {
        const generate = jest.fn().mockResolvedValue('not json')
        const svc = await failedOnce(generate)
        now += 31 * MIN
        await svc.cached(['X'])
        await flush()
        expect(generate).toHaveBeenCalledTimes(2)
      })

      it('forgets the failure once a translation succeeds', async () => {
        const generate = jest.fn().mockResolvedValue('not json')
        const svc = await failedOnce(generate)
        now += 31 * MIN
        generate.mockResolvedValue('{"de":"D","en":"X","zh":"Z"}')
        await svc.cached(['X'])
        await flush()
        expect(generate).toHaveBeenCalledTimes(2)
        expect((await svc.cached(['X'])).get('X')).toEqual({ de: 'D', en: 'X', zh: 'Z' })
        // Not observable through the cache, which now answers for X: the remembered failure itself
        // is dropped, so the map does not grow with subjects that have long since translated.
        expect((svc as unknown as { failedAt: Map<string, number> }).failedAt.size).toBe(0)
      })

      it('does not hold back other subjects', async () => {
        const generate = jest.fn().mockResolvedValue('not json')
        const svc = await failedOnce(generate)
        await svc.cached(['Y'])
        await flush()
        expect(generate).toHaveBeenCalledTimes(2)
      })
    })
  })
})
