import { Body, Controller, Get, Headers, Inject, Optional, Param, Post, Res } from '@nestjs/common'
import { Public } from '../../../core/governance/public.decorator'
import { HltService } from '../../../edges/hlt/hlt.service'
import {
  RESULT_VERSION,
  type Heartbeat,
  type ResultCall,
  type VerdictKeyRequest,
} from '../contract'
import { MODEL_GATEWAY_V2, type ModelGateway } from '../../../runtime/mgw/mgw.types'
import { authorizeRunnerCall, type TokenScope, type TokenVerifier } from './attempt-tokens'
import {
  RUNNER_ATTEMPT_HANDLER,
  type BoundAttempt,
  type HandlerReply,
  type RunnerAttemptHandler,
} from './runner-attempt.port'

interface Reply {
  status(code: number): Reply
  setHeader(k: string, v: string): Reply
  json(body: unknown): void
  end(): void
}

const ACCEPTED_VERSIONS = new Set([RESULT_VERSION - 1, RESULT_VERSION]) // FF-15

// The :3002 runner endpoints (VEX §2.3, §9.13): every call carries the Attempt's runner token; the
// model-only token is refused (401), a token for another Attempt is refused (403, security alert).
// Uploads (bundle, transcript, checkpoints, check outputs) go to STO's PUT …/artifacts, whose verifier
// (RUNNER_TOKEN_VERIFIER) RnrServerModule binds to the same MGW guard.
@Public('attempt-token')
@Controller('v1/attempts')
export class RunnerEndpointsController {
  private readonly verifier: TokenVerifier

  constructor(
    private readonly hlt: HltService,
    // The guard is MGW's verifyScopedToken (integration R12): it also revokes once the Attempt or Run ended.
    @Inject(MODEL_GATEWAY_V2) mgw: Pick<ModelGateway, 'verifyScopedToken'>,
    @Optional()
    @Inject(RUNNER_ATTEMPT_HANDLER)
    private readonly handler: RunnerAttemptHandler | null,
  ) {
    this.verifier = { verify: (b, s) => mgw.verifyScopedToken(b, s) }
  }

  @Post(':attemptId/started')
  started(
    @Param('attemptId') id: string,
    @Headers('authorization') auth: string,
    @Body() body: { podName: string; startedAt: string },
    @Res() res: Reply,
  ) {
    return this.handle(id, auth, 'heartbeat', res, (h, a) => h.started(a, body))
  }

  @Post(':attemptId/heartbeat')
  heartbeat(
    @Param('attemptId') id: string,
    @Headers('authorization') auth: string,
    @Body() body: Heartbeat,
    @Res() res: Reply,
  ) {
    return this.handle(id, auth, 'heartbeat', res, (h, a) => h.heartbeat(a, body))
  }

  @Get(':attemptId/ping')
  ping(@Param('attemptId') id: string, @Headers('authorization') auth: string, @Res() res: Reply) {
    return this.handle(id, auth, 'heartbeat', res, (h, a) => h.ping(a))
  }

  @Get(':attemptId/mount')
  mount(@Param('attemptId') id: string, @Headers('authorization') auth: string, @Res() res: Reply) {
    return this.handle(id, auth, 'heartbeat', res, (h, a) => h.mount(a))
  }

  @Post(':attemptId/verdict-keys')
  verdictKeys(
    @Param('attemptId') id: string,
    @Headers('authorization') auth: string,
    @Body() body: VerdictKeyRequest,
    @Res() res: Reply,
  ) {
    return this.handle(id, auth, 'heartbeat', res, (h, a) =>
      ACCEPTED_VERSIONS.has(body?.schemaVersion)
        ? h.verdictKeys(a, body)
        : Promise.resolve({ status: 400, body: { message: 'schemaVersion' } }),
    )
  }

  @Post(':attemptId/tools/:input')
  tool(
    @Param('attemptId') id: string,
    @Param('input') input: string,
    @Headers('authorization') auth: string,
    @Body() body: { args?: unknown },
    @Res() res: Reply,
  ) {
    return this.handle(id, auth, 'heartbeat', res, (h, a) => h.tool(a, input, body?.args))
  }

  @Post(':attemptId/result')
  result(
    @Param('attemptId') id: string,
    @Headers('authorization') auth: string,
    @Body() body: ResultCall,
    @Res() res: Reply,
  ) {
    return this.handle(id, auth, 'result', res, (h, a) => {
      const okBody =
        ACCEPTED_VERSIONS.has(body?.schemaVersion) &&
        typeof body.artifactRef === 'string' &&
        /^[0-9a-f]{64}$/.test(body.sha256 ?? '')
      return okBody
        ? h.result(a, body)
        : Promise.resolve({
            status: 400,
            body: { message: 'result body { schemaVersion, artifactRef, sha256 }' },
          })
    })
  }

  private async handle(
    pathId: string,
    authorization: string | undefined,
    scope: TokenScope,
    res: Reply,
    call: (h: RunnerAttemptHandler, a: BoundAttempt) => Promise<HandlerReply>,
  ): Promise<void> {
    const g = await authorizeRunnerCall(this.verifier, authorization, scope, pathId)
    if (!g.ok) {
      if (g.status === 403)
        void this.hlt.raise('runner-auth', 'cross-attempt', {
          tokenAttempt: g.tokenAttemptId,
          pathAttempt: pathId,
        })
      return res.status(g.status).json({ statusCode: g.status, message: g.message })
    }
    if (!this.handler) {
      // VEX not bound: the runner backs off and lingers rather than losing anything.
      res.setHeader('Retry-After', '60')
      return res.status(503).json({ statusCode: 503, message: 'attempt handler not bound' })
    }
    const r = await call(this.handler, {
      attemptId: g.attemptId,
      runId: g.runId,
      ...(g.ticketRef ? { ticketRef: g.ticketRef } : {}),
    })
    if (r.body === undefined) return res.status(r.status).end()
    res.status(r.status).json(r.body)
  }
}
