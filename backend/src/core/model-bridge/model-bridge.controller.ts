import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Logger,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Request, Response } from 'express'
import { z } from 'zod'
import { parseBody } from '../http/zod-validation.pipe'
import { Public } from '../governance/public.decorator'
import { verifyGitlabWebhookToken } from '../gitlab/webhook-auth'
import {
  awaitBridgeAnswer,
  bridgeRequestOf,
  BridgeQueue,
  MODEL_BRIDGE_COMPLETIONS,
  MODEL_BRIDGE_DIR_ENV,
  MODEL_BRIDGE_ROUTE,
  MODEL_BRIDGE_TOKEN_ENV,
} from './model-bridge'

/** The longest one call may wait for the serving session. A caller's own deadline cuts it shorter. */
export const MODEL_BRIDGE_TIMEOUT_MS = 600_000
/**
 * How often a waiting call sends a sign of life. As a reasoning delta, not a comment: the caller
 * (`chat-stream.ts`) drops a stream that shows no model output 180 s after its headers, and a
 * whole panel round through the bridge took 158 s on its first measurement.
 */
export const MODEL_BRIDGE_HEARTBEAT_MS = 15_000

const sse = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`

/**
 * OpenAI-compatible chat completions over the model bridge (`model-bridge.ts`), for the panel's
 * lanes: the outer panel's `bridge/<model>` route and, behind the model gateway's `inner-review`
 * route, the Pod's inner panel. Attempt Pods reach the dev box on this port only.
 *
 * Its own bearer (`MODEL_BRIDGE_TOKEN`), deny-by-default: unset, every call is refused, because each
 * call spends the serving session's subscription.
 */
// The envelope of an OpenAI-style streamed chat completion, declared at the boundary. The finer
// rules (one system and one user message, plain-text content, a json_schema response format) stay
// in bridgeRequestOf, which answers each with its own reason.
const BridgeCompletionBodySchema = z.looseObject({
  model: z.string(),
  stream: z.boolean(),
  messages: z.array(z.looseObject({ role: z.string(), content: z.unknown() })),
  response_format: z.unknown().optional(),
  metadata: z.unknown().optional(),
})

@Public('webhook-secret')
@Controller(MODEL_BRIDGE_ROUTE)
export class ModelBridgeController {
  private readonly logger = new Logger(ModelBridgeController.name)
  private readonly queue = new BridgeQueue()

  constructor(private readonly config: ConfigService) {}

  @Post(MODEL_BRIDGE_COMPLETIONS)
  async complete(
    @Body() body: unknown,
    @Headers('authorization') auth: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const bearer = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined
    if (!verifyGitlabWebhookToken(this.config.get<string>(MODEL_BRIDGE_TOKEN_ENV), bearer))
      throw new UnauthorizedException('Invalid or missing bridge token')
    const dir = this.config.get<string>(MODEL_BRIDGE_DIR_ENV)
    if (!dir) throw new ServiceUnavailableException(`${MODEL_BRIDGE_DIR_ENV} is not configured`)
    const parsed = bridgeRequestOf(
      parseBody(BridgeCompletionBodySchema, body),
      new Date(),
      MODEL_BRIDGE_TIMEOUT_MS,
    )
    if (!parsed.ok) throw new BadRequestException(parsed.reason)
    const request = await this.queue.submit(dir, parsed.request, Date.now())
    if (request !== parsed.request)
      this.logger.log(`request ${parsed.request.id} shares the earlier ${request.id}`)

    // ponytail: a caller that goes away stops this wait only; the session still serves the request.
    // Add a cancel file to the protocol if abandoned requests start to cost real subscription use.
    const gone = new AbortController()
    req.on('close', () => gone.abort())
    res.status(200)
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-store')
    res.flushHeaders()
    const beat = setInterval(
      () => res.write(sse({ choices: [{ index: 0, delta: { reasoning: '.' } }] })),
      MODEL_BRIDGE_HEARTBEAT_MS,
    )
    const started = Date.now()
    try {
      const answer = await awaitBridgeAnswer(dir, request.id, Date.parse(request.deadline), {
        signal: gone.signal,
      })
      const took = Math.round((Date.now() - started) / 1000)
      if (answer.ok) {
        this.logger.log(`request ${request.id} (${request.model}) answered after ${took} s`)
        res.write(sse({ choices: [{ index: 0, delta: { content: answer.text } }] }))
        res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
      } else {
        this.logger.warn(
          `request ${request.id} (${request.model}) failed after ${took} s: ${answer.reason}`,
        )
        res.write(sse({ error: { code: 502, message: `model bridge: ${answer.reason}` } }))
      }
      res.write('data: [DONE]\n\n')
    } finally {
      clearInterval(beat)
      res.end()
    }
  }
}
