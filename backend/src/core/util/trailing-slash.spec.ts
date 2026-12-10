import { linkBase, stripTrailingSlashes } from './trailing-slash'

describe('stripTrailingSlashes', () => {
  it('removes one or many trailing slashes and nothing else', () => {
    expect(stripTrailingSlashes('https://host/')).toBe('https://host')
    expect(stripTrailingSlashes('https://host///')).toBe('https://host')
    expect(stripTrailingSlashes('https://host/a/b')).toBe('https://host/a/b')
    expect(stripTrailingSlashes('https://host//a//')).toBe('https://host//a')
    expect(stripTrailingSlashes(' https://host/ ')).toBe(' https://host/ ')
  })

  it('reduces a string of slashes, and the empty string, to the empty string', () => {
    expect(stripTrailingSlashes('///')).toBe('')
    expect(stripTrailingSlashes('')).toBe('')
  })

  it('passes undefined through', () => {
    expect(stripTrailingSlashes(undefined)).toBeUndefined()
  })

  it('matches the regex it replaces on a spread of inputs', () => {
    const alphabet = ['/', 'a', '.', ':', ' ']
    const inputs: string[] = ['']
    for (let length = 1; length <= 5; length++) {
      const next: string[] = []
      for (const prefix of inputs.filter((s) => s.length === length - 1)) {
        for (const ch of alphabet) next.push(prefix + ch)
      }
      inputs.push(...next)
    }
    for (const input of inputs) {
      expect(stripTrailingSlashes(input)).toBe(input.replace(/\/+$/, ''))
    }
  })

  it('stays linear on a long run of slashes followed by a character', () => {
    const hostile = '/'.repeat(200_000) + 'x'
    const started = Date.now()
    expect(stripTrailingSlashes(hostile)).toBe(hostile)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('linkBase', () => {
  it('is the base without its trailing slashes', () => {
    expect(linkBase('https://host/')).toBe('https://host')
  })

  it('is null for nothing configured, the empty string and only slashes', () => {
    expect(linkBase(undefined)).toBeNull()
    expect(linkBase('')).toBeNull()
    expect(linkBase('//')).toBeNull()
  })
})
