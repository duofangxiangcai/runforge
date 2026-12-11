import {
  Controller,
  Headers,
  HttpCode,
  Inject,
  Optional,
  Param,
  Put,
  Req,
  Res,
} from '@nestjs/common'
import type { Readable } from 'node:stream'
import { Public } from '../../core/governance/public.decorator'
import { authorizeRunnerCall } from '../../runner/rnr/server/attempt-tokens'
import { HltService } from '../hlt/hlt.service'
import { ARTIFACT_CLASSES, type ArtifactClass, ArtifactStore } from './artifact.store'
import { STORAGE_RETRY_AFTER_S } from './storage-full'

// The runner-token check is MGW's (`verifyScopedToken(bearer, 'upload')`, STO §2, integration R12).
// MGW binds this token; until it does, every upload is refused 401 (default deny), never accepted.
export const RUNNER_TOKEN_VERIFIER = Symbol('RUNNER_TOKEN_VERIFIER')
export interface RunnerTokenVerifier {
  verifyScopedToken(
    bearer: string,
    scope: 'upload',
  ): Promise<{ attemptId: string; runId: string; ticketRef?: string } | null>
}

interface Reply {
  status(code: number): Reply
  setHeader(k: string, v: string): Reply
  json(body: unknown): void
}

// RNR upload (STO §2, integration R15): PUT /api/v1/attempts/{attemptId}/artifacts/{class}/{name},
// header Content-SHA256, optional X-Harness-Phase (default 'main') and X-Harness-Unit.
// 201 stored, 401 bad token, 403 attempt mismatch, 422 credential-shaped, 507/503 + Retry-After full.
@Public('attempt-token')
@Controller('v1/attempts')
export class ArtifactUploadController {
  constructor(
    private readonly store: ArtifactStore,
    @Optional()
    @Inject(RUNNER_TOKEN_VERIFIER)
    private readonly verifier: RunnerTokenVerifier | null,
    @Optional() private readonly hlt: HltService | null,
  ) {}

  @Put(':attemptId/artifacts/:class/:name')
  @HttpCode(201)
  async upload(
    @Param('attemptId') attemptId: string,
    @Param('class') cls: string,
    @Param('name') name: string,
    @Headers() headers: Record<string, string | undefined>,
    @Req() req: Readable,
    @Res() res: Reply,
  ): Promise<void> {
    // The one runner guard (RNR's): 401 bad token, 403 another Attempt's token — a 403 is a security alert, as on the
    // runner endpoints (a Pod presenting a token for an Attempt it does not run).
    const v = this.verifier
    const claim = await authorizeRunnerCall(
      {
        verify: async (b) => {
          const c = v ? await v.verifyScopedToken(b, 'upload') : null
          return c
            ? { ok: true as const, ...c }
            : { ok: false as const, refusal: 'token-invalid' as const }
        },
      },
      headers.authorization,
      'upload',
      attemptId,
    )
    if (!claim.ok) {
      if (claim.status === 403)
        void this.hlt
          ?.raise('runner-auth', 'cross-attempt', {
            tokenAttempt: claim.tokenAttemptId,
            pathAttempt: attemptId,
          })
          ?.catch(() => undefined)
      return res.status(claim.status).json({ statusCode: claim.status, message: claim.message })
    }
    if (!ARTIFACT_CLASSES.includes(cls as ArtifactClass)) {
      return res.status(400).json({ statusCode: 400, message: `unknown artifact class ${cls}` })
    }
    const result = await this.store.put({
      attemptId,
      runId: claim.runId,
      ticketRef: claim.ticketRef,
      phase: headers['x-harness-phase'] ?? 'main',
      unit: headers['x-harness-unit'],
      name,
      class: cls as ArtifactClass,
      body: req,
      expectedHash: headers['content-sha256'],
      contentLength: Number(headers['content-length']) || 0,
    })
    if (result.kind === 'stored') return res.status(201).json(result.ref)
    if (result.kind === 'refused')
      return res.status(422).json({ statusCode: 422, reason: result.reason, name: result.name })
    const status =
      result.reason === 'core/store:quota-full'
        ? 507
        : result.reason === 'core/store:disk-pressure'
          ? 503
          : result.reason === 'core/store:hash-mismatch'
            ? 409
            : 500
    if (status === 507 || status === 503)
      res.setHeader('Retry-After', String(STORAGE_RETRY_AFTER_S))
    res.status(status).json({ statusCode: status, reason: result.reason })
  }
}
