import { Controller, Get, Module, Post, Req, UseInterceptors } from '@nestjs/common'
import type { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { FileInterceptor } from '@nestjs/platform-express'
import { Test } from '@nestjs/testing'
import { AuthGuard } from './auth.guard'
import type { AuthedRequest } from './auth.guard'
import { AuthService } from './auth.service'
import { Public } from './public.decorator'

let bodyReads = 0

@Controller('a')
class AController {
  @Get()
  unmarked(@Req() req: AuthedRequest) {
    return { who: req.identity?.username }
  }

  @Public('probe')
  @Get('pub')
  pub() {
    return 'pub'
  }
}

// A module that never mentions the guard: the global registration must still cover it.
@Controller('b')
class BController {
  @Post('up')
  @UseInterceptors(
    FileInterceptor('f', {
      fileFilter: (_req, _file, cb) => {
        bodyReads += 1
        cb(null, true)
      },
    }),
  )
  up() {
    return 'up'
  }
}

@Module({ controllers: [BController] })
class OtherModule {}

@Module({
  imports: [OtherModule],
  controllers: [AController],
  providers: [AuthService, { provide: APP_GUARD, useClass: AuthGuard }],
})
class TestApp {}

describe('AuthGuard (global default-deny)', () => {
  let app: INestApplication
  let base: string
  let token: string

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [TestApp] }).compile()
    app = mod.createNestApplication()
    await app.init()
    await app.listen(0)
    base = await app.getUrl()
    token = mod.get(AuthService).issueSession({ username: 'u', role: 'member' })
  })

  afterAll(async () => {
    await app.close()
  })

  const upload = () => {
    const form = new FormData()
    form.append('f', new Blob(['x'.repeat(1000)]), 'x.txt')
    return form
  }

  it('refuses an unmarked route without a token, with the session-invalid body', async () => {
    const res = await fetch(`${base}/a`)
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({
      statusCode: 401,
      message: 'Authentication required',
      error: 'Unauthorized',
      code: 'session-invalid',
    })
  })

  it('refuses an unknown bearer', async () => {
    const res = await fetch(`${base}/a`, { headers: { authorization: 'Bearer nope' } })
    expect(res.status).toBe(401)
  })

  it('lets an unmarked route through with a live bearer and sets request.identity', async () => {
    const res = await fetch(`${base}/a`, { headers: { authorization: `Bearer ${token}` } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ who: 'u' })
  })

  it('lets a @Public route through without a token', async () => {
    const res = await fetch(`${base}/a/pub`)
    expect(res.status).toBe(200)
  })

  it('refuses a multipart upload in another module before multer reads the body', async () => {
    const before = bodyReads
    const res = await fetch(`${base}/b/up`, { method: 'POST', body: upload() })
    expect(res.status).toBe(401)
    expect(bodyReads).toBe(before)
  })

  it('accepts the same upload with a bearer', async () => {
    const res = await fetch(`${base}/b/up`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: upload(),
    })
    expect(res.status).toBe(201)
    expect(bodyReads).toBeGreaterThan(0)
  })
})
