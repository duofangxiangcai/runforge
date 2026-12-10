import { Controller, Module, Post } from '@nestjs/common'
import type { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { AuditStore } from '../audit/audit.store'
import { AuthGuard } from './auth.guard'
import { AuthService } from './auth.service'
import { GovernanceService } from './governance.service'
import { HumanOnly } from './human-approval.guard'

@Controller('fx')
class FxController {
  @Post('items/:id/approve')
  @HumanOnly('fx.approve')
  approve() {
    return { done: true }
  }

  @Post('items/:id/note')
  note() {
    return { done: true }
  }
}

@Module({
  controllers: [FxController],
  providers: [
    AuthService,
    AuditStore,
    GovernanceService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
class TestApp {}

describe('HumanOnly guard', () => {
  let app: INestApplication
  let base: string
  let person: string
  let agent: string
  let audit: AuditStore

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [TestApp] }).compile()
    app = mod.createNestApplication()
    await app.init()
    await app.listen(0)
    base = await app.getUrl()
    audit = mod.get(AuditStore)
    const auth = mod.get(AuthService)
    person = auth.issueSession({ username: 'wang', role: 'Admin' })
    agent = auth.issueSession({ username: 'bot', role: 'Agent', via: 'agent' })
  })

  afterAll(async () => {
    await app.close()
  })

  const post = (path: string, token?: string) =>
    fetch(`${base}/fx/${path}`, {
      method: 'POST',
      headers: token ? { authorization: `Bearer ${token}` } : {},
    })

  it('lets a person through', async () => {
    const res = await post('items/7/approve', person)
    expect(res.status).toBe(201)
  })

  it('refuses an agent with 403 and writes one denied audit row naming actor, action, target', async () => {
    const before = audit.list().length
    const res = await post('items/7/approve', agent)
    expect(res.status).toBe(403)
    const rows = audit.list().slice(before)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actor: 'bot',
      action: 'fx.approve',
      target: '7',
      outcome: 'denied',
    })
  })

  it('does not touch an undecorated route, and still answers 401 without a session', async () => {
    expect((await post('items/7/note', agent)).status).toBe(201)
    expect((await post('items/7/approve')).status).toBe(401)
  })
})
