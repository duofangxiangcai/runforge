import { sleep } from './sleep'

describe('sleep', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('resolves only after the requested time has elapsed', async () => {
    jest.useFakeTimers()
    let done = false
    const pending = sleep(500).then(() => {
      done = true
    })
    await jest.advanceTimersByTimeAsync(499)
    expect(done).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    await pending
    expect(done).toBe(true)
  })

  it('resolves with undefined', async () => {
    await expect(sleep(0)).resolves.toBeUndefined()
  })
})
