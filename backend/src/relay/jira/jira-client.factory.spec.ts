import { BadRequestException } from '@nestjs/common'
import { ConnectorAccess } from '../../connector-credentials/connector-access.service'
import {
  InMemoryConnectorCredentialStore,
  type ConnectorSecret,
} from '../../connector-credentials/connector-credential'
import type { Identity } from '../../core/governance/identity'
import { JIRA_CREDENTIAL_MISSING_CODE, JiraClientFactory } from './jira-client.factory'
import type { JiraConfig } from './jira-config'

const WANG: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }
const CFG: JiraConfig = {
  baseUrl: 'https://x.atlassian.net',
  projectKeys: ['WB'],
  defaultProject: 'WB',
  fields: { repo: '', requirementRef: '', direction: '', project: '', line: '' },
}

const access = () => new ConnectorAccess(new InMemoryConnectorCredentialStore())
const withSecret = async (secret: unknown) => {
  const store = new InMemoryConnectorCredentialStore()
  await store.provide('wang', 'jira', secret as ConnectorSecret, '2026-10-21T00:00:00Z')
  return new ConnectorAccess(store)
}

describe('JiraClientFactory', () => {
  it('builds a client when the user has a Jira credential', async () => {
    const creds = await withSecret({ kind: 'manual', apiKey: 'a@b.c', apiSecret: 'T' })
    const client = await new JiraClientFactory(creds, CFG).forIdentity(WANG)
    expect(typeof client.getIssue).toBe('function')
  })

  it('reads a row stored before credentials were tagged as a manual token', async () => {
    const creds = await withSecret({ apiKey: 'a@b.c', apiSecret: 'T' })
    await expect(creds.jiraAuthHeader('wang')).resolves.toBe(
      `Basic ${Buffer.from('a@b.c:T').toString('base64')}`,
    )
  })

  it('never hands out an OAuth grant stored under jira (Jira has no OAuth flow)', async () => {
    const creds = await withSecret({
      kind: 'oauth',
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: '2999-01-01T00:00:00Z',
      accountEmail: 'a@b.c',
      accountId: '1',
    })
    await expect(creds.jiraAuthHeader('wang')).resolves.toBeNull()
    await expect(new JiraClientFactory(creds, CFG).forIdentity(WANG)).rejects.toThrow(
      BadRequestException,
    )
  })

  it('refuses with a code a page can act on when no credential is stored', async () => {
    const factory = new JiraClientFactory(access(), CFG)
    const refusal = await factory.forIdentity(WANG).catch((e: unknown) => e)
    expect(refusal).toBeInstanceOf(BadRequestException)
    expect((refusal as BadRequestException).getResponse()).toEqual({
      statusCode: 400,
      message: 'No Jira credential configured: set it in Settings',
      error: 'Bad Request',
      code: JIRA_CREDENTIAL_MISSING_CODE,
    })
    expect(JIRA_CREDENTIAL_MISSING_CODE).toBe('jira-credential-missing')
  })

  it('refuses when Jira is not configured', async () => {
    const factory = new JiraClientFactory(access(), null)
    await expect(factory.forIdentity(WANG)).rejects.toThrow(BadRequestException)
  })
})
