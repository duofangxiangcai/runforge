// FIX ROUND FINAL / item 1. The ONE place that writes down which environment variables carry a
// model-provider credential.
//
// Two very different readers need the same list and must never drift:
//   · backend side — each `AgentCliPort` declares the subset it authenticates with (`credentialEnv`),
//     and the blind-run guard refuses to dispatch an attempt whose launch env fills none of them;
//   · Pod side — `runnerSecrets()` (runner/runner-config.ts) feeds the values to `buildRedactor`, which is
//     what keeps a real key out of the agent's forwarded stderr and out of `result.json`.
//
// A second literal in the runner would be exactly the leak this file exists to prevent: an adapter
// gains a key, the Pod's redactor has never heard of it, and the first authentication error prints
// it verbatim into the Job log. This module deliberately imports nothing — the runner is bundled
// into the Pod image and must not drag @nestjs/common in behind it.

// claude-code reads this itself; the harness fills it with the attempt's gateway token (Task 5.2).
export const ANTHROPIC_API_KEY_ENV = 'ANTHROPIC_API_KEY'

// The other credential claude-code accepts: the OAuth token of a Claude subscription. The harness
// fills it, instead of the key above, when the author purpose is routed to a claude CLI login
// (`PodModelAccess.subscription`); never from the host env.
export const CLAUDE_CODE_OAUTH_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN'

// opencode does NOT read a credential from the environment — it reads
// `$HOME/.local/share/opencode/auth.json`. So this variable is a harness-internal transport: the
// adapter puts the attempt's gateway token on the Pod under it, and the in-Pod runner lands it as
// that file (writeOpenCodeConfig in runner/io.ts). Same name on both sides on purpose — one name to
// grep for, one name in `.env.example`.
export const OPENCODE_API_KEY_ENV = 'HARNESS_OPENCODE_API_KEY'

// Which provider HARNESS_OPENCODE_API_KEY belongs to: the auth.json entry opencode reads it under, and
// the provider the backend's HTTP transport (core/model-http-legacy/providers.ts) sends it to. Not derivable
// from a model id (`opencode/...` models sit under the `opencode-go` entry), hence a variable.
export const OPENCODE_PROVIDER_ENV = 'HARNESS_OPENCODE_PROVIDER'
export const DEFAULT_OPENCODE_PROVIDER = 'opencode-go'
