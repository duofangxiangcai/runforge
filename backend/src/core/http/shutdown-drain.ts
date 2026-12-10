import { BeforeApplicationShutdown, Injectable } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import type { Server } from 'node:http'

// `app.close()` ends in `server.close()`, which waits for every open connection. A long-lived
// response (the notification SSE stream, an MCP session stream) never ends by itself, so a
// SIGTERM with one such client connected left the process waiting indefinitely. This runs after
// every module's destroy hook and before Nest closes the server: whatever is still open at that
// point is a stream that has to be cut for the shutdown to finish.
@Injectable()
export class ShutdownDrain implements BeforeApplicationShutdown {
  constructor(private readonly host: HttpAdapterHost) {}

  beforeApplicationShutdown(): void {
    const server = this.host.httpAdapter?.getHttpServer() as Server | undefined
    server?.closeAllConnections?.()
  }
}
