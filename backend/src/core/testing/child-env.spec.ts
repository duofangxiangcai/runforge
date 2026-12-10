import { withoutPlatformChildEnv } from './child-env'
import { workerProcessEnv } from './worker-env'

describe('withoutPlatformChildEnv', () => {
  // libuv copies the variables it adds from the worker's real environment, not from the copy jest
  // hands this file, so the two are set apart here and only the worker's value may count.
  const worker = workerProcessEnv()
  const saved = { worker: worker.WINDIR, spec: process.env.WINDIR }
  beforeAll(() => {
    worker.WINDIR = 'C:\\Windows'
    process.env.WINDIR = 'C:\\SpecCopy'
  })
  afterAll(() => {
    if (saved.worker === undefined) delete worker.WINDIR
    else worker.WINDIR = saved.worker
    if (saved.spec === undefined) delete process.env.WINDIR
    else process.env.WINDIR = saved.spec
  })

  const given = { PATH: '/bin', API_KEY: 'k' }

  it('changes nothing off Windows', () => {
    const seen = { PATH: '/bin', API_KEY: 'k', WINDIR: 'C:\\Windows' }
    expect(withoutPlatformChildEnv(seen, given, 'linux')).toEqual(seen)
  })

  it('drops a variable Windows adds with the parent value', () => {
    const seen = { PATH: '/bin', API_KEY: 'k', WINDIR: 'C:\\Windows' }
    expect(withoutPlatformChildEnv(seen, given, 'win32')).toEqual(given)
  })

  it('takes the parent value from the worker environment, not from the spec copy', () => {
    const seen = { PATH: '/bin', API_KEY: 'k', WINDIR: 'C:\\SpecCopy' }
    expect(withoutPlatformChildEnv(seen, given, 'win32')).toEqual(seen)
  })

  it('keeps an added name whose value is not the parent one, and any other name', () => {
    const seen = { PATH: '/bin', WINDIR: 'C:\\Elsewhere', SECRET: 's' }
    expect(withoutPlatformChildEnv(seen, given, 'win32')).toEqual(seen)
  })

  it('keeps a platform name the caller passed itself', () => {
    const own = { ...given, WINDIR: 'C:\\Windows' }
    const seen = { ...own }
    expect(withoutPlatformChildEnv(seen, own, 'win32')).toEqual(seen)
  })
})
