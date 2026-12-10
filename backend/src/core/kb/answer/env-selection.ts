// TRANSITIONAL (Task 5.5). The env-based provider selection of the old KB seam, kept only for the
// callers that still live on environment variables: the eval judge (`judge-client.ts`, env-routed
// until slice 2), the outer panel runner (`runner/anthropic.ts`, slice 2), the advisor run and the
// opencode warm-up in `textgen.module.ts`. The file goes with the last of them. The KB answer path
// comes through provider-selection.ts; the unchanged decision functions live in
// ai-provider-env-import/legacy-selection.ts, which the boundary ratchet lists this file against.
import { Logger } from '@nestjs/common'
import {
  bridgeTextModel,
  chooseProvider,
  openCodeTextModel,
} from '../../ai-provider/legacy-selection'
import { ANTHROPIC_AUTH_REF } from '../../ai-provider'
import { createHttpTextStreamer } from '../../model-http/chat-stream'
import { resolveHttpModel } from '../../model-http-legacy/providers'
import { SecretStore } from '../../secrets/secret-store'
import type { TextStreamFn } from './anthropic-answer-generator'
import { ANSWER_MODEL, createAnthropicStreamer } from './anthropic-streamer'
import { createClaudeCliStreamer, DEFAULT_CLAUDE_CLI_TIMEOUTS } from './claude-cli-streamer'
import { findClaudeBin } from './provider-selection'

export {
  /** @public test-support: read by env-selection.bridge.spec.ts */
  bridgeTextModel,
  chooseProvider,
  openCodeTextModel,
  DEFAULT_TEXTGEN_BRIDGE_MODEL,
} from '../../ai-provider/legacy-selection'

const warnedHttpReasons = new Set<string>()

// A tool-less text streamer for an opencode-style model id over HTTP, or null (warning once per
// reason) when the id has no route or the credential belongs to another provider.
function httpTextStreamer(model: string, totalMs?: number, idleMs?: number): TextStreamFn | null {
  const resolved = resolveHttpModel(model)
  if (!resolved.ok) {
    if (!warnedHttpReasons.has(resolved.reason)) {
      warnedHttpReasons.add(resolved.reason)
      new Logger('provider-selection').warn(`text generation unavailable: ${resolved.reason}`)
    }
    return null
  }
  return createHttpTextStreamer(resolved.route, {
    callClass: 'interactive',
    deadlineMs: totalMs ?? DEFAULT_CLAUDE_CLI_TIMEOUTS.totalMs,
    ...(idleMs === undefined ? {} : { idleMs }),
  })
}

// Pick a ready text streamer (API key → CLI), or null when neither is available. Shared by the
// KB answer generator and the generic TextGenerationService so provider selection lives in one place.
// `binFinder` is injectable for tests; defaults to findClaudeBin.
export function selectStreamer(
  secrets: SecretStore,
  binFinder: () => string | null = findClaudeBin,
  model: string = ANSWER_MODEL,
  // The caller's own wall clock budget, for the reason `selectWorkspaceStreamer` states in full: the
  // 90s default is the answer lane's, and a caller producing a document rather than answering a
  // person is doing a different job. Absent keeps the default. It reaches the CLI binding only,
  // which is the one that spawns a process and can hang.
  totalMs?: number,
  // How long the call may produce nothing, when the caller wants silence measured rather than work.
  // Unlike totalMs, this also reaches the Anthropic-API branch below (family 8) — both bindings can
  // hang on a silent peer, and idle is the bound that applies to a stream either way.
  idleMs?: number,
): TextStreamFn | null {
  if (process.env.KB_ANSWER_PROVIDER === 'opencode') {
    const ocModel = openCodeTextModel()
    return ocModel ? httpTextStreamer(ocModel, totalMs, idleMs) : null
  }
  // The model bridge serves tool-less calls only, so this is the one selector that answers on it;
  // the agentic, workspace and code-search selectors return null under `bridge`.
  const bridgeModel = bridgeTextModel()
  if (bridgeModel) return httpTextStreamer(bridgeModel, totalMs, idleMs)
  const claudeBin = binFinder()
  const choice = chooseProvider(
    process.env.KB_ANSWER_PROVIDER,
    claudeBin !== null,
    secrets.has(ANTHROPIC_AUTH_REF),
  )
  if (choice === 'cli' && claudeBin) {
    return createClaudeCliStreamer({
      bin: claudeBin,
      model,
      ...(totalMs === undefined
        ? {}
        : {
            timeouts: {
              ...DEFAULT_CLAUDE_CLI_TIMEOUTS,
              totalMs,
              ...(idleMs === undefined ? {} : { idleMs }),
            },
          }),
    })
  }
  if (choice === 'anthropic' && secrets.has(ANTHROPIC_AUTH_REF)) {
    // family 8: the same idle budget a CLI caller can name above now reaches the Anthropic-API leg
    // too — undefined keeps anthropic-streamer.ts's own DEFAULT_IDLE_TIMEOUT_MS, so a caller with no
    // opinion still gets a bounded call rather than an unbounded one.
    return createAnthropicStreamer(
      () => secrets.resolve(ANTHROPIC_AUTH_REF).value,
      undefined,
      model,
      idleMs,
    )
  }
  return null
}
