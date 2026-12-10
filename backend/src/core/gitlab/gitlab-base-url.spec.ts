import { Logger } from '@nestjs/common'
import {
  DEPRECATED_GITLAB_BASE_URL_KEYS,
  normalizeGitLabBaseUrl,
  resetGitLabBaseUrlWarnings,
  resolveGitLabBaseUrl,
} from './gitlab-base-url'

describe('resolveGitLabBaseUrl', () => {
  let warn: jest.SpyInstance

  beforeEach(() => {
    resetGitLabBaseUrlWarnings()
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => warn.mockRestore())

  it('reads the canonical key without a warning', () => {
    expect(resolveGitLabBaseUrl({ GITLAB_BASE_URL: ' https://gl.test// ' })).toBe('https://gl.test')
    expect(warn).not.toHaveBeenCalled()
  })

  it('returns undefined when nothing is set', () => {
    expect(resolveGitLabBaseUrl({ GITLAB_BASE_URL: '  ' }, 'KB_GITLAB_BASE_URL')).toBeUndefined()
  })

  it.each(DEPRECATED_GITLAB_BASE_URL_KEYS)('falls back to %s and warns once', (key) => {
    const env = { [key]: 'https://old.test/' }
    expect(resolveGitLabBaseUrl(env, key)).toBe('https://old.test')
    expect(resolveGitLabBaseUrl(env, key)).toBe('https://old.test')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain(`${key} is deprecated`)
    expect(warn.mock.calls[0][0]).toContain('GITLAB_BASE_URL')
  })

  it('ignores a deprecated key the caller did not name', () => {
    expect(resolveGitLabBaseUrl({ KB_GITLAB_BASE_URL: 'https://old.test' })).toBeUndefined()
  })

  it('lets the canonical key win over a differing deprecated key and says so once', () => {
    const env = { GITLAB_BASE_URL: 'https://new.test', HARNESS_GITLAB_BASE_URL: 'https://old.test' }
    expect(resolveGitLabBaseUrl(env, 'HARNESS_GITLAB_BASE_URL')).toBe('https://new.test')
    resolveGitLabBaseUrl(env, 'HARNESS_GITLAB_BASE_URL')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('differs')
  })

  it('stays quiet when the deprecated key repeats the canonical value', () => {
    const env = { GITLAB_BASE_URL: 'https://gl.test', KB_GITLAB_BASE_URL: 'https://gl.test/' }
    expect(resolveGitLabBaseUrl(env, 'KB_GITLAB_BASE_URL')).toBe('https://gl.test')
    expect(warn).not.toHaveBeenCalled()
  })

  it('normalizes blank values to undefined', () => {
    expect(normalizeGitLabBaseUrl('')).toBeUndefined()
    expect(normalizeGitLabBaseUrl(undefined)).toBeUndefined()
  })
})
