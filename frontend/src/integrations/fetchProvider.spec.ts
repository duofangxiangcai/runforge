import { describe, expect, it, vi } from 'vitest'
import { integrationSettingsService } from './fetchProvider'

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn(async () => ({})) }))
vi.mock('@/api', () => ({ apiFetch }))

describe('integrationSettingsService', () => {
  it('sends the confirmed setting keys: in the PUT body, comma-separated on DELETE', async () => {
    await integrationSettingsService.save('GITLAB_BASE_URL', 'https://b', ['A', 'B'])
    await integrationSettingsService.reset('GITLAB_BASE_URL', ['A', 'B'])
    await integrationSettingsService.reset('GITLAB_BASE_URL')
    expect(apiFetch.mock.calls).toEqual([
      [
        '/api/integration-settings/GITLAB_BASE_URL',
        { method: 'PUT', body: { value: 'https://b', confirmTokens: ['A', 'B'] } },
      ],
      [
        '/api/integration-settings/GITLAB_BASE_URL',
        { method: 'DELETE', query: { confirmTokens: 'A,B' } },
      ],
      ['/api/integration-settings/GITLAB_BASE_URL', { method: 'DELETE' }],
    ])
  })
})
