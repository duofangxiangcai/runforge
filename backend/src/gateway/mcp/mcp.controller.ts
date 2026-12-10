import { WorkerRoutesGuard } from '../../core/app-role'
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Optional,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import type { Request, Response } from 'express'
import { McpBearerVerifier } from './mcp-bearer'
import { loginRequired } from './mcp-login'
import { McpSessionOwner, McpSessionRegistry } from './mcp-session.registry'
import type { Identity } from '../../core/governance/identity'
import { Public } from '../../core/governance/public.decorator'
import { assignLogContext } from '../../core/logging/log-context'
import { userRef } from '../../core/logging/user-ref'

// The MCP Streamable HTTP endpoint (Q4 ruling), under the existing global prefix → `/api/mcp`. Two
// stories share it: the Claude Code on John's laptop and the headless Claude Code inside a harness
// Pod are the same client, differing only in where identity comes from, who writes the config, and
// how it gets out to the network (design §1.1 / §6.1).
//
// ⚠️ Identity (WP-41.19): the developer lane (`/api/mcp`) knows who signs in, and `kb.document`
// requires a person once MCP_DOCUMENT_REQUIRES_LOGIN is switched on (off by default: a tokenless
// call runs as `mcp-service`, as before). Its READS need a person too unless MCP_READS_REQUIRE_LOGIN=false opts out,
// and open reads return documents the caller cannot see in the source system — **do not opt out
// on a deployment reachable by anyone outside the team** (design §11, first risk). The Pod lane
// (`/api/mcp/attempt`) holds no credential by design (Pods carry none): reads open, `kb.document`
// refused server-side. `buildMcpServer` serves only the knowledge axes, so the bounded-write relays
// are not reachable here at all.
//
// This controller is transport plumbing and nothing else. It does not filter tools, does not decide
// what a tool returns, and never reaches a tool except through `ToolGatewayService.invoke` far below
// it — MCP is a second transport onto the one governed front door, never a second door around it.
//
// Who may REACH it is a separate question with its own file: the endpoint is unauthenticated and
// needs no cookie, which is what made the app-wide `Access-Control-Allow-Origin: *` fully permissive
// here and nowhere else. See `mcp-access.ts` and the guard `bootstrap.ts` installs around it.
//
// **That guard closes the BROWSER, not the LAN, and does not claim to.** The Host allow-list is an
// anti-DNS-rebinding check, not authentication: a non-browser client sends whatever Host it likes.
// MEASURED — `curl -H 'Host: backend.default.svc:3001' http://<ip>:3001/api/mcp` completes the
// handshake and reads a document, because it sends no `Origin` at all and an MCP client legitimately
// does not. That is the §6 ruling working as designed, and it is why §11's first risk (real identity)
// is owed BEFORE this port is reachable from anything wider than the deployment's own network.

// The route segment, named once. `bootstrap.ts` builds the access guard's path from it plus
// GLOBAL_PREFIX, so the route this controller serves and the route the guard protects cannot drift
// apart — a rename here that did not reach the guard would silently unprotect the endpoint.
export const MCP_ROUTE = 'mcp'

@UseGuards(WorkerRoutesGuard)
@Controller(MCP_ROUTE)
export class McpController {
  constructor(
    private readonly sessions: McpSessionRegistry,
    // Absent in a test that builds the controller by hand, which then behaves as before sign-in existed.
    @Optional() private readonly bearer?: McpBearerVerifier,
  ) {}

  // RFC 9728 protected-resource metadata: where an MCP client finds the authorization server after
  // the 401 below. Empty-handed (404) while the lane has no OAuth configuration.
  @Public('mcp-person')
  @Get('oauth-protected-resource')
  resourceMetadata(@Req() req: Request, @Res() res: Response): void {
    const doc = this.bearer?.metadata(`${req.protocol}://${req.get('host')}`)
    if (!doc) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    res.json({ ...doc, bearer_methods_supported: ['header'] })
  }

  // Who the editor-route caller is. A presented credential that does not verify is answered 401 with
  // the metadata pointer (returns undefined and has already answered); no credential is a session
  // without a person, unless the call itself needs one (see below). The attempt routes never read a credential: a Pod holds none.
  private async person(req: Request, res: Response): Promise<Identity | null | undefined> {
    const caller = (await this.bearer?.identify(req.headers.authorization)) ?? { kind: 'none' }
    if (caller.kind === 'person') {
      // These routes skip AuthGuard, so the person's pseudonym is put on the request's lines here.
      assignLogContext({ userRef: userRef(caller.identity.username) })
      return caller.identity
    }
    // No credential: a session without a person, except for a call that needs one (`kb.document`
    // once MCP_DOCUMENT_REQUIRES_LOGIN is on, or any read unless MCP_READS_REQUIRE_LOGIN=false).
    // Those get the 401 that makes Claude Code
    // start the sign-in; `session.intent` and the handshake never do.
    if (caller.kind === 'none' && !loginRequired(req.body)) return null
    res
      .status(401)
      .setHeader(
        'WWW-Authenticate',
        `Bearer resource_metadata="${req.protocol}://${req.get('host')}/api/${MCP_ROUTE}/oauth-protected-resource"`,
      )
      .json({ error: 'invalid_token' })
    return undefined
  }

  @Public('mcp-person')
  @Post()
  async post(
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: unknown,
    @Headers('mcp-session-id') sessionId?: string,
  ): Promise<void> {
    const person = await this.person(req, res)
    if (person === undefined) return
    await this.dispatch(req, res, body, sessionId, { kind: 'editor' }, person)
  }

  // The harness's per-attempt route (design §4): the id a request carries here is what per-attempt
  // retrieval accounting keys on, so a request without one has nothing to be counted against.
  @Public('mcp-pod')
  @Post('attempt')
  async postAttempt(
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: unknown,
    @Headers('mcp-session-id') sessionId?: string,
    @Query('attempt') attemptId?: unknown,
  ): Promise<void> {
    if (!this.isValidAttemptId(attemptId)) {
      this.refuseMissingAttemptId(res)
      return
    }
    assignLogContext({ runId: `attempt:${attemptId}` })
    await this.dispatch(req, res, body, sessionId, { kind: 'agent', attemptId })
  }

  // The server→client notification stream.
  @Public('mcp-person')
  @Get()
  async get(
    @Req() req: Request,
    @Res() res: Response,
    @Headers('mcp-session-id') sessionId?: string,
  ): Promise<void> {
    await this.resumeEditor(req, res, sessionId)
  }

  @Public('mcp-pod')
  @Get('attempt')
  async getAttempt(
    @Req() req: Request,
    @Res() res: Response,
    @Headers('mcp-session-id') sessionId?: string,
    @Query('attempt') attemptId?: unknown,
  ): Promise<void> {
    // Same guard as `postAttempt` — GET resumes a session that was already opened under an owner, so
    // there is nothing here to key a fallback on either.
    await this.resumeAttempt(req, res, sessionId, attemptId)
  }

  // The client ending its own session. The transport's own DELETE handling closes it, which fires
  // the registry's `onclose` and removes it from the map — the cleanup is not duplicated here.
  @Public('mcp-person')
  @Delete()
  async delete(
    @Req() req: Request,
    @Res() res: Response,
    @Headers('mcp-session-id') sessionId?: string,
  ): Promise<void> {
    await this.resumeEditor(req, res, sessionId)
  }

  @Public('mcp-pod')
  @Delete('attempt')
  async deleteAttempt(
    @Req() req: Request,
    @Res() res: Response,
    @Headers('mcp-session-id') sessionId?: string,
    @Query('attempt') attemptId?: unknown,
  ): Promise<void> {
    // Same guard as `postAttempt`, for the same reason as `getAttempt`.
    await this.resumeAttempt(req, res, sessionId, attemptId)
  }

  // The shared body of `get` and `delete`: the person-authenticated editor resume.
  private async resumeEditor(req: Request, res: Response, sessionId?: string): Promise<void> {
    const person = await this.person(req, res)
    if (person === undefined) return
    await this.resume(req, res, sessionId, { kind: 'editor' }, person)
  }

  // The shared body of `getAttempt` and `deleteAttempt`: the attempt-id guard, then the agent resume.
  private async resumeAttempt(
    req: Request,
    res: Response,
    sessionId: string | undefined,
    attemptId: unknown,
  ): Promise<void> {
    if (!this.isValidAttemptId(attemptId)) {
      this.refuseMissingAttemptId(res)
      return
    }
    assignLogContext({ runId: `attempt:${attemptId}` })
    await this.resume(req, res, sessionId, { kind: 'agent', attemptId })
  }

  // Whether the query carries a USABLE attempt id — a single non-blank, bounded, printable string.
  //
  // `@Query()` hands back whatever the query parser produced, not necessarily a string, and a mere
  // `!== undefined && !== ''` check (fix round 1) let three shapes through: `?attempt=1&attempt=2`
  // parses to `['1', '2']` (an array, not undefined, not `''`); `?attempt[]=` parses to `['']` under
  // the extended (qs) parser Nest 10 defaults to — a blank id smuggled past the very check meant to
  // refuse blank ids; and `?attempt=%20%20` is the string `'   '`, which is not `===''` without a
  // trim. That is no longer merely untidy: this value is now a ledger key and the audit trail's
  // `attempt:<id>`, and it is what a session's stored owner is compared against — so `['1','2']`
  // reaching either would be an attempt id nobody can look up afterwards.
  //
  // Fix round 2: a non-blank string was still any non-blank string. This endpoint is unauthenticated
  // by standing design ruling, so that string is attacker-controlled input flowing into three places
  // with no bound of their own: a ledger key, the session's stored owner, and the audit trail's
  // `runId` (`attempt:<id>`, persisted to a `text` column in `audit.store.ts` with no length check),
  // plus two `logger.warn` calls in `mcp-server.factory.ts` that interpolate it verbatim. Before this
  // route existed that `runId` was a server-minted UUID; an unauthenticated caller now controls both
  // its content and its length, including a newline that would forge a second log line. Real attempt
  // ids are numeric (`AttemptContext.attemptId: number`), so the bound below is generous on shape
  // while still refusing anything that could not plausibly be one: at most 64 characters, and only
  // `[A-Za-z0-9_-]` — no whitespace, no control characters, no newline.
  //
  // A type predicate rather than a boolean-returning side-effecting method: it lets every caller
  // keep TypeScript's own narrowing on `attemptId` afterwards, so no `as string` cast is needed to
  // hand it to `dispatch`.
  private isValidAttemptId(attemptId: unknown): attemptId is string {
    return typeof attemptId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(attemptId)
  }

  private refuseMissingAttemptId(res: Response): void {
    res.status(400).json({
      jsonrpc: '2.0',
      error: { code: -32600, message: 'This endpoint requires an ?attempt= query parameter' },
      id: null,
    })
  }

  // `post()`'s body verbatim, generalized to accept who is opening the session — `post()` and
  // `postAttempt()` are the only two callers, and everything below is identical between them except
  // which owner a freshly opened session is stamped with.
  //
  // `owner` is also what the lookup below is scoped to (REVIEW FIX, previous task): the id a request
  // carries is only ever resolved against the pool the ROUTE implies, never against the other one. A
  // session opened on `/api/mcp` and replayed here with an `?attempt=` query — or the reverse — is
  // then simply not found, which falls straight into the existing 404 "start a new session" answer
  // below. No new error path: the not-found path already existed for expired and deleted sessions,
  // and a session that was never opened on this route reads as exactly that.
  //
  // The WHOLE owner goes to the registry, not just its kind, so the same not-found answer also covers
  // a session opened as one attempt and driven as another — the id it is charged and audited under is
  // the one it was opened with, and a request presenting a different one is not served (see
  // `McpSessionRegistry.get`).
  private async dispatch(
    req: Request,
    res: Response,
    body: unknown,
    sessionId: string | undefined,
    owner: McpSessionOwner,
    person: Identity | null = null,
  ): Promise<void> {
    const transport = this.sessions.get(sessionId, owner, person?.username)
    if (!transport) {
      if (sessionId) {
        // The client is holding a session we do not have: it was deleted, evicted, or the process
        // restarted. 404 is the spec's signal for exactly this, and a client receiving it MUST
        // start a new session with a fresh `initialize` — 400 would leave it stuck instead.
        gone(res, sessionId)
        return
      }
      if (!isInitializeRequest(body)) {
        // No session and no handshake: the client skipped `initialize`. Stateless does not work
        // here (see McpSessionRegistry), so silently minting a session it would not keep would only
        // move the failure one request later.
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'No valid MCP session — send initialize first' },
          id: null,
        })
        return
      }
      const opened = await this.sessions.open(owner, person ?? undefined)
      try {
        await opened.handleRequest(req, res, body)
      } finally {
        // A handshake the transport itself refused (its own Host/Origin check answers 403 from
        // inside `handleRequest`) never reaches `onsessioninitialized`, so nothing registered this
        // transport and nothing else will ever close it. See `discardIfUnopened` for the measurement.
        await this.sessions.discardIfUnopened(opened)
      }
      return
    }
    // The third argument is the body Nest's json parser has ALREADY consumed. Without it the
    // transport reads a stream that has been drained and the request hangs (spike: must be passed).
    await transport.handleRequest(req, res, body)
  }

  // GET and DELETE are identical in what they require of us: an existing session, or an answer that
  // tells the client which of the two things went wrong. Both routes share this because a session's
  // owner is fixed when it is opened — resuming it only has to say who the calling ROUTE is
  // (`get`/`delete` pass the editor, `getAttempt`/`deleteAttempt` pass the attempt they were called
  // with), which is what stops a session opened on the other route, or as another attempt, from being
  // resumable here (see `dispatch` above).
  //
  // The attempt id matters on these two verbs as much as on POST: a DELETE that could name any
  // attempt would let one caller end another attempt's session, and a GET would attach it to the
  // wrong notification stream.
  private async resume(
    req: Request,
    res: Response,
    sessionId: string | undefined,
    owner: McpSessionOwner,
    person: Identity | null = null,
  ): Promise<void> {
    const transport = this.sessions.get(sessionId, owner, person?.username)
    if (!transport) {
      if (sessionId) {
        gone(res, sessionId)
        return
      }
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Missing mcp-session-id header' },
        id: null,
      })
      return
    }
    await transport.handleRequest(req, res)
  }
}

// Never echoes the id back into the message body: it is client-supplied text on an unauthenticated
// endpoint, and the status code is what the client acts on.
function gone(res: Response, _sessionId: string): void {
  res.status(404).json({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Unknown or expired MCP session — send initialize again' },
    id: null,
  })
}
