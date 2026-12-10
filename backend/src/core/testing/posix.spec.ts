import { describePosix, itPosix } from './posix'

// The point of this file: a wiring mistake in `posix.ts` that skipped EVERYWHERE would take the
// tests that use it out of CI as well, silently and with a green run to show for it. The skip is a
// platform decision plus a deliberate refusal to let a pipeline make it, so both halves are pinned.
describe('POSIX-only test helpers', () => {
  const skipping = process.platform === 'win32' && !process.env.CI

  it('skips on a Windows developer machine and runs everywhere else', () => {
    expect(describePosix).toBe(skipping ? describe.skip : describe)
    expect(itPosix).toBe(skipping ? it.skip : it)
  })

  // The half that cannot be observed from this process as it stands, and the one that matters most:
  // on a Windows RUNNER the helpers must NOT skip, because quiet skips plus a green job are the
  // false green these tests exist to prevent. Re-imported with CI set, so dropping the `!CI` clause
  // fails here rather than in a pipeline nobody is watching.
  it('runs on a runner whatever the platform, so a pipeline cannot skip them quietly', async () => {
    const saved = process.env.CI
    process.env.CI = 'true'
    jest.resetModules()
    try {
      const fresh = (await import('./posix')) as typeof import('./posix')
      expect(fresh.describePosix).toBe(describe)
      expect(fresh.itPosix).toBe(it)
    } finally {
      if (saved === undefined) {
        delete process.env.CI
      } else {
        process.env.CI = saved
      }
      jest.resetModules()
    }
  })
})
