import { newTickId, withLogContext } from '../core/logging/log-context'
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { runsWorkerDrivers } from '../core/app-role'
import { FreshnessScanService } from '../core/kb/freshness/freshness-scan.service'

// Minutes between scans. Off unless set to a positive whole number: a scan reads git history on the
// server for every page that records code, so a deployment turns it on on purpose. Anything else is
// off rather than a default, because a typo that silently enabled it is the worse mistake.
export function parseScanMinutes(raw: string | undefined): number {
  const text = raw?.trim() ?? ''
  return /^[1-9]\d*$/.test(text) ? Number.parseInt(text, 10) : 0
}

// The timer, in the pattern of the knowledge refresh in `core/kb/kb.module.ts`: worker work
// (`APP_ROLE`), an unref'd interval, and a tick that never overlaps itself.
@Injectable()
export class FreshnessScanDriver implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(FreshnessScanDriver.name)
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(
    private readonly service: FreshnessScanService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    if (!runsWorkerDrivers()) return
    const minutes = parseScanMinutes(this.config.get<string>('KB_FRESHNESS_SCAN_MINUTES'))
    if (minutes === 0) return
    this.timer = setInterval(
      () => void withLogContext({ reqId: newTickId('kb-freshness') }, () => this.tick()),
      minutes * 60_000,
    )
    this.timer.unref()
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
  }

  // Public so a spec can drive a tick without a clock. Skipped when the last one is still running:
  // a slow repository must not stack scans on top of each other.
  async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      await this.service.run()
    } catch (error) {
      this.logger.warn(`Freshness scan failed: ${String(error)}`)
    } finally {
      this.running = false
    }
  }
}
