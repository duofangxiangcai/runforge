import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { InMemoryPromptRepository } from '../core/prompts/prompt-repository'
import { PromptService } from '../core/prompts/prompt.service'
import { PromptController } from './prompt.controller'

// The thin REST face (DESIGN-0023 §Faces): deny-by-default auth, query parsing, en fallback, and a
// clean 404 for a missing entry point — delegating every lookup to the shared `PromptService`.
describe('PromptController (REST face)', () => {
  let auth: AuthService
  let controller: PromptController

  beforeEach(() => {
    auth = new AuthService()
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    const prompts = new PromptService(new InMemoryPromptRepository())
    controller = new PromptController(prompts, auth)
  })

  it('rejects an unauthenticated read before any lookup', () => {
    expect(() => controller.read('commit', undefined, 'en')).toThrow(UnauthorizedException)
  })

  it('returns the resolved prompt for an authenticated caller', () => {
    const body = controller.read('commit', 'Bearer tok-wang', 'de')
    expect(body).toMatchObject({
      entry_point: 'commit',
      locale: 'de',
      fell_back: false,
      source: 'db',
    })
    expect(body.content).toContain('Conventional')
  })

  it('falls back to en for an absent locale and flags it', () => {
    const body = controller.read('code-review', 'Bearer tok-wang', 'zh')
    expect(body.locale).toBe('en')
    expect(body.fell_back).toBe(true)
  })

  it('defaults to en when no locale query is given', () => {
    expect(controller.read('diagram', 'Bearer tok-wang').locale).toBe('en')
  })

  it.each([undefined, '', '   '])(
    'refuses an absent entry_point (%j) with a 400, not a 404',
    (ep) => {
      expect(() => controller.read(ep, 'Bearer tok-wang', 'en')).toThrow(BadRequestException)
    },
  )

  it('accepts exactly the supported locales and falls back for anything else', () => {
    expect(controller.read('commit', 'Bearer tok-wang', 'de').locale).toBe('de')
    expect(controller.read('commit', 'Bearer tok-wang', 'fr').locale).toBe('en')
  })

  it('maps a missing entry point to a 404', () => {
    expect(() => controller.read('no-such-entry', 'Bearer tok-wang', 'en')).toThrow(
      NotFoundException,
    )
  })
})
