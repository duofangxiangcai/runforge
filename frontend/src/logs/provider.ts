import { apiFetch } from '@/api'
import type { LogFilters, LogLine } from './types'

function toQuery(f: LogFilters) {
  return {
    from: f.from,
    to: f.to,
    levels: f.levels?.join(','),
    context: f.context,
    reqId: f.reqId,
    runId: f.runId,
    username: f.username,
    text: f.text,
  }
}

export async function queryLogs(
  f: LogFilters & { limit?: number; cursor?: string },
): Promise<{ lines: LogLine[]; nextCursor: string | null }> {
  const res = await apiFetch<{ lines: LogLine[]; nextCursor: string | null }>('/api/logs/query', {
    query: { ...toQuery(f), limit: f.limit, cursor: f.cursor },
  })
  return res ?? { lines: [], nextCursor: null }
}

export async function logHits(
  f: LogFilters,
): Promise<{ buckets: { time: string; count: number }[] }> {
  const res = await apiFetch<{ buckets: { time: string; count: number }[] }>('/api/logs/hits', {
    query: toQuery(f),
  })
  return res ?? { buckets: [] }
}

export async function logUsers(): Promise<{ username: string; name: string }[]> {
  return (await apiFetch<{ username: string; name: string }[]>('/api/logs/users')) ?? []
}
