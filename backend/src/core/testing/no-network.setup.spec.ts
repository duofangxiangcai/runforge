import * as http from 'node:http'
import * as https from 'node:https'
import { request as undiciRequest } from 'undici'

describe('no-network guard', () => {
  let server: http.Server
  let port: number

  beforeAll(async () => {
    server = http.createServer((_req, res) => res.end('ok'))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as { port: number }).port
  })
  afterAll(() => new Promise<void>((r) => server.close(() => r())))

  it('refuses fetch to a public host, naming it', async () => {
    await expect(fetch('https://openrouter.ai/api/v1/models')).rejects.toThrow(/openrouter\.ai/)
  })

  it('refuses https.request and http.get to a public host', () => {
    expect(() => https.request('https://openrouter.ai/x')).toThrow(/openrouter\.ai/)
    expect(() => https.request({ hostname: 'openrouter.ai', path: '/x' })).toThrow(/openrouter\.ai/)
    expect(() => http.get('http://example.com/')).toThrow(/example\.com/)
  })

  it('refuses an undici request to a public host', async () => {
    await expect(undiciRequest('https://openrouter.ai/x')).rejects.toThrow(/openrouter\.ai/)
  })

  it('lets loopback through on every path', async () => {
    const url = `http://127.0.0.1:${port}/`
    expect(await (await fetch(url)).text()).toBe('ok')
    const body = await undiciRequest(url).then((r) => r.body.text())
    expect(body).toBe('ok')
    const viaHttp = await new Promise<string>((resolve, reject) => {
      http
        .get({ hostname: 'localhost', port, path: '/' }, (res) => {
          let b = ''
          res.on('data', (c) => (b += c))
          res.on('end', () => resolve(b))
        })
        .on('error', reject)
    })
    expect(viaHttp).toBe('ok')
  })
})
