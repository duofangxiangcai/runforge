import {
  BadRequestException,
  ForbiddenException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common'
import { AuthController } from './auth.controller'
import type { AuthAccountStore } from '../core/governance/auth-account.store'
import { AuthService } from '../core/governance/auth.service'
import { userRef } from '../core/logging/user-ref'

const WANG = { username: 'wang', name: 'L. Wang', role: 'CN Developer', side: 'CN' as const }

// Stub the store's password check ('wang'/'demo' is the only valid pair); sessions are the REAL
// AuthService's, so what login hands out is what every other handler then accepts.
function setup(env: NodeJS.ProcessEnv = {}) {
  const auth = new AuthService()
  const store = {
    verify: (username: string, password: string) =>
      Promise.resolve(username === 'wang' && password === 'demo' ? { ...WANG } : null),
    openSession: (profile: typeof WANG) =>
      auth.issueSession({ username: profile.username, role: profile.role, side: profile.side }),
  } as unknown as AuthAccountStore
  return { auth, controller: new AuthController(store, auth, env) }
}

describe('AuthController', () => {
  it('returns { ok, user, token } on valid credentials, and the token authenticates', async () => {
    const { auth, controller } = setup()
    const res = await controller.login({ username: 'wang', password: 'demo' })
    expect(res.ok).toBe(true)
    expect(res.user).toEqual(WANG)
    expect(typeof res.token).toBe('string')
    expect(auth.authenticate(res.token)).toMatchObject({ username: 'wang', role: 'CN Developer' })
  })

  it('the token is not derivable from the user name', async () => {
    const { auth, controller } = setup()
    const res = await controller.login({ username: 'wang', password: 'demo' })
    expect(res.token).not.toContain('wang')
    expect(() => auth.authenticate('demo-wang')).toThrow(UnauthorizedException)
  })

  it('throws 401 (UnauthorizedException) on a wrong password and opens no session', async () => {
    const { auth, controller } = setup()
    await expect(controller.login({ username: 'wang', password: 'nope' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
    expect(auth.sessionCount()).toBe(0)
  })

  // A brute-force campaign must not be invisible: every failed attempt logs one warn line naming the
  // account by pseudonym only, never by name and never with the password.
  it('logs a failed login by pseudonym, without the user name or the password', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    try {
      const { controller } = setup()
      await expect(controller.login({ username: 'wang', password: 'nope' })).rejects.toBeInstanceOf(
        UnauthorizedException,
      )
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith({ userRef: userRef('wang') }, 'login failed')
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/"wang"|nope/)
    } finally {
      warn.mockRestore()
    }
  })

  it('logs nothing for a successful login', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    try {
      const { controller } = setup()
      await controller.login({ username: 'wang', password: 'demo' })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('throws 401 on missing body fields without leaking which field was wrong', async () => {
    const { controller } = setup()
    await expect(controller.login({} as never)).rejects.toBeInstanceOf(UnauthorizedException)
  })

  // L-0112: the body is raw `JSON.parse` output (no global ValidationPipe). A non-string field is a
  // malformed request, refused with a 400 naming the field and never its value, before any account
  // lookup runs.
  it.each([
    ['a numeric username', { username: 42, password: 'demo' }, 'username'],
    ['an object password', { username: 'wang', password: { $ne: '' } }, 'password'],
    ['a body that is not an object', ['wang', 'demo'], '(body)'],
  ])('refuses %s with 400 naming the field', async (_case, body, field) => {
    const { auth, controller } = setup()
    const refusal = controller.login(body as never)
    await expect(refusal).rejects.toBeInstanceOf(BadRequestException)
    await expect(refusal).rejects.toThrow(`${field}: `)
    expect(auth.sessionCount()).toBe(0)
  })

  it('still answers 401, not 400, for an absent body', async () => {
    const { controller } = setup()
    await expect(controller.login(undefined as never)).rejects.toBeInstanceOf(UnauthorizedException)
  })

  it('logout revokes the presented session, so the same token is refused afterwards', async () => {
    const { auth, controller } = setup()
    const { token } = await controller.login({ username: 'wang', password: 'demo' })
    expect(controller.logout(`Bearer ${token}`)).toEqual({ ok: true })
    expect(() => auth.authenticate(token)).toThrow(UnauthorizedException)
  })

  it('logout answers the same for an unknown or missing token (no probing)', () => {
    const { controller } = setup()
    expect(controller.logout('Bearer not-a-session')).toEqual({ ok: true })
    expect(controller.logout(undefined)).toEqual({ ok: true })
  })
})

// The stream ticket is issued over an ordinary header-authenticated request, so the session bearer
// itself never has to go into a stream URL.
describe('AuthController stream tickets', () => {
  it('issues a ticket for a known stream kind against the presented session', async () => {
    const { auth, controller } = setup()
    const { token } = await controller.login({ username: 'wang', password: 'demo' })
    const res = controller.streamTicket(`Bearer ${token}`, { kind: 'terminal' })
    expect(res.expiresInMs).toBe(60_000)
    expect(auth.redeemStreamTicket(res.ticket, 'terminal')).toMatchObject({ username: 'wang' })
  })

  it('refuses an unknown stream kind with 400', async () => {
    const { controller } = setup()
    const { token } = await controller.login({ username: 'wang', password: 'demo' })
    expect(() => controller.streamTicket(`Bearer ${token}`, { kind: 'admin' })).toThrow(
      BadRequestException,
    )
  })

  // L-0112: the session is checked BEFORE the body is looked at, so an unauthenticated caller
  // learns nothing about what a valid body looks like (the same order the comment in the handler
  // states for the kind).
  it('authenticates before it validates the body', () => {
    const { controller } = setup()
    expect(() => controller.streamTicket(undefined, 'not-an-object' as never)).toThrow(
      UnauthorizedException,
    )
  })

  it.each([
    ['a body that is not an object', 'terminal'],
    ['a numeric kind', { kind: 7 }],
    ['an absent body', undefined],
  ])('refuses %s with 400 once authenticated', async (_case, body) => {
    const { controller } = setup()
    const { token } = await controller.login({ username: 'wang', password: 'demo' })
    expect(() => controller.streamTicket(`Bearer ${token}`, body as never)).toThrow(
      BadRequestException,
    )
  })

  it('does not echo the requested kind back in the refusal', async () => {
    const { controller } = setup()
    const { token } = await controller.login({ username: 'wang', password: 'demo' })
    const ask = () => controller.streamTicket(`Bearer ${token}`, { kind: '<script>x</script>' })
    expect(ask).toThrow(BadRequestException)
    expect(ask).toThrow(/^kind: /)
    expect(ask).not.toThrow(/script/)
  })

  it('refuses without a live session with 401', () => {
    const { controller } = setup()
    expect(() => controller.streamTicket(undefined, { kind: 'terminal' })).toThrow(
      UnauthorizedException,
    )
    expect(() => controller.streamTicket('Bearer nope', { kind: 'terminal' })).toThrow(
      UnauthorizedException,
    )
  })
})

describe('AuthController stream tickets and the idle window', () => {
  it('asking for a ticket does not keep a session alive', async () => {
    jest.useFakeTimers({ now: new Date('2026-10-02T08:00:00Z') })
    try {
      const { auth, controller } = setup()
      const { token } = await controller.login({ username: 'wang', password: 'demo' })
      for (let i = 0; i < 9; i++) {
        jest.advanceTimersByTime(60 * 60 * 1000 - 1)
        try {
          controller.streamTicket(`Bearer ${token}`, { kind: 'notifications' })
        } catch {
          // past the idle limit
        }
      }
      expect(() => auth.authenticate(token)).toThrow(UnauthorizedException)
    } finally {
      jest.useRealTimers()
    }
  })

  describe('throttling', () => {
    async function failFive(controller: AuthController, username: string) {
      for (let i = 0; i < 5; i++) {
        await expect(controller.login({ username, password: 'nope' })).rejects.toBeInstanceOf(
          UnauthorizedException,
        )
      }
    }

    it('answers 429 with Retry-After after 5 failures, even for the right password', async () => {
      const { controller } = setup()
      await failFive(controller, 'wang')
      const headers: Record<string, string> = {}
      const res = { setHeader: (k: string, v: string) => (headers[k] = v) }
      const refusal = controller.login({ username: 'wang', password: 'demo' }, res as never)
      await expect(refusal).rejects.toMatchObject({ status: 429 })
      expect(Number(headers['Retry-After'])).toBeGreaterThan(0)
    })

    it('locks an unknown name the same way', async () => {
      const { controller } = setup()
      await failFive(controller, 'ghost')
      await expect(controller.login({ username: 'ghost', password: 'x' })).rejects.toMatchObject({
        status: 429,
      })
    })

    it('a success resets the count', async () => {
      const { controller } = setup()
      for (let i = 0; i < 4; i++) {
        await expect(controller.login({ username: 'wang', password: 'x' })).rejects.toBeDefined()
      }
      await controller.login({ username: 'wang', password: 'demo' })
      await failFive(controller, 'wang')
    })
  })

  describe('LOCAL_LOGIN_ENABLED', () => {
    const SSO_ON = { OIDC_ENABLED: 'true' }

    it('refuses a correct password with 403 when switched off, and opens no session', async () => {
      const { auth, controller } = setup({ ...SSO_ON, LOCAL_LOGIN_ENABLED: 'false' })
      const issue = jest.spyOn(auth, 'issueSession')
      await expect(controller.login({ username: 'wang', password: 'demo' })).rejects.toThrow(
        ForbiddenException,
      )
      expect(issue).not.toHaveBeenCalled()
    })

    it('stays on when the variable is unset, empty or "true"', async () => {
      for (const value of [undefined, '', 'true']) {
        const { controller } = setup({ LOCAL_LOGIN_ENABLED: value })
        await expect(
          controller.login({ username: 'wang', password: 'demo' }),
        ).resolves.toMatchObject({ ok: true })
      }
    })

    it('fails at construction on a value that is neither "true" nor "false"', () => {
      expect(() => setup({ ...SSO_ON, LOCAL_LOGIN_ENABLED: 'no' })).toThrow(/LOCAL_LOGIN_ENABLED/)
    })

    it('fails at construction when SSO is off too, since no one could sign in', () => {
      expect(() => setup({ LOCAL_LOGIN_ENABLED: 'false' })).toThrow(/no one could sign in/)
    })
  })
})
