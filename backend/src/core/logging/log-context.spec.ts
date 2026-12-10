import { Logger } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { LoggerModule, Logger as PinoNestLogger } from 'nestjs-pino'
import { AuditStore } from '../audit/audit.store'
import { assignLogContext, newTickId, withLogContext } from './log-context'
import { buildPinoHttpOptions } from './pino-options'

const raw: string[] = []
const lines = () => raw.map((s) => JSON.parse(s) as Record<string, unknown>)
const line = (msg: string) => lines().find((l) => l.msg === msg)

beforeAll(async () => {
  const stream = { write: (s: string) => void raw.push(s) }
  const mod = await Test.createTestingModule({
    imports: [
      LoggerModule.forRoot(buildPinoHttpOptions({ enabled: false, level: 'info' }, stream)),
    ],
  }).compile()
  Logger.overrideLogger(mod.get(PinoNestLogger))
})

beforeEach(() => {
  raw.length = 0
})

describe('withLogContext / assignLogContext', () => {
  const log = new Logger('X')

  it('binds reqId to plain Nest Logger lines, nests runId, and drops it on the way out', () => {
    withLogContext({ reqId: 't1' }, () => {
      log.log('a')
      withLogContext({ runId: 'A' }, () => log.log('b'))
      log.log('c')
    })
    log.log('d')
    expect(line('a')).toMatchObject({ reqId: 't1', context: 'X' })
    expect(line('b')).toMatchObject({ reqId: 't1', runId: 'A', context: 'X' })
    expect(line('c')).not.toHaveProperty('runId')
    expect(line('d')).not.toHaveProperty('reqId')
  })

  it('keeps the context across awaits', async () => {
    await withLogContext({ reqId: 't2' }, async () => {
      await new Promise((r) => setTimeout(r, 1))
      log.log('late')
    })
    expect(line('late')).toMatchObject({ reqId: 't2' })
  })

  it("an audited run id stays in its own run's context within one tick (review focus 4)", async () => {
    const audit = new AuditStore()
    await withLogContext({ reqId: newTickId('sweep') }, async () => {
      await withLogContext({}, async () => {
        audit.append({ actor: 'sweep', action: 'run.advance', outcome: 'ok', runId: 'A' })
        log.log('a-after')
      })
      await withLogContext({}, async () => {
        log.log('b-before')
        audit.append({ actor: 'sweep', action: 'run.advance', outcome: 'ok', runId: 'B' })
        log.log('b-after')
      })
      log.log('tick')
    })
    expect(line('a-after')).toMatchObject({ runId: 'A' })
    expect(line('b-before')).not.toHaveProperty('runId')
    expect(line('b-after')).toMatchObject({ runId: 'B' })
    expect(line('tick')).not.toHaveProperty('runId')
    expect(raw.filter((s) => s.includes('"runId":"A"'))).toHaveLength(1)
  })

  it('a new value replaces the old one: each field is written once', () => {
    withLogContext({ reqId: 't3' }, () => {
      withLogContext({ runId: '1' }, () => {
        assignLogContext({ runId: '1' })
        assignLogContext({ runId: 'attempt:3' })
        assignLogContext({ runId: 'attempt:3' })
        log.log('x')
      })
    })
    const x = raw.find((s) => s.includes('"msg":"x"'))!
    expect(x.match(/"runId"/g)).toHaveLength(1)
    expect(x.match(/"reqId"/g)).toHaveLength(1)
    expect(JSON.parse(x)).toMatchObject({ reqId: 't3', runId: 'attempt:3' })
  })

  it('a tick id starts a fresh unit of work instead of inheriting', () => {
    withLogContext({ reqId: 'outer' }, () => {
      assignLogContext({ userRef: 'u1', runId: 'r1' })
      withLogContext({ reqId: 'inner' }, () => log.log('inner'))
    })
    expect(line('inner')).toMatchObject({ reqId: 'inner' })
    expect(line('inner')).not.toHaveProperty('runId')
    expect(line('inner')).not.toHaveProperty('userRef')
  })

  it('assign outside any context is a no-op', () => {
    expect(() => assignLogContext({ runId: 'z' })).not.toThrow()
    log.log('free')
    expect(line('free')).not.toHaveProperty('runId')
  })

  it('names ticks after their scheduler', () => {
    expect(newTickId('kb-ingest')).toMatch(/^kb-ingest:[0-9a-f-]{36}$/)
  })
})
