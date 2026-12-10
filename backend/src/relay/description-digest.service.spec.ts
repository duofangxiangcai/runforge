import { BadRequestException, ServiceUnavailableException } from '@nestjs/common'
import { DescriptionDigestService } from './description-digest.service'
import type { TextGenerationService } from '../core/textgen/textgen.service'

function fakeTextgen(reply: string | Error, available = true) {
  const calls: Array<{ system: string; text: string }> = []
  const svc = {
    available: () => available,
    generate: async (system: string, text: string) => {
      calls.push({ system, text })
      if (reply instanceof Error) throw reply
      return reply
    },
  } as unknown as TextGenerationService
  return { svc, calls }
}

const GOOD = JSON.stringify({
  headline: 'Add SEPA mandate export to the nightly billing run and handle rejections.',
  todos: ['Implement the pain.008 export', 'Hook it into the nightly billing job'],
})

describe('DescriptionDigestService', () => {
  it('parses the model reply into a headline and its todos', async () => {
    const { svc } = fakeTextgen(GOOD)
    const d = await new DescriptionDigestService(svc).digest(
      { description: 'a long description', comments: [] },
      'en',
    )

    expect(d.headline).toBe(
      'Add SEPA mandate export to the nightly billing run and handle rejections.',
    )
    expect(d.todos).toEqual([
      'Implement the pain.008 export',
      'Hook it into the nightly billing job',
    ])
  })

  // The answer's language is the reader's, not the description's — a CN engineer reading a German
  // ticket wants the todos in Chinese. The source text always goes in untranslated, so the digest is
  // one hop from the original rather than a summary of a translation.
  it('asks for the answer in the language the reader is looking at', async () => {
    const { svc, calls } = fakeTextgen(GOOD)
    await new DescriptionDigestService(svc).digest(
      { description: 'eine lange Beschreibung', comments: [] },
      'zh',
    )

    expect(calls).toHaveLength(1)
    expect(calls[0].system).toContain('Chinese')
    expect(calls[0].text).toContain('eine lange Beschreibung')
  })

  // Nothing to digest is not a failure, and it is not worth a model call either.
  it('answers empty for an empty description without calling the model', async () => {
    const { svc, calls } = fakeTextgen(GOOD)
    const d = await new DescriptionDigestService(svc).digest(
      { description: '   ', comments: [] },
      'en',
    )

    expect(d).toEqual({ headline: '', todos: [] })
    expect(calls).toEqual([])
  })

  it('refuses when no model is configured', async () => {
    const { svc } = fakeTextgen(GOOD, false)
    await expect(
      new DescriptionDigestService(svc).digest({ description: 'text', comments: [] }, 'en'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException)
  })

  // Half a digest is worse than none: a reader cannot tell a truncated todo list from a complete one,
  // so an unparseable reply is refused rather than salvaged.
  it('refuses a reply it cannot parse rather than showing part of one', async () => {
    const { svc } = fakeTextgen('I think the ticket is about SEPA exports.')
    await expect(
      new DescriptionDigestService(svc).digest({ description: 'text', comments: [] }, 'en'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException)
  })

  it('refuses a reply whose headline is missing', async () => {
    const { svc } = fakeTextgen(JSON.stringify({ todos: ['do the thing'] }))
    await expect(
      new DescriptionDigestService(svc).digest({ description: 'text', comments: [] }, 'en'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException)
  })

  it('takes the digest object even when prose with braces or a second object follows it', async () => {
    const { svc } = fakeTextgen(
      `${GOOD}\nNote: the {billing} run is nightly. Example: {"headline":"x"}`,
    )
    const d = await new DescriptionDigestService(svc).digest(
      { description: 'a long description', comments: [] },
      'en',
    )
    expect(d.todos).toHaveLength(2)
  })

  it('logs the cause when the model call fails', async () => {
    const { svc } = fakeTextgen(new Error('rate limited'))
    const service = new DescriptionDigestService(svc)
    const warn = jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined)
    await expect(
      service.digest({ description: 'text', comments: [] }, 'en'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rate limited'))
  })

  it('drops todo entries that are not strings instead of rendering them', async () => {
    const { svc } = fakeTextgen(
      JSON.stringify({ headline: 'A headline', todos: ['keep me', 42, null, '  ', 'and me'] }),
    )
    const d = await new DescriptionDigestService(svc).digest(
      { description: 'text', comments: [] },
      'en',
    )

    expect(d.todos).toEqual(['keep me', 'and me'])
  })

  // A ticket's requirements move in its comments — "actually, drop the retry list" is a change to
  // what the ticket asks for, and a digest that only read the description would state the superseded
  // version with a straight face.
  it('sends the comments after the description, oldest first', async () => {
    const { svc, calls } = fakeTextgen(GOOD)

    await new DescriptionDigestService(svc).digest(
      { description: 'Export the mandates', comments: ['Also handle rejects', 'Drop the retries'] },
      'en',
    )

    const sent = calls[0].text
    expect(sent).toContain('Export the mandates')
    expect(sent.indexOf('Also handle rejects')).toBeGreaterThan(sent.indexOf('Export the mandates'))
    expect(sent.indexOf('Drop the retries')).toBeGreaterThan(sent.indexOf('Also handle rejects'))
  })

  // The instruction that makes the ordering mean something. Without it the model has a timeline and no
  // reason to read it as one.
  it('tells the model that later entries win', async () => {
    const { svc, calls } = fakeTextgen(GOOD)

    await new DescriptionDigestService(svc).digest({ description: 'a', comments: ['b'] }, 'en')

    expect(calls[0].system.toLowerCase()).toMatch(/supersed|later/)
  })

  // A ticket can be raised with an empty description and specified entirely in the thread. There is
  // something to digest, so the model gets called.
  it('digests a ticket that has only comments', async () => {
    const { svc, calls } = fakeTextgen(GOOD)

    const d = await new DescriptionDigestService(svc).digest(
      { description: '', comments: ['The whole requirement is in here'] },
      'en',
    )

    expect(calls).toHaveLength(1)
    expect(d.headline).not.toBe('')
  })

  it('answers empty when there is neither a description nor a comment', async () => {
    const { svc, calls } = fakeTextgen(GOOD)

    const d = await new DescriptionDigestService(svc).digest(
      { description: ' ', comments: [] },
      'en',
    )

    expect(d).toEqual({ headline: '', todos: [] })
    expect(calls).toEqual([])
  })

  it('ignores blank comments rather than sending empty turns', async () => {
    const { svc, calls } = fakeTextgen(GOOD)

    await new DescriptionDigestService(svc).digest(
      { description: 'a', comments: ['   ', 'real one', ''] },
      'en',
    )

    expect(calls[0].text).toContain('real one')
    expect(calls[0].text).not.toMatch(/\n\s*\n\s*\n/)
  })

  it('refuses an unsupported language rather than asking the model for it', async () => {
    const { svc, calls } = fakeTextgen(GOOD)
    await expect(
      new DescriptionDigestService(svc).digest({ description: 'text', comments: [] }, 'fr'),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(calls).toEqual([])
  })

  // Family 7 (ops/scan/p1-families.md #7): LANG_NAMES is a plain object literal, so before the
  // Object.hasOwn guard, `LANG_NAMES['toString']` etc. returned the inherited Object.prototype
  // member — a truthy value — so `digest(..., 'toString')` would have passed the "is this
  // language supported" check instead of refusing it. Reflected off the runtime, not hand-listed.
  describe.each(Object.getOwnPropertyNames(Object.prototype))(
    'a lang named %s (an Object.prototype member)',
    (member) => {
      it('is refused rather than treated as a supported language', async () => {
        const { svc, calls } = fakeTextgen(GOOD)
        await expect(
          new DescriptionDigestService(svc).digest({ description: 'text', comments: [] }, member),
        ).rejects.toBeInstanceOf(BadRequestException)
        expect(calls).toEqual([])
      })
    },
  )
})
