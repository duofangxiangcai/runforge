import {
  type DynamicModule,
  type MiddlewareConsumer,
  Module,
  type NestModule,
} from '@nestjs/common'
import { LoggerModule } from 'nestjs-pino'
import { appRole } from '../app-role'
import { buildLogDestination } from './log-destination'
import { logContextMiddleware } from './log-context'
import { loggingConfig } from './logging.config'
import { buildPinoHttpOptions } from './pino-options'
import { configureUserRefKey } from './user-ref'

const LOG_DESTINATION = Symbol('LOG_DESTINATION')

type LogDestination = ReturnType<typeof buildLogDestination>

@Module({})
export class LoggingModule implements NestModule {
  /** Reads `loggingConfig()` when Nest builds the module, never at import time. */
  static forRoot(): DynamicModule {
    return {
      module: LoggingModule,
      imports: [
        LoggerModule.forRootAsync({
          providers: [
            {
              provide: LOG_DESTINATION,
              useFactory: () => {
                const destination = buildLogDestination(loggingConfig(), appRole())
                // Nest calls this on shutdown: flush VictoriaLogs, end the file, stop the sweep.
                return { ...destination, onApplicationShutdown: () => destination.close() }
              },
            },
          ],
          inject: [LOG_DESTINATION],
          useFactory: (destination: LogDestination) => {
            configureUserRefKey(loggingConfig())
            return buildPinoHttpOptions(loggingConfig(), destination.stream)
          },
        }),
      ],
    }
  }

  // Every request gets its own log context before any guard or handler runs (same routes as
  // nestjs-pino's own middleware).
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(logContextMiddleware).forRoutes('{/*splat}')
  }
}
