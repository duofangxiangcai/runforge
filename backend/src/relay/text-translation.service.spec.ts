import { ServiceUnavailableException } from '@nestjs/common'
import { TextTranslationService } from './text-translation.service'

// A stand-in for the Postgres cache, so these tests are about the batching and the model contract
// rather than about SQL.
function fakeStore(seed: Record<string, string> = {}) {
  const rows = new Map<string, string>(Object.entries(seed))
  const writes: Array<{ key: string; translated: string }> = []
  return {
    writes,
    rows,
    store: {
      getMany: async (keys: Array<{ hash: string; lang: string }>) => {
        const found = new Map<string, string>()
        for (const k of keys) {
          const hit = rows.get(`${k.hash}:${k.lang}`)
          if (hit !== undefined) found.set(`${k.hash}:${k.lang}`, hit)
        }
        return found
      },
      put: async (key: { hash: string; lang: string }, translated: string) => {
        rows.set(`${key.hash}:${key.lang}`, translated)
        writes.push({ key: `${key.hash}:${key.lang}`, translated })
      },
    },
  }
}

// Records what it was asked, and answers with whatever the test tells it to.
// The user turn now carries the target language above the array, so a test that wants to know what
// was sent digs the array back out rather than parsing the whole message.
const sentTexts = (userTurn: string): string[] =>
  JSON.parse(userTurn.match(/\[[\s\S]*\]/)![0]) as string[]

function fakeTextgen(answer: string | (() => string), available = true) {
  const calls: string[] = []
  return {
    calls,
    textgen: {
      available: () => available,
      generate: async (_system: string, userText: string) => {
        calls.push(userText)
        return typeof answer === 'function' ? answer() : answer
      },
    },
  }
}

const make = (
  answer: string | (() => string) = '["translated"]',
  seed: Record<string, string> = {},
  available = true,
) => {
  const s = fakeStore(seed)
  const g = fakeTextgen(answer, available)
  return {
    svc: new TextTranslationService(s.store as never, g.textgen as never),
    store: s,
    gen: g,
  }
}

describe('TextTranslationService', () => {
  it('translates the pieces it was given, keyed as they were given', async () => {
    const { svc, gen } = make('["标题","说明"]')
    const out = await svc.translate(
      [
        { key: 'title', text: 'the title' },
        { key: 'description', text: 'the explanation' },
      ],
      'zh',
    )

    expect(out).toEqual({ title: '标题', description: '说明' })
    // One call for the whole ticket. A round trip per field would make a busy ticket cost a dozen.
    expect(gen.calls).toHaveLength(1)
    expect(sentTexts(gen.calls[0])).toEqual(['the title', 'the explanation'])
  })

  // A ticket with no explanation must not cost a model call, and asking a model to translate an empty
  // string invites it to fill the silence.
  it('answers blank pieces itself and never sends them', async () => {
    const { svc, gen } = make('["done"]')
    const out = await svc.translate(
      [
        { key: 'title', text: 'the title' },
        { key: 'description', text: '' },
      ],
      'de',
    )

    expect(out.description).toBe('')
    expect(sentTexts(gen.calls[0])).toEqual(['the title'])
  })

  it('sends nothing at all when every piece is blank', async () => {
    const { svc, gen } = make()
    const out = await svc.translate([{ key: 'description', text: '   ' }], 'de')

    expect(out).toEqual({ description: '   ' })
    expect(gen.calls).toHaveLength(0)
  })

  // Two pieces that say the same thing ask once between them. A comment quoting another, or a title
  // repeating the explanation's first line, is ordinary enough to be worth the dedupe.
  it('asks once for two pieces with identical text', async () => {
    const { svc, gen } = make('["einmal"]')
    const out = await svc.translate(
      [
        { key: 'a', text: 'same words' },
        { key: 'b', text: 'same words' },
      ],
      'de',
    )

    expect(out).toEqual({ a: 'einmal', b: 'einmal' })
    expect(sentTexts(gen.calls[0])).toEqual(['same words'])
  })

  it('writes what it translated to the cache', async () => {
    const { svc, store } = make('["übersetzt"]')
    await svc.translate([{ key: 'title', text: 'a title' }], 'de')

    expect(store.writes).toHaveLength(1)
    expect(store.writes[0].translated).toBe('übersetzt')
    expect(store.writes[0].key.endsWith(':de')).toBe(true)
  })

  // The point of a content-addressed cache: a comment is never edited after it is posted, so it is
  // translated once and read for free forever after.
  it('does not call the model for a piece the cache already holds', async () => {
    const first = make('["gespeichert"]')
    await first.svc.translate([{ key: 'title', text: 'a title' }], 'de')

    const second = new TextTranslationService(
      first.store.store as never,
      fakeTextgen('["should not be asked"]').textgen as never,
    )
    const out = await second.translate([{ key: 'title', text: 'a title' }], 'de')
    expect(out.title).toBe('gespeichert')
  })

  it('refuses a language it has no name for rather than asking the model for one', async () => {
    const { svc, gen } = make()
    await expect(svc.translate([{ key: 'a', text: 'x' }], 'fr')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    )
    expect(gen.calls).toHaveLength(0)
  })

  it('refuses when there is no model and something still needs translating', async () => {
    const { svc } = make('[]', {}, false)
    await expect(svc.translate([{ key: 'a', text: 'x' }], 'de')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    )
  })

  // The answer has to line up index for index with what was sent, or the pieces get shuffled between
  // fields — a comment's words landing under the title is worse than no translation at all. Anything
  // that does not line up is refused rather than partially trusted.
  it('refuses an answer with a different number of pieces', async () => {
    const { svc } = make('["one"]')
    await expect(
      svc.translate(
        [
          { key: 'a', text: 'first' },
          { key: 'b', text: 'second' },
        ],
        'de',
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException)
  })

  it('refuses an answer that is not a JSON array', async () => {
    const { svc } = make('Sure! Here is your translation: hallo')
    await expect(svc.translate([{ key: 'a', text: 'x' }], 'de')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    )
  })

  it('refuses an array holding anything but strings', async () => {
    const { svc } = make('[{"text":"hallo"}]')
    await expect(svc.translate([{ key: 'a', text: 'x' }], 'de')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    )
  })

  // The failure this guard exists for, seen in the cache table: asked for Chinese, the model answered
  // in English, and the entry was kept for good — a cached translation is never asked about again, so
  // one wrong answer becomes permanent. Refusing costs a retry; caching costs the translation.
  it('refuses an answer that is plainly not in the language asked for', async () => {
    const { svc, store } = make('["This bug has been fixed"]')
    await expect(
      svc.translate([{ key: 'a', text: '这个 bug 已经修复了' }], 'zh'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException)
    expect(store.writes).toHaveLength(0)
  })

  // Not style-checking the model: a string with no letters in it is the same in every language, and
  // returning it unchanged is right rather than lazy.
  it('accepts an unchanged answer for text that has no letters to translate', async () => {
    const { svc } = make('["231231"]')
    expect(await svc.translate([{ key: 'a', text: '231231' }], 'zh')).toEqual({ a: '231231' })
  })

  // German and English cannot be told apart this cheaply, so they are not checked — a guard that
  // catches only some wrong answers still beats caching them.
  it('does not apply the script check to languages it cannot tell apart', async () => {
    const { svc } = make('["still english"]')
    expect(await svc.translate([{ key: 'a', text: 'unverändert' }], 'de')).toEqual({
      a: 'still english',
    })
  })

  // Models like to wrap an answer in prose or a fenced block. The array is found inside it rather than
  // the whole reply being refused for having a sentence around it.
  it('finds the array inside a chatty answer', async () => {
    const { svc } = make('```json\n["hallo"]\n```')
    const out = await svc.translate([{ key: 'a', text: 'hello' }], 'de')
    expect(out.a).toBe('hallo')
  })

  // Family 7 (ops/scan/p1-families.md #7). Two sites in this file, both unfiled siblings of the
  // finding filed against DescriptionDigestService's identical LANG_NAMES table:
  //  1. `lang` reads LANG_NAMES, a plain object literal — before the Object.hasOwn guard, a lang
  //     named like an Object.prototype member would have read the inherited member instead of
  //     failing "Cannot translate into".
  //  2. `item.key` (the caller's to choose — `translateDraft` passes request-body field names
  //     straight through) is written with `out.set(...)`, not `out[item.key] = ...`, into a `Map`
  //     precisely so a key named `__proto__` cannot reassign `out`'s own prototype the way a plain
  //     object literal's bracket-assignment would.
  describe.each(Object.getOwnPropertyNames(Object.prototype))(
    'an Object.prototype member name, %s',
    (member) => {
      it('as a lang, is refused rather than treated as supported', async () => {
        const { svc, gen } = make()
        await expect(svc.translate([{ key: 'a', text: 'x' }], member)).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        )
        expect(gen.calls).toHaveLength(0)
      })

      it('as an item key, comes back as its own real entry, not the inherited member', async () => {
        const { svc } = make()
        const out = await svc.translate([{ key: member, text: '   ' }], 'de')
        // Blank text answers itself without a model call, so this exercises the write path alone.
        expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
        expect(Object.hasOwn(out, member)).toBe(true)
        expect(out[member]).toBe('   ')
      })
    },
  )
})
