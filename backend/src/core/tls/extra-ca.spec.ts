import { extraCaCertificates } from './extra-ca'

describe('extraCaCertificates', () => {
  const readFile = jest.fn((path: string) => `PEM(${path})`)
  const defaults = () => ['root-1', 'root-2']

  beforeEach(() => readFile.mockClear())

  it('returns null when no CA file is configured', () => {
    expect(extraCaCertificates(undefined, readFile, defaults)).toBeNull()
    expect(extraCaCertificates('', readFile, defaults)).toBeNull()
    expect(extraCaCertificates('   ', readFile, defaults)).toBeNull()
    expect(readFile).not.toHaveBeenCalled()
  })

  it('appends the file PEM to the default CA store', () => {
    expect(extraCaCertificates('/certs/int.pem', readFile, defaults)).toEqual([
      'root-1',
      'root-2',
      'PEM(/certs/int.pem)',
    ])
  })

  it('trims the configured path', () => {
    extraCaCertificates(' /certs/int.pem ', readFile, defaults)
    expect(readFile).toHaveBeenCalledWith('/certs/int.pem')
  })

  // Regression guard. Every case above injects `defaults`, so the real default argument —
  // `getCACertificates('default')` — was never executed by this suite, and `installExtraCa` has no
  // caller here at all. That API does not exist before Node 22, so a backend image built on
  // node:20-alpine crashed at bootstrap for every deployment with EXTRA_CA_CERT_FILE set while
  // this file stayed green. Leave `defaults` out so the suite pins the runtime requirement.
  it('uses the runtime default CA store when no defaults are injected', () => {
    const certs = extraCaCertificates('/certs/int.pem', readFile) ?? []
    expect(certs.length).toBeGreaterThan(1)
    expect(certs.at(-1)).toBe('PEM(/certs/int.pem)')
  })

  it('propagates a read failure (bad path should fail loudly at startup)', () => {
    readFile.mockImplementation(() => {
      throw new Error('ENOENT')
    })
    expect(() => extraCaCertificates('/missing.pem', readFile, defaults)).toThrow('ENOENT')
  })
})
