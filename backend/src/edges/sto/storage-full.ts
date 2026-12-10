import { statfs } from 'node:fs/promises'
import type { Readable } from 'node:stream'

// Finding #36: parallel transcript uploads filled the backend's root disk and surfaced as a generic
// 500 ("ENOSPC ... write"). A full store is the backend's condition, not the Pod's fault, so it is
// answered 507 with a Retry-After, which the runner's upload retry treats as "backend away".
export const STORAGE_MARGIN_BYTES = 256 * 1024 * 1024
export const STORAGE_RETRY_AFTER_S = 30

export class StorageFullError extends Error {
  constructor(detail: string) {
    super(`artifact store is out of space: ${detail}`)
  }
}

// Refuses before any byte is written when the filesystem under `dir` cannot hold the announced
// upload plus the margin. A body without a Content-Length counts as 0, so only the margin applies.
export async function assertFreeSpace(dir: string, body: Readable): Promise<void> {
  const header = (body as { headers?: Record<string, unknown> }).headers?.['content-length']
  const incoming = Number(header) || 0
  const s = await statfs(dir)
  const free = s.bavail * s.bsize
  if (free < incoming + STORAGE_MARGIN_BYTES) {
    throw new StorageFullError(`${free} bytes free, ${incoming} incoming`)
  }
}

// An ENOSPC raised while writing becomes the same refusal; anything else passes through.
export function mapEnospc(err: unknown): unknown {
  return (err as NodeJS.ErrnoException)?.code === 'ENOSPC' ? new StorageFullError(String(err)) : err
}
