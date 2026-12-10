import { GatewayRefusal, type ModelGateway, type RefusalCode } from '../../ai-provider'
import type { SearchResult } from '../kb-shape'
import { AgenticAnswerGenerator } from './agentic-answer-generator'
import { AnthropicAnswerGenerator } from './anthropic-answer-generator'
import type { AnswerEvent, RetrievedContext } from './answer.types'
import { selectAgenticStreamer } from './provider-selection'
import { toRetrievedContext, type RetrieveThenGenerate } from './retrieve-then-generate'
import { TieredAnswerGenerator } from './tiered-answer-generator'

// The KB call-time fallback (design P§3.11, P3 closing pass): before escalating, the tier asks the
// gateway whether the escalation purpose is served. Only `purpose-unassigned` and the tool-less
// `wire-mismatch` fall back; every other refusal is visible (F7/F8: no silent switch of upstream).

const collect = async (gen: AsyncIterable<AnswerEvent>): Promise<AnswerEvent[]> => {
  const out: AnswerEvent[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

// One document, no hits worth the name: low confidence, so the tier wants to escalate.
const result: SearchResult = {
  query: 'q',
  asOf: '2026-10-28T00:00:00Z',
  indexVersion: 1,
  hits: [],
  reranked: false,
}

function fakeFast() {
  return {
    retrieve: jest.fn(async () => result),
    rehydrate: jest.fn(async (r: Pick<SearchResult, 'hits' | 'degraded'>) => toRetrievedContext(r)),
    generateFrom: jest.fn((_q: string, _r: RetrievedContext) =>
      (async function* (): AsyncIterable<AnswerEvent> {
        yield { type: 'token', text: 'kb-answer text' }
        yield { type: 'done' }
      })(),
    ),
    generate: jest.fn(),
  } as unknown as RetrieveThenGenerate & { generateFrom: jest.Mock }
}

function fakeAgentic(text: string) {
  return {
    generate: jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'token', text }
      yield { type: 'done' }
    }),
  } as unknown as AgenticAnswerGenerator
}

const gateOf = (states: Record<string, RefusalCode | null>) => {
  const asked: string[] = []
  const gate = {
    check: jest.fn(async (ctx: { purpose: string }) => {
      asked.push(ctx.purpose)
      const code = states[ctx.purpose]
      return code ? new GatewayRefusal(code, `${ctx.purpose}: ${code}`) : null
    }),
  } as unknown as Pick<ModelGateway, 'check'>
  return { gate, asked }
}

const ask = [
  ['a low-confidence question', {}],
  ['deepSearch', { deepSearch: true }],
  ['deepSearch with codeSearch', { deepSearch: true, codeSearch: true }],
] as const

describe.each(['purpose-unassigned', 'wire-mismatch'] as const)(
  'kb-agentic refused %s: the configuration says "not served"',
  (code) => {
    it.each(ask)(
      '%s answers from kb-answer: no escalation event, no request at the agentic channel',
      async (_n, opts) => {
        const fast = fakeFast()
        const agentic = fakeAgentic('agentic')
        const withCode = fakeAgentic('code')
        const { gate } = gateOf({ 'kb-agentic': code, 'kb-code-search': code })
        const tiered = new TieredAnswerGenerator(fast, agentic, withCode, 0.015, gate)
        const events = await collect(tiered.generate('q', 'wang', opts))
        expect(events).toEqual([{ type: 'token', text: 'kb-answer text' }, { type: 'done' }])
        expect(agentic.generate).not.toHaveBeenCalled()
        expect(withCode.generate).not.toHaveBeenCalled()
      },
    )
  },
)

describe('kb-code-search refused as not served', () => {
  it('falls to the plain agentic generator, which is checked in its turn', async () => {
    const agentic = fakeAgentic('agentic')
    const withCode = fakeAgentic('code')
    const { gate, asked } = gateOf({ 'kb-code-search': 'purpose-unassigned', 'kb-agentic': null })
    const tiered = new TieredAnswerGenerator(fakeFast(), agentic, withCode, 0.015, gate)
    const events = await collect(tiered.generate('q', 'wang', { codeSearch: true }))
    expect(events).toEqual([{ type: 'token', text: 'agentic' }, { type: 'done' }])
    expect(events).not.toContainEqual({ type: 'code_search_started' })
    expect(withCode.generate).not.toHaveBeenCalled()
    expect(asked).toEqual(['kb-code-search', 'kb-agentic'])
  })

  it('a served code channel escalates through it and asks about no other purpose', async () => {
    const withCode = fakeAgentic('code')
    const { gate, asked } = gateOf({})
    const tiered = new TieredAnswerGenerator(fakeFast(), fakeAgentic('a'), withCode, 0.015, gate)
    const events = await collect(tiered.generate('q', 'wang', { codeSearch: true }))
    expect(events[0]).toEqual({ type: 'code_search_started' })
    expect(asked).toEqual(['kb-code-search'])
  })

  it('a confident question asks nothing: the check belongs to an escalation', async () => {
    const { gate, asked } = gateOf({})
    const hit = {
      title: 'T',
      source: 'confluence' as const,
      score: 0.9,
      citation: 'c',
      snippet: 'S',
      via: { source: 'confluence' as const, documentId: 'a', anchor: 'b', url: 'u' },
    }
    const fast = fakeFast()
    ;(fast.retrieve as jest.Mock).mockResolvedValue({
      ...result,
      hits: [hit, { ...hit, via: { ...hit.via, documentId: 'b' } }],
    })
    const tiered = new TieredAnswerGenerator(fast, fakeAgentic('a'), null, 0.015, gate)
    await collect(tiered.generate('q', 'wang', {}))
    expect(asked).toEqual([])
  })
})

// F7 / F8: kb-agentic has its own route (A) and kb-answer another (B). Whatever is wrong with A that
// is not a "not served" configuration is a visible refusal and never a quiet answer from B.
describe.each([
  'provider-disabled',
  'model-disabled',
  'credential-missing',
  'budget-account',
  'budget-day',
  'budget-attempt',
  'paid-call-denied',
  'rate-limited',
  'upstream-credential-rejected',
] as const)('kb-agentic refused %s is not a fallback', (code) => {
  it('escalates, surfaces the typed refusal, and never reaches kb-answer', async () => {
    const answerCalls: string[] = []
    const gateway = {
      check: async () => new GatewayRefusal(code, code),
      wireOf: async () => {
        throw new GatewayRefusal(code, code)
      },
      streamer: () =>
        async function* () {
          answerCalls.push('B')
          yield 'B answer'
        },
    } as unknown as ModelGateway
    const fast = fakeFast()
    // The real fast path's model leg is on kb-answer (B): a refusal there must surface too.
    const tier2 = new AnthropicAnswerGenerator(gateway.streamer({ purpose: 'kb-answer' }), {
      generate: jest.fn(),
    } as never)
    expect(tier2).toBeDefined()
    const agentic = new AgenticAnswerGenerator(
      {} as never,
      selectAgenticStreamer(gateway, 'kb-agentic'),
      fast as never,
    )
    const tiered = new TieredAnswerGenerator(fast, agentic, null, 0.015, gateway)
    await expect(collect(tiered.generate('q', 'wang', {}))).rejects.toMatchObject({ code })
    expect(answerCalls).toEqual([])
    expect(fast.generateFrom).not.toHaveBeenCalled()
  })
})

describe('the answer generator on a refused kb-answer route', () => {
  it('surfaces the refusal instead of the template answer', async () => {
    const template = { generate: jest.fn() }
    const refused = async function* (): AsyncIterable<string> {
      throw new GatewayRefusal('provider-disabled', 'kb-answer: provider-disabled')
      yield ''
    }
    const generator = new AnthropicAnswerGenerator(refused, template as never)
    const retrieved: RetrievedContext = {
      chunks: [{ documentId: 'd', anchor: 'a', title: 't', snippet: 's' }],
    } as never
    await expect(collect(generator.generate('q', retrieved))).rejects.toMatchObject({
      code: 'provider-disabled',
    })
    expect(template.generate).not.toHaveBeenCalled()
  })
})
