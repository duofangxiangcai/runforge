import {
  type CallHandler,
  Controller,
  type ExecutionContext,
  Get,
  Header,
  Injectable,
  type NestInterceptor,
  Res,
} from '@nestjs/common'
import { performance } from 'node:perf_hooks'
import type { Observable } from 'rxjs'
import { finalize } from 'rxjs/operators'
import { Public } from '../../core/governance/public.decorator'
import { HltService } from './hlt.service'

interface Reply {
  status(code: number): Reply
  json(body: unknown): void
}

// HLT §2 Probes, under the global prefix: /api/livez, /api/readyz, /api/startupz, /api/metrics.
@Public('probe')
@Controller()
export class HltProbesController {
  constructor(private readonly hlt: HltService) {}

  @Get('livez')
  livez(@Res() res: Reply): void {
    const l = this.hlt.livez()
    res.status(l.ok ? 200 : 503).json({ status: l.ok ? 'ok' : 'stalled', late: l.late })
  }

  @Get('readyz')
  readyz(@Res() res: Reply): void {
    const r = this.hlt.readyz()
    res.status(r.ok ? 200 : 503).json({ status: r.ok ? 'ready' : 'not-ready', missing: r.missing })
  }

  // Same condition as readyz; the startupProbe budget stays below the runner's 240 s window.
  @Get('startupz')
  startupz(@Res() res: Reply): void {
    this.readyz(res)
  }

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4')
  metrics(): string {
    return this.hlt.metrics()
  }
}

// Q-004: wb_http_request_seconds{route}, recorded for every controller route.
@Injectable()
export class HttpMetricsInterceptor implements NestInterceptor {
  constructor(private readonly hlt: HltService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle()
    const req = ctx.switchToHttp().getRequest<{ method?: string; route?: { path?: string } }>()
    const route = `${req.method ?? ''} ${req.route?.path ?? 'unmatched'}`
    const start = performance.now()
    return next
      .handle()
      .pipe(finalize(() => this.hlt.observeHttp(route, (performance.now() - start) / 1000)))
  }
}
