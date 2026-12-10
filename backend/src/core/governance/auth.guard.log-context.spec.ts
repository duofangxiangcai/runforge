import { Controller, Get, Logger, Module } from '@nestjs/common'
import type { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { Logger as PinoNestLogger } from 'nestjs-pino'
import { AuditStore } from '../audit/audit.store'
import { newTickId, withLogContext } from '../logging/log-context'
import { LoggingModule } from '../logging/logging.module'
import { userRef } from '../logging/user-ref'
import { AuthGuard } from './auth.guard'
import { AuthService } from './auth.service'

// LoggingModule as the app has it (its own middleware included); its stream is stdout.
const raw: string[] = []
const audit = new AuditStore()

@Controller('who')
class WhoController {
  private readonly logger = new Logger('Who')

  @Get()
  who() {
    this.logger.log('handled')
    audit.append({ actor: 'tester', action: 'run.advance', outcome: 'ok', runId: 'run-9' })
    return 'ok'
  }

  @Get('tick')
  tick() {
    withLogContext({ reqId: newTickId('sweep') }, () => this.logger.log('woken'))
    return 'ok'
  }
}

@Module({
  imports: [LoggingModule.forRoot()],
  controllers: [WhoController],
  providers: [AuthService, { provide: APP_GUARD, useClass: AuthGuard }],
})
class TestApp {}

describe('request log context', () => {
  let app: INestApplication
  let token: string
  const username = 'anna.schmidt@example.com'

  beforeAll(async () => {
    const write = process.stdout.write.bind(process.stdout)
    jest.spyOn(process.stdout, 'write').mockImplementation((s: string | Uint8Array, ...rest) => {
      if (typeof s === 'string' && s.startsWith('{"level"')) return raw.push(s) > 0
      return write(s, ...(rest as []))
    })
    const mod = await Test.createTestingModule({ imports: [TestApp] }).compile()
    app = mod.createNestApplication({ bufferLogs: true })
    app.useLogger(app.get(PinoNestLogger))
    await app.listen(0)
    token = app.get(AuthService).issueSession({ username, role: 'member' })
  })

  afterAll(async () => {
    await app.close()
    jest.restoreAllMocks()
  })

  beforeEach(() => {
    raw.length = 0
  })

  const get = async (path: string) =>
    fetch(`${await app.getUrl()}${path}`, { headers: { authorization: `Bearer ${token}` } })

  it("puts the user's pseudonym and the run id, never the username, on handler and access lines", async () => {
    expect((await get('/who')).status).toBe(200)
    await new Promise((r) => setTimeout(r, 20))
    const handled = raw.find((s) => s.includes('"msg":"handled"'))!
    const access = raw.find((s) => s.includes('"msg":"request completed"'))!
    expect(JSON.parse(handled)).toMatchObject({ context: 'Who', userRef: userRef(username) })
    expect(JSON.parse(access)).toMatchObject({ userRef: userRef(username), runId: 'run-9' })
    for (const s of [handled, access]) {
      expect(s.match(/"reqId"/g)).toHaveLength(1)
      expect(s).not.toContain('anna')
      expect(s).not.toContain('example.com')
    }
    expect(JSON.parse(access).reqId).toBe(JSON.parse(handled).reqId)
  })

  it('a tick woken from a request logs under its own id only, without the user', async () => {
    expect((await get('/who/tick')).status).toBe(200)
    const woken = raw.find((s) => s.includes('"msg":"woken"'))!
    expect(woken.match(/"reqId"/g)).toHaveLength(1)
    expect(JSON.parse(woken).reqId).toMatch(/^sweep:/)
    expect(JSON.parse(woken)).not.toHaveProperty('userRef')
  })
})
