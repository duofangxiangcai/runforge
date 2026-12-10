import { Controller, Get, Res } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { Response } from 'express'
import * as http from 'node:http'
import type { Pool } from 'pg'
import { DatabaseModule } from '../db/database.module'
import { ShutdownDrain } from './shutdown-drain'

@Controller()
class StreamController {
  @Get('stream')
  stream(@Res() res: Response): void {
    res.set({ 'Content-Type': 'text/event-stream' })
    res.write(': open\n\n')
  }
}

const openSockets = (): number =>
  process.getActiveResourcesInfo().filter((r) => r === 'TCPSocketWrap' || r === 'TCPServerWrap')
    .length

function delay(ms: number): Promise<'timeout'> {
  return new Promise((resolve) => setTimeout(() => resolve('timeout'), ms).unref())
}

async function bootWithOpenStream(withDrain: boolean) {
  const mod = await Test.createTestingModule({
    controllers: [StreamController],
    providers: withDrain ? [ShutdownDrain] : [],
  }).compile()
  const app = mod.createNestApplication()
  await app.listen(0, '127.0.0.1')
  const { port } = app.getHttpServer().address() as { port: number }
  const agent = new http.Agent({ keepAlive: true })
  await new Promise<void>((resolve) => {
    http.get({ port, host: '127.0.0.1', path: '/stream', agent }, (res) => {
      res.on('data', () => resolve())
      res.on('error', () => undefined)
    })
  })
  return { app, agent }
}

describe('ShutdownDrain', () => {
  it('lets app.close() resolve while an SSE stream is open, and leaves no socket handle', async () => {
    const { app, agent } = await bootWithOpenStream(true)
    await expect(Promise.race([app.close().then(() => 'closed'), delay(3000)])).resolves.toBe(
      'closed',
    )
    agent.destroy()
    await delay(50)
    expect(openSockets()).toBe(0)
  })

  it('reproduces the hang without it: close() does not resolve with an open stream', async () => {
    const { app, agent } = await bootWithOpenStream(false)
    await expect(Promise.race([app.close().then(() => 'closed'), delay(1000)])).resolves.toBe(
      'timeout',
    )
    // cleanup so jest can exit
    ;(app.getHttpServer() as http.Server).closeAllConnections()
    agent.destroy()
  })
})

describe('DatabaseModule shutdown', () => {
  it('ends the pool exactly once on app shutdown', async () => {
    const pool = { ended: false, end: jest.fn(async () => undefined) }
    const dbModule = new DatabaseModule(pool as unknown as Pool, undefined as never)
    await dbModule.onApplicationShutdown()
    expect(pool.end).toHaveBeenCalledTimes(1)
    pool.ended = true
    await dbModule.onApplicationShutdown()
    expect(pool.end).toHaveBeenCalledTimes(1)
  })
})
