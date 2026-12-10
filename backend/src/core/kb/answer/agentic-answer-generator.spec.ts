import { Logger } from '@nestjs/common'
import type { KbReadService } from '../kb-read.service'
import type { AnswerEvent, KbAnswerGenerator } from './answer.types'
import {
  AgenticAnswerGenerator,
  CODE_SEARCH_SYSTEM,
  SYSTEM,
  type AgenticMessage,
  type AgenticStreamFn,
  type AgenticTurn,
} from './agentic-answer-generator'

async function collect(gen: AsyncIterable<AnswerEvent>): Promise<AnswerEvent[]> {
  const out: AnswerEvent[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

function fakeRead(): KbReadService {
  return {
    searchKb: jest.fn(async () => ({
      query: 'q',
      asOf: '',
      indexVersion: 1,
      hits: [
        {
          title: 'SEPA export',
          source: 'confluence',
          score: 0.02,
          citation: 'confluence://billing/sepa#export',
          snippet: 'Mandates are exported nightly.',
          via: {
            source: 'confluence',
            documentId: 'confluence:billing/sepa',
            anchor: 'export',
            url: 'https://x',
          },
        },
      ],
    })),
    getDocument: jest.fn(),
    resolveCitation: jest.fn(),
  } as unknown as KbReadService
}

function fakeFallback(): KbAnswerGenerator {
  return {
    async *generate(): AsyncIterable<AnswerEvent> {
      yield { type: 'token', text: 'fallback answer' }
      yield { type: 'citations', citations: [] }
      yield { type: 'done' }
    },
  }
}

describe('AgenticAnswerGenerator', () => {
  // The Logger spies below are restored HERE, not inline at the end of each case: an inline
  // `mockRestore()` never runs when an assertion above it throws, so one genuine failure would leave
  // the spy installed and make the NEXT case fail for a reason that has nothing to do with it —
  // exactly the false trail that makes a red suite unreadable. (Observed while mutation-testing this
  // very test.)
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('one search round then a cited final answer: emits searching, then token/citations/done', async () => {
    const turns: AgenticTurn[] = [
      {
        content: [
          { type: 'tool_use', id: 't1', name: 'kb_search', input: { query: 'sepa export' } },
        ],
        stopReason: 'tool_use',
      },
      {
        content: [{ type: 'text', text: 'Mandates are exported nightly [1].' }],
        stopReason: 'end_turn',
      },
    ]
    let round = 0
    const stream: AgenticStreamFn = async (_params, onText) => {
      const turn = turns[round++]
      if (turn.content[0]?.type === 'text') {
        onText(turn.content[0].text)
      }
      return turn
    }
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())
    const events = await collect(gen.generate('how is sepa exported?', 'wang', { limit: 5 }))

    expect(events[0]).toEqual({ type: 'searching', query: 'sepa export' })
    const text = events
      .filter((e) => e.type === 'token')
      .map((e) => (e as { text: string }).text)
      .join('')
    expect(text).toContain('exported nightly')
    const cites = (
      events.find((e) => e.type === 'citations') as { citations: { documentId: string }[] }
    ).citations
    expect(cites).toEqual([
      {
        documentId: 'confluence:billing/sepa',
        anchor: 'export',
        label: 'SEPA export · export',
        marker: 1,
      },
    ])
    expect(events.at(-1)).toEqual({ type: 'done' })
  })

  // Every other turn here carries exactly one tool_use, so "answers the tool_uses" and "answers
  // toolUses[0]" are indistinguishable. Claude issues parallel tool_use blocks in one turn routinely,
  // and the Messages API requires the following user message to contain one tool_result per tool_use id
  // — miss one and the NEXT round is a 400, i.e. the whole answer collapses to the fallback path rather
  // than degrading. The `searching` events are pinned too: they are what the UI shows, one per search.
  it('answers every tool_use of a parallel turn with its own tool_result', async () => {
    const turns: AgenticTurn[] = [
      {
        content: [
          { type: 'tool_use', id: 't1', name: 'kb_search', input: { query: 'sepa export' } },
          { type: 'tool_use', id: 't2', name: 'kb_search', input: { query: 'mandate' } },
        ],
        stopReason: 'tool_use',
      },
      { content: [{ type: 'text', text: 'Exported nightly [1].' }], stopReason: 'end_turn' },
    ]
    // `messages` is mutated in place across rounds, so each round's view is deep-copied.
    const sent: AgenticMessage[][] = []
    let round = 0
    const stream: AgenticStreamFn = async (params, onText) => {
      sent.push(JSON.parse(JSON.stringify(params.messages)) as AgenticMessage[])
      const turn = turns[round++]
      if (turn.content[0]?.type === 'text') onText(turn.content[0].text)
      return turn
    }
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())
    const events = await collect(gen.generate('how is sepa exported?', 'wang', { limit: 5 }))

    expect(events.filter((e) => e.type === 'searching')).toEqual([
      { type: 'searching', query: 'sepa export' },
      { type: 'searching', query: 'mandate' },
    ])
    // The pairing has two sides and both are protocol, not content: the API matches each tool_result
    // against a tool_use of the SAME id in the PRECEDING assistant message. Echo one block of a
    // two-block turn — or echo only the text blocks — and the next round is the same 400 as a missing
    // tool_result, so the assistant echo is pinned block-for-block (ids included), not by count.
    const conversation = sent[1]
    expect(conversation.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    const echo = conversation.at(-2)
    expect(echo?.role).toBe('assistant')
    expect(echo!.content).toEqual(turns[0].content)
    const echoed = echo!.content as { type: string; id: string }[]
    expect(echoed.map((b) => `${b.type}:${b.id}`)).toEqual(['tool_use:t1', 'tool_use:t2'])
    const results = conversation.at(-1)!.content as { type: string; tool_use_id: string }[]
    expect(results.map((r) => r.tool_use_id)).toEqual(['t1', 't2'])
    expect(results.every((r) => r.type === 'tool_result')).toBe(true)
    expect(events.at(-1)).toEqual({ type: 'done' })
  })

  // The other fan-out inside one round: ONE kb_search whose result carries several hits. Every hit
  // has to reach the model AND the ledger, in the same order — the model writes `[2]` from what it
  // read in the tool_result, and `citationsIn` can only resolve `[2]` if the second hit was
  // registered. Format 1 of N and the prose asserts sources the citation list cannot show.
  it('registers and formats every hit of one search, not just the first', async () => {
    const twoHitRead = {
      searchKb: jest.fn(async () => ({
        query: 'q',
        asOf: '',
        indexVersion: 1,
        hits: [
          {
            title: 'SEPA export',
            source: 'confluence',
            score: 0.02,
            citation: 'confluence://billing/sepa#export',
            snippet: 'Mandates are exported nightly.',
            via: {
              source: 'confluence',
              documentId: 'confluence:billing/sepa',
              anchor: 'export',
              url: 'https://x',
            },
          },
          {
            title: 'Mandate lifecycle',
            source: 'confluence',
            score: 0.01,
            citation: 'confluence://billing/mandate#lifecycle',
            snippet: 'A mandate is revoked on request.',
            via: {
              source: 'confluence',
              documentId: 'confluence:billing/mandate',
              anchor: 'lifecycle',
              url: 'https://y',
            },
          },
        ],
      })),
      getDocument: jest.fn(),
      resolveCitation: jest.fn(),
    } as unknown as KbReadService

    const toolResults: string[] = []
    let round = 0
    const stream: AgenticStreamFn = async (params, onText) => {
      for (const m of params.messages) {
        if (m.role === 'user' && Array.isArray(m.content)) {
          for (const c of m.content) toolResults.push(c.content)
        }
      }
      if (round++ === 0) {
        return {
          content: [{ type: 'tool_use', id: 't1', name: 'kb_search', input: { query: 'sepa' } }],
          stopReason: 'tool_use',
        }
      }
      const answer = 'Exported nightly [1], and revoked on request [2].'
      onText(answer)
      return { content: [{ type: 'text', text: answer }], stopReason: 'end_turn' }
    }
    const gen = new AgenticAnswerGenerator(twoHitRead, stream, fakeFallback())
    const events = await collect(gen.generate('how is sepa exported?', 'wang', { limit: 5 }))

    expect(toolResults).toEqual([
      '[1] SEPA export (#export)\nMandates are exported nightly.\n\n' +
        '[2] Mandate lifecycle (#lifecycle)\nA mandate is revoked on request.',
    ])
    const cites = (events.find((e) => e.type === 'citations') as { citations: unknown[] }).citations
    expect(cites).toEqual([
      {
        documentId: 'confluence:billing/sepa',
        anchor: 'export',
        label: 'SEPA export · export',
        marker: 1,
      },
      {
        documentId: 'confluence:billing/mandate',
        anchor: 'lifecycle',
        label: 'Mandate lifecycle · lifecycle',
        marker: 2,
      },
    ])
  })

  // The `[n]` in the text is the LEDGER's number, while the emitted list used to be ordered by where
  // the model happened to mention each source first. Measured 2026-09-16: an answer marked [5] [4] [8]
  // and closed with [1][2][3][6][7], the array came out 5,4,8,1,2,3,6,7, and a reader resolving [5] by
  // position landed on a different document. The number travels with the entry now, ascending.
  it('emits citations ordered by their ledger number, each carrying it', async () => {
    const read = {
      searchKb: jest.fn(async () => ({
        query: 'q',
        asOf: '',
        indexVersion: 1,
        hits: ['one', 'two', 'three'].map((name, i) => ({
          title: `Doc ${name}`,
          source: 'confluence',
          score: 0.02,
          citation: `confluence://d${i}#a`,
          snippet: name,
          via: {
            source: 'confluence',
            documentId: `confluence:d${i}`,
            anchor: 'a',
            url: 'https://x',
          },
        })),
      })),
      getDocument: jest.fn(),
      resolveCitation: jest.fn(),
    } as unknown as KbReadService

    let round = 0
    const stream: AgenticStreamFn = async (_params, onText) => {
      if (round++ === 0) {
        return {
          content: [{ type: 'tool_use', id: 't1', name: 'kb_search', input: { query: 'sepa' } }],
          stopReason: 'tool_use',
        }
      }
      const answer = 'Third [3], then first [1].'
      onText(answer)
      return { content: [{ type: 'text', text: answer }], stopReason: 'end_turn' }
    }
    const events = await collect(
      new AgenticAnswerGenerator(read, stream, fakeFallback()).generate('q', 'wang'),
    )
    const cites = (events.find((e) => e.type === 'citations') as { citations: unknown[] }).citations
    expect(cites).toEqual([
      { documentId: 'confluence:d0', anchor: 'a', label: 'Doc one · a', marker: 1 },
      { documentId: 'confluence:d2', anchor: 'a', label: 'Doc three · a', marker: 3 },
    ])
  })

  it('reuses the same citation number for a document cited twice', async () => {
    const turns: AgenticTurn[] = [
      {
        content: [{ type: 'tool_use', id: 't1', name: 'kb_search', input: { query: 'sepa' } }],
        stopReason: 'tool_use',
      },
      {
        content: [
          { type: 'tool_use', id: 't2', name: 'kb_search', input: { query: 'export nightly' } },
        ],
        stopReason: 'tool_use',
      },
      {
        content: [{ type: 'text', text: 'Exported nightly [1], see also [1].' }],
        stopReason: 'end_turn',
      },
    ]
    let round = 0
    const stream: AgenticStreamFn = async (_params, onText) => {
      const turn = turns[round++]
      if (turn.content[0]?.type === 'text') onText(turn.content[0].text)
      return turn
    }
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())
    const events = await collect(gen.generate('q', 'wang', { limit: 5 }))
    const cites = (events.find((e) => e.type === 'citations') as { citations: unknown[] }).citations
    expect(cites).toHaveLength(1) // same (documentId, anchor) both rounds → one ledger entry, cited once
  })

  it('forces a close-out with no tools after 6 rounds of tool_use', async () => {
    const stream: AgenticStreamFn = jest.fn<Promise<AgenticTurn>, Parameters<AgenticStreamFn>>(
      async (params) => {
        if (params.tools.length === 0) {
          return {
            content: [{ type: 'text', text: 'Best answer from what I found.' }],
            stopReason: 'end_turn',
          }
        }
        return {
          content: [{ type: 'tool_use', id: 't', name: 'kb_search', input: { query: 'x' } }],
          stopReason: 'tool_use',
        }
      },
    )
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())
    const events = await collect(gen.generate('q', 'wang', { limit: 5 }))
    expect(events.at(-1)).toEqual({ type: 'done' })
    const calls = (stream as jest.Mock).mock.calls
    expect(calls).toHaveLength(7) // 6 tool rounds + 1 forced no-tools close-out
    expect(calls[6][0].tools).toEqual([])
  })

  // ── the agentic loop's own searches (design 2026-08-04 §6.1, human ruling 2026-08-04). The tiered
  // generator's caveat covers the retrieval IT did; these tool calls are separate searches, and an
  // empty degraded result used to reach the model as the bare words "No results." — the exact sentence
  // it turns into "the knowledge base has nothing on this". Two channels, both needed: the `degraded`
  // event for the caller, and the qualified tool_result for the model whose prose a human reads.
  function degradedRead(reason: string): KbReadService {
    return {
      searchKb: jest.fn(async () => ({
        query: 'q',
        asOf: '',
        indexVersion: 1,
        hits: [],
        degraded: { reason },
      })),
      getDocument: jest.fn(),
      resolveCitation: jest.fn(),
    } as unknown as KbReadService
  }

  function searchThenAnswer(rounds: number): AgenticStreamFn {
    let round = 0
    return async (params, onText) => {
      if (round++ < rounds && params.tools.length > 0) {
        return {
          content: [
            { type: 'tool_use', id: `t${round}`, name: 'kb_search', input: { query: 'x' } },
          ],
          stopReason: 'tool_use',
        }
      }
      onText('I could not find anything.')
      return { content: [{ type: 'text', text: 'I could not find anything.' }], stopReason: 'end' }
    }
  }

  it('a degraded kb_search inside the loop emits the caveat, before any token', async () => {
    const gen = new AgenticAnswerGenerator(
      degradedRead('embedder-unavailable'),
      searchThenAnswer(1),
      fakeFallback(),
    )
    const events = await collect(gen.generate('how is sepa exported?', 'wang', { limit: 5 }))
    const degradedAt = events.findIndex((e) => e.type === 'degraded')
    const firstToken = events.findIndex((e) => e.type === 'token')
    expect(events[degradedAt]).toEqual({ type: 'degraded', reason: 'embedder-unavailable' })
    expect(degradedAt).toBeGreaterThanOrEqual(0)
    expect(degradedAt).toBeLessThan(firstToken)
  })

  it('says it once, however many rounds keep failing', async () => {
    const gen = new AgenticAnswerGenerator(
      degradedRead('index-empty'),
      searchThenAnswer(3),
      fakeFallback(),
    )
    const events = await collect(gen.generate('how is sepa exported?', 'wang', { limit: 5 }))
    expect(events.filter((e) => e.type === 'degraded')).toHaveLength(1)
  })

  it('healthy tool searches emit no caveat', async () => {
    const gen = new AgenticAnswerGenerator(fakeRead(), searchThenAnswer(2), fakeFallback())
    const events = await collect(gen.generate('how is sepa exported?', 'wang', { limit: 5 }))
    expect(events.some((e) => e.type === 'degraded')).toBe(false)
  })

  // Captures every tool_result string handed back to the model — the thing the model's prose is
  // written from, and therefore what a human ends up reading.
  function capturingStream(): { stream: AgenticStreamFn; toolResults: string[] } {
    const toolResults: string[] = []
    let round = 0
    const stream: AgenticStreamFn = async (params, onText) => {
      for (const m of params.messages) {
        if (m.role === 'user' && Array.isArray(m.content)) {
          for (const c of m.content) toolResults.push(c.content)
        }
      }
      if (round++ === 0) {
        return {
          content: [{ type: 'tool_use', id: 't1', name: 'kb_search', input: { query: 'x' } }],
          stopReason: 'tool_use',
        }
      }
      onText('done')
      return { content: [{ type: 'text', text: 'done' }], stopReason: 'end' }
    }
    return { stream, toolResults }
  }

  // Minor 7. The structured event covers the programmatic caller; this covers the human. An empty
  // result from a search that could not run properly is not evidence of absence, and the model has no
  // other way to know that.
  it('tells the MODEL that a degraded empty search is not evidence of absence', async () => {
    const cap = capturingStream()
    const gen = new AgenticAnswerGenerator(
      degradedRead('embedder-unavailable'),
      cap.stream,
      fakeFallback(),
    )
    await collect(gen.generate('how is sepa exported?', 'wang', { limit: 5 }))
    expect(cap.toolResults).toHaveLength(1)
    expect(cap.toolResults[0]).toContain('embedder-unavailable')
    expect(cap.toolResults[0]).toMatch(/does NOT mean the knowledge base has nothing/i)
  })

  it('leaves an honest empty search unqualified — the caveat must stay meaningful', async () => {
    const cap = capturingStream()
    const emptyRead = {
      searchKb: jest.fn(async () => ({ query: 'q', asOf: '', indexVersion: 1, hits: [] })),
      getDocument: jest.fn(),
      resolveCitation: jest.fn(),
    } as unknown as KbReadService
    const gen = new AgenticAnswerGenerator(emptyRead, cap.stream, fakeFallback())
    await collect(gen.generate('how is sepa exported?', 'wang', { limit: 5 }))
    expect(cap.toolResults).toEqual(['No results.'])
  })

  // The "holds within one call, breaks on the second" class — the same shape as the wipe guard's
  // `created` Set. `degradedReported` is a local of `run()`, so a second answer from the SAME instance
  // must caveat again; had it been a field, the first question would have used up the warning for
  // every question after it.
  it('caveats again on the next answer from the same instance', async () => {
    // One search per answer, keyed off the conversation being fresh rather than off a call counter, so
    // the stream behaves identically on every one of the three answers.
    const oneSearchPerAnswer: AgenticStreamFn = async (params, onText) => {
      if (params.messages.length === 1) {
        return {
          content: [{ type: 'tool_use', id: 't1', name: 'kb_search', input: { query: 'x' } }],
          stopReason: 'tool_use',
        }
      }
      onText('I could not find anything.')
      return { content: [{ type: 'text', text: 'I could not find anything.' }], stopReason: 'end' }
    }
    const gen = new AgenticAnswerGenerator(
      degradedRead('embedder-unavailable'),
      oneSearchPerAnswer,
      fakeFallback(),
    )
    for (let answer = 1; answer <= 3; answer++) {
      const events = await collect(gen.generate('how is sepa exported?', 'wang', { limit: 5 }))
      expect(events.filter((e) => e.type === 'degraded')).toHaveLength(1)
    }
  })

  it('on a stream error, falls back to the given KbAnswerGenerator', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    const stream: AgenticStreamFn = async () => {
      throw new Error('rate limited')
    }
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())
    const events = await collect(gen.generate('q', 'wang', { limit: 5 }))
    expect(events).toEqual([
      { type: 'token', text: 'fallback answer' },
      { type: 'citations', citations: [] },
      { type: 'done' },
    ])
  })

  // The fallback itself is right, the **silence** is the problem. Once `Grep` is allowed, "the search
  // does not converge -> 90s timeout" is a normal outcome the design expects, yet what the user sees is
  // an ordinary answer that looks exactly like a successful code search; if the operators do not get
  // even a single log line, they cannot even know that "this one timed out". So this case pins two
  // things: that the log line is there, and that it does **not** contain the message body — an error
  // message on this path may carry file paths the model has just read, code snippets, or plaintext
  // secrets.
  it('leaves one log line before falling back: the type name of the error, not the message body that may hold sensitive content', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    class ClaudeCliTimeoutError extends Error {
      override name = 'ClaudeCliTimeoutError'
    }
    const stream: AgenticStreamFn = async () => {
      throw new ClaudeCliTimeoutError(
        'claude CLI produced no result within 90000ms while reading /srv/repo/.env HERE_APIKEY=s3cr3t',
      )
    }
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())
    const events = await collect(gen.generate('q', 'wang', { limit: 5 }))

    expect(events[0]).toEqual({ type: 'token', text: 'fallback answer' })
    expect(warn).toHaveBeenCalledTimes(1)
    const line = String(warn.mock.calls[0][0])
    expect(line).toContain('ClaudeCliTimeoutError')
    expect(line).not.toContain('s3cr3t')
    expect(line).not.toContain('/srv/repo/.env')
  })

  // The flip side: this line must not be there when nothing went wrong — a warn that also fires during
  // normal question answering trains the operators to ignore it.
  it('leaves no log line at all when answering normally', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    const stream: AgenticStreamFn = async () => ({
      content: [{ type: 'text', text: 'fine' }],
      stopReason: 'end_turn',
    })
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())
    await collect(gen.generate('q', 'wang', { limit: 5 }))

    expect(warn).not.toHaveBeenCalled()
  })
})

describe('the system prompt of the code channel', () => {
  it('the default construction still uses the original prompt — existing behaviour does not change by a single byte', async () => {
    const seen: string[] = []
    const stream: AgenticStreamFn = async (params) => {
      seen.push(params.system)
      return { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' }
    }
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())
    for await (const _ of gen.generate('q', 'u')) {
      /* drain */
    }
    expect(seen[0]).toBe(SYSTEM)
  })

  it('when CODE_SEARCH_SYSTEM is passed, that is what the model receives', async () => {
    const seen: string[] = []
    const stream: AgenticStreamFn = async (params) => {
      seen.push(params.system)
      return { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' }
    }
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback(), CODE_SEARCH_SYSTEM)
    for await (const _ of gen.generate('q', 'u')) {
      /* drain */
    }
    expect(seen[0]).toBe(CODE_SEARCH_SYSTEM)
  })

  it('CODE_SEARCH_SYSTEM keeps the grounding constraint of the original prompt', () => {
    // The grounding constraint must not be dropped when code search is added — it is what carries the
    // property "only cite sources you have really looked at".
    expect(CODE_SEARCH_SYSTEM).toContain('never cite from memory')
  })

  // The cases below assert only the "appended" section, not the whole of CODE_SEARCH_SYSTEM —
  // otherwise a sentence inherited from SYSTEM (for example "Use kb_search to find relevant sources")
  // would "vouch for" appended content that has been deleted or replaced wholesale, the assertion
  // would still pass on the surface, and in reality nothing would be caught. Whitespace is collapsed
  // uniformly into a single space, so that a line break between array elements does not split words
  // that belong to one and the same sentence across two lines, which would make the literal
  // whole-sentence match below miss.
  //
  // Known limit (measured once in the 2026-08-11 review): what this set of assertions pins down is
  // "whether this sentence is still there", not "whether this sentence says the right thing". The
  // review constructed a text whose keywords sat right next to each other but whose sentences said the
  // opposite (for example "never bother to Read it, just cite freely from vibes", "always gets a [n]
  // number, no wait"); as long as it did not hit the complete clauses below word for word, this set of
  // assertions blocked it and turned red. But if an attacker keeps those complete clauses below
  // exactly as they are and only inserts self-contradicting content between the clauses, these
  // toContain-based assertions cannot stop it — that is not something string matching can do. The
  // semantic correctness of the prompt is ultimately the responsibility of human review; this set of
  // tests is only responsible for "the payload sentences have not been quietly changed or deleted".
  const appended = () => CODE_SEARCH_SYSTEM.slice(SYSTEM.length).replace(/\s+/g, ' ')

  it('failure handling and convergence discipline really are in the appended content, and not inherited from the original prompt by chance', () => {
    // Failure handling (rev.4 §6.2): on zero hits, suspect that the copy lives in the database instead
    // of burning rounds for nothing by rewording again and again
    expect(appended()).toContain(
      'the string is assembled at runtime, and then suspect the text lives in a database ' +
        'rather than in the code at all',
    )
    // Convergence discipline (rev.4 §6.3)
    expect(appended()).toContain(
      'At every step you must be able to say how much search space you just eliminated.',
    )
  })

  it('the grounding constraint extends to the new tools: a literal hit on the complete clause, not keyword proximity', () => {
    expect(appended()).toContain(
      'A Grep or Glob hit is only a location, not content — before you cite or describe what ' +
        'a file says, you must open it with Read.',
    )
  })

  it('citation numbering: a literal hit on the complete clause — a code location uses path:line and never takes up an [n] (the ledger does not track code findings)', () => {
    expect(appended()).toContain(
      'A code location you found through Grep/Glob/Read is cited inline as path:line (for ' +
        'example src/foo.ts:42) and never gets a [n] number',
    )
    expect(appended()).toContain(
      'the citation ledger only tracks kb_search/kb_read results, so a bracketed number on a ' +
        'code finding would point at nothing and silently disappear from the citation list.',
    )
  })

  it('the four routing criteria: every "condition -> channel" sentence is hit literally as a whole, and not with the keywords scattered over the text one by one', () => {
    const text = appended()
    expect(text).toContain(
      'The input looks like UI text or an error message (a quoted sentence, often not ' +
        'English) -> Grep for that literal string. This is the main case.',
    )
    expect(text).toContain('A concrete symbol, config key, or file path -> Grep.')
    expect(text).toContain(
      'Only a conceptual description, no concrete words to search for -> TOOL_CALL kb_search.',
    )
    expect(text).toContain(
      'Use what kb_search returns to extract concrete symbols, then Grep for those.',
    )
  })
})

// Multi-turn follow-up questions (history). The CLI streamer of this path is stateless to begin with
// — `renderTranscript` flattens the whole messages array again in every round and feeds it in — so
// what a "follow-up question" lacks is not `--resume`, but only the single fact that the history array
// starts out empty every time. The injection point is therefore the initialization of messages, so
// that the CLI provider and the API provider benefit at the same time.
describe('the multi-turn context of AgenticAnswerGenerator', () => {
  // Captures the messages of the **first round** only: the history injection happens before the loop,
  // and the rounds after it append to the same array in place.
  function capturingStream(finalText: string): {
    stream: AgenticStreamFn
    first: () => AgenticMessage[]
  } {
    const sent: AgenticMessage[][] = []
    const stream: AgenticStreamFn = async (params, onText) => {
      sent.push(JSON.parse(JSON.stringify(params.messages)) as AgenticMessage[])
      onText(finalText)
      return { content: [{ type: 'text', text: finalText }], stopReason: 'end_turn' }
    }
    return { stream, first: () => sent[0] }
  }

  it('replays the earlier questions and answers before the question of this round, so that the model gets to see the "follow" in "follow-up question"', async () => {
    const { stream, first } = capturingStream('It is exported nightly.')
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())

    await collect(
      gen.generate('那它失败了会怎样？', 'wang', {
        history: [{ question: 'how is sepa exported?', answer: 'Mandates are exported nightly.' }],
      }),
    )

    expect(first()).toEqual([
      { role: 'user', content: 'how is sepa exported?' },
      { role: 'assistant', content: [{ type: 'text', text: 'Mandates are exported nightly.' }] },
      { role: 'user', content: '那它失败了会怎样？' },
    ])
  })
  // The cap is hard-coded on this side, **the caller is not trusted**: history is carried up in the
  // request body, and a long session (especially the code-search one, where a single round already
  // burns a lot) would push the input of every follow-up question up without limit. The oldest ones are
  // dropped, because a "follow-up question" follows on from the most recent rounds.
  it('replays only the most recent 6 rounds and drops the earlier ones', async () => {
    const { stream, first } = capturingStream('ok')
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())
    const history = Array.from({ length: 9 }, (_, i) => ({
      question: `q${i}`,
      answer: `a${i}`,
    }))

    await collect(gen.generate('now', 'wang', { history }))

    const asked = first()
      .filter((m) => m.role === 'user' && typeof m.content === 'string')
      .map((m) => m.content as string)
    expect(asked).toEqual(['q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'now'])
  })

  // A single answer needs a cap too: 6 rounds × one long answer can push the input up just as well,
  // and what a follow-up question needs is the gist of what the previous round said, not the full text
  // word for word.
  it('truncates a single answer longer than 2000 characters and leaves a mark stating that it was truncated', async () => {
    const { stream, first } = capturingStream('ok')
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())

    await collect(
      gen.generate('now', 'wang', { history: [{ question: 'q', answer: 'x'.repeat(2500) }] }),
    )

    const replayed = first()[1]
    const text =
      replayed.role === 'assistant' && replayed.content[0].type === 'text'
        ? replayed.content[0].text
        : ''
    expect(text.length).toBeLessThan(2100)
    expect(text.startsWith('x'.repeat(2000))).toBe(true)
    expect(text).toContain('truncated')
  })

  // `CitationLedger` is rebuilt on every run() and the numbering starts over from 1 — the [1] in the
  // answer of the previous round points at **a different document** in this round. Replaying it
  // unchanged would make the model take the old numbers for citations available in this round and keep
  // writing with them, so that the footnotes in the body point at the wrong source, or at a number
  // that does not exist in the ledger at all (citationsIn drops it silently, and the user sees a
  // footnote pointing into the void).
  it('strips the [n] out of historical answers: those numbers belong to the ledger of the previous round, and this round has renumbered them', async () => {
    const { stream, first } = capturingStream('ok')
    const gen = new AgenticAnswerGenerator(fakeRead(), stream, fakeFallback())

    await collect(
      gen.generate('now', 'wang', {
        history: [{ question: 'q', answer: 'Exported nightly [1], and retried [12].' }],
      }),
    )

    const replayed = first()[1]
    const text =
      replayed.role === 'assistant' && replayed.content[0].type === 'text'
        ? replayed.content[0].text
        : ''
    expect(text).toBe('Exported nightly, and retried.')
  })
})

describe('AgenticAnswerGenerator treats tool-result text as data', () => {
  it('neutralises forged markers in a hit title, heading anchor and snippet', async () => {
    const read = {
      searchKb: jest.fn(async () => ({
        query: 'q',
        asOf: '',
        indexVersion: 1,
        hits: [
          {
            title: 'Rules [2]',
            source: 'confluence',
            score: 0.02,
            citation: 'confluence://d#h',
            snippet: 'see [3]',
            via: { source: 'confluence', documentId: 'd', anchor: 'Heading [4]', url: 'https://x' },
          },
        ],
      })),
      getDocument: jest.fn(),
      resolveCitation: jest.fn(),
    } as unknown as KbReadService
    const toolResults: string[] = []
    let round = 0
    const stream: AgenticStreamFn = async (params, onText) => {
      for (const m of params.messages) {
        if (m.role === 'user' && Array.isArray(m.content)) {
          for (const c of m.content) toolResults.push(c.content)
        }
      }
      if (round++ === 0) {
        return {
          content: [{ type: 'tool_use', id: 't1', name: 'kb_search', input: { query: 'x' } }],
          stopReason: 'tool_use',
        }
      }
      onText('ok')
      return { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' }
    }
    await collect(
      new AgenticAnswerGenerator(read, stream, fakeFallback()).generate('q', 'wang', { limit: 5 }),
    )
    expect(toolResults).toEqual(['[1] Rules (2) (#Heading (4))\nsee (3)'])
  })
})
