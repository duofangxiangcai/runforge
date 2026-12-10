import { BadRequestException, Logger } from '@nestjs/common'
import { DiagramAssistService, MAX_MODEL_ANSWER_CHARS } from './diagram-assist.service'
import type { TextStreamFn } from '../core/kb/answer/anthropic-answer-generator'

const kbStub = {
  recordNoHits: () => undefined,
  searchKb: () => ({
    query: 'q',
    asOf: '',
    indexVersion: 1,
    hits: [
      {
        title: 'Doc',
        source: 'gitlab',
        score: 1,
        citation: 'c#a',
        snippet: 'a snippet',
        via: { documentId: 'd', anchor: 'a' },
      },
    ],
  }),
} as any

// The same corpus behind an unreachable embedder: the search still answers, but says so.
const degradedKbStub = {
  recordNoHits: () => undefined,
  searchKb: () => ({
    query: 'q',
    asOf: '',
    indexVersion: 1,
    hits: [],
    degraded: { reason: 'embedder-unavailable' },
  }),
} as any

function streamOf(text: string): TextStreamFn {
  return async function* () {
    yield text
  }
}

function throwingStream(): TextStreamFn {
  // eslint-disable-next-line require-yield
  return async function* () {
    throw new Error('rate limited')
  }
}

describe('DiagramAssistService.annotate', () => {
  it('uses the model output when it is valid JSON', async () => {
    const stream = streamOf(
      '{"title":"T","description":"D","nodeNotes":["n1"],"assumptions":["a1"]}',
    )
    const svc = new DiagramAssistService(kbStub, () => stream)
    const out = await svc.annotate('idea', 'flowchart', 'flowchart TD; A-->B', 'wang')
    expect(out.provenance).toBe('ai-grounded')
    expect(out.annotation.title).toBe('T')
    expect(out.annotation.nodeNotes).toEqual(['n1'])
  })

  it('falls back to deterministic when the streamer is null', async () => {
    const svc = new DiagramAssistService(kbStub, () => null)
    const out = await svc.annotate('user submits form', 'flowchart', 'code', 'wang')
    expect(out.provenance).toBe('deterministic')
    expect(typeof out.annotation.title).toBe('string')
  })

  it('falls back to deterministic on malformed JSON', async () => {
    const svc = new DiagramAssistService(kbStub, () => streamOf('not json at all'))
    const out = await svc.annotate('user submits form', 'flowchart', 'code', 'wang')
    expect(out.provenance).toBe('deterministic')
  })

  it('falls back to deterministic on valid JSON of the wrong shape', async () => {
    const svc = new DiagramAssistService(kbStub, () => streamOf('{"foo":1}'))
    const out = await svc.annotate('user submits form', 'flowchart', 'code', 'wang')
    expect(out.provenance).toBe('deterministic')
  })

  it('falls back to deterministic when the streamer throws', async () => {
    const out = await new DiagramAssistService(kbStub, () => throwingStream()).annotate(
      'user submits form',
      'flowchart',
      'code',
      'wang',
    )
    expect(out.provenance).toBe('deterministic')
  })

  // ── carrying `degraded` past the retrieval (design 2026-08-04 §6.1, human ruling 2026-08-04).
  // `provenance: 'ai-grounded'` says the model wrote this from KB excerpts; it does not say the
  // excerpts were all the KB had. With the embedder down there are no excerpts at all and the model
  // "grounds" an annotation in nothing — this service used to keep `.hits` and drop that fact.
  it('reports the retrieval caveat alongside an ai-grounded annotation', async () => {
    const stream = streamOf('{"title":"T","description":"D","nodeNotes":[],"assumptions":[]}')
    const out = await new DiagramAssistService(degradedKbStub, () => stream).annotate(
      'idea',
      'flowchart',
      'code',
      'wang',
    )
    expect(out.provenance).toBe('ai-grounded')
    expect(out.degraded).toEqual({ reason: 'embedder-unavailable' })
  })

  it('a trustworthy retrieval carries no caveat', async () => {
    const stream = streamOf('{"title":"T","description":"D","nodeNotes":[],"assumptions":[]}')
    const out = await new DiagramAssistService(kbStub, () => stream).annotate(
      'idea',
      'flowchart',
      'code',
      'wang',
    )
    expect(out.degraded).toBeUndefined()
  })

  // Deterministic output never consulted the KB, so it must make no claim about it either way.
  it('the deterministic fallback carries no caveat even when the retrieval was degraded', async () => {
    const out = await new DiagramAssistService(degradedKbStub, () => streamOf('not json')).annotate(
      'user submits form',
      'flowchart',
      'code',
      'wang',
    )
    expect(out.provenance).toBe('deterministic')
    expect(out.degraded).toBeUndefined()
  })
})

// The retrieval query is assembled from the arguments, and when that assembly came out blank the
// code used to run all the way into `multiQuerySearch` and dereference an empty variant array —
// a 500. It is the caller's fault (they wrote neither an idea nor a diagram), so it is a 400; and
// "short" is not "blank" — a one-character idea has to be answered as usual. The refusal sits at
// the method entry, **before the streamer is checked for null**: the outcome of one and the same
// request must not depend on whether this machine has a model configured.
describe('DiagramAssistService — a blank retrieval query is refused, a short one is not', () => {
  const model = streamOf('{"title":"T","description":"D","nodeNotes":[],"assumptions":[]}')

  it.each([
    ['with a model configured', model],
    ['with no model at all', null],
  ])('annotate refuses a blank idea AND a blank diagram, %s', async (_, stream) => {
    const svc = new DiagramAssistService(kbStub, () => stream)
    await expect(svc.annotate('   ', 'flowchart', '  ', 'wang')).rejects.toThrow(
      BadRequestException,
    )
  })

  it('annotate still runs on a blank idea when the diagram itself carries the content', async () => {
    const out = await new DiagramAssistService(kbStub, () => model).annotate(
      '',
      'flowchart',
      'flowchart TD; A-->B',
      'wang',
    )
    expect(out.provenance).toBe('ai-grounded')
  })

  it('annotate answers a one-character idea — this is the 500 it replaces', async () => {
    const out = await new DiagramAssistService(kbStub, () => model).annotate(
      '税',
      'flowchart',
      '',
      'wang',
    )
    expect(out.provenance).toBe('ai-grounded')
  })

  it('draftRequirements refuses when the annotation and the idea are all blank', async () => {
    const svc = new DiagramAssistService(kbStub, () => model)
    const blank = { title: '  ', description: '', nodeNotes: [], assumptions: [] }
    await expect(svc.draftRequirements('  ', 'code', blank, 'wang')).rejects.toThrow(
      BadRequestException,
    )
  })

  it('draftRequirements still runs when only the annotation title carries text', async () => {
    const stream = streamOf(
      '{"title":"B","story":"s","invest":"i","clauses":[{"kind":"event","text":"When X then Y."}]}',
    )
    const out = await new DiagramAssistService(kbStub, () => stream).draftRequirements(
      '',
      'code',
      { title: 'Billing', description: '', nodeNotes: [], assumptions: [] },
      'wang',
    )
    expect(out.provenance).toBe('ai-grounded')
  })
})

describe('DiagramAssistService.draftRequirements', () => {
  const ann = {
    title: 'Billing',
    description: 'export nightly',
    nodeNotes: ['click export'],
    assumptions: ['only admins'],
  }

  it('uses the model output when it is valid JSON', async () => {
    const stream = streamOf(
      '{"title":"Billing","story":"As a...","invest":"INVEST","clauses":[{"kind":"event","text":"When X then Y."}]}',
    )
    const out = await new DiagramAssistService(kbStub, () => stream).draftRequirements(
      'idea',
      'code',
      ann,
      'wang',
    )
    expect(out.provenance).toBe('ai-grounded')
    expect(out.requirements.clauses[0].kind).toBe('event')
  })

  it('falls back to deterministic on an unknown clause kind', async () => {
    const stream = streamOf(
      '{"title":"B","story":"s","invest":"i","clauses":[{"kind":"bogus","text":"x"}]}',
    )
    const out = await new DiagramAssistService(kbStub, () => stream).draftRequirements(
      'idea',
      'code',
      ann,
      'wang',
    )
    expect(out.provenance).toBe('deterministic')
  })

  it('falls back to deterministic when the streamer is null', async () => {
    const out = await new DiagramAssistService(kbStub, () => null).draftRequirements(
      'idea',
      'code',
      ann,
      'wang',
    )
    expect(out.provenance).toBe('deterministic')
    expect(out.requirements.clauses.length).toBeGreaterThan(0)
  })

  it('falls back to deterministic when the streamer throws', async () => {
    const out = await new DiagramAssistService(kbStub, () => throwingStream()).draftRequirements(
      'idea',
      'code',
      ann,
      'wang',
    )
    expect(out.provenance).toBe('deterministic')
  })

  it('reports the retrieval caveat alongside an ai-grounded draft', async () => {
    const stream = streamOf(
      '{"title":"B","story":"s","invest":"i","clauses":[{"kind":"event","text":"When X then Y."}]}',
    )
    const out = await new DiagramAssistService(degradedKbStub, () => stream).draftRequirements(
      'idea',
      'code',
      ann,
      'wang',
    )
    expect(out.provenance).toBe('ai-grounded')
    expect(out.degraded).toEqual({ reason: 'embedder-unavailable' })
  })

  it('a trustworthy retrieval carries no caveat', async () => {
    const stream = streamOf(
      '{"title":"B","story":"s","invest":"i","clauses":[{"kind":"event","text":"When X then Y."}]}',
    )
    const out = await new DiagramAssistService(kbStub, () => stream).draftRequirements(
      'idea',
      'code',
      ann,
      'wang',
    )
    expect(out.degraded).toBeUndefined()
  })
})

// The model path's failure modes. Each one used to either escape as a 500 (a KB failure, thrown
// before the try) or vanish without a trace (a streamer error, swallowed by a bare catch); the
// endpoint always answers, and a broken model path leaves a log line behind.
describe('DiagramAssistService, the model path degrades and says why', () => {
  const valid = '{"title":"T","description":"D","nodeNotes":["n1"],"assumptions":["a1"]}'
  let warn: jest.SpyInstance

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => warn.mockRestore())

  it('falls back instead of a 500 when the KB itself throws', async () => {
    const brokenKb = {
      recordNoHits: () => undefined,
      searchKb: () => {
        throw new Error('store unreachable')
      },
    } as any
    const out = await new DiagramAssistService(brokenKb, () => streamOf(valid)).annotate(
      'user submits form',
      'flowchart',
      'code',
      'wang',
    )
    expect(out.provenance).toBe('deterministic')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('store unreachable'))
  })

  it('logs a thrown streamer error before falling back', async () => {
    const out = await new DiagramAssistService(kbStub, () => throwingStream()).draftRequirements(
      'idea',
      'code',
      { title: 'Billing', description: '', nodeNotes: [], assumptions: [] },
      'wang',
    )
    expect(out.provenance).toBe('deterministic')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rate limited'))
  })

  it('stops buffering a runaway answer and falls back', async () => {
    let pulled = 0
    const runaway: TextStreamFn = async function* () {
      for (;;) {
        pulled++
        yield 'x'.repeat(1000)
      }
    }
    const out = await new DiagramAssistService(kbStub, () => runaway).annotate(
      'idea',
      'flowchart',
      'code',
      'wang',
    )
    expect(out.provenance).toBe('deterministic')
    expect(pulled).toBeLessThanOrEqual(MAX_MODEL_ANSWER_CHARS / 1000 + 1)
  })

  it.each([
    ['a second object after the payload', `${valid}\nExample: {"title":"x"}`],
    ['prose with braces before the payload', `Here is the {annotation} you asked for: ${valid}`],
    ['braces inside a string value', valid.replace('"D"', '"uses {curly} braces"')],
  ])('keeps a correct answer followed or preceded by %s', async (_, text) => {
    const out = await new DiagramAssistService(kbStub, () => streamOf(text)).annotate(
      'idea',
      'flowchart',
      'code',
      'wang',
    )
    expect(out.provenance).toBe('ai-grounded')
    expect(out.annotation.title).toBe('T')
  })
})
