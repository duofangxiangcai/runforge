// Mirrors backend/src/integration-settings-api (SettingView, GroupView, TestResult, LookupItem).
// A secret row never carries a value: only `configured`, who set it and when.
export type SettingGroup = 'gitlab' | 'erpnext' | 'tickets' | 'agents'
export type SettingSource = 'page' | 'environment' | 'unset' | 'unrestored'
export type UnrestoredReason = 'key-missing' | 'undecryptable'
export type FeatureVariant = 'real' | 'mock' | 'unavailable'

export interface SettingView {
  key: string
  group: SettingGroup
  label: string
  secret: boolean
  source: SettingSource
  value?: string
  configured: boolean
  updatedAt?: string
  updatedBy?: string
  // A stored row that could not be opened: the key fails closed and the page says why.
  unrestored?: UnrestoredReason
  // Secrets only: the origin(s) the token was issued for (comma-separated when it goes to more
  // than one host), and whether it now goes to one it was not issued for.
  boundTo?: string
  staleOrigin?: boolean
  // This server has not applied the key's latest change yet (a failed re-read it retries).
  pending?: true
}

export interface FeatureView {
  label: string
  variant: FeatureVariant
  reason?: string
}

export interface GroupView {
  id: SettingGroup
  settings: SettingView[]
  features: FeatureView[]
  oauthRedirectUri: string
}

export interface IntegrationsResponse {
  groups: GroupView[]
}

export type OAuthProbeReason = 'client-rejected' | 'unreachable' | 'not-configured'

// The OAuth client probe of one connector (token endpoint answers, not a user login).
export interface OAuthProbe {
  ok: boolean
  reason?: OAuthProbeReason
  redirectUri?: string
}

export interface TestResult {
  key: string
  label?: string
  ok: boolean
  account?: string
  scopes?: string[]
  error?: string
}

export type LookupKind = 'groups' | 'projects' | 'branches'

export interface LookupItem {
  path: string
  name: string
}

export interface IntegrationSettingsService {
  list(): Promise<IntegrationsResponse>
  // `confirmTokens` repeats a save or reset that answered 409 ({ keys, settingKeys }) with the
  // `settingKeys` the Admin confirmed: it rebinds those tokens, and answers 409 again (with the
  // current list) when the write now moves a different set.
  save(key: string, value: string, confirmTokens?: string[]): Promise<SettingView>
  reset(key: string, confirmTokens?: string[]): Promise<SettingView>
  // `oauth` is the OAuth client probe of the group's connector, when the group has one. The ticket
  // sources and the advisors' switches have no test.
  test(
    group: Exclude<SettingGroup, 'tickets' | 'agents'>,
  ): Promise<{ results: TestResult[]; oauth?: OAuthProbe }>
  lookup(kind: LookupKind, search?: string, project?: string): Promise<{ items: LookupItem[] }>
}
