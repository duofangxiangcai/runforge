import {
  PluginKbCliAnswerService,
  PluginKbCliRefusedError,
  PluginKbCliUnavailableError,
  readPathToCitation,
} from './plugin-kb-cli-answer.service'
import type { PluginKb } from '../plugin-kb-config'
import type { AnswerEvent } from './answer.types'

const PK: PluginKb = {
  id: 'pk',
  label: 'Paradise Knowledge',
  repoPath: '/repo',
  contentRoots: ['projects'],
  excludeDirs: [],
  sourceLang: 'de',
  pluginId: 'pk',
  researchAgent: 'pk:research',
  modes: ['ingested', 'cli'],
}

async function collect(it: AsyncIterable<AnswerEvent>): Promise<AnswerEvent[]> {
  const out: AnswerEvent[] = []
  for await (const ev of it) out.push(ev)
  return out
}

// The evidence of a refusal is not "an exception was thrown" but "nothing was answered at all".
// The old defect was precisely that it **did** answer, only from a different corpus; so every
// refusal case has to see both halves: the type that was thrown, and an empty event sequence.
async function drain(
  it: AsyncIterable<AnswerEvent>,
): Promise<{ events: AnswerEvent[]; error: unknown }> {
  const events: AnswerEvent[] = []
  try {
    for await (const ev of it) events.push(ev)
    return { events, error: null }
  } catch (error) {
    return { events, error }
  }
}

describe('readPathToCitation', () => {
  it('maps a repo-relative .md Read path to the route-A document id', () => {
    expect(readPathToCitation(PK, '/repo/projects/paradise/abrechnung.md')).toEqual({
      documentId: 'pk:projects/paradise/abrechnung',
      anchor: '',
      label: 'abrechnung',
    })
  })
  it('returns null for paths outside the repo or non-markdown', () => {
    expect(readPathToCitation(PK, '/etc/passwd')).toBeNull()
    expect(readPathToCitation(PK, '/repo/projects/a.txt')).toBeNull()
  })
})

describe('PluginKbCliAnswerService', () => {
  // Human ruling 2026-08-04: any request that route B cannot serve is **refused**, never answered
  // by making do with a different corpus. The old behaviour was a silent fallback to the main
  // corpus — the caller named X and got an answer from somewhere else, with real hits and
  // respectable-looking citations, while the AnswerEvent stream said not a word about it and the
  // knowledge base selector in the UI still read X (the most severe failure mode of design §6.1,
  // and heavier than "retrieval degradation": that one only under-reports quality, this one swaps
  // out the provenance). The price is stated openly: a caller that used to get a roughly useful
  // answer now gets nothing at all.
  it('REFUSES an unknown kb id instead of answering from the main corpus', async () => {
    const svc = new PluginKbCliAnswerService([PK], () => 'claude')
    const { events, error } = await drain(svc.generate('q', 'alice', 'unknown-kb'))
    expect(error).toBeInstanceOf(PluginKbCliRefusedError)
    expect(events).toEqual([])
  })

  it('REFUSES a registered kb that has no CLI mode', async () => {
    const ingestedOnly: PluginKb = { ...PK, id: 'reach', modes: ['ingested'] }
    const svc = new PluginKbCliAnswerService([PK, ingestedOnly], () => 'claude')
    const { events, error } = await drain(svc.generate('q', 'alice', 'reach'))
    expect(error).toBeInstanceOf(PluginKbCliRefusedError)
    expect((error as Error).message).toMatch(/plugin KB "reach" has no CLI mode/)
    expect(events).toEqual([])
  })

  // A missing claude binary is the half that is **both more likely to really happen and worse**:
  // one deployment forgets to install it, and every single plugin-KB question keeps being answered
  // from the main corpus, leaving nothing but one WARN line each time. So it refuses just as
  // thoroughly as an unknown kbId — only the error type differs, because that sentence is spoken
  // to the operators.
  it('REFUSES (503-class, not 400-class) when the claude binary is missing', async () => {
    const svc = new PluginKbCliAnswerService([PK], () => null)
    const { events, error } = await drain(svc.generate('q', 'alice', 'pk'))
    expect(error).toBeInstanceOf(PluginKbCliUnavailableError)
    expect(error).not.toBeInstanceOf(PluginKbCliRefusedError)
    expect((error as Error).message).toMatch(/claude binary was not found/)
    expect(events).toEqual([])
  })

  // The two sentences address two different people: the operators see "binary not found" and go
  // fix the deployment, the caller sees "unknown plugin KB" and goes check their own kb id. So the
  // arguments are judged first and the environment second — the other way around, a machine
  // without the binary installed would report a mistyped kb id as a deployment problem too.
  it('blames the caller, not the deploy, when BOTH the kb id is wrong and the binary is missing', async () => {
    const svc = new PluginKbCliAnswerService([PK], () => null)
    const { events, error } = await drain(svc.generate('q', 'alice', 'unknown-kb'))
    expect(error).toBeInstanceOf(PluginKbCliRefusedError)
    expect((error as Error).message).toContain('unknown plugin KB "unknown-kb"')
    expect(events).toEqual([])
  })

  // Reporting only "you got it wrong" without reporting "what a right one looks like" leaves the
  // caller to guess — modelled on docs.route's `task must be one of …`. At the same time: the
  // refusal wording **must never contain the repoPath** (no server-side paths leak out).
  it('names the bad argument and the ids that would have worked, never a server path', () => {
    const svc = new PluginKbCliAnswerService(
      [PK, { ...PK, id: 'reach', modes: ['ingested'] }],
      () => 'claude',
    )
    const err = (() => {
      try {
        svc.requireCliRoute('nope')
        return null
      } catch (e) {
        return e as Error
      }
    })()
    expect(err).toBeInstanceOf(PluginKbCliRefusedError)
    expect(err?.message).toContain('unknown plugin KB "nope"')
    expect(err?.message).toContain('CLI mode is available for: pk')
    // List only those available for CLI: listing an ingested-only id as "you may ask this" pushes
    // the caller towards the next refusal.
    expect(err?.message).not.toContain('reach')
    expect(err?.message).not.toContain('/repo')
  })

  // The fourth condition (round 4): `cliMode` is true but **no kb was given at all**. It used to
  // drop out of the controller's `cliMode && kb` and silently go to the main corpus. The criterion
  // stays here instead of moving to the HTTP boundary so that the sentence above, "there is only
  // this one criterion", keeps being true — one more up-front check at the boundary means one more
  // piece of admission logic that can drift on its own.
  it.each([undefined, '', '   '])(
    'refuses cliMode with no kb id (%p), naming the argument',
    (id) => {
      const svc = new PluginKbCliAnswerService([PK], () => '/usr/bin/claude')
      const err = (() => {
        try {
          svc.requireCliRoute(id)
          return null
        } catch (e) {
          return e as Error
        }
      })()
      // An argument error (400), not a server-side failure (503): it is addressed to the caller,
      // not to the operators.
      expect(err).toBeInstanceOf(PluginKbCliRefusedError)
      expect(err).not.toBeInstanceOf(PluginKbCliUnavailableError)
      expect(err?.message).toContain('cliMode was requested without a "kb"')
      expect(err?.message).toContain('CLI mode is available for: pk')
      expect(err?.message).not.toContain('/repo')
    },
  )

  it('says so plainly when nothing at all is registered for CLI mode', () => {
    const svc = new PluginKbCliAnswerService([], () => 'claude')
    expect(() => svc.requireCliRoute('pk')).toThrow(/no plugin KB is registered for CLI mode/)
  })

  // The healthy path must remain **completely unaffected** — one wrong refusal is just as
  // destructive as one silent substitution.
  it('admits a valid CLI-capable kb id untouched, with the binary it found', () => {
    const svc = new PluginKbCliAnswerService([PK], () => '/usr/bin/claude')
    expect(svc.requireCliRoute('pk')).toEqual({ kb: PK, bin: '/usr/bin/claude' })
  })

  it('streams CLI events and remembers threadId -> sessionId', async () => {
    const factory = () => (input: { onSession?: (id: string) => void }) =>
      (async function* () {
        input.onSession?.('sid-77')
        yield { type: 'token', text: 'CLI' } as AnswerEvent
        yield { type: 'done' } as AnswerEvent
      })()
    const svc = new PluginKbCliAnswerService([PK], () => 'claude', factory as never)
    const events = await collect(svc.generate('q', 'alice', 'pk', 'thread-1'))
    expect(events).toEqual([{ type: 'token', text: 'CLI' }, { type: 'done' }])
    expect(svc.sessionFor('alice', 'pk', 'thread-1')).toBe('sid-77')
  })

  describe('session binding, cap and TTL', () => {
    const PK2: PluginKb = { ...PK, id: 'pk2' }
    const build = (limits?: { maxSessions: number; ttlMs: number; now: () => number }) => {
      const resumed: (string | undefined)[] = []
      let n = 0
      const factory =
        () => (input: { resumeSessionId?: string; onSession?: (id: string) => void }) =>
          (async function* () {
            resumed.push(input.resumeSessionId)
            input.onSession?.(`sid-${++n}`)
            yield { type: 'done' } as AnswerEvent
          })()
      const svc = new PluginKbCliAnswerService([PK, PK2], () => 'claude', factory as never, limits)
      return { svc, resumed }
    }

    it('never lets another user, or the same user on another KB, resume a session by threadId', async () => {
      const { svc, resumed } = build()
      await collect(svc.generate('q', 'alice', 'pk', 't1'))
      await collect(svc.generate('q', 'bob', 'pk', 't1'))
      await collect(svc.generate('q', 'alice', 'pk2', 't1'))
      expect(resumed).toEqual([undefined, undefined, undefined])
      await collect(svc.generate('q', 'alice', 'pk', 't1'))
      expect(resumed[3]).toBe('sid-1')
    })

    it('evicts the oldest session at the cap', async () => {
      const { svc } = build({ maxSessions: 2, ttlMs: 1000, now: () => 0 })
      for (const t of ['a', 'b', 'c']) await collect(svc.generate('q', 'alice', 'pk', t))
      expect(svc.sessionFor('alice', 'pk', 'a')).toBeUndefined()
      expect(svc.sessionFor('alice', 'pk', 'b')).toBeDefined()
      expect(svc.sessionFor('alice', 'pk', 'c')).toBeDefined()
    })

    it('expires a session after the TTL', async () => {
      let t = 0
      const { svc } = build({ maxSessions: 10, ttlMs: 1000, now: () => t })
      await collect(svc.generate('q', 'alice', 'pk', 'a'))
      t = 1000
      expect(svc.sessionFor('alice', 'pk', 'a')).toBeDefined()
      t = 1001
      expect(svc.sessionFor('alice', 'pk', 'a')).toBeUndefined()
    })
  })

  // The child process dying before it has emitted its first event = route B cannot come up, which
  // for the caller is the same thing as "the binary does not exist". This case, too, used to fall
  // back silently to the main corpus. The reason (the raw spawn text, which may carry a
  // server-side absolute path) goes into the log only.
  it('REFUSES when the streamer dies before its first event, without leaking the spawn detail', async () => {
    const factory = () => () =>
      // eslint-disable-next-line require-yield -- "dies without emitting a single event" is exactly the condition under test here
      (async function* () {
        throw new Error('spawn /opt/secret-prefix/bin/claude ENOENT')
      })()
    const svc = new PluginKbCliAnswerService([PK], () => 'claude', factory as never)
    const { events, error } = await drain(svc.generate('q', 'alice', 'pk'))
    expect(error).toBeInstanceOf(PluginKbCliUnavailableError)
    expect((error as Error).message).toContain('failed to start')
    expect((error as Error).message).not.toContain('/opt/secret-prefix')
    expect(events).toEqual([])
  })

  it('emits a citations event (from Read paths) right before done', async () => {
    const factory = () => () =>
      (async function* () {
        yield {
          type: 'reading',
          documentId: '/repo/projects/paradise/abrechnung.md',
        } as AnswerEvent
        yield { type: 'token', text: 'Antwort [1]' } as AnswerEvent
        yield { type: 'done' } as AnswerEvent
      })()
    const svc = new PluginKbCliAnswerService([PK], () => 'claude', factory as never)
    const events = await collect(svc.generate('q', 'alice', 'pk'))
    const citationsIdx = events.findIndex((e) => e.type === 'citations')
    const doneIdx = events.findIndex((e) => e.type === 'done')
    expect(citationsIdx).toBeGreaterThan(-1)
    expect(citationsIdx).toBeLessThan(doneIdx)
    expect(events[citationsIdx]).toEqual({
      type: 'citations',
      citations: [
        { documentId: 'pk:projects/paradise/abrechnung', anchor: '', label: 'abrechnung' },
      ],
    })
  })
})

describe('PluginKbCliAnswerService under KB_ANSWER_PROVIDER=opencode', () => {
  const prev = process.env.KB_ANSWER_PROVIDER
  afterEach(() => {
    if (prev === undefined) delete process.env.KB_ANSWER_PROVIDER
    else process.env.KB_ANSWER_PROVIDER = prev
  })

  it('reports unavailable even though a claude binary exists', () => {
    process.env.KB_ANSWER_PROVIDER = 'opencode'
    const svc = new PluginKbCliAnswerService([PK], () => '/usr/bin/claude')
    expect(() => svc.requireCliRoute(PK.id)).toThrow(PluginKbCliUnavailableError)
  })
})

describe('PluginKbCliAnswerService, early stop', () => {
  it('returns the inner generator when the consumer stops early', async () => {
    let closed = false
    const factory = (() => () =>
      (async function* () {
        try {
          yield { type: 'token', text: 'a' } as AnswerEvent
          yield { type: 'token', text: 'b' } as AnswerEvent
        } finally {
          closed = true
        }
      })()) as never
    const svc = new PluginKbCliAnswerService([PK], () => 'claude', factory)
    for await (const ev of svc.generate('q', 'alice', PK.id)) {
      expect(ev.type).toBe('token')
      break
    }
    expect(closed).toBe(true)
  })
})
