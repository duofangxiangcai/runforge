// The shared counting function (MGW §2, K-113, A9). A leaf: no imports, so the runner bundle can take it.
// Each message counts once: its final event if there is one, else its last event (cumulative usage,
// never summed across events of the same message).

export interface UsageCounts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

const clean = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0)

export function countUsage(
  events: { messageId: string; usage: UsageCounts; final: boolean }[],
): UsageCounts {
  const perMessage = new Map<string, { usage: UsageCounts; final: boolean }>()
  for (const e of events) {
    const seen = perMessage.get(e.messageId)
    if (seen?.final && !e.final) continue
    perMessage.set(e.messageId, { usage: e.usage, final: e.final })
  }
  const total: UsageCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const { usage } of perMessage.values()) {
    total.input += clean(usage.input)
    total.output += clean(usage.output)
    total.cacheRead += clean(usage.cacheRead)
    total.cacheWrite += clean(usage.cacheWrite)
  }
  return total
}
