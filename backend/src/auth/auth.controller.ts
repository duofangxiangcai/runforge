import {
  Body,
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Optional,
  Post,
  Res,
  UnauthorizedException,
} from '@nestjs/common'
import type { Response } from 'express'
import { z } from 'zod'
import { AuthAccountStore } from '../core/governance/auth-account.store'
import { Public } from '../core/governance/public.decorator'
import { AuthService, STREAM_KINDS, STREAM_TICKET_TTL_MS } from '../core/governance/auth.service'
import { LoginThrottle } from './login-throttle'
import { localLoginEnabled } from './local-login'
import { loadOidcConfig } from './oidc/oidc.config'
import { parseBody } from '../core/http/zod-validation.pipe'
import { userRef } from '../core/logging/user-ref'

// L-0112: `@Body()` is raw `JSON.parse` output (no global ValidationPipe), so these schemas are the
// only shape check either handler gets. Both fields of a login stay optional: a missing field is a
// failed login (401, see below), while a field of the wrong type is a malformed request (400). An
// absent body reads as an empty one, as before.
const LoginBodySchema = z
  .object({
    username: z.string().optional(),
    password: z.string().optional(),
  })
  .optional()

// The refusal names the field and the accepted kinds, never the value sent: `parseBody` echoes no
// value, where the hand-written check used to interpolate the requested kind into the message.
const StreamTicketBodySchema = z.object({ kind: z.enum(STREAM_KINDS) })

// The login face (DESIGN-0027 local-login). Validates a username/password against the persisted
// `auth_user` accounts, opens a server-side session and returns the signed-in user's public profile
// together with the session's bearer token. The token is random and expires (see AuthService); the
// password never round-trips back.
//
// Deny-by-default: any failure (unknown user, wrong password, missing field) is a single 401 with no
// field-level detail, so the response can't be used to enumerate accounts.
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name)

  // Per controller instance, which is per process (a singleton); see LoginThrottle for the ceiling.
  private readonly throttle = new LoginThrottle()

  // Read once at boot (see local-login.ts). `env` follows OidcService's pattern: not injected,
  // production reads `process.env`, tests pass a fake one.
  private readonly localLogin: boolean

  constructor(
    private readonly accounts: AuthAccountStore,
    private readonly auth: AuthService,
    @Optional() env: NodeJS.ProcessEnv = process.env,
  ) {
    this.localLogin = localLoginEnabled(env)
    if (!this.localLogin && !loadOidcConfig(env).enabled) {
      throw new Error(
        'LOCAL_LOGIN_ENABLED is false and OIDC_ENABLED is not true: no one could sign in',
      )
    }
  }

  @Public('login')
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Res({ passthrough: true }) res?: Response) {
    // Switched off, the route refuses before it reads anything: no body check, no throttle entry,
    // no password comparison. Every seeded or provisioned password is unusable while it is off.
    if (!this.localLogin) throw new ForbiddenException('Password sign-in is disabled')
    const valid = parseBody(LoginBodySchema, body)
    const username = valid?.username ?? ''
    // Before the password check, so a locked name gets no further guesses, right password included.
    const wait = this.throttle.retryAfterSeconds(username)
    if (wait > 0) {
      res?.setHeader('Retry-After', String(wait))
      throw new HttpException(
        'Too many failed logins, try again later',
        HttpStatus.TOO_MANY_REQUESTS,
      )
    }
    const user = await this.accounts.verify(username, valid?.password ?? '')
    if (!user) {
      // A failed attempt leaves a trace, so a guessing campaign is visible in the log. The account
      // is named by its pseudonym (userRef), never by name, and the password never appears.
      this.logger.warn({ userRef: userRef(username) }, 'login failed')
      this.throttle.recordFailure(username)
      throw new UnauthorizedException('Invalid username or password')
    }
    this.throttle.recordSuccess(username)
    return { ok: true, user, token: this.accounts.openSession(user) }
  }

  // Revokes the presented session. Answers the same whether or not the token named a live session,
  // so logout cannot be used to probe tokens; a caller with nothing to revoke is already logged out.
  @Public('login')
  @Post('logout')
  @HttpCode(200)
  logout(@Headers('authorization') authorization?: string): { ok: true } {
    this.auth.revoke(AuthService.bearer(authorization))
    return { ok: true }
  }

  // A ticket for one stream connection (the notification SSE, the terminal or debug-terminal
  // WebSocket). The browser cannot set a header on those, so it puts the ticket into their URL
  // instead of the session bearer: good once, for that kind of stream, for 60 seconds, and only
  // while the session that asked for it is live.
  @Public('stream-ticket')
  @Post('stream-ticket')
  @HttpCode(200)
  streamTicket(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ): { ticket: string; expiresInMs: number } {
    // Authenticated first, so an unauthenticated caller learns nothing about the valid kinds; and
    // without sliding the idle window, because asking for a stream ticket is not activity. The body
    // is validated only after that (`parseBody`, not a pipe, for exactly this order).
    this.auth.verifySession(AuthService.bearer(authorization))
    const { kind } = parseBody(StreamTicketBodySchema, body)
    return {
      ticket: this.auth.issueStreamTicket(AuthService.bearer(authorization), kind),
      expiresInMs: STREAM_TICKET_TTL_MS,
    }
  }
}
