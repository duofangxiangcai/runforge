import { Controller, Get, Inject, Logger, ServiceUnavailableException } from '@nestjs/common'
import { appRole } from '../core/app-role'
import { Public } from '../core/governance/public.decorator'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { errorMessage } from '../core/util/error-message'

@Public('probe')
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name)

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get()
  check() {
    return { status: 'ok', service: 'example-workbench-backend', role: appRole() }
  }

  // Liveness check for the Postgres connection (team DB on pg15server2).
  @Get('db')
  async db() {
    try {
      await this.pool.query('select 1')
      // No database or schema name: this route is public, and those names are not for anonymous callers.
      return { status: 'ok' }
    } catch (err) {
      // A 503, so a monitor that reads the status code sees the outage. The driver's message stays
      // in the log: it can name hosts, users and databases, and this route is public.
      this.logger.error(`Database health check failed: ${errorMessage(err)}`)
      throw new ServiceUnavailableException({ status: 'error', message: 'database check failed' })
    }
  }
}
