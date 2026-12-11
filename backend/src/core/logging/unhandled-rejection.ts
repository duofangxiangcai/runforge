import { Logger } from '@nestjs/common'
import { errorMessage } from '../util/error-message'

/**
 * Last-resort net: Node exits on an unhandled rejection by default. This logs it and keeps the API alive.
 * Background promises still carry their own `.catch`; this only stops one that slipped through from killing
 * every in-flight request. Returns the uninstall function.
 */
export function installUnhandledRejectionLogger(
  logger: Pick<Logger, 'error'> = new Logger('Process'),
): () => void {
  const on = (reason: unknown): void =>
    logger.error(
      `unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : errorMessage(reason)}`,
    )
  process.on('unhandledRejection', on)
  return () => {
    process.off('unhandledRejection', on)
  }
}
