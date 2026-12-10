// The connection-profile model + its pure validator (DESIGN-0022 §Data model / §Backend). A profile
// is **owner-scoped** and **never holds a credential** — only an opaque `authRef` into the secret
// store. The validator is the security-critical gate the REST layer leans on: it refuses any inlined
// credential (so a secret can never be persisted in a profile row) before anything is written. It
// also checks the target against TERMINAL_ALLOWED_TARGETS (target-policy.ts); connect time re-checks
// the resolved address.

import { assertTargetLiteralAllowed, TargetRefusedError } from './target-policy'

export type AuthMethod = 'password' | 'key'
export const AUTH_METHODS: readonly AuthMethod[] = ['password', 'key']

// `strict` refuses an unknown or changed host key; `tofu` (trust-on-first-use) trusts the first key
// seen for a host, then refuses any later mismatch.
export type HostKeyPolicy = 'strict' | 'tofu'
export const HOST_KEY_POLICIES: readonly HostKeyPolicy[] = ['strict', 'tofu']

// What a client sends to create/update a profile. `authRef` only — no `password`/`privateKey`/etc.
export interface ProfileInput {
  label: string
  host: string
  port: number
  sshUser: string
  authMethod: AuthMethod
  authRef: string
  hostKeyPolicy: HostKeyPolicy
}

// A stored profile (the projection a client sees — still no credential).
export interface ConnectionProfile extends ProfileInput {
  id: string
  owner: string
  createdAt: string
  updatedAt: string
}

// Field names that would smuggle a real secret into a profile row. Their mere presence is rejected —
// credentials are set out-of-band via `storeCredential` and bound by `authRef` (DESIGN-0022 §Risks
// "credentials only by authRef"). Matched case-insensitively so `Password`/`PRIVATEKEY` don't slip by.
const CREDENTIAL_FIELDS: ReadonlySet<string> = new Set([
  'password',
  'passphrase',
  'privatekey',
  'private_key',
  'secret',
  'key',
])

export class ProfileValidationError extends Error {}

// Validate + normalise a profile body. Throws `ProfileValidationError` on the first problem; returns a
// clean `ProfileInput` (trimmed strings) otherwise. Pure — no I/O, unit-testable in isolation.
export function validateProfileInput(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ProfileInput {
  if (typeof raw !== 'object' || raw === null) {
    throw new ProfileValidationError('A profile body is required')
  }
  const body = raw as Record<string, unknown>

  // Security gate first: an inlined credential is never acceptable, regardless of the rest.
  for (const field of Object.keys(body)) {
    if (CREDENTIAL_FIELDS.has(field.toLowerCase())) {
      throw new ProfileValidationError(
        `A credential must not be inlined in a profile (field "${field}"); set it via storeCredential and bind its authRef`,
      )
    }
  }

  const label = str(body.label, 'label')
  const host = str(body.host, 'host', { noWhitespace: true })
  const sshUser = str(body.sshUser, 'sshUser', { noWhitespace: true })
  const authRef = str(body.authRef, 'authRef')

  const port = body.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProfileValidationError('port must be an integer between 1 and 65535')
  }

  try {
    assertTargetLiteralAllowed(host, port, env)
  } catch (err) {
    if (err instanceof TargetRefusedError) throw new ProfileValidationError(err.message)
    throw err
  }

  const authMethod = body.authMethod
  if (!isOneOf(AUTH_METHODS, authMethod)) {
    throw new ProfileValidationError(`authMethod must be one of: ${AUTH_METHODS.join(', ')}`)
  }

  const hostKeyPolicy = body.hostKeyPolicy
  if (!isOneOf(HOST_KEY_POLICIES, hostKeyPolicy)) {
    throw new ProfileValidationError(
      `hostKeyPolicy must be one of: ${HOST_KEY_POLICIES.join(', ')}`,
    )
  }

  return {
    label,
    host,
    port,
    sshUser,
    authMethod,
    authRef,
    hostKeyPolicy,
  }
}

// Narrows an untrusted value to one member of an allow-list without asserting its type first.
export function isOneOf<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return (allowed as readonly unknown[]).includes(value)
}

// Profile strings are persisted, used as the SSH connect target and known-hosts key, and echoed into
// the browser terminal's banner. C0/C1 control characters would let a profile inject terminal escape
// sequences there, so they are refused outright, as is anything longer than a hostname can be.
const MAX_FIELD_LENGTH = 255
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/

function str(value: unknown, field: string, opts: { noWhitespace?: boolean } = {}): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ProfileValidationError(`${field} is required`)
  }
  const trimmed = value.trim()
  if (trimmed.length > MAX_FIELD_LENGTH) {
    throw new ProfileValidationError(`${field} must be at most ${MAX_FIELD_LENGTH} characters`)
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new ProfileValidationError(`${field} must not contain control characters`)
  }
  if (opts.noWhitespace && /\s/.test(trimmed)) {
    throw new ProfileValidationError(`${field} must not contain whitespace`)
  }
  return trimmed
}
