import { Body, Controller, Delete, Get, Headers, Param, Post, Put, Query } from '@nestjs/common'
import { z } from 'zod'
import { AuthService } from '../core/governance/auth.service'
import type { Identity } from '../core/governance/identity'
import { parseBody } from '../core/http/zod-validation.pipe'
import { IntegrationSettingsService } from './integration-settings.service'
import { Access } from '../core/governance/access.decorator'

// confirmTokens: the setting keys of the 409's list (`settingKeys`) the Admin saw and confirmed; the
// write goes through only while it moves exactly these. The reset takes them comma-separated.
const SettingKeyList = z.array(z.string().min(1).max(100)).max(100)
const PutBody = z.object({ value: z.string(), confirmTokens: SettingKeyList.optional() })
const ResetQuery = z.object({
  confirmTokens: z
    .string()
    .max(5_000)
    .transform((v) => v.split(',').filter(Boolean))
    .pipe(SettingKeyList)
    .optional(),
})
const GroupParam = z.enum(['gitlab', 'erpnext'])
const LookupQuery = z
  .object({
    kind: z.enum(['groups', 'projects', 'branches']),
    search: z.string().default(''),
    project: z.string().trim().min(1).optional(),
  })
  .refine((q) => q.kind !== 'branches' || q.project !== undefined, {
    message: 'project is required for branches',
    path: ['project'],
  })

// Admin-only REST face of the integration settings. No response carries a secret value.
@Access('admin')
@Controller('integration-settings')
export class IntegrationSettingsController {
  constructor(
    private readonly auth: AuthService,
    private readonly service: IntegrationSettingsService,
  ) {}

  private identify(authorization?: string): Identity {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return identity
  }

  @Get()
  list(@Headers('authorization') authorization?: string) {
    this.identify(authorization)
    return this.service.list()
  }

  // Declared before the parameterised routes so `gitlab/lookup` is never read as a key.
  @Get('gitlab/lookup')
  lookup(@Query() query: unknown, @Headers('authorization') authorization?: string) {
    const identity = this.identify(authorization)
    const q = parseBody(LookupQuery, query)
    return this.service.lookup(identity, q.kind, q.search, q.project)
  }

  @Put(':key')
  save(
    @Param('key') key: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.identify(authorization)
    const k = this.service.key(key)
    const b = parseBody(PutBody, body)
    return this.service.save(identity, k, b.value, b.confirmTokens)
  }

  @Delete(':key')
  reset(
    @Param('key') key: string,
    @Query() query: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.identify(authorization)
    const k = this.service.key(key)
    return this.service.reset(identity, k, parseBody(ResetQuery, query).confirmTokens)
  }

  @Post('test/:group')
  test(@Param('group') group: string, @Headers('authorization') authorization?: string) {
    const identity = this.identify(authorization)
    return this.service.test(identity, parseBody(GroupParam, group))
  }
}
