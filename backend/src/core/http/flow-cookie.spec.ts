import { flowCookieOptions } from './flow-cookie'

describe('flowCookieOptions', () => {
  it('is Secure in production behind an https callback', () => {
    expect(
      flowCookieOptions('https://wb.example/api/auth/oidc/callback', 'production').secure,
    ).toBe(true)
  })

  it('is Secure in production when no callback is configured', () => {
    expect(flowCookieOptions('', 'production').secure).toBe(true)
  })

  it('is not Secure in production behind a plain http callback, which could never return it', () => {
    expect(
      flowCookieOptions('HTTP://gitlab.example.com:8080/api/auth/oidc/callback', 'production')
        .secure,
    ).toBe(false)
  })

  it('is not Secure outside production', () => {
    expect(
      flowCookieOptions('https://wb.example/api/auth/oidc/callback', 'development').secure,
    ).toBe(false)
  })

  it('stays HttpOnly, Lax and as short-lived as the flow', () => {
    expect(flowCookieOptions('', 'production')).toMatchObject({
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 600_000,
    })
  })
})
