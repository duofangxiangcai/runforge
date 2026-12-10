// The env-based answer-provider decisions of the old KB seam, moved here unchanged from
// core/kb/answer/provider-selection.ts (Task 5.5, design P§3.11 "moved into the importer directory
// unchanged"). Only the env importer (Task 5.10) may use them in the end state: it calls them to
// learn what today's environment would have answered and turns that into routes. The boundary
// ratchet keeps every other runtime file from importing this file; `env-selection.ts` is the one
// listed exception, until Tasks 5.6 to 5.8 move its last callers onto the gateway.
import { Logger } from '@nestjs/common'
import { OPENCODE_API_KEY_ENV } from '../../runtime/agt/cli/credential-env'

// Which answer-generation provider to use. API key first (since 2026-10-10, design record
// docs/superpowers/specs/2026-10-10-backend-model-calls-over-http-design.md): a provisioned
// Anthropic key answers over HTTP without spawning a process. Without one, a logged-in `claude`
// (Claude Code) binary answers via the local subscription; otherwise the no-model template.
// `bridge` (explicit only): tool-less text over HTTP through the model bridge, see
// docs/superpowers/specs/2026-10-13-textgen-over-model-bridge-design.md.
export type ProviderChoice = 'cli' | 'anthropic' | 'template' | 'opencode' | 'bridge'

// Pure decision (DOM-free, unit-testable). `env` is an explicit override (KB_ANSWER_PROVIDER);
// `claudeBinFound` whether a local claude CLI is resolvable; `hasKey` whether an API key is provisioned.
export function chooseProvider(
  env: string | undefined,
  claudeBinFound: boolean,
  hasKey: boolean,
): ProviderChoice {
  if (
    env === 'cli' ||
    env === 'anthropic' ||
    env === 'template' ||
    env === 'opencode' ||
    env === 'bridge'
  ) {
    return env
  }
  if (hasKey) {
    return 'anthropic'
  }
  if (claudeBinFound) {
    return 'cli'
  }
  return 'template'
}

export const TEXTGEN_OPENCODE_MODEL_ENV = 'TEXTGEN_OPENCODE_MODEL'

let warnedOpenCodeUnavailable = false

// The opencode model when KB_ANSWER_PROVIDER=opencode and both the model and the credential are set;
// null otherwise (logging once which variable is missing when opencode was asked for).
export function openCodeTextModel(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.KB_ANSWER_PROVIDER !== 'opencode') {
    return null
  }
  const model = env[TEXTGEN_OPENCODE_MODEL_ENV]?.trim()
  const key = env[OPENCODE_API_KEY_ENV]?.trim()
  if (model && key) {
    return model
  }
  if (!warnedOpenCodeUnavailable) {
    warnedOpenCodeUnavailable = true
    const missing = [
      ...(model ? [] : [TEXTGEN_OPENCODE_MODEL_ENV]),
      ...(key ? [] : [OPENCODE_API_KEY_ENV]),
    ]
    new Logger('provider-selection').warn(
      `KB_ANSWER_PROVIDER=opencode but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} empty; text generation is unavailable`,
    )
  }
  return null
}

/** The model-bridge model text generation asks for under KB_ANSWER_PROVIDER=bridge. */
export const TEXTGEN_BRIDGE_MODEL_ENV = 'TEXTGEN_BRIDGE_MODEL'
export const DEFAULT_TEXTGEN_BRIDGE_MODEL = 'sonnet'

// The `bridge/<model>` id when KB_ANSWER_PROVIDER=bridge, null otherwise. Whether the bridge is
// reachable (MODEL_BRIDGE_URL and MODEL_BRIDGE_TOKEN) is `resolveHttpModel`'s to say.
export function bridgeTextModel(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.KB_ANSWER_PROVIDER !== 'bridge') return null
  return `bridge/${env[TEXTGEN_BRIDGE_MODEL_ENV]?.trim() || DEFAULT_TEXTGEN_BRIDGE_MODEL}`
}
