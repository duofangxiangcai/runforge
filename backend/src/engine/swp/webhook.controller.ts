import {
  Controller,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
  Res,
  type RawBodyRequest,
} from '@nestjs/common'
import type { Request, Response } from 'express'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { Public } from '../../core/governance/public.decorator'
import { WEBHOOK_SOURCES, type WebhookSource } from './swp.types'
import { ingestWebhook, type WebhookVerifierLike } from './webhook-ingest'

// POST /api/hooks/{source} (SWP §2 ingestWebhook): 202 after one insert, 200 on a duplicate or older
// delivery (a body, not an error: GitLab disables a hook that keeps erroring), 401 on a bad token or
// signature, 400 on an unparsable body. Authenticated by the per-source secret, not a session.
@Public('webhook-secret')
@Controller('hooks')
export class WebhookController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    // EXT's WebhookVerifier (EXT §2.4), bound by name: the secrets never leave EXT.
    @Inject('EXT_WEBHOOK_VERIFIER') private readonly verifier: WebhookVerifierLike,
  ) {}

  @Post(':source')
  async ingest(
    @Param('source') source: string,
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
  ): Promise<void> {
    if (!WEBHOOK_SOURCES.includes(source as WebhookSource))
      throw new HttpException({ error: 'unknown source' }, 404)
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers))
      if (typeof v === 'string') headers[k.toLowerCase()] = v
    // rawBody is set by NestFactory({ rawBody: true }); without it HMAC sources fail closed (mismatch).
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}))
    const r = await ingestWebhook(this.pool, this.verifier, source as WebhookSource, headers, raw)
    if (r.status === 401 || r.status === 400) throw new HttpException({ error: r.reason }, r.status)
    if (r.status === 200) res.status(200).json({ accepted: true, deduped: true, reason: r.reason })
    else res.status(202).json({ accepted: true, inboxId: r.inboxId })
  }
}
