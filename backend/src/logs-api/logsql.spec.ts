import { buildLogsQuery, phrase } from './logsql'

const range = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-02T00:00:00.000Z' }

describe('buildLogsQuery', () => {
  it('always carries the half-open time range', () => {
    expect(buildLogsQuery(range)).toBe('_time:[2026-10-01T00:00:00.000Z, 2026-10-02T00:00:00.000Z)')
  })

  it('writes levels, fields and the user ref as quoted phrases', () => {
    const q = buildLogsQuery({
      ...range,
      levels: ['warn', 'error'],
      context: 'AuthService',
      reqId: 'r1',
      runId: 'run-7',
      userRef: 'abc123',
      text: 'boom',
    })
    expect(q).toContain('level:in("warn","error")')
    expect(q).toContain('context:"AuthService"')
    expect(q).toContain('(reqId:="r1" OR client.requestId:="r1")')
    expect(q).toContain('runId:="run-7"')
    expect(q).toContain('userRef:="abc123"')
    expect(q.endsWith(' "boom"')).toBe(true)
  })

  it.each([
    ['text', 'a" | delete *'],
    ['text', 'x\nlevel:error'],
    ['context', 'A OR B'],
    ['text', 'back\\slash"'],
    ['reqId', '" or _time:[0,1) or "'],
  ] as const)('keeps %s %j inside one quoted string', (field, value) => {
    const q = buildLogsQuery({ ...range, [field]: value })
    // Strip every well-formed quoted string; nothing of the input may remain outside one.
    const outside = q.replace(/"(?:[^"\\]|\\.)*"/g, '""')
    expect(outside).toBe(
      field === 'text'
        ? '_time:[2026-10-01T00:00:00.000Z, 2026-10-02T00:00:00.000Z) ""'
        : field === 'reqId'
          ? '_time:[2026-10-01T00:00:00.000Z, 2026-10-02T00:00:00.000Z) (reqId:="" OR client.requestId:="")'
          : `_time:[2026-10-01T00:00:00.000Z, 2026-10-02T00:00:00.000Z) ${field}:""`,
    )
  })

  it('finds a browser report under the request id of the failure it reports', () => {
    expect(buildLogsQuery({ ...range, reqId: 'r1' })).toBe(
      '_time:[2026-10-01T00:00:00.000Z, 2026-10-02T00:00:00.000Z) (reqId:="r1" OR client.requestId:="r1")',
    )
  })

  it('escapes quote and backslash', () => {
    expect(phrase('a"b\\c')).toBe('"a\\"b\\\\c"')
  })

  it('keeps control characters literal with Go escapes', () => {
    expect(phrase('a\nb\tc\u0001\u007f')).toBe('"a\\nb\\tc\\x01\\x7f"')
  })
})
