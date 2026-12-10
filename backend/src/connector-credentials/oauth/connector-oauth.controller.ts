import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common'
import type { Request, Response } from 'express'
import { z } from 'zod'
import { AuthService } from '../../core/governance/auth.service'
import { Public } from '../../core/governance/public.decorator'
import { flowCookieOptions } from '../../core/http/flow-cookie'
import { parseBody } from '../../core/http/zod-validation.pipe'
import { loadOidcConfig } from '../../auth/oidc/oidc.config'
import { isConnectorId, type ConnectorId } from '../connector-access.service'
import {
  ConnectorOAuthService,
  type CallbackQuery,
  type ChainReason,
} from './connector-oauth.service'
import { Access } from '../../core/governance/access.decorator'

// One cookie per connector, so a Connect in a second tab does not overwrite the first tab's flow of
// another connector.
const flowCookie = (connector: ConnectorId) => `connector_oauth_flow_${connector}`

// As the OIDC flow cookie (core/http/flow-cookie.ts); connector callbacks share OIDC_REDIRECT_URI's origin.
const cookieOpts = () => flowCookieOptions(loadOidcConfig(process.env).redirectUri)

const ChainBody = z.object({
  returnTo: z.string(),
  only: z.enum(['gitlab', 'erpnext']).optional(),
})

const CallbackQuerySchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
})

// The connect chain's REST face (design §4). `chain` and `outcomes` are the signed-in person's own;
// the callback is reached by the system's redirect and carries no bearer, so it authenticates by the
// flow cookie and the flow's state alone, and the person it acts for is the flow's.
@Controller('connectors/oauth')
export class ConnectorOAuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly oauth: ConnectorOAuthService,
  ) {}

  @Access('authenticated')
  @Post('chain')
  @HttpCode(200)
  async chain(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
    @Headers('authorization') authorization?: string,
  ): Promise<{ url: string | null; reason?: ChainReason }> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const { returnTo, only } = parseBody(ChainBody, body)
    const step = await this.oauth.chain(identity, returnTo, only)
    if (step.flowId && step.connector)
      res.cookie(flowCookie(step.connector), step.flowId, cookieOpts())
    return step.reason ? { url: step.url, reason: step.reason } : { url: step.url }
  }

  @Get('outcomes')
  outcomes(@Headers('authorization') authorization?: string) {
    return this.oauth.outcomes(this.auth.authenticate(AuthService.bearer(authorization)).username)
  }

  // Redirect handler without passthrough: it ends the response itself. A malformed query is read as
  // carrying no state, so it is a state mismatch and the chain moves on rather than dead-ending.
  @Public('login')
  @Get(':connector/callback')
  async callback(
    @Param('connector') connector: string,
    @Query() query: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    let parsed: CallbackQuery = {}
    try {
      parsed = parseBody(CallbackQuerySchema, query)
    } catch {
      // parsed stays empty
    }
    const cookie = isConnectorId(connector) ? flowCookie(connector) : undefined
    const flowId = cookie ? (req.cookies?.[cookie] as string | undefined) : undefined
    const out = await this.oauth.callback(connector, flowId, parsed)
    if (cookie && !out.keepCookie) res.clearCookie(cookie, cookieOpts())
    if (out.next) res.cookie(flowCookie(out.next.connector), out.next.flowId, cookieOpts())
    res.redirect(out.redirect)
  }
}
