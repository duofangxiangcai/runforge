import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  UnauthorizedException,
} from '@nestjs/common'
import { z } from 'zod'
import { Public } from '../../core/governance/public.decorator'
import { parseBody } from '../../core/http/zod-validation.pipe'
import { CAPACITY_PORT } from './cap.types'
import type { CapacityService } from './capacity.service'

const PollSchema = z.object({ held: z.array(z.string().max(64)).max(64) })

// The session host's one question (copied shape of the old harness/workspace session-host.controller):
// the attempts it holds go in; the answer is the next slot dispatch, wait, or exit, plus the held
// attempts CAP let go of (`cancel`). Every poll is the host's heartbeat. Authenticated by the host
// token CAP minted at creation (only its sha256 is stored); an attempt token never works here.
@Public('attempt-token')
@Controller('v1/session-hosts/:host')
export class SessionHostController {
  constructor(@Inject(CAPACITY_PORT) private readonly cap: CapacityService) {}

  @Post('next')
  @HttpCode(200)
  async next(
    @Param('host') host: string,
    @Headers('authorization') auth: string | undefined,
    @Body() body: unknown,
  ) {
    const token = auth?.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!token) throw new UnauthorizedException('missing host token')
    const poll = parseBody(PollSchema, body)
    const answer = await this.cap.hostPoll(host, token, poll.held)
    if (answer.kind === 'unauthorized')
      throw new UnauthorizedException('invalid session host token')
    return answer
  }
}
