import { UUID_RE } from '../../../core/util/uuid'

// How a LaunchSpec refers to what only the Pod knows. A LaunchSpec is built in the backend and
// serialised into AttemptSpec, so it can never hold a credential or a host name (D-13.1, K-310).
// The runner (RNR) expands these references when it spawns the CLI:
//   @file:<path>   -> the file's trimmed content (the model token lives in /harness/model-token, tmpfs)
//   @backend<path> -> `${backend.baseUrl}<path>` (AttemptSpec.backend.baseUrl)
// A value that is not a reference is passed through unchanged.

export const MODEL_TOKEN_REF = '@file:/harness/model-token'
export const backendRef = (path: string): string => `@backend${path}`

/** Where the Pod runner pipes the prompt from: the CLI reads it on stdin (no 128 KiB argv limit). */
export const PROMPT_FILE = '/harness/prompt.md'

/** The model aliases a Pod CLI may send; MGW maps them to the real route (K-310). */
export const ALIAS_AUTHOR = 'wb-author'
export const ALIAS_INNER_REVIEW = 'wb-inner-review'

export const MGW_ANTHROPIC_BASE = backendRef('/v1/mgw/anthropic')
export const MGW_OPENAI_BASE = backendRef('/v1/mgw/openai/v1')

/** True when `value` is a reference to the model token (the only thing a credential variable may hold). */
export const isModelTokenRef = (value: string | undefined): boolean => value === MODEL_TOKEN_REF

/** The blind-run guard: none of the CLI's credential variables carries the model-token reference. */
export function launchesBlind(
  credentialEnv: readonly string[],
  env: Readonly<Record<string, string>>,
): boolean {
  return credentialEnv.length > 0 && !credentialEnv.some((name) => isModelTokenRef(env[name]))
}

export const SESSION_ID_SHAPES = {
  'claude-code': UUID_RE.source,
  opencode: '^ses_[A-Za-z0-9]+$',
} as const

export function assertSessionId(shape: string, sessionId: string): void {
  if (!new RegExp(shape).test(sessionId))
    throw new Error(`session id "${sessionId}" does not match ${shape}`)
}

export const STOP_SEQUENCE = [
  { signal: 'SIGINT', afterMs: 0 },
  { signal: 'SIGTERM', afterMs: 10_000 },
  { signal: 'SIGKILL', afterMs: 30_000 },
]
