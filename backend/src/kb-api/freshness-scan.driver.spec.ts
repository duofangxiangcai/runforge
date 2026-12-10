import { FreshnessScanDriver, parseScanMinutes } from './freshness-scan.driver'

describe('parseScanMinutes', () => {
  it.each([
    ['60', 60],
    [' 15 ', 15],
    ['1', 1],
  ])('reads %j as %d', (raw, minutes) => {
    expect(parseScanMinutes(raw)).toBe(minutes)
  })

  // Off by default: a scan reads git history on the server, so a deployment opts in.
  it.each([undefined, '', '0', '-5', 'abc', '1.5x'])('reads %j as off', (raw) => {
    expect(parseScanMinutes(raw)).toBe(0)
  })
})

describe('FreshnessScanDriver', () => {
  it('runs the service on a tick and survives it failing', async () => {
    let runs = 0
    const driver = new FreshnessScanDriver(
      {
        run: async () => {
          runs += 1
          throw new Error('boom')
        },
      } as never,
      { get: () => '1' } as never,
    )

    await driver.tick()
    await driver.tick()

    expect(runs).toBe(2)
  })

  it('does not start a tick while the previous one is still running', async () => {
    let release: () => void = () => undefined
    let runs = 0
    const driver = new FreshnessScanDriver(
      {
        run: () => {
          runs += 1
          return new Promise<never[]>((resolve) => {
            release = () => resolve([])
          })
        },
      } as never,
      { get: () => '1' } as never,
    )

    const first = driver.tick()
    await driver.tick() // skipped
    release()
    await first

    expect(runs).toBe(1)
  })
})
