import type { AgentCliPort } from '../agt.types'
import { ClaudeCodeAdapter } from './claude-code.adapter'
import { MockCliAdapter } from './mock-cli.adapter'
import { OpenCodeAdapter } from './opencode.adapter'

/** A fresh adapter per call: `parseEvent` keeps an inner-revision counter, so one instance per Attempt. */
export const ADAPTER_FACTORIES: Record<string, () => AgentCliPort> = {
  'claude-code': () => new ClaudeCodeAdapter(),
  opencode: () => new OpenCodeAdapter(),
  'mock-cli': () => new MockCliAdapter(),
}

export function adapterFor(cli: string): AgentCliPort | undefined {
  return ADAPTER_FACTORIES[cli]?.()
}
