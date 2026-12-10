import { describe, it, expect } from 'vitest'
import { guardDecision } from '@/auth/guard'

describe('guardDecision', () => {
  it('redirects an unauthenticated user to /login carrying the intended path', () => {
    expect(guardDecision('/users', '/users', false)).toEqual({
      path: '/login',
      query: { redirect: '/users' },
    })
  })

  it('allows an unauthenticated user to reach /login', () => {
    expect(guardDecision('/login', '/login', false)).toBeNull()
  })

  it('bounces an authenticated user away from /login', () => {
    expect(guardDecision('/login', '/login', true)).toEqual({ path: '/pipeline/tickets' })
  })

  it('allows an authenticated user to reach a normal route', () => {
    expect(guardDecision('/users', '/users', true)).toBeNull()
  })

  it('allows the Connect popup pages while unauthenticated (the popup holds no session)', () => {
    expect(
      guardDecision('/connectors/start', '/connectors/start?connector=erpnext', false),
    ).toBeNull()
    expect(guardDecision('/connectors/done', '/connectors/done', false)).toBeNull()
  })

  it('allows /auth/callback while unauthenticated (SSO landing must be reachable)', () => {
    expect(guardDecision('/auth/callback', '/auth/callback', false)).toBeNull()
  })

  it('still redirects other paths to /login while unauthenticated', () => {
    expect(guardDecision('/knowledge', '/knowledge', false)).toEqual({
      path: '/login',
      query: { redirect: '/knowledge' },
    })
  })
})
