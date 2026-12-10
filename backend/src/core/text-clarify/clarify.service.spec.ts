import { ClarifyService } from './clarify.service'
import type { TextGenerationService } from '../textgen/textgen.service'
import type { ClarifyTurn } from './clarify.types'

function fakeTextgen(generate: jest.Mock): TextGenerationService {
  return { available: () => true, generate } as unknown as TextGenerationService
}

const DRAFT: ClarifyTurn[] = [{ role: 'draft', text: 'we will fix it soon' }]

describe('ClarifyService.round', () => {
  it('returns the question when the model asks one, without running the consistency check', async () => {
    const generate = jest.fn(async () => 'QUESTION\nWhat do you mean by soon?')
    const svc = new ClarifyService(fakeTextgen(generate))
    const result = await svc.round({ domainContext: 'a log entry', transcript: DRAFT })
    expect(result).toEqual({ phase: 'question', question: 'What do you mean by soon?' })
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('runs the three-call consistency check when the model signals done', async () => {
    const generate = jest.fn()
    generate.mockResolvedValueOnce('DONE\nWe will finish the migration by Friday.')
    generate.mockResolvedValueOnce('The team intends to finish the migration by Friday.')
    generate.mockResolvedValueOnce('The team will finish the migration by Friday.')
    generate.mockResolvedValueOnce('')
    const svc = new ClarifyService(fakeTextgen(generate))
    const result = await svc.round({ domainContext: 'a log entry', transcript: DRAFT })
    expect(result).toEqual({
      phase: 'done',
      clarifiedText: 'We will finish the migration by Friday.',
      consistencyCheck: {
        reconstructedIntent: 'The team will finish the migration by Friday.',
        differences: [],
      },
    })
    expect(generate).toHaveBeenCalledTimes(4)
  })

  it('the blind-reconstruction call never receives the transcript, only the clarified text', async () => {
    const generate = jest.fn()
    generate.mockResolvedValueOnce('DONE\nClear text.')
    generate.mockResolvedValueOnce('original intent')
    generate.mockResolvedValueOnce('reconstructed intent')
    generate.mockResolvedValueOnce('')
    const svc = new ClarifyService(fakeTextgen(generate))
    await svc.round({ domainContext: 'a log entry', transcript: DRAFT })
    const blindCallUserText = generate.mock.calls[2][1]
    expect(blindCallUserText).toBe('Clear text.')
    expect(blindCallUserText).not.toContain('DRAFT')
    expect(blindCallUserText).not.toContain('we will fix it soon')
  })

  it('lists differences when the blind reconstruction disagrees', async () => {
    const generate = jest.fn()
    generate.mockResolvedValueOnce('DONE\nWe will ship by Friday.')
    generate.mockResolvedValueOnce('The team commits to shipping by Friday, no exceptions.')
    generate.mockResolvedValueOnce('The team hopes to ship by Friday.')
    generate.mockResolvedValueOnce(
      '- Original is a firm commitment; reconstruction reads as tentative.',
    )
    const svc = new ClarifyService(fakeTextgen(generate))
    const result = await svc.round({ domainContext: 'a log entry', transcript: DRAFT })
    if (result.phase !== 'done') throw new Error('expected done')
    if (!result.consistencyCheck) throw new Error('expected a consistency check')
    expect(result.consistencyCheck.differences).toEqual([
      '- Original is a firm commitment; reconstruction reads as tentative.',
    ])
  })

  it('forceFinish: true skips further questions even if the model still asks one', async () => {
    const generate = jest.fn()
    generate.mockResolvedValueOnce('QUESTION\nstill unsure')
    generate.mockResolvedValueOnce('DONE\nForced final text.')
    generate.mockResolvedValueOnce('intent')
    generate.mockResolvedValueOnce('intent')
    generate.mockResolvedValueOnce('')
    const svc = new ClarifyService(fakeTextgen(generate))
    const result = await svc.round({
      domainContext: 'a log entry',
      transcript: DRAFT,
      forceFinish: true,
    })
    expect(result.phase).toBe('done')
    if (result.phase !== 'done') throw new Error('expected done')
    expect(result.clarifiedText).toBe('Forced final text.')
    expect(generate).toHaveBeenCalledTimes(5)
  })

  it('forces finish once the transcript already has 10 questions, even without forceFinish', async () => {
    const manyQuestions: ClarifyTurn[] = [
      { role: 'draft', text: 'we will fix it soon' },
      ...Array.from({ length: 10 }, (_, i) => ({ role: 'question' as const, text: `q${i}` })),
    ]
    const generate = jest.fn()
    generate.mockResolvedValueOnce('DONE\nCapped result.')
    generate.mockResolvedValueOnce('intent')
    generate.mockResolvedValueOnce('intent')
    generate.mockResolvedValueOnce('')
    const svc = new ClarifyService(fakeTextgen(generate))
    const result = await svc.round({ domainContext: 'a log entry', transcript: manyQuestions })
    expect(result.phase).toBe('done')
    if (result.phase !== 'done') throw new Error('expected done')
    expect(result.clarifiedText).toBe('Capped result.')
    expect(generate.mock.calls[0][0]).toContain('DONE, not QUESTION')
  })

  it('fails open on an unparseable protocol response: treats it as done, skips the consistency check', async () => {
    const generate = jest.fn(async () => 'I am not following the protocol at all.')
    const svc = new ClarifyService(fakeTextgen(generate))
    const result = await svc.round({ domainContext: 'a log entry', transcript: DRAFT })
    expect(result).toEqual({
      phase: 'done',
      clarifiedText: 'I am not following the protocol at all.',
      consistencyCheck: null,
    })
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('fails open when forceFinish is set and the model still asks a question on the forced retry too: does not leak the raw QUESTION-tagged text or run the consistency check on it', async () => {
    const generate = jest.fn()
    generate.mockResolvedValueOnce('QUESTION\nstill unsure')
    generate.mockResolvedValueOnce('QUESTION\nstill unsure even when forced')
    const svc = new ClarifyService(fakeTextgen(generate))
    const result = await svc.round({
      domainContext: 'a log entry',
      transcript: DRAFT,
      forceFinish: true,
    })
    expect(result).toEqual({
      phase: 'done',
      clarifiedText: 'still unsure even when forced',
      consistencyCheck: null,
    })
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('does not report a difference when the diff call explains in prose that there is none, instead of following the "output nothing" instruction', async () => {
    const generate = jest.fn()
    generate.mockResolvedValueOnce('DONE\nWe will ship by Friday.')
    generate.mockResolvedValueOnce('The team commits to shipping by Friday.')
    generate.mockResolvedValueOnce('The team will ship by Friday.')
    generate.mockResolvedValueOnce(
      'Both statements agree the team will ship by Friday. No meaningful differences.',
    )
    const svc = new ClarifyService(fakeTextgen(generate))
    const result = await svc.round({ domainContext: 'a log entry', transcript: DRAFT })
    if (result.phase !== 'done') throw new Error('expected done')
    expect(result.consistencyCheck).toEqual({
      reconstructedIntent: 'The team will ship by Friday.',
      differences: [],
    })
  })
})

// The fail-open branch returned `raw.trim()` verbatim, which is right for prose (the test above)
// and wrong for a response that IS the protocol with nothing behind it. `parseClarifyProtocol`
// returns null for a bare marker — it splits on the first newline and there is none — so a model
// answering just `DONE` had the literal string "DONE" shown to the user as their clarified text.
// An internal protocol tag is never a clarified sentence, and an empty remainder is not one either:
// that is a model that produced nothing, and the 503 both callers already convert (relay.service.ts
// answers exactly this for "AI clarify is not available", and the frontend falls back on it) says
// so, where `clarifiedText: ''` would quietly overwrite the user's draft with nothing.
describe('ClarifyService.round never emits a bare protocol tag as the clarified text', () => {
  const round = (reply: string, forceFinish = false) => {
    const generate = jest.fn(async () => reply)
    return {
      generate,
      run: () =>
        new ClarifyService(fakeTextgen(generate)).round({
          domainContext: 'a log entry',
          transcript: DRAFT,
          forceFinish,
        }),
    }
  }

  it.each([['DONE'], ['QUESTION'], ['done'], ['DONE\n'], ['  QUESTION  '], ['DONE:'], ['DONE —']])(
    'refuses %p with a 503 rather than showing the tag',
    async (reply) => {
      await expect(round(reply).run()).rejects.toMatchObject({ status: 503 })
    },
  )

  it('keeps the payload of a one-line tagged response instead of the tag', async () => {
    const h = round('DONE: We will finish the migration by Friday.')
    const result = await h.run()
    expect(result).toEqual({
      phase: 'done',
      clarifiedText: 'We will finish the migration by Friday.',
      consistencyCheck: null,
    })
  })

  it('still passes ordinary prose through untouched', async () => {
    const h = round('I am not following the protocol at all.')
    const result = await h.run()
    expect(result).toEqual({
      phase: 'done',
      clarifiedText: 'I am not following the protocol at all.',
      consistencyCheck: null,
    })
  })

  it('does not strip a leading word that merely starts with the marker letters', async () => {
    const h = round('DONENESS is the wrong word here.')
    const result = await h.run()
    expect(result).toMatchObject({ clarifiedText: 'DONENESS is the wrong word here.' })
  })

  // The forced-finish retry has the same fallback and the same hazard.
  it('refuses a forced retry that comes back as a bare tag', async () => {
    const generate = jest.fn()
    generate.mockResolvedValueOnce('QUESTION\nstill unsure')
    generate.mockResolvedValueOnce('DONE')
    const svc = new ClarifyService(fakeTextgen(generate))
    await expect(
      svc.round({ domainContext: 'a log entry', transcript: DRAFT, forceFinish: true }),
    ).rejects.toMatchObject({ status: 503 })
  })
})
