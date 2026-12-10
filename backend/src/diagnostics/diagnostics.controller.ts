import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common'
import { z } from 'zod'
import { Access } from '../core/governance/access.decorator'
import { AuthService } from '../core/governance/auth.service'
import { parseBody } from '../core/http/zod-validation.pipe'
import { AccessCheckService } from './access-check.service'
import { DiagnosticsService } from './diagnostics.service'

const RunBody = z.object({ frontendCommit: z.string().max(64).optional() })

// Admin-only: read-only probes of the environment. No response carries a secret value.
@Access('admin')
@Controller('diagnostics')
export class DiagnosticsController {
  constructor(
    private readonly auth: AuthService,
    private readonly service: DiagnosticsService,
    private readonly accessCheck: AccessCheckService,
  ) {}

  @Post('run')
  @HttpCode(200)
  run(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.service.run(identity, parseBody(RunBody, body).frontendCommit)
  }

  // Everyone signed in may check their own access; there is no parameter that names another person.
  @Access('authenticated')
  @Post('me')
  @HttpCode(200)
  me(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    parseBody(z.object({}).strict(), body)
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.accessCheck.run(identity)
  }
}
