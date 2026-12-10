import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Optional,
  UnauthorizedException,
} from '@nestjs/common'
import { randomBytes } from 'node:crypto'
import { sha256Hex } from '../util/sha256'
import type { Identity } from './identity'
import { SESSION_STORE, type SessionStore } from './session.store'

// A session dies after this long without an authenticated request (sliding).
export const SESSION_IDLE_MS = 8 * 60 * 60 * 1000
// ...and this long after it was issued, however busy it is. The hard cap is what bounds a stolen
// token that its thief keeps warm.
export const SESSION_ABSOLUTE_MS = 24 * 60 * 60 * 1000
// 32 random bytes, base64url: 256 bits, not guessable and not derivable from anything a caller knows.
const SESSION_TOKEN_BYTES = 32

// A stream ticket: what the browser puts into the URL of an EventSource or a WebSocket, which can
// carry no header, instead of the session bearer. Good once, for one kind of stream, for this long.
export const STREAM_TICKET_TTL_MS = 60_000
export const STREAM_KINDS = ['notifications', 'terminal', 'debug-terminal'] as const
export type StreamKind = (typeof STREAM_KINDS)[number]
// Live tickets one session may hold at once; issuing another evicts its oldest. A client stuck
// asking for tickets cannot grow the table.
export const STREAM_TICKETS_PER_SESSION = 8

interface StreamTicket {
  // Hash of the session it was issued against: the principal is resolved through it at connect time,
  // so a revoked or expired session leaves its unused tickets worthless.
  sessionHash: string
  kind: StreamKind
  // Monotonic milliseconds (monotonicNow).
  expiresAt: number
}

// Idle and age are durations, so they run on a monotonic clock: a wall-clock step (NTP, a manual
// correction) must neither end live sessions nor extend them.
function monotonicNow(): number {
  return globalThis.performance.now()
}

// Every refusal of the session itself. The `code` lets a client tell "your session is gone" (sign
// out) from any other 401 (a stream ticket, an artifact token, a route's own refusal), and the message
// stays the same for every cause, so it still cannot be used to probe tokens.
export const SESSION_INVALID_CODE = 'session-invalid'

export function sessionInvalid(): UnauthorizedException {
  return new UnauthorizedException({
    statusCode: 401,
    message: 'Authentication required',
    error: 'Unauthorized',
    code: SESSION_INVALID_CODE,
  })
}

interface Session {
  username: string
  // Monotonic milliseconds (monotonicNow), never wall-clock time.
  issuedAt: number
  lastSeenAt: number
  // When lastSeenAt was last written to the store (monotonic): sliding is persisted at most once
  // per SESSION_TOUCH_PERSIST_MS, not on every request.
  persistedAt: number
}

// A restart forgets at most this much of a session's sliding idle window.
const SESSION_TOUCH_PERSIST_MS = 60_000

// The key a bearer is held under, in memory and in the store: only its hash, never the token.
function hashToken(token: string): string {
  return sha256Hex(token)
}

// Inbound authentication, the front of the governance envelope (DESIGN-0014-A): a client must
// present a valid token, which resolves to the principal carried in every CallContext for
// attribution/audit. Unauthenticated calls are rejected with no leak (REQ-0014 Story 6).
//
// A token is a server-side session: random, issued at login (local or SSO), held only in this
// process's memory and mirrored to the `auth_session` table (SessionStore) as its SHA-256 only, so a
// restart or a deploy signs nobody out. It expires after SESSION_IDLE_MS without use and
// SESSION_ABSOLUTE_MS after issue, and is revoked by logout. The session stores only WHO it belongs to. The role and the rest of the principal are looked up from the
// profile cache on every request, so a role recomputed at a later login (an SSO group change)
// reaches every open session of that user at once instead of waiting for it to expire.
//
// `authenticate()` stays synchronous on purpose: it is called inline from well over a hundred
// handlers, so the in-memory tables are authoritative for a live process and the store is a
// write-through mirror, read once at boot. A mirror write that fails is logged and the session
// simply does not survive the next restart. The profiles are rebuilt from the persisted rows.
@Injectable()
export class AuthService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AuthService.name)
  // Test seam only: a fixed token -> principal mapping that never expires. No production code path
  // registers anything here; a deployment gets its tokens from `issueSession` alone.
  private readonly fixed = new Map<string, Identity>()
  private readonly sessions = new Map<string, Session>()
  // username -> the principal as of that user's latest login.
  private readonly profiles = new Map<string, Identity>()
  private readonly tickets = new Map<string, StreamTicket>()
  private lastTicketPrune = 0

  // No store (a bare `new AuthService()` in a spec) is a process-local service, as before.
  constructor(@Optional() @Inject(SESSION_STORE) private readonly store?: SessionStore) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.store) return
    await this.store.ensureTable()
    await this.store.prune(Date.now(), SESSION_IDLE_MS, SESSION_ABSOLUTE_MS)
    const wall = Date.now()
    const mono = monotonicNow()
    for (const row of await this.store.load()) {
      if (wall - row.lastSeenAt > SESSION_IDLE_MS || wall - row.issuedAt > SESSION_ABSOLUTE_MS) {
        continue
      }
      this.sessions.set(row.tokenHash, {
        username: row.identity.username,
        issuedAt: mono - (wall - row.issuedAt),
        lastSeenAt: mono - (wall - row.lastSeenAt),
        persistedAt: mono,
      })
      this.profiles.set(row.identity.username, row.identity)
    }
  }

  // Fire and forget: the mirror never blocks or fails a request.
  private mirror(write: Promise<void> | undefined): void {
    write?.catch((err: unknown) =>
      this.logger.warn(`Could not mirror a session change to the store: ${String(err)}`),
    )
  }

  // Wall-clock epoch ms of a monotonic instant, for the store.
  private wall(monotonic: number): number {
    return Math.round(Date.now() - (monotonicNow() - monotonic))
  }

  // Seed a fixed token for a principal. TEST SEAM: specs use it to stand in for a signed-in user
  // without going through a login. Never call it from production code.
  register(token: string, identity: Identity): void {
    this.fixed.set(token, identity)
  }

  // Open a session for a principal that has just proved who it is (password check or SSO callback)
  // and return its token. Also records the principal as that user's current profile.
  issueSession(identity: Identity): string {
    if (!identity.username) {
      throw new Error('refusing to open a session for a principal without a user name')
    }
    const now = monotonicNow()
    this.pruneExpired(now)
    this.updateProfile(identity)
    const token = randomBytes(SESSION_TOKEN_BYTES).toString('base64url')
    const tokenHash = hashToken(token)
    this.sessions.set(tokenHash, {
      username: identity.username,
      issuedAt: now,
      lastSeenAt: now,
      persistedAt: now,
    })
    this.mirror(
      this.store?.save({
        tokenHash,
        identity: { ...identity },
        issuedAt: this.wall(now),
        lastSeenAt: this.wall(now),
      }),
    )
    return token
  }

  // Replace the current profile of a user (the role in particular). Every open session of that
  // user resolves to it from the next request on.
  updateProfile(identity: Identity): void {
    this.profiles.set(identity.username, { ...identity })
    this.mirror(this.store?.setIdentity({ ...identity }))
  }

  // Close every session of a user at once (the account was archived). Also its unused stream
  // tickets and its cached profile. Returns how many sessions were open.
  revokeUser(username: string): number {
    const hashes = [...this.sessions].filter(([, s]) => s.username === username).map(([h]) => h)
    for (const hash of hashes) this.dropSession(hash)
    this.profiles.delete(username)
    this.mirror(this.store?.removeForUser(username))
    return hashes.length
  }

  private dropSession(hash: string): boolean {
    for (const [ticket, entry] of this.tickets) {
      if (entry.sessionHash === hash) this.tickets.delete(ticket)
    }
    return this.sessions.delete(hash)
  }

  // Logout. Returns whether a live session was revoked; an unknown, expired or missing token is a
  // quiet no-op, so the answer cannot be used to probe tokens.
  revoke(token?: string): boolean {
    if (!token) return false
    const hash = hashToken(token)
    this.mirror(this.store?.remove(hash))
    return this.dropSession(hash)
  }

  // Issue a stream ticket against a live session (the caller authenticated with its bearer in the
  // Authorization header). Throws 401 like authenticate() when the session is not live. Does NOT
  // slide the session's idle window: a stream reconnecting in an unattended tab is not activity.
  issueStreamTicket(sessionToken: string | undefined, kind: StreamKind): string {
    this.verifySession(sessionToken)
    const now = monotonicNow()
    // Amortized: the whole table is swept at most once per ticket lifetime.
    if (now - this.lastTicketPrune > STREAM_TICKET_TTL_MS) {
      for (const [ticket, entry] of this.tickets) {
        if (entry.expiresAt < now) this.tickets.delete(ticket)
      }
      this.lastTicketPrune = now
    }
    const sessionHash = hashToken(sessionToken as string)
    const own = [...this.tickets].filter(([, entry]) => entry.sessionHash === sessionHash)
    // Map iteration is insertion order, so the first ones are the oldest.
    for (const [ticket] of own.slice(0, Math.max(0, own.length - STREAM_TICKETS_PER_SESSION + 1))) {
      this.tickets.delete(ticket)
    }
    const ticket = randomBytes(SESSION_TOKEN_BYTES).toString('base64url')
    this.tickets.set(ticket, {
      sessionHash,
      kind,
      expiresAt: now + STREAM_TICKET_TTL_MS,
    })
    return ticket
  }

  // Redeem a stream ticket at connect time: spent on the first attempt whatever the outcome, and
  // valid only for its own kind of stream, within its lifetime, while its session is live. The
  // principal is the session's as of now. Any failure is the same 401 as authenticate()'s; a session
  // bearer offered here is simply not a ticket.
  redeemStreamTicket(ticket: string | null | undefined, kind: StreamKind): Identity {
    const entry = ticket ? this.tickets.get(ticket) : undefined
    if (ticket) this.tickets.delete(ticket)
    if (entry?.kind !== kind || monotonicNow() > entry.expiresAt) {
      // A bad ticket is not a gone session: no session-invalid code, nobody is signed out for it.
      throw new UnauthorizedException('Authentication required')
    }
    // Not sliding either: connecting a stream is not activity.
    const identity = this.identityOf(entry.sessionHash, false)
    if (!identity) throw sessionInvalid()
    return { ...identity }
  }

  // Number of stream tickets held, live or not yet pruned. For tests and diagnostics.
  streamTicketCount(): number {
    return this.tickets.size
  }

  // Number of sessions held, live or not yet pruned. For tests and diagnostics.
  sessionCount(): number {
    return this.sessions.size
  }

  // Resolve a bearer token to its principal. Missing, unknown, revoked or expired token -> 401,
  // deny-by-default, with no detail that could distinguish the cases (no enumeration leak).
  authenticate(token?: string): Identity {
    const identity = token ? this.resolve(token) : undefined
    if (!identity) {
      throw sessionInvalid()
    }
    return { ...identity }
  }

  // authenticate() without sliding the idle window: for calls that are not the user's activity.
  verifySession(token?: string): Identity {
    const identity = token ? this.resolve(token, false) : undefined
    if (!identity) {
      throw sessionInvalid()
    }
    return { ...identity }
  }

  private resolve(token: string, slide = true): Identity | undefined {
    const fixed = this.fixed.get(token)
    if (fixed) return fixed
    return this.identityOf(hashToken(token), slide)
  }

  private identityOf(hash: string, slide: boolean): Identity | undefined {
    const session = this.sessions.get(hash)
    if (!session) return undefined
    const now = monotonicNow()
    if (this.expired(session, now)) {
      // Deleted, not merely refused: an expired session never comes back to life.
      this.sessions.delete(hash)
      this.mirror(this.store?.remove(hash))
      return undefined
    }
    const profile = this.profiles.get(session.username)
    if (!profile) return undefined
    if (slide) {
      session.lastSeenAt = now
      if (now - session.persistedAt > SESSION_TOUCH_PERSIST_MS) {
        session.persistedAt = now
        this.mirror(this.store?.touch(hash, this.wall(now)))
      }
    }
    return profile
  }

  private expired(session: Session, now: number): boolean {
    return (
      now - session.lastSeenAt > SESSION_IDLE_MS || now - session.issuedAt > SESSION_ABSOLUTE_MS
    )
  }

  private pruneExpired(now: number): void {
    for (const [hash, session] of this.sessions) {
      if (this.expired(session, now)) this.sessions.delete(hash)
    }
    this.mirror(this.store?.prune(Date.now(), SESSION_IDLE_MS, SESSION_ABSOLUTE_MS))
  }

  // Extract the bearer credential from an `Authorization: Bearer <token>` header, if present.
  static bearer(header?: string): string | undefined {
    if (!header) {
      return undefined
    }
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    return match ? match[1] : undefined
  }
}
