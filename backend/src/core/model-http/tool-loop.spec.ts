import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ModelCallError, type ChatResult } from './chat-stream'
import {
  NO_CALL_NUDGE,
  runToolLoop,
  type LoopLimits,
  type LoopSend,
  type LoopTool,
} from './tool-loop'

const limits: LoopLimits = {
  totalMs: 60_000,
  maxToolTurns: 4,
  maxCalls: 40,
  closingReserveShare: 0.25,
}

const answer = (
  content: string,
  calls: { name: string; arguments: object }[] = [],
): ChatResult => ({
  text: JSON.stringify({ content, tool_calls: calls }),
  finishReason: 'stop',
  usage: null,
})

const echo: LoopTool = {
  name: 'echo',
  description: 'Echoes its argument.',
  parameters: { type: 'object', properties: { q: { type: 'string' } } },
  run: async (args) => String(args.q),
}

describe('runToolLoop', () => {
  it("aborting the signal while a tool runs rejects that tool's run and ends the loop", async () => {
    const ctl = new AbortController()
    let toolSaw: unknown
    const waiting: LoopTool = {
      ...echo,
      name: 'wait',
      run: (_args, signal) =>
        new Promise<string>((_, reject) =>
          signal!.addEventListener('abort', () => {
            toolSaw = signal!.reason
            reject(new Error('the tool stopped'))
          }),
        ),
    }
    const send = jest.fn<ReturnType<LoopSend>, Parameters<LoopSend>>(async () =>
      answer('', [{ name: 'wait', arguments: {} }]),
    )
    setTimeout(() => ctl.abort(), 10)

    await expect(runToolLoop(send, [waiting], limits, ctl.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(toolSaw).toBeDefined()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('an aborted signal before the first turn sends nothing', async () => {
    const ctl = new AbortController()
    ctl.abort()
    const send = jest.fn<ReturnType<LoopSend>, Parameters<LoopSend>>()
    await expect(runToolLoop(send, [echo], limits, ctl.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(send).not.toHaveBeenCalled()
  })

  it('the closing turn offers no tool', async () => {
    const send = jest.fn<ReturnType<LoopSend>, Parameters<LoopSend>>(async (turn) =>
      turn.closing ? answer('done') : answer('', [{ name: 'echo', arguments: { q: 'hi' } }]),
    )
    const steps: string[] = []
    const out = await runToolLoop(
      send,
      [echo],
      { ...limits, maxToolTurns: 1 },
      new AbortController().signal,
      { onStep: (s) => steps.push(`${s.kind}:${s.text}`) },
    )

    expect(send.mock.calls.map(([turn]) => turn.closing)).toEqual([false, true])
    expect(send.mock.calls[0][0].system).toContain('"echo"')
    expect(send.mock.calls[1][0].system).toBe('')
    expect(send.mock.calls[1][0].userText).toContain('[tool result 1]\nhi')
    expect(out).toEqual({
      answer: 'done',
      turns: 2,
      calls: 1,
      steps: [
        { kind: 'call', text: 'echo {"q":"hi"}' },
        { kind: 'result', text: 'hi' },
      ],
    })
    expect(steps).toEqual(['call:echo {"q":"hi"}', 'result:hi'])
  })

  it('hands send the transcript as structured messages, with the source a tool gave', async () => {
    const sourced: LoopTool = {
      ...echo,
      name: 'read',
      run: async (args) => ({
        text: `body of ${String(args.ref)}`,
        source: 'tracker',
        origin: 'HD-1',
      }),
    }
    const send = jest.fn<ReturnType<LoopSend>, Parameters<LoopSend>>(async (turn) =>
      turn.index === 1 ? answer('', [{ name: 'read', arguments: { ref: 'HD-1' } }]) : answer('ok'),
    )
    await runToolLoop(send, [sourced], limits, new AbortController().signal)

    expect(send.mock.calls[0][0].messages).toEqual([])
    expect(send.mock.calls[1][0].messages).toEqual([
      { kind: 'call', tool: 'read', args: { ref: 'HD-1' } },
      { kind: 'result', tool: 'read', text: 'body of HD-1', source: 'tracker', origin: 'HD-1' },
    ])
    expect(send.mock.calls[1][0].userText).toContain('[tool result 1]\nbody of HD-1')
  })

  it('a call cut at callMs while budget is left is asked again in the same turn', async () => {
    const send = jest
      .fn<ReturnType<LoopSend>, Parameters<LoopSend>>()
      .mockRejectedValueOnce(new ModelCallError('cut at its cap', { timedOut: true }))
      .mockResolvedValueOnce(answer('the answer'))
    const warn = jest.fn()

    const out = await runToolLoop(
      send,
      [echo],
      { ...limits, callMs: 1_000 },
      new AbortController().signal,
      { warn },
    )

    expect(out).toMatchObject({ answer: 'the answer', turns: 1, calls: 0 })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0][0]).toEqual(send.mock.calls[1][0])
    expect(send.mock.calls[0][1]).toBe(1_000)
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^turn 1: cut at its cap; asking again/),
    )
  })

  it('stops running tools once maxCalls are spent, and the next turn is the closing one', async () => {
    const send = jest.fn<ReturnType<LoopSend>, Parameters<LoopSend>>(async (turn) =>
      turn.closing
        ? answer('done')
        : answer('', [
            { name: 'echo', arguments: { q: 'a' } },
            { name: 'echo', arguments: { q: 'b' } },
            { name: 'echo', arguments: { q: 'c' } },
          ]),
    )
    const out = await runToolLoop(
      send,
      [echo],
      { ...limits, maxCalls: 2 },
      new AbortController().signal,
    )

    expect(out.calls).toBe(2)
    expect(send.mock.calls.map(([turn]) => turn.closing)).toEqual([false, true])
    expect(send.mock.calls[1][0].userText).toContain(
      '[tool calls dropped] 1 of 3 calls were not run',
    )
  })

  describe('isAnswer', () => {
    const isJson = (a: string) => a.startsWith('{')

    it('a rejected reply without a call is nudged once, and the loop goes on', async () => {
      const replies = [
        answer('I will echo next.'),
        answer('', [{ name: 'echo', arguments: { q: 'hi' } }]),
        answer('{"ok":true}'),
      ]
      const send: jest.Mock<ReturnType<LoopSend>, Parameters<LoopSend>> = jest.fn<
        ReturnType<LoopSend>,
        Parameters<LoopSend>
      >(async () => replies[send.mock.calls.length - 1])
      const out = await runToolLoop(send, [echo], limits, new AbortController().signal, {
        isAnswer: isJson,
      })
      expect(out).toMatchObject({ answer: '{"ok":true}', turns: 3, calls: 1 })
      expect(out.steps[0]).toEqual({
        kind: 'note',
        text: `[reply without a tool call]\nI will echo next.\n${NO_CALL_NUDGE}`,
      })
      expect(send.mock.calls[1][0].system).toContain('"echo"')
      expect(send.mock.calls[1][0].userText).toContain('I will echo next.')
    })

    it('nudges only once: a second rejected reply is the answer', async () => {
      const send = jest.fn<ReturnType<LoopSend>, Parameters<LoopSend>>(async () =>
        answer('still prose'),
      )
      const out = await runToolLoop(send, [echo], limits, new AbortController().signal, {
        isAnswer: isJson,
      })
      expect(out).toMatchObject({ answer: 'still prose', turns: 2, calls: 0 })
    })

    it('the closing turn is never nudged, and without the hook nothing is', async () => {
      const send = jest.fn<ReturnType<LoopSend>, Parameters<LoopSend>>(async () => answer('prose'))
      const closing = await runToolLoop(
        send,
        [echo],
        { ...limits, maxToolTurns: 0 },
        new AbortController().signal,
        { isAnswer: isJson },
      )
      expect(closing).toMatchObject({ answer: 'prose', turns: 1 })
      const plain = await runToolLoop(send, [echo], limits, new AbortController().signal)
      expect(plain).toMatchObject({ answer: 'prose', turns: 1 })
      expect(send).toHaveBeenCalledTimes(2)
    })
  })

  it('imports nothing from Nest, pg, core/db or advisors', () => {
    const source = readFileSync(join(__dirname, 'tool-loop.ts'), 'utf8')
    const imports = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
    expect(imports.length).toBeGreaterThan(0)
    expect(imports.filter((p) => /@nestjs|^pg$|core\/db|advisors/.test(p))).toEqual([])
  })
})
