import { ServiceUnavailableException } from '@nestjs/common'
import { FormSuggestionService } from './form-suggestion.service'
import type { TextGenerationService } from '../core/textgen/textgen.service'

function fakeTextgen(reply: string | Error, available = true): TextGenerationService {
  return {
    available: () => available,
    generate: async () => {
      if (reply instanceof Error) throw reply
      return reply
    },
  } as unknown as TextGenerationService
}

// Captures what the model was actually told, so the language rule can be asserted on the instruction
// rather than on a reply a fake made up.
function capturingTextgen(reply: string): { svc: TextGenerationService; system: () => string } {
  let seen = ''
  return {
    svc: {
      available: () => true,
      generate: async (system: string) => {
        seen = system
        return reply
      },
    } as unknown as TextGenerationService,
    system: () => seen,
  }
}

const GOOD = JSON.stringify({
  title: {
    de: 'Fehler: Export bricht ab',
    en: 'Bug: export crashes',
    zh: 'Дефект: экспорт падает',
  },
  ticketType: 'Bug',
  direction: 'DE→CN',
  description: 'The nightly export crashes when a mandate has no IBAN.',
})

describe('FormSuggestionService', () => {
  it('parses a complete model reply into a suggestion', async () => {
    const svc = new FormSuggestionService(fakeTextgen(GOOD))
    const s = await svc.suggest('export crashes when mandate has no IBAN')
    expect(s.title).toEqual({
      de: 'Fehler: Export bricht ab',
      en: 'Bug: export crashes',
      zh: 'Дефект: экспорт падает',
    })
    expect(s.ticketType).toBe('Bug')
    expect(s.direction).toBe('DE→CN')
    expect(s.description).toContain('nightly export')
  })

  // A ticket is stored in English or German and never in Chinese, and a Chinese brief is the common
  // case here — so the proposed description has to come back storable. Asserted on the instruction
  // because that is where the rule lives; what a real model does with it is its own business.
  it('tells the model to propose the description in a language a ticket can be stored in', async () => {
    const { svc: textgen, system } = capturingTextgen(GOOD)
    await new FormSuggestionService(textgen).suggest('Экспорт падает без IBAN')

    expect(system()).toContain('German if the brief is in German')
    expect(system()).toContain('Never write the description in Chinese')
  })

  it('drops invalid enum values instead of forwarding them', async () => {
    const svc = new FormSuggestionService(
      fakeTextgen(
        JSON.stringify({
          title: { de: 'a', en: 'a', zh: 'a' },
          ticketType: 'Epic',
          direction: 'US→CN',
        }),
      ),
    )
    const s = await svc.suggest('whatever')
    expect(s.ticketType).toBeUndefined()
    expect(s.direction).toBeUndefined()
    expect(s.title).toEqual({ de: 'a', en: 'a', zh: 'a' })
  })

  it('omits fields it cannot confidently determine instead of inventing them', async () => {
    const svc = new FormSuggestionService(fakeTextgen(JSON.stringify({ ticketType: 'Bug' })))
    const s = await svc.suggest('1')
    expect(s.ticketType).toBe('Bug')
    expect(s.title).toBeUndefined()
    expect(s.direction).toBeUndefined()
    expect(s.description).toBeUndefined()
  })

  it('tolerates prose around the JSON object', async () => {
    const svc = new FormSuggestionService(
      fakeTextgen(`Sure! Here you go:\n${GOOD}\nAnything else?`),
    )
    const s = await svc.suggest('brief')
    expect(s.ticketType).toBe('Bug')
  })

  it('takes the answer object even when prose with braces or a second object follows it', async () => {
    const svc = new FormSuggestionService(
      fakeTextgen(`${GOOD}\nNote: {mandate} is a field. Example: {"ticketType":"Spec"}`),
    )
    const s = await svc.suggest('brief')
    expect(s.ticketType).toBe('Bug')
  })

  it('drops a title with a blank language part and trims the others', async () => {
    const reply = JSON.stringify({
      title: { de: '  Fehler  ', en: '   ', zh: 'Дефект' },
      ticketType: 'Bug',
    })
    const s = await new FormSuggestionService(fakeTextgen(reply)).suggest('brief')
    expect(s.title).toBeUndefined()
    const padded = JSON.stringify({ title: { de: ' Fehler ', en: ' Bug ', zh: ' Дефект ' } })
    const t = await new FormSuggestionService(fakeTextgen(padded)).suggest('brief')
    expect(t.title).toEqual({ de: 'Fehler', en: 'Bug', zh: 'Дефект' })
  })

  it('logs the cause when the model call fails', async () => {
    const service = new FormSuggestionService(fakeTextgen(new Error('rate limited')))
    const warn = jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined)
    await expect(service.suggest('brief')).rejects.toThrow(ServiceUnavailableException)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rate limited'))
  })

  it('throws 503 when no model is available (caller falls back to the local heuristic)', async () => {
    const svc = new FormSuggestionService(fakeTextgen('', false))
    await expect(svc.suggest('brief')).rejects.toThrow(ServiceUnavailableException)
  })

  it('throws 503 when the model fails or returns non-JSON', async () => {
    await expect(
      new FormSuggestionService(fakeTextgen(new Error('boom'))).suggest('brief'),
    ).rejects.toThrow(ServiceUnavailableException)
    await expect(
      new FormSuggestionService(fakeTextgen('no json here')).suggest('brief'),
    ).rejects.toThrow(ServiceUnavailableException)
  })

  it('rejects an empty brief without calling the model', async () => {
    const svc = new FormSuggestionService(fakeTextgen(GOOD))
    await expect(svc.suggest('   ')).rejects.toThrow('brief')
  })
})
