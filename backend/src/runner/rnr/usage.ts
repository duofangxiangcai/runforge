import type { TokenUsage, UnifiedEvent } from '../../runtime/agt/agt.types'
import { countUsage } from '../../runtime/mgw/count-usage'
import { ZERO_USAGE } from './contract'

// Meters the CLI's usage with MGW's shared counting function (K-113, A9): one charge per model message,
// its last cumulative figure, never summed across the content-block lines that repeat it. The latest
// event per message is kept, so the meter is O(messages).
export class UsageCounter {
  private readonly perMessage = new Map<
    string,
    { messageId: string; usage: TokenUsage; final: boolean }
  >()
  sessionReported: TokenUsage = { ...ZERO_USAGE }

  count(ev: UnifiedEvent): void {
    // One result per CLI process; a resumed session reports again, so the processes' totals add up.
    if (ev.type === 'result-total') {
      const s = this.sessionReported
      this.sessionReported = {
        input: s.input + ev.usage.input,
        output: s.output + ev.usage.output,
        cacheRead: s.cacheRead + ev.usage.cacheRead,
        cacheWrite: s.cacheWrite + ev.usage.cacheWrite,
      }
    }
    if (ev.type === 'usage-delta')
      this.perMessage.set(ev.messageId, { messageId: ev.messageId, usage: ev.usage, final: false })
  }

  get metered(): TokenUsage {
    return countUsage([...this.perMessage.values()])
  }

  get tokens(): number {
    const m = this.metered
    return m.input + m.output + m.cacheRead + m.cacheWrite
  }
}
