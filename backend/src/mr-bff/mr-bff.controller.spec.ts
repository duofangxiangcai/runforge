import { UnauthorizedException } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { MrController } from './mr-bff.controller'
import type { MrBffService } from './mr-bff.service'

const auth = new AuthService()
auth.register('demo-wang', { username: 'wang', role: 'Dev' })
const stubService = {
  list: jest.fn(async () => ({ configured: true, items: [] })),
  get: jest.fn(async () => ({}) as never),
  comment: jest.fn(async () => ({}) as never),
} as unknown as MrBffService

beforeEach(() => {
  jest.clearAllMocks()
})

it('rejects an unauthenticated list', async () => {
  const ctrl = new MrController(auth, stubService)
  expect(() => ctrl.list(undefined)).toThrow(UnauthorizedException)
})

it('lists for an authenticated principal', async () => {
  const ctrl = new MrController(auth, stubService)
  await ctrl.list('Bearer demo-wang')
  expect(stubService.list).toHaveBeenCalled()
})

it('rejects an unauthenticated comment', () => {
  const ctrl = new MrController(auth, stubService)
  expect(() => ctrl.comment('workbench-demo/billing', '42', { body: 'hi' }, undefined)).toThrow(
    UnauthorizedException,
  )
})

// The auth check must stay first: an unauthenticated call gets 401 regardless of whether the body
// is well-formed, never the 400 `parseBody` would otherwise produce for a non-string `body.body`.
it('answers 401, not 400, for an unauthenticated comment with a malformed body', () => {
  const ctrl = new MrController(auth, stubService)
  expect(() => ctrl.comment('workbench-demo/billing', '42', { body: 42 as never }, undefined)).toThrow(
    UnauthorizedException,
  )
})
