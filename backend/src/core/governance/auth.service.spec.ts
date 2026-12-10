import { UnauthorizedException } from '@nestjs/common'
import { AuthService, STREAM_TICKET_TTL_MS, STREAM_TICKETS_PER_SESSION } from './auth.service'
import { InMemorySessionStore } from './session.store'
import { sha256Hex } from '../util/sha256'

describe('AuthService', () => {
  let auth: AuthService

  beforeEach(() => {
    auth = new AuthService()
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
  })

  it('resolves a registered token to its principal', () => {
    expect(auth.authenticate('tok-wang')).toMatchObject({ username: 'wang', side: 'CN' })
  })

  it('rejects a missing token with 401', () => {
    expect(() => auth.authenticate(undefined)).toThrow(UnauthorizedException)
  })

  it('rejects an unknown token with 401 (no enumeration leak)', () => {
    let missing: Error | undefined
    let unknown: Error | undefined
    try {
      auth.authenticate(undefined)
    } catch (e) {
      missing = e as Error
    }
    try {
      auth.authenticate('tok-nope')
    } catch (e) {
      unknown = e as Error
    }
    // The unknown-token and no-token errors are indistinguishable to the client.
    expect(unknown).toBeInstanceOf(UnauthorizedException)
    expect(unknown?.message).toBe(missing?.message)
  })

  it('returns a copy so a caller cannot mutate the stored principal', () => {
    const id = auth.authenticate('tok-wang')
    // Identity is read-only to TypeScript; a JavaScript caller (or a cast) is not, which is what the
    // copy guards against.
    ;(id as { username: string }).username = 'tampered'
    expect(auth.authenticate('tok-wang').username).toBe('wang')
  })

  it('parses the bearer credential from an Authorization header', () => {
    expect(AuthService.bearer('Bearer tok-wang')).toBe('tok-wang')
    expect(AuthService.bearer('bearer tok-wang')).toBe('tok-wang')
    expect(AuthService.bearer('Basic xyz')).toBeUndefined()
    expect(AuthService.bearer(undefined)).toBeUndefined()
  })
})

// Sessions replace the `demo-<username>` bearer, which anyone who knew a user name could compute.
// A session token is random, lives only in this process, expires on idle and on age, and a logout
// revokes it. The role is not frozen into the session: it is resolved from the current profile on
// every request, so a role change at the next login reaches every open session of that user.
describe('AuthService sessions', () => {
  const WANG = { username: 'wang', role: 'CN Developer', side: 'CN' as const }
  const HOUR = 60 * 60 * 1000
  let auth: AuthService

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-10-01T08:00:00Z') })
    auth = new AuthService()
  })

  afterEach(() => jest.useRealTimers())

  it('issues a random 32-byte base64url token that authenticates as the user', () => {
    const token = auth.issueSession(WANG)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(token, 'base64url')).toHaveLength(32)
    expect(auth.authenticate(token)).toMatchObject(WANG)
  })

  it('never issues the same token twice, and never one derivable from the user name', () => {
    const a = auth.issueSession(WANG)
    const b = auth.issueSession(WANG)
    expect(a).not.toBe(b)
    expect(a).not.toContain('wang')
    expect(() => auth.authenticate('demo-wang')).toThrow(UnauthorizedException)
  })

  it('revokes a session on logout', () => {
    const token = auth.issueSession(WANG)
    expect(auth.revoke(token)).toBe(true)
    expect(() => auth.authenticate(token)).toThrow(UnauthorizedException)
    // Revoking it again, or revoking garbage, is a quiet no-op.
    expect(auth.revoke(token)).toBe(false)
    expect(auth.revoke(undefined)).toBe(false)
  })

  it('logout revokes only that session, not the same user signed in elsewhere', () => {
    const laptop = auth.issueSession(WANG)
    const phone = auth.issueSession(WANG)
    auth.revoke(laptop)
    expect(auth.authenticate(phone)).toMatchObject({ username: 'wang' })
  })

  it('expires a session idle for more than 8 hours', () => {
    const token = auth.issueSession(WANG)
    jest.advanceTimersByTime(8 * HOUR + 1)
    expect(() => auth.authenticate(token)).toThrow(UnauthorizedException)
  })

  it('slides the idle window on every authenticated request', () => {
    const token = auth.issueSession(WANG)
    jest.advanceTimersByTime(7 * HOUR)
    auth.authenticate(token)
    jest.advanceTimersByTime(7 * HOUR)
    expect(auth.authenticate(token)).toMatchObject({ username: 'wang' })
  })

  it('expires any session 24 hours after it was issued, however active', () => {
    const token = auth.issueSession(WANG)
    for (let h = 0; h < 23; h++) {
      jest.advanceTimersByTime(HOUR)
      auth.authenticate(token)
    }
    jest.advanceTimersByTime(HOUR + 1)
    expect(() => auth.authenticate(token)).toThrow(UnauthorizedException)
  })

  it('an expired session stays dead even if the clock is wound back', () => {
    const token = auth.issueSession(WANG)
    jest.advanceTimersByTime(8 * HOUR + 1)
    expect(() => auth.authenticate(token)).toThrow(UnauthorizedException)
    jest.setSystemTime(new Date('2026-10-01T08:00:00Z'))
    expect(() => auth.authenticate(token)).toThrow(UnauthorizedException)
  })

  // Idle and age are durations, so they are measured on a monotonic clock: an NTP step or a manual
  // wall-clock correction backwards must neither end live sessions nor extend them.
  it('a backwards step of the wall clock does not end a live session', () => {
    const token = auth.issueSession(WANG)
    jest.advanceTimersByTime(HOUR)
    jest.setSystemTime(new Date('2026-09-30T08:00:00Z'))
    expect(auth.authenticate(token)).toMatchObject({ username: 'wang' })
  })

  it('a forwards step of the wall clock does not extend or end a session either', () => {
    const token = auth.issueSession(WANG)
    jest.setSystemTime(new Date('2026-10-05T08:00:00Z'))
    expect(auth.authenticate(token)).toMatchObject({ username: 'wang' })
    jest.advanceTimersByTime(8 * HOUR + 1)
    expect(() => auth.authenticate(token)).toThrow(UnauthorizedException)
  })

  it('resolves the role per request, so a later profile update reaches an open session', () => {
    const token = auth.issueSession({ username: 'p@de.example.com', role: 'Admin', side: 'DE' })
    auth.updateProfile({ username: 'p@de.example.com', role: 'Viewer', side: 'DE' })
    expect(auth.authenticate(token).role).toBe('Viewer')
  })

  it('a new login of the same user updates the role of the older session too', () => {
    const first = auth.issueSession({ username: 'p@de.example.com', role: 'Admin', side: 'DE' })
    auth.issueSession({ username: 'p@de.example.com', role: 'Viewer', side: 'DE' })
    expect(auth.authenticate(first).role).toBe('Viewer')
  })

  it('an expired token and an unknown token fail identically (no enumeration leak)', () => {
    const token = auth.issueSession(WANG)
    jest.advanceTimersByTime(25 * HOUR)
    let expired: Error | undefined
    let unknown: Error | undefined
    try {
      auth.authenticate(token)
    } catch (e) {
      expired = e as Error
    }
    try {
      auth.authenticate('nope')
    } catch (e) {
      unknown = e as Error
    }
    expect(expired).toBeInstanceOf(UnauthorizedException)
    expect(expired?.message).toBe(unknown?.message)
  })

  it('returns a copy, so a caller cannot change the stored profile', () => {
    const token = auth.issueSession(WANG)
    // Read-only to TypeScript; the copy is what stops a JavaScript caller (or a cast).
    ;(auth.authenticate(token) as { role: string }).role = 'Admin'
    expect(auth.authenticate(token).role).toBe('CN Developer')
  })

  it('drops expired sessions when a new one is issued, so memory does not grow without bound', () => {
    auth.issueSession(WANG)
    auth.issueSession(WANG)
    jest.advanceTimersByTime(25 * HOUR)
    auth.issueSession(WANG)
    expect(auth.sessionCount()).toBe(1)
  })

  it('refuses to issue a session for a principal without a user name', () => {
    expect(() => auth.issueSession({ username: '', role: 'Admin' })).toThrow()
  })
})

// A browser can set no header on an EventSource or a WebSocket, so the stream routes take their
// credential from the URL, where proxies log it and history keeps it. What goes there is not the
// session bearer but a ticket: issued against the session over an authenticated request, good once,
// for one kind of stream, for 60 seconds, and dead with its session.
describe('AuthService stream tickets', () => {
  const WANG = { username: 'wang', role: 'CN Developer', side: 'CN' as const }
  let auth: AuthService

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-10-02T08:00:00Z') })
    auth = new AuthService()
  })
  afterEach(() => jest.useRealTimers())

  it("redeems once, for its kind, to the session's current principal", () => {
    const session = auth.issueSession(WANG)
    const ticket = auth.issueStreamTicket(session, 'terminal')
    expect(ticket).not.toBe(session)
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(auth.redeemStreamTicket(ticket, 'terminal')).toMatchObject(WANG)
    expect(() => auth.redeemStreamTicket(ticket, 'terminal')).toThrow(UnauthorizedException)
  })

  it('refuses a ticket for another kind of stream, and spends it', () => {
    const session = auth.issueSession(WANG)
    const ticket = auth.issueStreamTicket(session, 'notifications')
    expect(() => auth.redeemStreamTicket(ticket, 'debug-terminal')).toThrow(UnauthorizedException)
    expect(() => auth.redeemStreamTicket(ticket, 'notifications')).toThrow(UnauthorizedException)
  })

  it('refuses a ticket older than 60 seconds', () => {
    const session = auth.issueSession(WANG)
    const ticket = auth.issueStreamTicket(session, 'terminal')
    jest.advanceTimersByTime(STREAM_TICKET_TTL_MS + 1)
    expect(() => auth.redeemStreamTicket(ticket, 'terminal')).toThrow(UnauthorizedException)
  })

  it('a revoked session takes its unused tickets with it', () => {
    const session = auth.issueSession(WANG)
    const ticket = auth.issueStreamTicket(session, 'terminal')
    auth.revoke(session)
    expect(() => auth.redeemStreamTicket(ticket, 'terminal')).toThrow(UnauthorizedException)
  })

  it('an expired session takes its unused tickets with it', () => {
    // Kept busy right up to its 24 h cap, then a ticket issued 30 s before the cap.
    const session = auth.issueSession(WANG)
    for (let h = 0; h < 23; h++) {
      jest.advanceTimersByTime(60 * 60 * 1000)
      auth.authenticate(session)
    }
    jest.advanceTimersByTime(60 * 60 * 1000 - 30_000)
    const ticket = auth.issueStreamTicket(session, 'terminal')
    jest.advanceTimersByTime(31_000)
    expect(() => auth.redeemStreamTicket(ticket, 'terminal')).toThrow(UnauthorizedException)
  })

  it('a session bearer is not a ticket', () => {
    const session = auth.issueSession(WANG)
    expect(() => auth.redeemStreamTicket(session, 'terminal')).toThrow(UnauthorizedException)
    // And trying it does not hurt the session.
    expect(auth.authenticate(session)).toMatchObject(WANG)
  })

  it('issues no ticket without a live session', () => {
    expect(() => auth.issueStreamTicket('nope', 'terminal')).toThrow(UnauthorizedException)
    expect(() => auth.issueStreamTicket(undefined, 'terminal')).toThrow(UnauthorizedException)
  })

  it('resolves the role at connect time, not at issue time', () => {
    const session = auth.issueSession({ username: 'p@de.example.com', role: 'Admin', side: 'DE' })
    const ticket = auth.issueStreamTicket(session, 'notifications')
    auth.updateProfile({ username: 'p@de.example.com', role: 'Viewer', side: 'DE' })
    expect(auth.redeemStreamTicket(ticket, 'notifications').role).toBe('Viewer')
  })

  it('drops expired tickets as new ones are issued', () => {
    const session = auth.issueSession(WANG)
    auth.issueStreamTicket(session, 'terminal')
    auth.issueStreamTicket(session, 'terminal')
    jest.advanceTimersByTime(STREAM_TICKET_TTL_MS + 1)
    auth.issueStreamTicket(session, 'terminal')
    expect(auth.streamTicketCount()).toBe(1)
  })
})

// A stream is not activity. An unattended tab whose notification stream keeps reconnecting must not
// keep its session alive past the idle limit: issuing and redeeming a ticket never slide it.
describe('AuthService stream tickets and the idle window', () => {
  const WANG = { username: 'wang', role: 'CN Developer', side: 'CN' as const }
  const HOUR = 60 * 60 * 1000
  let auth: AuthService

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-10-02T08:00:00Z') })
    auth = new AuthService()
  })
  afterEach(() => jest.useRealTimers())

  it('neither issuing nor redeeming a ticket slides the idle window', () => {
    const session = auth.issueSession(WANG)
    for (let i = 0; i < 9; i++) {
      jest.advanceTimersByTime(HOUR - 1)
      try {
        const ticket = auth.issueStreamTicket(session, 'notifications')
        auth.redeemStreamTicket(ticket, 'notifications')
      } catch {
        // past the idle limit
      }
    }
    expect(() => auth.authenticate(session)).toThrow(UnauthorizedException)
  })

  it('verifySession checks a session without sliding it', () => {
    const session = auth.issueSession(WANG)
    jest.advanceTimersByTime(7 * HOUR)
    expect(auth.verifySession(session)).toMatchObject({ username: 'wang' })
    jest.advanceTimersByTime(HOUR + 1)
    expect(() => auth.verifySession(session)).toThrow(UnauthorizedException)
  })

  it('a revoke leaves none of the session tickets behind', () => {
    const session = auth.issueSession(WANG)
    const other = auth.issueSession(WANG)
    auth.issueStreamTicket(session, 'terminal')
    auth.issueStreamTicket(session, 'notifications')
    auth.issueStreamTicket(other, 'terminal')
    auth.revoke(session)
    expect(auth.streamTicketCount()).toBe(1)
  })

  // A client stuck asking for tickets cannot grow the table: each session holds a few live tickets
  // at most, and the oldest goes first.
  it('keeps at most STREAM_TICKETS_PER_SESSION live tickets per session, evicting the oldest', () => {
    const session = auth.issueSession(WANG)
    const first = auth.issueStreamTicket(session, 'terminal')
    for (let i = 0; i < STREAM_TICKETS_PER_SESSION; i++) auth.issueStreamTicket(session, 'terminal')
    expect(auth.streamTicketCount()).toBe(STREAM_TICKETS_PER_SESSION)
    expect(() => auth.redeemStreamTicket(first, 'terminal')).toThrow(UnauthorizedException)
  })
})

// The browser signs a user out on a 401 only when it says the SESSION is gone; any other 401 (a
// stream ticket, an artifact token, a route's own refusal) must not log anybody out. So every
// refusal of the session itself carries a code the client can tell apart.
describe('AuthService: a refused session says so', () => {
  function bodyOf(fn: () => unknown): Record<string, unknown> {
    try {
      fn()
    } catch (err) {
      return (err as UnauthorizedException).getResponse() as Record<string, unknown>
    }
    throw new Error('did not throw')
  }

  it('marks a missing, unknown or expired session as session-invalid', () => {
    const auth = new AuthService()
    expect(bodyOf(() => auth.authenticate(undefined))).toMatchObject({
      statusCode: 401,
      code: 'session-invalid',
      message: 'Authentication required',
    })
    expect(bodyOf(() => auth.authenticate('nope')).code).toBe('session-invalid')
    expect(bodyOf(() => auth.verifySession('nope')).code).toBe('session-invalid')
  })
})

describe('AuthService: a refused stream ticket is not a gone session', () => {
  it('carries no session-invalid code', () => {
    const auth = new AuthService()
    try {
      auth.redeemStreamTicket('not-a-ticket', 'terminal')
      throw new Error('did not throw')
    } catch (err) {
      expect(err).toBeInstanceOf(UnauthorizedException)
      const body = (err as UnauthorizedException).getResponse() as Record<string, unknown>
      expect(body.code).toBeUndefined()
    }
  })
})

// A session is mirrored to a store as its hash and picked up again by the next process.
describe('AuthService session persistence', () => {
  const WANG = { username: 'wang', role: 'CN Developer', side: 'CN' as const }
  const HOUR = 60 * 60 * 1000
  let store: InMemorySessionStore

  const boot = async () => {
    const svc = new AuthService(store)
    await svc.onApplicationBootstrap()
    return svc
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-10-01T08:00:00Z') })
    store = new InMemorySessionStore()
  })

  afterEach(() => jest.useRealTimers())

  it('keeps a session across a restart and stores only the token hash', async () => {
    const first = await boot()
    const token = first.issueSession(WANG)
    expect([...store.rows.keys()]).toEqual([sha256Hex(token)])
    expect(JSON.stringify([...store.rows.values()])).not.toContain(token)
    jest.advanceTimersByTime(HOUR)
    const second = await boot()
    expect(second.authenticate(token)).toMatchObject(WANG)
  })

  it('hands the store whole epoch milliseconds (the bigint columns refuse a fraction)', async () => {
    jest.useRealTimers()
    const svc = await boot()
    svc.issueSession(WANG)
    const [row] = [...store.rows.values()]
    expect(Number.isInteger(row.issuedAt)).toBe(true)
    expect(Number.isInteger(row.lastSeenAt)).toBe(true)
  })

  it('keeps the idle and absolute limits measured from the original times', async () => {
    const first = await boot()
    const idle = first.issueSession(WANG)
    jest.advanceTimersByTime(9 * HOUR)
    expect(() => first.authenticate(idle)).toThrow(UnauthorizedException)

    const token = first.issueSession(WANG)
    for (let i = 0; i < 4; i++) {
      jest.advanceTimersByTime(5 * HOUR)
      first.authenticate(token)
    }
    jest.advanceTimersByTime(5 * HOUR)
    // 25h after issue, kept warm: dead after a restart as well.
    expect(() => first.authenticate(token)).toThrow(UnauthorizedException)
    const second = await boot()
    expect(() => second.authenticate(token)).toThrow(UnauthorizedException)
    expect(store.rows.size).toBe(0)
  })

  it('persists the slid idle window', async () => {
    const first = await boot()
    const token = first.issueSession(WANG)
    jest.advanceTimersByTime(7 * HOUR)
    first.authenticate(token)
    jest.advanceTimersByTime(7 * HOUR)
    const second = await boot()
    expect(second.authenticate(token)).toMatchObject(WANG)
  })

  it('a logout is gone after a restart', async () => {
    const first = await boot()
    const token = first.issueSession(WANG)
    first.revoke(token)
    const second = await boot()
    expect(() => second.authenticate(token)).toThrow(UnauthorizedException)
  })

  it('a role change reaches the sessions after a restart', async () => {
    const first = await boot()
    const token = first.issueSession(WANG)
    first.updateProfile({ ...WANG, role: 'Viewer' })
    const second = await boot()
    expect(second.authenticate(token).role).toBe('Viewer')
  })

  it('revokeUser closes every session of that user, in memory and in the store', async () => {
    const first = await boot()
    const a = first.issueSession(WANG)
    const b = first.issueSession(WANG)
    const other = first.issueSession({ ...WANG, username: 'becker' })
    expect(first.revokeUser('wang')).toBe(2)
    for (const t of [a, b]) expect(() => first.authenticate(t)).toThrow(UnauthorizedException)
    expect(first.authenticate(other)).toMatchObject({ username: 'becker' })
    const second = await boot()
    expect(() => second.authenticate(a)).toThrow(UnauthorizedException)
    expect(second.authenticate(other)).toMatchObject({ username: 'becker' })
  })
})
