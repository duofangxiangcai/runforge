import type { FileChange } from '../agt.types'

// Validation of a change list an in-process agent with file tools proposed (K-127, F-129). All or
// nothing: any invalid entry refuses the whole list and the reasons go back to the caller. The backend
// never executes model output; applying is CAP.applyChangeSet inside the docs-run Workspace.

export const MAX_FILE_BYTES = 1024 * 1024

export type ChangeSetCheck = { ok: true; changes: FileChange[] } | { ok: false; reasons: string[] }

/** `writableScope` entries are path prefixes (`docs/`) or exact paths. */
export function validateChangeSet(raw: unknown, writableScope: readonly string[]): ChangeSetCheck {
  if (!Array.isArray(raw)) return { ok: false, reasons: ['the change list is not an array'] }
  const reasons: string[] = []
  const seen = new Set<string>()
  const changes: FileChange[] = []
  raw.forEach((item, i) => {
    const at = `change #${i}`
    const c = item as Partial<FileChange> | null
    if (!c || typeof c.path !== 'string' || typeof c.content !== 'string') {
      reasons.push(`${at}: needs string path and content`)
      return
    }
    const path = c.path
    const segs = path.split('/')
    if (
      path === '' ||
      path.startsWith('/') ||
      path.includes('\0') ||
      segs.some((s) => s === '..' || s === '')
    ) {
      reasons.push(`${at}: path "${path}" is not a clean relative path`)
    } else if (segs.includes('.git')) {
      reasons.push(`${at}: path "${path}" touches .git`)
    } else if (
      !writableScope.some((s) => path === s || path.startsWith(s.endsWith('/') ? s : `${s}/`))
    ) {
      reasons.push(`${at}: path "${path}" is outside the writable scope`)
    }
    if (seen.has(path)) reasons.push(`${at}: path "${path}" appears twice`)
    seen.add(path)
    if (Buffer.byteLength(c.content, 'utf8') > MAX_FILE_BYTES)
      reasons.push(`${at}: "${path}" is over 1 MiB`)
    // UTF-8 round trip: a lone surrogate or a replacement character means the content was not valid text.
    if (Buffer.from(c.content, 'utf8').toString('utf8') !== c.content || c.content.includes('�')) {
      reasons.push(`${at}: "${path}" is not valid UTF-8`)
    }
    changes.push({ path, content: c.content })
  })
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, changes }
}
