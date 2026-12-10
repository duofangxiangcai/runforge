// Pure functions for everything that is a "name" within the workspace. All I/O-free —
// these are security boundaries (path traversal, format gate, orphan reclamation), and a
// security boundary only holds if it can be tested cheaply and exhaustively.

// Formats the claude CLI's Read can't open: binary Office containers (which are really zip or
// OLE). Design record ruling 3 chose zero new dependencies, at the cost of these formats being
// explicitly unsupported — caught at the entry point, rather than letting the user wait through
// a round of Q&A before discovering it was never read.
export const BLOCKED_ATTACHMENT_EXT = ['.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx'] as const

const SLUG_FALLBACK = 'repo'

// Repo URL → a flat, filesystem-safe directory name. Keeps the full group/subgroup path,
// otherwise two identically-named repos in different subgroups collide into one directory.
export function repoSlug(url: string): string {
  let path = ''
  try {
    path = new URL(url).pathname
  } catch {
    return SLUG_FALLBACK
  }
  const cleaned = path
    .replace(/\.git$/i, '')
    .split('/')
    // Drop '..' and empty segments outright: a slug is a directory name, not a path.
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return cleaned || SLUG_FALLBACK
}

// Deduplication for when two repos with the same slug are attached in the same session.
export function uniqueSlug(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base
  let n = 2
  while (taken.includes(`${base}-${n}`)) n++
  return `${base}-${n}`
}

// Uploaded filename → a basename safe to write to disk, or null (refused). The directory part
// is always stripped: whatever path the client sends doesn't count, attachments can only land
// at the attachments/ level.
export function safeAttachmentName(raw: string): string | null {
  // Control characters (including NUL): can truncate a path or pollute logs. Refuse outright.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null
  const base = raw.split(/[/\\]/).pop() ?? ''
  const trimmed = base.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return null
  return trimmed
}

export function isBlockedAttachment(name: string): boolean {
  const lower = name.toLowerCase()
  return BLOCKED_ATTACHMENT_EXT.some((ext) => lower.endsWith(ext))
}

// Orphan reclamation adjudication. If the timestamp can't be parsed, we don't know how old it
// is, so it's treated as expired and reclaimed — never left on disk as if it were forever fresh.
export function isExpired(lastTouchedIso: string, nowMs: number, ttlMs: number): boolean {
  const t = Date.parse(lastTouchedIso)
  if (Number.isNaN(t)) return true
  return nowMs - t > ttlMs
}
