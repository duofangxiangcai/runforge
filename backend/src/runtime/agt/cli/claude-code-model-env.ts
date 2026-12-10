import { ANTHROPIC_API_KEY_ENV, CLAUDE_CODE_OAUTH_TOKEN_ENV } from './credential-env'
import { MGW_ANTHROPIC_BASE, MODEL_TOKEN_REF } from './launch-refs'

/**
 * The model environment a Pod's claude-code is given: the MGW anthropic endpoint, the model-only
 * token by reference (never its value), and the author alias as every model name the CLI can send.
 * `--model` covers only the main loop; the opus/sonnet/haiku aliases resolve through the pins.
 * `subagentPin` adds CLAUDE_CODE_SUBAGENT_MODEL (measured on 2.1.222: it overrides every subagent's
 * own `model`), so a launch whose subagents run on another model leaves it off.
 */
export function claudeCodeModelEnv(
  alias: string,
  opts: { subagentPin: boolean; subscriptionLogin?: boolean },
): Record<string, string> {
  // A CLI login route: the only credential is the subscription token (still by reference); the CLI
  // calls Anthropic directly, so no base URL and no alias pins.
  if (opts.subscriptionLogin) return { [CLAUDE_CODE_OAUTH_TOKEN_ENV]: MODEL_TOKEN_REF }
  const env: Record<string, string> = {
    [ANTHROPIC_API_KEY_ENV]: MODEL_TOKEN_REF,
    ANTHROPIC_BASE_URL: MGW_ANTHROPIC_BASE,
    ANTHROPIC_MODEL: alias,
    ANTHROPIC_DEFAULT_OPUS_MODEL: alias,
    ANTHROPIC_DEFAULT_SONNET_MODEL: alias,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: alias,
  }
  if (opts.subagentPin) env.CLAUDE_CODE_SUBAGENT_MODEL = alias
  return env
}
