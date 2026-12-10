// Read side of VictoriaLogs (https://docs.victoriametrics.com/victorialogs/querying/). Uses the
// global `fetch`, so it follows the process-wide proxy dispatcher (core/net/outbound-proxy.ts):
// the VictoriaLogs host must be listed in NO_PROXY, or the proxy is asked to reach it.
import { victoriaLogsEndpoint } from '../core/logging/logging.config'
import { toNs } from './log-time'

const TIMEOUT_MS = 5_000

/** A VictoriaLogs call that ran out of time, as opposed to one that failed. */
export class VictoriaLogsTimeoutError extends Error {}

export class VictoriaLogsClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = TIMEOUT_MS,
  ) {}

  private async get(path: string, params: Record<string, string>): Promise<string> {
    const url = victoriaLogsEndpoint(this.baseUrl, path)
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    let res: Response
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) })
    } catch (err) {
      if ((err as Error).name === 'TimeoutError')
        throw new VictoriaLogsTimeoutError(
          `VictoriaLogs did not answer within ${this.timeoutMs} ms`,
        )
      throw new Error(`VictoriaLogs request failed: ${(err as Error).message}`)
    }
    if (!res.ok) throw new Error(`VictoriaLogs answered ${res.status}`)
    try {
      return await res.text()
    } catch (err) {
      throw new Error(`VictoriaLogs response failed: ${(err as Error).message}`)
    }
  }

  /**
   * The `limit` newest matching lines (the server picks the newest, unsorted), newest first.
   * Paging: `before` is an exclusive upper bound on `_time`; `offset` skips that many of the
   * newest lines inside the range (VictoriaLogs accepts `offset` only together with `limit`, see
   * the querying docs above). Nanosecond RFC3339 bounds are what VictoriaLogs itself prints.
   */
  async query(
    q: string,
    limit: number,
    before?: string,
    offset?: number,
  ): Promise<Record<string, unknown>[]> {
    const params: Record<string, string> = { query: q, limit: String(limit) }
    if (before) params.end = before
    if (offset) params.offset = String(offset)
    const body = await this.get('select/logsql/query', params)
    const rows = body
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>
        } catch {
          throw new Error('VictoriaLogs returned a line that is not JSON')
        }
      })
    const key = (r: Record<string, unknown>) => toNs(String(r._time)) ?? 0n
    return rows.sort((a, b) => Number(key(b) > key(a)) - Number(key(b) < key(a)))
  }

  async hits(
    q: string,
    from: string,
    to: string,
    step: string,
  ): Promise<{ time: string; count: number }[]> {
    const body = await this.get('select/logsql/hits', { query: q, start: from, end: to, step })
    let parsed: { hits?: { timestamps?: string[]; values?: number[] }[] }
    try {
      parsed = JSON.parse(body)
    } catch {
      throw new Error('VictoriaLogs returned a body that is not JSON')
    }
    const sums = new Map<string, number>()
    for (const g of parsed.hits ?? [])
      (g.timestamps ?? []).forEach((t, i) => sums.set(t, (sums.get(t) ?? 0) + (g.values?.[i] ?? 0)))
    return [...sums]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([time, count]) => ({ time, count }))
  }
}
