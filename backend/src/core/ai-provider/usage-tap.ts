// Usage tap and settle rules for the pass-through path (design P§3.5, R-41, R-42, R-44).
//
// Portions adapted from the Helicone project, https://github.com/Helicone/helicone, commit
// 6b057cdaf302c7b79b1f1e99cbf1c26132bd59de, files packages/cost/usage/anthropicUsageProcessor.ts
// and packages/cost/usage/openRouterUsageProcessor.ts (Apache License 2.0; see ./NOTICE for the
// origin and the full license text). Changed here: parsing is incremental (the stream is never
// buffered), usage that is absent, NaN or negative yields no result, and cost handling follows
// the gateway's ledger.
//
// OpenAI wire: the last chunk that has `usage` wins (a duplicate is not summed). Anthropic wire:
// `message_start.message.usage` for input and cache fields, merged with the LAST
// `message_delta.usage` for the cumulative output.
import { countedTokens } from './counted-tokens'

export type UsageWire = 'openai' | 'anthropic'

export interface TappedUsage {
  in: number
  out: number
  cached: number
  costUsd?: number
}

/** A model's prices in USD per million tokens. */
export interface Price {
  inPerM: number
  outPerM: number
  cachedPerM?: number
}

export interface UsageTap {
  onChunk(b: Buffer): void
  contentChars(): number
  result(): TappedUsage | null
}

// ponytail: a single line longer than this (a pretty-printed or hostile body) is dropped, not
// buffered; the call then lands on the estimate. Raise it only if a real upstream sends longer lines.
const MAX_LINE = 1024 * 1024

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : null

/** The usage object of an OpenAI-style event; absent, NaN or negative counts give null. */
function openaiUsage(u: Record<string, unknown>): TappedUsage | null {
  const d = record(u.prompt_tokens_details)
  const inT = u.prompt_tokens ?? u.input_tokens
  const outT = u.completion_tokens ?? u.output_tokens
  if (!isCount(inT) || !isCount(outT)) return null
  return {
    in: inT,
    out: outT,
    cached: isCount(d?.cached_tokens) ? Math.min(d.cached_tokens, inT) : 0,
    ...(isCount(u.cost) ? { costUsd: u.cost } : {}),
  }
}

/** The JSON text of one stream line (`data: {...}` or a bare object), else ''. */
function jsonOfLine(l: string): string {
  if (l.startsWith('data:')) return l.slice(5).trim()
  return l.startsWith('{') ? l : ''
}

export function createUsageTap(wire: UsageWire): UsageTap {
  let pending = ''
  let chars = 0
  let openai: TappedUsage | null = null
  let start: Record<string, unknown> | null = null
  let delta: Record<string, unknown> | null = null

  const text = (v: unknown): number => (typeof v === 'string' ? v.length : 0)

  const openaiEvent = (e: Record<string, unknown>): void => {
    const u = record(e.usage)
    // Absent, NaN or negative counts leave no usage: the estimate takes over.
    if (u) openai = openaiUsage(u)
    const choices = Array.isArray(e.choices) ? e.choices : []
    for (const c of choices) {
      const ch = record(c)
      const part = record(ch?.delta) ?? record(ch?.message)
      chars += text(part?.content) + text(part?.reasoning)
      // Tool-call arguments are output too (Anthropic's `partial_json` is counted below).
      const calls = Array.isArray(part?.tool_calls) ? part.tool_calls : []
      for (const call of calls) chars += text(record(record(call)?.function)?.arguments)
    }
  }

  const anthropicEvent = (e: Record<string, unknown>): void => {
    if (e.type === 'message_start') {
      start = record(record(e.message)?.usage)
    } else if (e.type === 'message_delta') {
      const u = record(e.usage)
      if (u) delta = u
    } else if (e.type === 'content_block_delta') {
      const d = record(e.delta)
      chars += text(d?.text) + text(d?.thinking) + text(d?.partial_json)
    } else if (e.type === 'message') {
      // A non-stream body: usage and content in one object.
      start = record(e.usage)
      delta = start
      for (const b of Array.isArray(e.content) ? e.content : []) chars += text(record(b)?.text)
    }
  }

  const line = (raw: string): void => {
    const l = raw.trim()
    const json = jsonOfLine(l)
    if (!json || json === '[DONE]') return
    let e: unknown
    try {
      e = JSON.parse(json)
    } catch {
      return
    }
    const rec = record(e)
    if (!rec) return
    if (wire === 'openai') openaiEvent(rec)
    else anthropicEvent(rec)
  }

  return {
    onChunk(b) {
      pending += b.toString('utf8')
      let i: number
      while ((i = pending.indexOf('\n')) >= 0) {
        line(pending.slice(0, i))
        pending = pending.slice(i + 1)
      }
      if (pending.length > MAX_LINE) pending = ''
    },
    contentChars() {
      return chars
    },
    result() {
      if (pending) {
        line(pending)
        pending = ''
      }
      if (wire === 'openai') return openai
      // Both halves are needed: a stream cut before message_delta has only the opening output count.
      if (!start || !delta) return null
      const m = { ...start, ...delta }
      const cacheRead = m.cache_read_input_tokens ?? 0
      const cacheWrite = m.cache_creation_input_tokens ?? 0
      if (!isCount(m.input_tokens) || !isCount(m.output_tokens)) return null
      if (!isCount(cacheRead) || !isCount(cacheWrite)) return null
      // Anthropic input_tokens excludes cache reads and writes; the ledger's `in` includes them.
      return {
        in: m.input_tokens + cacheRead + cacheWrite,
        out: m.output_tokens,
        cached: cacheRead,
      }
    },
  }
}

export interface SettleFacts {
  /** The forwarded request's characters, the base of the input estimate. */
  inputChars: number
  /** Whether a missing usage is estimated (an answer or output happened) or booked at nothing. */
  estimate: boolean
  billing: string
  price: Price | null
}

export interface UsageSettlement {
  usage: { in: number; out: number; cached: number } | null
  counted: number
  estimated: boolean
  costUsd: number | null
  costSource: 'reported' | 'price' | 'free' | 'unknown'
}

/**
 * The one booking rule for in-process and pass-through calls. Usage the upstream did not report
 * (absent, NaN, negative) is estimated as chars / 4, flagged, never 0 (I-08). Cost: reported, else
 * tokens x price, else free, else unknown (R-44).
 */
export function settleUsage(
  tapped: TappedUsage | null,
  contentChars: number,
  f: SettleFacts,
): UsageSettlement {
  let usage: UsageSettlement['usage'] = null
  let estimated = false
  if (tapped) {
    usage = { in: tapped.in, out: tapped.out, cached: tapped.cached }
  } else if (f.estimate) {
    usage = {
      in: Math.max(1, Math.ceil(f.inputChars / 4)),
      out: Math.ceil(contentChars / 4),
      cached: 0,
    }
    estimated = true
  }
  const counted = usage
    ? countedTokens({ input: usage.in - usage.cached, cacheRead: usage.cached, output: usage.out })
    : 0
  let costUsd: number | null = null
  let costSource: UsageSettlement['costSource'] = 'unknown'
  if (tapped?.costUsd !== undefined) {
    costUsd = tapped.costUsd
    costSource = 'reported'
  } else if (usage && f.price) {
    const p = f.price
    costUsd =
      ((usage.in - usage.cached) * p.inPerM +
        usage.cached * (p.cachedPerM ?? p.inPerM) +
        usage.out * p.outPerM) /
      1e6
    costSource = 'price'
  } else if (f.billing === 'free') {
    costUsd = 0
    costSource = 'free'
  }
  return { usage, counted, estimated, costUsd, costSource }
}
