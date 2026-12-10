import { WorkerRoutesGuard } from '../core/app-role'
import { Body, Controller, Delete, Get, Headers, Param, Post, Put, UseGuards } from '@nestjs/common'
import { z } from 'zod'
import { AuthService } from '../core/governance/auth.service'
import type { Identity } from '../core/governance/identity'
import { parseBody } from '../core/http/zod-validation.pipe'
import { TerminalService } from './terminal.service'
import { Access } from '../core/governance/access.decorator'

// The terminal REST surface (DESIGN-0022 §Backend `apps/terminal`): owner-scoped profile CRUD, the
// out-of-band credential store, and the governed session close. Every route authenticates at the
// front of the envelope (deny-by-default) before touching the service.
//
// Sessions open only over the WebSocket upgrade (`terminal.gateway.ts`), which runs the governed open
// (limits, host-key verify, audit) and owns the session's lifecycle: idle timeout, heartbeat, close.

interface StoreCredentialBody {
  authRef: string
  kind?: 'password' | 'key'
  value: string
}

// `kind` stays `z.unknown()`: the handler below only ever treats it as `'password'` or falls back
// to `'key'` (a ternary, not a rejection), so a schema requiring the enum would reject a value that
// worked — silently — before this check existed. `authRef`/`value` are the crash: nothing
// downstream (`TerminalService.storeCredential`, `authRef.trim()`) survives either one being
// non-string.
const StoreCredentialBodySchema = z.object({
  authRef: z.string(),
  kind: z.unknown().optional(),
  value: z.string(),
})

// A blank id would close nothing and still answer `{ ok: true }`.
const CloseSessionBodySchema = z.object({ sessionId: z.string().trim().min(1) })

@UseGuards(WorkerRoutesGuard)
@Access('service-checked', 'profiles and credentials are owner-scoped in the store')
@Controller('terminal')
export class TerminalController {
  constructor(
    private readonly auth: AuthService,
    private readonly terminal: TerminalService,
  ) {}

  private identify(authorization?: string): Identity {
    return this.auth.authenticate(AuthService.bearer(authorization))
  }

  @Get('profiles')
  listProfiles(@Headers('authorization') authorization?: string) {
    return this.terminal.listProfiles(this.identify(authorization))
  }

  @Post('profiles')
  createProfile(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    return this.terminal.createProfile(this.identify(authorization), body, new Date().toISOString())
  }

  @Put('profiles/:id')
  updateProfile(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    return this.terminal.updateProfile(
      this.identify(authorization),
      id,
      body,
      new Date().toISOString(),
    )
  }

  @Delete('profiles/:id')
  async removeProfile(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    await this.terminal.removeProfile(this.identify(authorization), id)
    return { ok: true }
  }

  // Store a credential and get back its authRef only. The secret never round-trips to a client.
  @Post('credentials')
  storeCredential(
    @Body() body: StoreCredentialBody,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.identify(authorization)
    const valid = parseBody(StoreCredentialBodySchema, body)
    return this.terminal.storeCredential(
      identity,
      valid.authRef,
      { kind: valid.kind === 'password' ? 'password' : 'key', value: valid.value },
      new Date().toISOString(),
    )
  }

  // There is deliberately no HTTP route that OPENS a session: a session opened here would get a live
  // SSH channel that no WebSocket takes and nothing tears down (no idle timeout, no heartbeat), so it
  // would hold a PTY and a slot of the owner's session limit until restart. Sessions open only through
  // the WebSocket gateway, which owns the channel's lifecycle. Closing one by id stays available.
  @Post('session/close')
  async closeSession(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const identity = this.identify(authorization)
    const { sessionId } = parseBody(CloseSessionBodySchema, body)
    await this.terminal.closeSession(identity, sessionId)
    return { ok: true }
  }
}
