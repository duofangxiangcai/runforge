import { Controller, Post } from '@nestjs/common'
import type { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { Access } from './access.decorator'
import { AccessGuard } from './access.guard'
import { AuthGuard } from './auth.guard'
import { AuthService } from './auth.service'
import { ADMIN_ROLE } from './demo-accounts'

@Controller('ax')
@Access('authenticated')
class AxController {
  @Post('any')
  any() {
    return 'any'
  }

  @Post('admin')
  @Access('admin')
  admin() {
    return 'admin'
  }

  @Post('worded')
  @Access('admin', 'only the operator may do this')
  worded() {
    return 'worded'
  }

  @Post('checked')
  @Access('service-checked', 'the service checks ownership')
  checked() {
    return 'checked'
  }
}

describe('AccessGuard (global, after AuthGuard)', () => {
  let app: INestApplication
  let base: string
  let admin: string
  let viewer: string

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [AxController],
      providers: [
        AuthService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: AccessGuard },
      ],
    }).compile()
    app = mod.createNestApplication()
    await app.init()
    await app.listen(0)
    base = await app.getUrl()
    admin = mod.get(AuthService).issueSession({ username: 'a', role: ADMIN_ROLE })
    viewer = mod.get(AuthService).issueSession({ username: 'v', role: 'Viewer' })
  })

  afterAll(async () => {
    await app.close()
  })

  const post = (path: string, token?: string) =>
    fetch(`${base}/ax/${path}`, {
      method: 'POST',
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    })

  it('refuses a non-admin on an admin route with a 403 and the default message', async () => {
    const res = await post('admin', viewer)
    expect(res.status).toBe(403)
    expect((await res.json()).message).toBe('Admin role required')
  })

  it('uses the message the route declares', async () => {
    const res = await post('worded', viewer)
    expect(res.status).toBe(403)
    expect((await res.json()).message).toBe('only the operator may do this')
  })

  it('lets an admin through', async () => {
    expect((await post('admin', admin)).status).toBe(201)
  })

  it('answers who-are-you first: no token is a 401, not a 403', async () => {
    expect((await post('admin')).status).toBe(401)
  })

  it('lets any logged-in principal through authenticated and service-checked routes', async () => {
    expect((await post('any', viewer)).status).toBe(201)
    expect((await post('checked', viewer)).status).toBe(201)
  })
})
