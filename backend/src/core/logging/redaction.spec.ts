import pino from 'pino'
import { REDACT_PATHS, redactDeep, redactUrl } from './redaction'

function logLine(obj: object): string {
  let out = ''
  const log = pino(
    { redact: { paths: REDACT_PATHS, censor: '[Redacted]' } },
    { write: (s: string) => void (out += s) },
  )
  log.info(obj)
  return out
}

describe('redaction', () => {
  it('redacts headers, secret keys at three depths and the connector credential shape', () => {
    const keys = [
      'password',
      'token',
      'accessToken',
      'refreshToken',
      'secret',
      'clientSecret',
      'apiKey',
      'apiSecret',
      'privateKey',
    ]
    const flat = Object.fromEntries(keys.map((k) => [k, `S3NT1NEL-${k}`]))
    const out = logLine({
      req: {
        headers: { authorization: 'S3NT1NEL-auth', cookie: 'S3NT1NEL-cookie', accept: 'ok' },
      },
      res: { headers: { 'set-cookie': 'S3NT1NEL-setcookie' } },
      ...flat,
      one: { ...flat },
      two: { inner: { ...flat } },
      credential: { kind: 'manual', apiKey: 'S3NT1NEL-ck', apiSecret: 'S3NT1NEL-cs' },
    })
    expect(out).not.toContain('S3NT1NEL')
    expect(out).toContain('[Redacted]')
    expect(out).toContain('"accept":"ok"')
  })

  it('masks sensitive query values only', () => {
    expect(redactUrl('/api/x?token=abc&page=2')).toBe('/api/x?token=[Redacted]&page=2')
    expect(redactUrl('/api/x?code=1&apiKey=2')).toBe('/api/x?code=[Redacted]&apiKey=[Redacted]')
    expect(redactUrl('/api/x')).toBe('/api/x')
  })

  it('redacts capitalised and deeply nested keys without touching the input', () => {
    const input = {
      request: { headers: { Authorization: 'S3NT1NEL-a', Accept: 'ok' } },
      a: { b: { c: { d: { e: { password: 'S3NT1NEL-deep' } } } } },
      body: { access_token: 'S3NT1NEL-at', Id_Token: 'S3NT1NEL-id' },
      list: [{ Cookie: 'S3NT1NEL-c' }],
    }
    const before = JSON.stringify(input)
    const out = JSON.stringify(redactDeep(input))
    expect(out).not.toContain('S3NT1NEL')
    expect(out).toContain('"Accept":"ok"')
    expect(JSON.stringify(input)).toBe(before)
  })

  it('walks class instances too', () => {
    class Creds {
      inner = { deeper: { Password: 'S3NT1NEL-cls' } }
    }
    const out = JSON.stringify(redactDeep({ a: { b: { c: new Creds() } } }))
    expect(out).not.toContain('S3NT1NEL')
  })

  it('survives cycles and truncates what is too deep', () => {
    const cyc: Record<string, unknown> = { token: 'S3NT1NEL-t', ok: 1 }
    cyc.self = cyc
    expect(JSON.stringify(redactDeep(cyc))).not.toContain('S3NT1NEL')
    let deep: Record<string, unknown> = { password: 'S3NT1NEL-p' }
    for (let i = 0; i < 20; i++) deep = { n: deep }
    expect(JSON.stringify(redactDeep(deep))).not.toContain('S3NT1NEL')
  })

  it('matches query keys case-insensitively, snake_case included', () => {
    expect(redactUrl('/x?Access_Token=abc&page=2')).toBe('/x?Access_Token=[Redacted]&page=2')
    expect(redactUrl('/x?client_secret=1&ID_TOKEN=2')).toBe(
      '/x?client_secret=[Redacted]&ID_TOKEN=[Redacted]',
    )
  })
})
