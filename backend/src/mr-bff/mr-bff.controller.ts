import { Body, Controller, Get, Headers, Param, Post } from '@nestjs/common'
import { z } from 'zod'
import { AuthService } from '../core/governance/auth.service'
import type { Identity } from '../core/governance/identity'
import { parseBody } from '../core/http/zod-validation.pipe'
import { MrBffService } from './mr-bff.service'
import { Access } from '../core/governance/access.decorator'

interface CommentBody {
  body: string
}

// The handler reads `body?.body ?? ''`. That already reduces every one of these to `''` today,
// without crashing: a non-object outer body (`null`, a string, an array, a number — `.body` on any
// of those is `undefined`, never a throw), and a missing/`null` `body.body` (`?? ''` catches `null`
// too, not only `undefined`). So none of those may be rejected here — only a `body.body` that IS
// present and is neither a string nor `null`/`undefined` (`{"body": 123}`, `{"body": [1,2]}`, ...),
// which today reaches `MrBffService.comment` unstringified and crashes there on `.trim()`.
const CommentBodySchema = z.custom<{ body?: string | null } | undefined>(
  (v) => {
    if (v === null || typeof v !== 'object') return true
    const b = (v as { body?: unknown }).body
    return b === undefined || b === null || typeof b === 'string'
  },
  { message: 'body: expected a string' },
)

// The /api/mr BFF face. Authenticates at the front of the governance envelope (deny-by-default); the
// principal is resolved from the bearer — the client never sends an identity, so attribution can't be
// forged. Reads use the acting user's GitLab PAT; the one write is the bounded `mr.comment`.
@Controller('mr')
export class MrController {
  constructor(
    private readonly auth: AuthService,
    private readonly mr: MrBffService,
  ) {}

  private identify(authorization?: string): Identity {
    return this.auth.authenticate(AuthService.bearer(authorization))
  }

  @Get('merge_requests')
  list(@Headers('authorization') authorization?: string) {
    return this.mr.list(this.identify(authorization))
  }

  // `:project` is the URL-encoded GitLab project path (e.g. `example%2Fbilling`); the frontend encodes it
  // with encodeURIComponent, NestJS decodes the segment back to `workbench-demo/billing`. (Verified: encoded-slash
  // segments route correctly to a single param.)
  @Get('merge_requests/:project/:iid')
  get(
    @Param('project') project: string,
    @Param('iid') iid: string,
    @Headers('authorization') authorization?: string,
  ) {
    return this.mr.get(this.identify(authorization), project, iid)
  }

  @Access('authenticated')
  @Post('merge_requests/:project/:iid/comment')
  comment(
    @Param('project') project: string,
    @Param('iid') iid: string,
    @Body() body: CommentBody,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.identify(authorization)
    const valid = parseBody(CommentBodySchema, body)
    return this.mr.comment(identity, project, iid, valid?.body ?? '')
  }
}
