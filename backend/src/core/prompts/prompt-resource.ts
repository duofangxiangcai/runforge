import type { CallContext, GatewayTool } from '../../gateway/tool'
import { FALLBACK_LOCALE } from './prompt-shape'
import type { Locale } from './prompt-shape'
import type { PromptService } from './prompt.service'

// The gateway face for out-of-stack callers and agents over MCP (DESIGN-0023 §Faces — "gateway
// resource: prompt.read"). Same lookup behind it as the in-stack library call; entering the gateway
// just means a prompt resolution rides the one governance envelope and is audited like any other call.
//
// `prompt.read` is a native/local read: no `authRef` (it reads the local prompt store, not a backend
// system), so the bounded-write guard / credential custody never apply. The result is the
// `ResolvedPrompt` (content + provenance + `fellBack`), so an agent sees a served locale gap without
// it being an error.
export function promptResource(prompts: PromptService): GatewayTool[] {
  return [
    {
      name: 'prompt.read',
      axis: 'prompt',
      kind: 'read',
      action: 'prompt.read',
      title: 'Resolve a capability prompt by entry point (+ locale, en fallback)',
      handler: (ctx: CallContext) =>
        prompts.lookup(str(ctx.input, 'entry_point'), locale(ctx.input)),
    },
  ]
}

function str(input: CallContext['input'], key: string): string {
  const value = input?.[key]
  return typeof value === 'string' ? value : ''
}

// Accept only the supported locales; anything else (or absent) defaults to `en` — the same
// English-authoritative posture as the fallback itself.
function locale(input: CallContext['input']): Locale {
  const value = input?.['locale']
  return value === 'zh' || value === 'de' || value === 'en' ? value : FALLBACK_LOCALE
}
