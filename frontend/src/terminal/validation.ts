import { AUTH_METHODS, HOST_KEY_POLICIES } from './contract'
import type { ProfileDraft } from './contract'
import { fallbackT, type T } from './translate'

// Pure profile-draft validation, mirroring the backend gate (DESIGN-0022 §ConnectionSettings). It is
// the client-side guard that an `authRef`-only profile is well-formed *and* that no credential is
// smuggled into the draft — a secret is set via `storeCredential`, never inlined here. Returns a map
// of field → message (empty = valid) so the form can show inline errors.

// Lower-case, matched case-insensitively like the backend gate, so `Password`/`PRIVATEKEY` don't slip by.
const CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  'password',
  'passphrase',
  'privatekey',
  'private_key',
  'secret',
  'key',
])

export type ProfileErrors = Partial<Record<keyof ProfileDraft, string>> & { _credential?: string }

export function validateProfileDraft(draft: ProfileDraft, t: T = fallbackT): ProfileErrors {
  const errors: ProfileErrors = {}

  // A credential must never appear on the draft object (defence in depth — the form binds authRef).
  for (const key of Object.keys(draft)) {
    if (CREDENTIAL_KEYS.has(key.toLowerCase())) {
      errors._credential = t('terminal.validation.credentialInline')
      break
    }
  }

  if (!draft.label?.trim()) errors.label = t('terminal.validation.labelRequired')
  if (!draft.host?.trim()) errors.host = t('terminal.validation.hostRequired')
  if (!draft.sshUser?.trim()) errors.sshUser = t('terminal.validation.sshUserRequired')
  if (!draft.authRef?.trim()) errors.authRef = t('terminal.validation.authRefRequired')

  if (
    typeof draft.port !== 'number' ||
    !Number.isInteger(draft.port) ||
    draft.port < 1 ||
    draft.port > 65535
  ) {
    errors.port = t('terminal.validation.portRange')
  }
  if (!AUTH_METHODS.includes(draft.authMethod)) {
    errors.authMethod = t('terminal.validation.authMethodRequired')
  }
  if (!HOST_KEY_POLICIES.includes(draft.hostKeyPolicy)) {
    errors.hostKeyPolicy = t('terminal.validation.hostKeyPolicyRequired')
  }

  return errors
}

export function emptyDraft(): ProfileDraft {
  return {
    label: '',
    host: '',
    port: 22,
    sshUser: '',
    authMethod: 'key',
    authRef: '',
    hostKeyPolicy: 'strict',
  }
}
