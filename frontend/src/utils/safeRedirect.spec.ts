import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  rememberSsoResume,
  rememberSsoReturn,
  safeRedirect,
  takeSsoResume,
  takeSsoReturn,
} from './safeRedirect'

describe('safeRedirect', () => {
  it.each([undefined, ['/a'], '//evil.test', '/\\evil.test', 'https://evil.test', '/a\tb', 'x'])(
    'refuses %j',
    (raw) => expect(safeRedirect(raw)).toBe('/'),
  )
  it('keeps a site-relative path', () => expect(safeRedirect('/tickets?x=1')).toBe('/tickets?x=1'))
})

describe('SSO return', () => {
  beforeEach(() => sessionStorage.clear())

  it('round-trips the validated path once', () => {
    rememberSsoReturn('/tickets/5')
    expect(takeSsoReturn()).toBe('/tickets/5')
    expect(takeSsoReturn()).toBe('/')
  })

  it('stores nothing unsafe', () => {
    rememberSsoReturn('//evil.test')
    expect(takeSsoReturn()).toBe('/')
  })
})

describe('SSO resume', () => {
  beforeEach(() => sessionStorage.clear())

  it('is null when nothing was remembered', () => expect(takeSsoResume()).toBeNull())

  it('returns the remembered path once', () => {
    rememberSsoResume('/settings')
    expect(takeSsoResume()).toBe('/settings')
    expect(takeSsoResume()).toBeNull()
  })

  it('turns an unsafe path into the root', () => {
    rememberSsoResume('//evil.test')
    expect(takeSsoResume()).toBe('/')
  })

  it('does not throw when storage does', () => {
    const boom = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(() => rememberSsoResume('/settings')).not.toThrow()
    expect(takeSsoResume()).toBeNull()
    boom.mockRestore()
    set.mockRestore()
  })
})
