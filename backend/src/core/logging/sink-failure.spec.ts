let reportSinkFailure: typeof import('./sink-failure').reportSinkFailure

describe('reportSinkFailure', () => {
  // A fresh module per test starts with an empty throttle.
  beforeEach(async () => {
    jest.resetModules()
    ;({ reportSinkFailure } = await import('./sink-failure'))
  })
  afterEach(() => jest.restoreAllMocks())

  it('writes at most one stderr line per sink and minute', () => {
    const lines: string[] = []
    jest.spyOn(process.stderr, 'write').mockImplementation((s) => (lines.push(String(s)), true))
    const now = jest.spyOn(Date, 'now')
    const t0 = 1_800_000_000_000
    now.mockReturnValue(t0)
    reportSinkFailure('file', new Error('disk full'))
    reportSinkFailure('file', new Error('disk full'))
    reportSinkFailure('victorialogs', new Error('down', { cause: new Error('ECONNREFUSED') }))
    reportSinkFailure('retention', 'EACCES')
    now.mockReturnValue(t0 + 59_000)
    reportSinkFailure('file', new Error('disk full'))
    now.mockReturnValue(t0 + 61_000)
    reportSinkFailure('file', new Error('disk full'))

    const reports = lines.map((l) => JSON.parse(l))
    expect(reports.map((r) => r.sink)).toEqual(['file', 'victorialogs', 'retention', 'file'])
    expect(reports[0]).toMatchObject({
      level: 'error',
      service: 'example-workbench-backend',
      err: { type: 'Error', message: 'disk full' },
    })
    expect(reports[0].msg).toMatch(/file/)
    expect(reports[1].err.cause).toBe('Error: ECONNREFUSED')
    expect(reports[2].err).toEqual({ type: 'Error', message: 'EACCES' })
  })
})
