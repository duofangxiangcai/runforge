import { type DynamicModule, Module } from '@nestjs/common'
import { ThrottlerModule } from '@nestjs/throttler'
import { ClientReportThrottleGuard } from './client-report-throttle.guard'
import { LogsController, VICTORIALOGS_CLIENT, victoriaLogsClient } from './logs.controller'

@Module({})
export class LogsApiModule {
  /** Reads `loggingConfig()` when Nest builds the module, never at import time. */
  static forRoot(): DynamicModule {
    return {
      module: LogsApiModule,
      // 30 requests a minute per user on `POST client`; only that route carries the guard.
      imports: [ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 30 }] })],
      controllers: [LogsController],
      providers: [
        { provide: VICTORIALOGS_CLIENT, useFactory: victoriaLogsClient },
        ClientReportThrottleGuard,
      ],
    }
  }
}
