import { ConflictException } from '@nestjs/common'
import type { AttachmentRef, RepoRef, RequirementSession } from './requirement.model'
import { withoutCredentials } from './workspace/git-clone'
import { stripTrailingSlashes } from '../core/util/trailing-slash'

// Pure helpers over a session's attached context (repos + attachments): what is on disk, what was
// lost to a TTL reclamation, and which record a re-attach restores. No IO here — the disk is
// stat'ed by RequirementSessionService and the result is passed in.

// De-duplication for attachments with the same name within one session. On the repo side this is
// handled by the workspace's uniqueSlug; on the attachment side, saveAttachment only sanitizes and
// does not de-duplicate, and writeFile overwrites — two `a.png` uploads would become two records
// pointing at the same file, and deleting either one would delete the other's bytes along with it.
// The extension is left unchanged: both the format gate and "does the model recognize this file"
// judge by extension.
export function uniqueAttachmentName(name: string, taken: readonly string[]): string {
  if (!taken.includes(name)) return name
  const dot = name.lastIndexOf('.')
  // dot > 0, not >= 0: for a name like `.env`, the whole name IS the base name — it should not be
  // split into an empty base plus a `.env` extension.
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let n = 2
  while (taken.includes(`${base}-${n}${ext}`)) n++
  return `${base}-${n}${ext}`
}

// The attach gate. Three cases let through:
//   1. draft — the attach phase belongs here to begin with;
//   2. the workspace is already gone — the design record's promise of "re-enter the token and
//      re-clone" applies, there's nothing underfoot right now, so this attach can't disrupt
//      anything;
//   3. the directory has come back, but the session is still holding onto records that haven't
//      been restored yet — restoration has to be doable one item at a time. Without this case,
//      the very first re-attach would have `ensure()` build the directory and immediately shut
//      the gate again: the author could only save one repo back, and the rest of the repos plus
//      every attachment would be gone for good. That is the real dead end.
// Refusal only happens when "the session is live, the workspace is intact, and nothing is
// waiting to be restored" — that's the one case where attaching truly wouldn't take effect.
// **Assertion only, no disk check and no return value**: `reclaimed` is looked up by the sole
// caller, beginMutation, and passed in — a function that both asserts and returns a fact needed
// elsewhere is the best way to hide what happens if the order gets mixed up.
// The call site is fixed to sit **after** assertOwner: someone who isn't the session's owner
// shouldn't even get to learn whether its directory exists.
export function assertAttachable(session: RequirementSession, reclaimed: boolean): void {
  if (reclaimed || session.phase === 'draft') return
  if (hasLostContext(session)) return
  throw new ConflictException('Session has already started; attachments are frozen')
}

// Something is still waiting to be restored: a repo marked expired, or an attachment marked
// expired.
export function hasLostContext(session: RequirementSession): boolean {
  return (
    session.repos.some((r) => r.status === 'expired') || session.attachments.some((a) => a.expired)
  )
}

// Once the workspace is reclaimed, records are **marked** as expired rather than deleted.
// Deleting looks more "honest" but actually turns restoration into a one-shot deal: the url,
// branch, and filename all disappear together, leaving the author nothing to re-enter from.
// After marking, the fact that disk is empty is still stated clearly (CONTEXT.md says "EXPIRED,
// not on disk", the page shows "expired"), and every record still has a way back.
export function markLost(
  session: RequirementSession,
  reclaimed: boolean,
): { repos: RepoRef[]; attachments: AttachmentRef[] } {
  if (!reclaimed) return { repos: session.repos, attachments: session.attachments }
  return {
    repos: session.repos.map((r) => (r.status === 'ready' ? { ...r, status: 'expired' } : r)),
    attachments: session.attachments.map((a) => (a.expired ? a : { ...a, expired: true })),
  }
}

export function liveAttachments(attachments: AttachmentRef[]): AttachmentRef[] {
  return attachments.filter((a) => !a.expired)
}

// "This session has had something attached before." failed is the one status whose bytes never
// touched disk in the first place. expired **counts**: it really did sit on disk once, and this
// is exactly what "refuse this round if the directory is gone" needs to recognize.
export function hadAttachedContext(session: RequirementSession): boolean {
  return session.repos.some((r) => r.status !== 'failed') || session.attachments.length > 0
}

// "There's genuinely content belonging to this session on disk right now." expired doesn't
// count — the record is still there, but the bytes are long gone.
export function hasLiveContext(session: RequirementSession): boolean {
  return (
    session.repos.some((r) => r.status === 'ready') ||
    liveAttachments(session.attachments).length > 0
  )
}

// Which expired record a re-clone should supersede: only **the same repo** counts, a much
// stricter test than slug — slug is just the url's base name, and two `api`s from different
// sources would collide. Different branches always mean different records (the author is free
// to attach two branches of the same repo separately), so branch has to match exactly. The url
// is compared verbatim first, then again after stripping credentials/case/trailing .git and
// slashes: the verbatim pass takes priority, guaranteeing that pasting the url back unchanged
// supersedes exactly the author's own record; the loose pass catches cases like `…/api.git`
// versus `…/api` that name the same repo differently. **At most one record is superseded**:
// getting it wrong at worst leaves one extra expired record behind (the author can just restore
// it again), while superseding an extra one would mean losing a url all over again.
export function findSuperseded(repos: RepoRef[], url: string, branch: string): RepoRef | undefined {
  const expired = repos.filter((r) => r.status === 'expired' && r.branch === branch)
  return expired.find((r) => r.url === url) ?? expired.find((r) => bareUrl(r.url) === bareUrl(url))
}

// Folds "different ways of writing the same repo" into one shape: strips credentials, drops the
// trailing `/` and `.git`.
// **Only scheme + host are lowercased, the path is kept as-is**: hostnames are already
// case-insensitive under DNS, but paths may not be — a self-hosted git http-backend running on
// a case-sensitive filesystem treats `/Team/api` and `/team/api` as two different repos.
// Flattening the path too would make those two records look like one, losing a url again;
// leaving it unflattened at worst leaves one extra record waiting to be restored (the author
// just restores it again) — the safer direction.
export function bareUrl(url: string): string {
  const bare = stripTrailingSlashes(
    stripTrailingSlashes(withoutCredentials(url.trim()))
      // The `i` flag is required, and it must match repoSlug's `/\.git$/i`: without it, `…/api.GIT`
      // and `…/api.git` would be treated as two different repos, so restoring would fail to
      // supersede the expired record — leaving not just one extra record: hasLostContext would
      // stay true forever, the "workspace expired" banner would never go away, the attach gate
      // would never close back up, and that phantom record could never be deleted under the
      // draft-only detach gate.
      .replace(/\.git$/i, ''),
  )
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(bare)?.[0]
  return origin ? origin.toLowerCase() + bare.slice(origin.length) : bare.toLowerCase()
}
