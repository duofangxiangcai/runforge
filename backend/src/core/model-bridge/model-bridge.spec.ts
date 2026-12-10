import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { awaitBridgeAnswer, bridgeRequestOf, submitBridgeRequest } from './model-bridge'

// The body `chat-stream.ts` posts for a panel lane.
const BODY = {
  model: 'sonnet',
  stream: true,
  stream_options: { include_usage: true },
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'judge this' },
  ],
  response_format: {
    type: 'json_schema',
    json_schema: { name: 'verdict', strict: false, schema: { type: 'object' } },
  },
}
const NOW = new Date('2026-10-12T08:00:00.000Z')

describe('bridgeRequestOf', () => {
  it('turns the harness chat body into a queue request', () => {
    const r = bridgeRequestOf(BODY, NOW, 60_000)
    expect(r.ok && r.request).toEqual({
      id: expect.stringMatching(/^\d+-[0-9a-f]{8}$/),
      model: 'sonnet',
      system: 'sys',
      user: 'judge this',
      responseFormat: { name: 'verdict', schema: { type: 'object' } },
      purpose: null,
      deadline: '2026-10-12T08:01:00.000Z',
    })
  })

  it('carries the asking agent from metadata.purpose, so the serving side can tell calls apart', () => {
    const r = bridgeRequestOf({ ...BODY, metadata: { purpose: 'agent:product-owner' } }, NOW, 1)
    expect(r.ok && r.request.purpose).toBe('agent:product-owner')
  })

  it.each([['free text with spaces'], [7], ['x'.repeat(65)]])(
    'drops a purpose that is not a label (%s) rather than queueing it',
    (purpose) => {
      const r = bridgeRequestOf({ ...BODY, metadata: { purpose } }, NOW, 1)
      expect(r.ok && r.request.purpose).toBeNull()
    },
  )

  it('takes a body without a schema or a system message', () => {
    const r = bridgeRequestOf(
      { model: 'haiku', stream: true, messages: [{ role: 'user', content: 'u' }] },
      NOW,
      1,
    )
    expect(r.ok && r.request).toMatchObject({ system: '', user: 'u', responseFormat: null })
  })

  it.each([
    ['not an object', []],
    ['not streamed', { ...BODY, stream: false }],
    ['no model', { ...BODY, model: ' ' }],
    [
      'two user messages',
      { ...BODY, messages: [...BODY.messages, { role: 'user', content: 'x' }] },
    ],
    [
      'an assistant turn',
      { ...BODY, messages: [...BODY.messages, { role: 'assistant', content: 'x' }] },
    ],
    [
      'content parts',
      { ...BODY, messages: [{ role: 'user', content: [{ type: 'text', text: 'u' }] }] },
    ],
    ['another response format', { ...BODY, response_format: { type: 'json_object' } }],
  ])('refuses %s', (_, body) => {
    expect(bridgeRequestOf(body, NOW, 1).ok).toBe(false)
  })
})

describe('the queue', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-'))
    for (const d of ['requests', 'responses']) mkdirSync(join(dir, d))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const request = () => {
    const r = bridgeRequestOf(BODY, NOW, 60_000)
    if (!r.ok) throw new Error(r.reason)
    return r.request
  }

  it('puts the request in view whole, under its id, with no temporary file left', async () => {
    const r = request()
    await submitBridgeRequest(dir, r)
    expect(readdirSync(join(dir, 'requests'))).toEqual([`${r.id}.json`])
    expect(JSON.parse(readFileSync(join(dir, 'requests', `${r.id}.json`), 'utf8'))).toEqual(r)
  })

  it('reads the answer once it is marked done, not before', async () => {
    writeFileSync(join(dir, 'responses', 'a.txt'), '{"status":"green"}')
    let polls = 0
    const answer = await awaitBridgeAnswer(dir, 'a', Number.MAX_SAFE_INTEGER, {
      pollMs: 1,
      now: () => {
        if (++polls === 3) writeFileSync(join(dir, 'responses', 'a.done'), '')
        return 0
      },
    })
    expect(answer).toEqual({ ok: true, text: '{"status":"green"}' })
    expect(polls).toBe(3)
  })

  it('reports the session error, a done mark without an answer, the deadline and an abort', async () => {
    writeFileSync(join(dir, 'responses', 'e.error'), 'deadline passed before it was served\n')
    writeFileSync(join(dir, 'responses', 'd.done'), '')
    const gone = new AbortController()
    gone.abort()
    expect(await awaitBridgeAnswer(dir, 'e', 0)).toEqual({
      ok: false,
      reason: 'deadline passed before it was served',
    })
    expect(await awaitBridgeAnswer(dir, 'd', 0)).toEqual({
      ok: false,
      reason: 'marked done without an answer file',
    })
    expect(await awaitBridgeAnswer(dir, 'x', 0, { now: () => 1 })).toEqual({
      ok: false,
      reason: 'no answer before the deadline',
    })
    expect(await awaitBridgeAnswer(dir, 'x', 9, { signal: gone.signal })).toEqual({
      ok: false,
      reason: 'the caller went away',
    })
  })
})
