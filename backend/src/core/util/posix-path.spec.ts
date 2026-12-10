import { sep } from 'node:path'
import { toPosixPath } from './posix-path'

describe('toPosixPath', () => {
  it('turns the native separator into a forward slash', () => {
    expect(toPosixPath(['src', 'core', 'a.ts'].join(sep))).toBe('src/core/a.ts')
  })

  it('leaves a forward-slashed path, and the empty string, as they are', () => {
    expect(toPosixPath('src/core/a.ts')).toBe('src/core/a.ts')
    expect(toPosixPath('/var/lib/example')).toBe('/var/lib/example')
    expect(toPosixPath('')).toBe('')
  })

  // On POSIX a backslash is an ordinary filename character and not a separator, so it stays: the
  // helper is the identity there, as the inline idiom it replaced was.
  it('touches nothing but the native separator', () => {
    expect(toPosixPath('a\\b')).toBe(sep === '\\' ? 'a/b' : 'a\\b')
  })
})
