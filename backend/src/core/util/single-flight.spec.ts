import { SingleFlight } from './single-flight'

describe('SingleFlight', () => {
  it('runs one job for concurrent calls with the same key', async () => {
    const flight = new SingleFlight<number>()
    let release!: (n: number) => void
    const start = jest.fn(() => new Promise<number>((resolve) => (release = resolve)))
    const a = flight.run('k', start)
    const b = flight.run('k', start)
    expect(start).toHaveBeenCalledTimes(1)
    release(7)
    await expect(Promise.all([a, b])).resolves.toEqual([7, 7])
  })

  it('keeps different keys apart', async () => {
    const flight = new SingleFlight<string>()
    const start = jest.fn(async () => 'x')
    await Promise.all([flight.run('a', start), flight.run('b', start)])
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('does not remember a settled job, failed or not', async () => {
    const flight = new SingleFlight<string>()
    await expect(flight.run('k', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    await expect(flight.run('k', async () => 'fresh')).resolves.toBe('fresh')
  })
})
