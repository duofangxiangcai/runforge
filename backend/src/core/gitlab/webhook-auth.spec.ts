import { verifyGitlabWebhookToken } from './webhook-auth'

describe('verifyGitlabWebhookToken', () => {
  it('accepts a provided token that matches the configured secret', () => {
    expect(verifyGitlabWebhookToken('s3cr3t-token', 's3cr3t-token')).toBe(true)
  })

  it('rejects a provided token that differs from the secret', () => {
    expect(verifyGitlabWebhookToken('s3cr3t-token', 'wrong-token')).toBe(false)
  })

  it('rejects when no secret is configured (deny-by-default)', () => {
    expect(verifyGitlabWebhookToken(undefined, 'anything')).toBe(false)
    expect(verifyGitlabWebhookToken('', 'anything')).toBe(false)
  })

  it('rejects when the request carries no token', () => {
    expect(verifyGitlabWebhookToken('s3cr3t-token', undefined)).toBe(false)
    expect(verifyGitlabWebhookToken('s3cr3t-token', '')).toBe(false)
  })

  it('rejects a token of a different length without throwing', () => {
    expect(verifyGitlabWebhookToken('short', 'a-much-longer-token')).toBe(false)
  })
})
