export interface CredentialField {
  key: string // form key
  target: 'apiKey' | 'apiSecret' // credential slot the value is stored in
  labelKey: string
}

export interface Connector {
  id: string
  label: string
  // The fields the ConnectorCard stores server-side.
  credential: { fields: CredentialField[]; noteKey: string }
  // The connector has an OAuth connect flow (Connect button); without it only a token can be stored.
  oauth?: boolean
}

// The REQ-0014 connectors a signed-in user records a per-user credential for, persisted through the
// governed BFF.
export const CONNECTORS: Connector[] = [
  {
    id: 'erpnext',
    label: 'ERPNext',
    oauth: true,
    credential: {
      fields: [
        { key: 'apiKey', target: 'apiKey', labelKey: 'settings.apiKey' },
        { key: 'apiSecret', target: 'apiSecret', labelKey: 'settings.apiSecret' },
      ],
      noteKey: 'settings.erpnextNote',
    },
  },
  {
    id: 'gitlab',
    label: 'GitLab',
    oauth: true,
    // GitLab needs only a Personal Access Token, stored as the apiKey with a blank apiSecret.
    credential: {
      fields: [{ key: 'token', target: 'apiKey', labelKey: 'settings.gitlabToken' }],
      noteKey: 'settings.gitlabNote',
    },
  },
  {
    id: 'jira',
    label: 'Jira / Atlassian',
    // Jira Cloud basic auth: the account email plus an API token, stored as key and secret.
    credential: {
      fields: [
        { key: 'email', target: 'apiKey', labelKey: 'settings.jiraEmail' },
        { key: 'token', target: 'apiSecret', labelKey: 'settings.jiraToken' },
      ],
      noteKey: 'settings.jiraNote',
    },
  },
]
