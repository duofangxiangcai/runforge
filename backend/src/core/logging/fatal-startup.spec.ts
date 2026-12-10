import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { exitOnStartupFailure, fatalStartupLine } from './fatal-startup'

describe('fatalStartupLine', () => {
  afterEach(() => {
    delete process.env.APP_ROLE
  })

  it('has the pino line shape', () => {
    process.env.APP_ROLE = 'worker'
    const line = JSON.parse(fatalStartupLine(new TypeError('boom'), new Date(0)))
    expect(line).toMatchObject({
      level: 'fatal',
      time: '1970-01-01T00:00:00.000Z',
      service: 'example-workbench-backend',
      role: 'worker',
      context: 'Bootstrap',
      msg: 'Workbench API failed to start',
      err: { type: 'TypeError', message: 'boom' },
    })
    expect(line.env).toEqual(expect.any(String))
    expect(line.err.stack).toContain('boom')
  })

  it('redacts a secret inside err', () => {
    const e = new Error('connect failed') as Error & { password?: string }
    e.password = 'hunter2'
    const out = fatalStartupLine(e)
    expect(out).not.toContain('hunter2')
  })

  it('handles an err without stack and a non-Error value', () => {
    const e = new Error('no stack')
    e.stack = undefined
    expect(JSON.parse(fatalStartupLine(e)).err).toEqual({ type: 'Error', message: 'no stack' })
    expect(JSON.parse(fatalStartupLine('plain')).err).toEqual({
      type: 'string',
      message: 'plain',
    })
  })

  it('still produces a line when APP_ROLE is invalid', () => {
    process.env.APP_ROLE = 'bogus'
    expect(JSON.parse(fatalStartupLine(new Error('x'))).role).toBe('unknown')
  })
})

describe('exitOnStartupFailure', () => {
  @Module({
    providers: [
      { provide: 'DB', useFactory: () => Promise.reject(new Error('connect ECONNREFUSED')) },
    ],
  })
  class FailingModule {}

  it('flushes buffered logs, writes the fatal line, exits 1 after a failed create', async () => {
    const order: string[] = []
    const written: string[] = []
    const proc = {
      stderr: { write: (s: string) => (written.push(s), order.push('write')) },
      exit: (c: number) => order.push(`exit${c}`),
    }
    await NestFactory.create(FailingModule, {
      bufferLogs: true,
      abortOnError: false,
    }).catch((e: unknown) => exitOnStartupFailure(e, proc))
    expect(order).toEqual(['write', 'exit1'])
    expect(written[0].endsWith('\n')).toBe(true)
    const line = JSON.parse(written[0])
    expect(line.level).toBe('fatal')
    expect(line.err.message).toContain('ECONNREFUSED')
  })
})
