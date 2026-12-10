import { ApiError } from '@/api'

// The `code` of the backend's refusal for a user who has stored no ERPNext credential (backend
// `relay/frappe-client.factory.ts`). Every ticket read fails with it, and only the user can fix it,
// in Settings, so a page names that cause instead of the bare "400 Bad Request".
export const ERPNEXT_CREDENTIAL_MISSING_CODE = 'erpnext-credential-missing'

export function isErpnextCredentialMissing(error: unknown): boolean {
  return error instanceof ApiError && error.code === ERPNEXT_CREDENTIAL_MISSING_CODE
}

// The refusal for a user whose stored ERPNext credential ERPNext no longer accepts (backend
// `relay/erpnext-credential-rejected.interceptor.ts`). The fix is the same, in Settings.
export const ERPNEXT_CREDENTIAL_REJECTED_CODE = 'erpnext-credential-rejected'

export function isErpnextCredentialRejected(error: unknown): boolean {
  return error instanceof ApiError && error.code === ERPNEXT_CREDENTIAL_REJECTED_CODE
}

// Same refusal for the Jira side (backend `relay/jira/jira-client.factory.ts`).
export const JIRA_CREDENTIAL_MISSING_CODE = 'jira-credential-missing'

export function isJiraCredentialMissing(error: unknown): boolean {
  return error instanceof ApiError && error.code === JIRA_CREDENTIAL_MISSING_CODE
}
