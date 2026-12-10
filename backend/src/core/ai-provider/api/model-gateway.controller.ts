import { Body, Controller, Get, Inject, NotFoundException, Post, Req, Res } from '@nestjs/common'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Public } from '../../governance/public.decorator'
import { parseBody } from '../../http/zod-validation.pipe'
import { GatewayService, MODEL_GATEWAY } from '../gateway.service'
import {
  GATEWAY_CHAT_COMPLETIONS,
  GATEWAY_COUNT_TOKENS,
  GATEWAY_MESSAGES,
  MODEL_GATEWAY_ROUTE,
  PassthroughBodySchema,
  presentedToken,
  writeRefusal,
  type PassthroughWire,
} from '../passthrough'
import { GatewayRefusal } from '../refusal'
import type { TokenPayload } from '../tokens'

type PassthroughBody = ReturnType<typeof PassthroughBodySchema.parse>

/**
 * The gateway's pass-through routes (design P§3.2): OpenAI chat completions for opencode and the
 * inner panel, Anthropic Messages for claude-code. No session: each checks its own gateway token
 * (`aiw1.`, minted with the cut-over), BEFORE the body is parsed, so a caller without a valid token
 * learns nothing about its body. `token-invalid` books no ledger row (I-06); every later refusal does.
 * The body reader in `bootstrap.ts` caps the body at 8 MiB before this runs. Admission, the send and
 * the response are `GatewayService.forward`'s (Task 3.4).
 */
@Controller()
export class ModelGatewayController {
  constructor(@Inject(MODEL_GATEWAY) private readonly gateway: GatewayService) {}

  @Public('webhook-secret')
  @Post(`${MODEL_GATEWAY_ROUTE}/${GATEWAY_CHAT_COMPLETIONS}`)
  async chatCompletions(
    @Body() body: unknown,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const token = await this.authenticate('openai', req, res)
    if (!token) return
    await this.enter('openai', token, parseBody(PassthroughBodySchema, body), req, res)
  }

  @Public('webhook-secret')
  @Post(`${MODEL_GATEWAY_ROUTE}/${GATEWAY_MESSAGES}`)
  async messages(
    @Body() body: unknown,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const token = await this.authenticate('anthropic', req, res)
    if (!token) return
    await this.enter('anthropic', token, parseBody(PassthroughBodySchema, body), req, res)
  }

  /**
   * Claude Code's `messages/count_tokens` probe. Same token check and body reader as `messages`; the
   * answer is the gateway's own chars / 4 estimate (the one budgets use), so nothing goes upstream and
   * no ledger row is booked.
   */
  @Public('webhook-secret')
  @Post(`${MODEL_GATEWAY_ROUTE}/${GATEWAY_COUNT_TOKENS}`)
  async countTokens(
    @Body() body: unknown,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    if (!(await this.authenticate('anthropic', req, res))) return
    parseBody(PassthroughBodySchema, body)
    const input_tokens = Math.max(1, Math.ceil(JSON.stringify(body).length / 4))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ input_tokens }))
  }

  /**
   * Restart readiness (`scripts/ai-restart-ready.sh`): what a restart would cut. Loopback callers
   * only, anyone else (or anything that came through a proxy) gets the 404 of a build without it.
   */
  @Public('probe')
  @Get('ai/readiness')
  readiness(@Req() req: IncomingMessage) {
    const addr = req.socket.remoteAddress ?? ''
    const proxied = req.headers['x-forwarded-for'] || req.headers.forwarded
    if (proxied || !/^(::1$|(::ffff:)?127\.)/.test(addr)) throw new NotFoundException()
    return this.gateway.readiness()
  }

  private async authenticate(
    wire: PassthroughWire,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<TokenPayload | null> {
    const token = await this.gateway.authenticate(presentedToken(req.headers))
    if (!(token instanceof GatewayRefusal)) return token
    writeRefusal(res, wire, token)
    return null
  }

  private async enter(
    wire: PassthroughWire,
    token: TokenPayload,
    body: PassthroughBody,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const entry = await this.gateway.openPassthrough(wire, token, body.model)
    if (entry instanceof GatewayRefusal) {
      writeRefusal(res, wire, entry)
      return
    }
    await this.gateway.forward(wire, entry, body, req, res)
  }
}
