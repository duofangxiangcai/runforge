import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common'
import { TextGenerationService } from '../core/textgen/textgen.service'
import type {
  AttachmentRef,
  Question,
  RepoRef,
  RequirementSession,
  SessionSummary,
  WorkspaceState,
} from './requirement.model'
import { RequirementSessionRepo } from './requirement.repo'
import { RequirementInterrogationService } from './requirement-interrogation.service'
import { nextPhase } from './requirement-ai'
import {
  assertAttachable,
  findSuperseded,
  hadAttachedContext,
  hasLiveContext,
  liveAttachments,
  markLost,
  uniqueAttachmentName,
} from './requirement-context-state'
import { RequirementWorkspaceService } from './workspace/requirement-workspace.service'

// The session lifecycle (create → start → answer → decompose, read, retract) and the four
// attach/detach paths of Requirement Interrogation (DESIGN 2026-07-23).
// **No authorization here.** RequirementController authenticates, wraps every call in
// governance.govern and runs assertOwner on the loaded session; every method below takes a
// session that has already passed that check (or, for create/list, the authenticated owner's
// username).
@Injectable()
export class RequirementSessionService {
  constructor(
    private readonly repo: RequirementSessionRepo,
    private readonly engine: RequirementInterrogationService,
    private readonly textgen: TextGenerationService,
    private readonly workspace: RequirementWorkspaceService,
  ) {}

  // Per-session serialization gate. All four attach/detach paths read the whole repos/attachments
  // list → mutate → write the whole list back. Without a gate the last write wins: the losing
  // record vanishes without a trace while its bytes stay on disk — invisible to the author,
  // undeletable, still counted against the session budget, absent from CONTEXT.md, yet the
  // model's Glob/Grep can still find it.
  // This is **not** an edge case: UiUpload's attachment variant hardcodes multiple, and
  // el-upload fires a change event per selected file, so picking N files in one go means N
  // concurrent POSTs. The usedBytes TOCTOU in saveAttachment is the same defect, closed off by
  // the same gate.
  // **This only guards the current process.** A second replica needs a database-level gate
  // (`SELECT … FOR UPDATE`, or optimistic validation on updated_at) — not done now: this service
  // is deployed as a single instance.
  // The controller takes the gate around "load → assertOwner → addRepo/removeRepo/addAttachments/
  // removeAttachment", so the session those four receive is the one read inside the gate.
  private readonly sessionLocks = new Map<number, Promise<void>>()

  async withSessionLock<T>(id: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(id) ?? Promise.resolve()
    // Both branches are fn: what's chained is **order**, not outcome — a failed prior request
    // shouldn't drag down the people queued behind it.
    const run = prev.then(fn, fn)
    // What goes into the map is a tail that never rejects, otherwise this promise would become an
    // unhandled rejection before the next caller even gets in line.
    const tail = run.then(
      () => {},
      () => {},
    )
    this.sessionLocks.set(id, tail)
    try {
      return await run
    } finally {
      // Only clean up if this is still the tail entry — otherwise it would wipe out someone
      // already queued behind it, and the gate would be worthless.
      if (this.sessionLocks.get(id) === tail) this.sessionLocks.delete(id)
    }
  }

  // The model gate of start/answer/decompose. The controller calls it before governance runs, so
  // an unavailable model answers 503 ahead of any 404/403.
  assertAiAvailable(task: 'interrogation' | 'decomposition'): void {
    if (!this.textgen.available('textgen:requirement-session')) {
      throw new ServiceUnavailableException(`AI ${task} is not available`)
    }
  }

  // Create the draft: **no AI call**. The author needs to attach repos and files first, so that
  // round 0's questions actually land on the point. That's also why textgen.available() isn't
  // checked here — that gate moves to start.
  async create(
    owner: string,
    input: { title: string; originalText: string },
  ): Promise<RequirementSession> {
    const session = await this.repo.create({
      owner,
      title: input.title,
      originalText: input.originalText,
      phase: 'draft',
      coverage: {},
      rounds: [],
    })
    await this.workspace.ensure(session.id)
    await this.workspace.writeContext(session.id, [], [])
    const updated = await this.repo.update(session.id, {
      workspaceState: this.freshWorkspaceState(),
    })
    return updated ?? session
  }

  // Round 0. The attach phase ends here; from now on answers/decompose carry the same workspace.
  async start(
    session: RequirementSession,
  ): Promise<{ session: RequirementSession; questions: Question[] }> {
    const id = session.id
    if (session.phase !== 'draft') {
      throw new ConflictException('Session has already started')
    }
    const { coverage, questions } = await this.engine.interrogate({
      originalText: session.originalText,
      rounds: [],
      phase: 'goal_gate',
      workspaceDir: await this.workspaceDirFor(session),
    })
    const round = {
      index: 0,
      questions,
      answers: [],
      askedAt: new Date().toISOString(),
      answeredAt: null,
    }
    const updated = await this.repo.update(
      id,
      {
        phase: nextPhase('goal_gate', coverage),
        coverage,
        rounds: [round],
      },
      session.version,
    )
    if (!updated) throw new NotFoundException(`Session ${id} not found`)
    return { session: await this.reconcile(updated), questions }
  }

  list(owner: string): Promise<SessionSummary[]> {
    return this.repo.listByOwner(owner)
  }

  get(session: RequirementSession): Promise<RequirementSession> {
    return this.reconcile(session)
  }

  async answer(
    session: RequirementSession,
    answers: { questionIndex: number; answer: string }[],
  ): Promise<{ session: RequirementSession; questions: Question[] }> {
    const id = session.id
    if (session.phase === 'draft') {
      throw new ConflictException('Session has not started yet')
    }
    // Close the last round: fill in the answers + answeredAt
    const rounds = session.rounds.slice()
    const open = rounds.at(-1)
    if (open?.answeredAt === null) {
      open.answers = answers
      open.answeredAt = new Date().toISOString()
    }
    // Grill it for another round
    const { coverage, questions } = await this.engine.interrogate({
      originalText: session.originalText,
      rounds,
      phase: session.phase,
      workspaceDir: await this.workspaceDirFor(session),
    })
    rounds.push({
      index: rounds.length,
      questions,
      answers: [],
      askedAt: new Date().toISOString(),
      answeredAt: null,
    })
    const phase = nextPhase(session.phase, coverage)
    const updated = await this.repo.update(id, { rounds, coverage, phase }, session.version)
    if (!updated) throw new NotFoundException(`Session ${id} not found`)
    return { session: await this.reconcile(updated), questions }
  }

  async decompose(session: RequirementSession): Promise<RequirementSession> {
    const id = session.id
    if (session.phase === 'draft' || session.phase === 'goal_gate') {
      throw new ConflictException('Goal not yet clear; cannot decompose (goal gate)')
    }
    const result = await this.engine.decompose({
      originalText: session.originalText,
      rounds: session.rounds,
      workspaceDir: await this.workspaceDirFor(session),
    })
    const updated = await this.repo.update(id, { phase: 'decomposed', result }, session.version)
    if (!updated) throw new NotFoundException(`Session ${id} not found`)
    return this.reconcile(updated)
  }

  // Attach a repo. The token **only lives in this request's memory**: clone uses it and drops it —
  // it is never persisted, never echoed back, never logged.
  // Call inside withSessionLock(session.id), with the session read inside that gate.
  async addRepo(
    session: RequirementSession,
    input: { url: string; branch: string; token: string },
  ): Promise<RequirementSession> {
    const id = session.id
    const { url, branch, token } = input
    const kept = await this.beginMutation(session, 'attach')
    // Which expired record this re-clone should supersede — identified by the repo itself
    // (url + branch), which is much stricter than by slug. Identifying by slug misfires:
    // `gitlab/team/api` and `github/other/api` share the base name `api`, so restoring the
    // latter first would delete the former's record along with its url, leaving the author
    // with nothing to re-enter; the remaining "pending restore" record would then point at
    // the repo he just cloned, and cloning against it again would shut the gate for good —
    // the restore would even look "complete".
    const superseded = findSuperseded(kept.repos, url, branch)
    const ref = await this.workspace.cloneRepo(
      id,
      url,
      branch,
      token,
      // Except for the record being superseded, **every record holds onto its own name**,
      // including ones marked expired: that's the name it needs back when it's restored, and
      // if something else took it, it can never return to `repos/api/`. The superseded record
      // must give its name up though — if it doesn't, re-cloning the same repo would only
      // produce an `api-2`, when the whole point of restoring was to get the original back.
      kept.repos.filter((r) => r.id !== superseded?.id).map((r) => r.slug),
    )
    // Supersede the old record: the same repo cannot be both "EXPIRED, not on disk" and
    // `repos/<slug>/` at once. The remaining expired records stay untouched: that's the list
    // the author works through one by one, and the only place he can still see the url and
    // branch.
    //
    // **Only supersede once it's actually been cloned back.** Mistyping a token mid-restore
    // is the single most common thing to happen, and when clone fails there's nothing on
    // disk: swapping the pending-restore record for a failed one would leave the session with
    // no expired record at all, closing the gate right there (ensure() has just rebuilt the
    // directory), forcing the author to wait for the next TTL sweep before he can even retry —
    // one mistyped character costing him a day of context, exactly the dead end the user's
    // ruling was meant to close off. So on failure the record is left as-is and only carries
    // the failure reason: the status stays "waiting to be restored", and both the page and
    // CONTEXT.md truthfully report why this attempt didn't succeed.
    const repos =
      ref.status === 'ready' || !superseded
        ? [...kept.repos.filter((r) => r.id !== superseded?.id), ref]
        : kept.repos.map((r) => (r.id === superseded.id ? { ...r, error: ref.error } : r))
    await this.workspace.writeContext(id, repos, liveAttachments(kept.attachments))
    // The expired markers on the attachment side (and workspaceState) have already been
    // persisted by beginMutation — when re-attaching to a reclaimed workspace, the
    // attachments' bytes are gone too, and marking them instead of deleting them is what
    // lets the author upload them back one at a time.
    const updated = await this.repo.update(id, { repos })
    if (!updated) throw new NotFoundException(`Session ${id} not found`)
    return updated
  }

  // Call inside withSessionLock(session.id), with the session read inside that gate.
  async removeRepo(session: RequirementSession, repoId: string): Promise<RequirementSession> {
    const id = session.id
    const target = session.repos.find((r) => r.id === repoId)
    if (!target) throw new NotFoundException(`Repo ${repoId} not found`)
    // Detach also has to ask "is it still on disk?" first. writeContext goes through
    // ensureSessionDir, which **rebuilds** a reclaimed directory — after that exists is true
    // while the record still says ready, so the next round hands the model an empty
    // directory as if it were a workspace full of code, and that 409 never even fires.
    // beginMutation is responsible for marking (and persisting) first, before touching disk.
    const kept = await this.beginMutation(session, 'detach')
    await this.workspace.removeRepo(id, target.slug)
    const repos = kept.repos.filter((r) => r.id !== repoId)
    // See liveAttachments: every rewrite of CONTEXT.md must filter out attachments marked
    // expired, and detaching a repo is a rewrite too. Mid-restore, the directory has already
    // been rebuilt by ensure(), and whatever gets written in there is something the model
    // will genuinely dig through next round.
    await this.workspace.writeContext(id, repos, liveAttachments(kept.attachments))
    const updated = await this.repo.update(id, { repos })
    if (!updated) throw new NotFoundException(`Session ${id} not found`)
    return updated
  }

  // Multi-file upload. Bytes go through memoryStorage straight into the workspace — no staging
  // directory, one less place to clean up.
  // Call inside withSessionLock(session.id), with the session read inside that gate.
  async addAttachments(
    session: RequirementSession,
    files: Express.Multer.File[],
  ): Promise<RequirementSession> {
    const id = session.id
    const kept = await this.beginMutation(session, 'attach')
    const attachments = [...kept.attachments]
    // The ones already written to disk. If the nth file in a batch is rejected (a budget
    // overrun is the most common way that happens mid-batch), the bytes of the first n-1
    // are already written while not a single record has been stored — they still count
    // against usedBytes, yet no AttachmentRef points to them anymore, so the author can
    // neither see nor delete them, and the session permanently loses that piece of space.
    // Hence: one failure, roll back the whole batch.
    const written: AttachmentRef[] = []
    try {
      for (const f of files) {
        // saveAttachment does its own name sanitizing, format gate, and budget gate — the
        // server never trusts a filename or format the client sends, even though the
        // frontend also filters it. Deduplication of names happens here: only this layer
        // knows both the "already stored" names and the ones just added in this batch.
        // **Anything marked expired doesn't count as already stored**: its bytes are long
        // gone from disk, and using it to reserve a name would mean re-uploading the same
        // file only produces a `spec-2.pdf`, when the whole point of restoring was to get
        // the original one back.
        const name = uniqueAttachmentName(
          f.originalname,
          attachments.filter((a) => !a.expired).map((a) => a.filename),
        )
        const ref = await this.workspace.saveAttachment(id, name, f.mimetype, f.buffer)
        written.push(ref)
        attachments.push(ref)
      }
    } catch (err) {
      // Rollback is best-effort: even if deletion fails, don't swap the original rejection
      // reason for an IO error — what the author needs to see is "why it was rejected".
      for (const ref of written) {
        await this.workspace.removeAttachment(id, ref.filename).catch(() => {})
      }
      throw err
    }
    // A re-uploaded file supersedes its own old record: the same filename can't be marked
    // "expired" while also sitting for real in attachments/ — that would tell the author and
    // the model two contradicting things at once. The rest of the markers stay as they are,
    // so the author can recover them one at a time.
    const restored = new Set(written.map((a) => a.filename))
    const merged = attachments.filter((a) => !(a.expired && restored.has(a.filename)))
    // CONTEXT.md only lists attachments that are truly on disk. The repo side differs:
    // renderContextMd writes any non-ready repo as "EXPIRED, not on disk. Do not assume
    // anything about its contents" — that's exactly the sentence we want the model to see,
    // so the full repo list is passed in; attachments have no equivalent phrasing, so only
    // the live ones are passed.
    await this.workspace.writeContext(id, kept.repos, liveAttachments(merged))
    // The expired markers on the repo side (and workspaceState) have already been persisted
    // by beginMutation — see addRepo.
    const updated = await this.repo.update(id, { attachments: merged })
    if (!updated) throw new NotFoundException(`Session ${id} not found`)
    return updated
  }

  // Call inside withSessionLock(session.id), with the session read inside that gate.
  async removeAttachment(session: RequirementSession, attId: string): Promise<RequirementSession> {
    const id = session.id
    const target = session.attachments.find((a) => a.id === attId)
    if (!target) throw new NotFoundException(`Attachment ${attId} not found`)
    // See removeRepo: detaching also rebuilds a reclaimed directory, so it likewise marks
    // (and persists) first.
    const kept = await this.beginMutation(session, 'detach')
    await this.workspace.removeAttachment(id, target.filename)
    const attachments = kept.attachments.filter((a) => a.id !== attId)
    // Same as above: after detaching an attachment, some of the remaining ones may still be
    // marked expired — they aren't on disk and must not be written into CONTEXT.md. The
    // full repo list is still passed in: renderContextMd writes expired ones as "not on
    // disk".
    await this.workspace.writeContext(id, kept.repos, liveAttachments(attachments))
    const updated = await this.repo.update(id, { attachments })
    if (!updated) throw new NotFoundException(`Session ${id} not found`)
    return updated
  }

  async retract(session: RequirementSession): Promise<void> {
    await this.workspace.destroy(session.id)
    await this.repo.remove(session.id)
  }

  // The **single** entry point for all four attach/detach paths. It collects three things that
  // must happen together in one place, instead of leaving every caller to remember to do them
  // itself (that's exactly why C1 hid thirty commits: "did we just reopen the gate" used to be a
  // boolean threaded through five statements, not a single persisted state transition):
  //   1. stat the disk once — the answers to "is this the first re-attach after reclamation" and
  //      "does the attach gate let this through" both come from this same stat;
  //   2. the gate (only attach needs it);
  //   3. **persist the expired markers before touching disk**.
  //
  // Point 3 is the crux. ensure() rebuilds a reclaimed directory, and the moment it does, the
  // attach gate closes again (exists is true, phase isn't draft, and there's no expired record).
  // If the markers only lived in memory, any throw after that point — a stray space pasted into
  // the url, a `.docx`, a budget overrun, a filename with a leading space — would leave behind a
  // session where "the directory exists but the record still says ready": the url is still
  // visible, yet the request forever 409s, and the author's only way out is deleting the session.
  // Once the markers are persisted first, the worst a mid-attempt failure can do is "nothing got
  // restored", while the gate is still open and a retry just works.
  private async beginMutation(
    session: RequirementSession,
    gate: 'attach' | 'detach',
  ): Promise<{ reclaimed: boolean; repos: RepoRef[]; attachments: AttachmentRef[] }> {
    const reclaimed = !(await this.workspace.exists(session.id))
    if (gate === 'attach') assertAttachable(session, reclaimed)
    const kept = markLost(session, reclaimed)
    if (reclaimed) {
      // workspaceState is refreshed at the same time: the directory is about to be rebuilt and
      // touched by ensure()/writeContext, so it really does start its clock again. If it doesn't
      // actually get built, that's fine too — reconcile will null it back out at read time,
      // going by what's actually on disk.
      await this.repo.update(session.id, {
        repos: kept.repos,
        attachments: kept.attachments,
        workspaceState: this.freshWorkspaceState(),
      })
    }
    // Building the directory happens **only on the attach path**, and only after the markers are
    // persisted. Detach doesn't need it: removeRepo/removeAttachment are no-ops on a path that
    // doesn't exist anyway.
    if (gate === 'attach') await this.workspace.ensure(session.id)
    return { reclaimed, ...kept }
  }

  private freshWorkspaceState(): WorkspaceState {
    const seededAt = new Date().toISOString()
    return { seededAt, expiresAt: this.workspace.expiresAtFrom(seededAt) }
  }

  // TTL reclamation only deletes the directory on disk and **never touches the database** — a
  // background timer rewriting a user's row is a write path nobody wants. So "expired" is filled
  // in at read time instead: once it's gone from disk, ready is presented as expired, and the
  // frontend uses that to prompt for a fresh token and re-clone, rather than showing ready and
  // letting the user click in to find nothing there. The persisted row stays as it is; disk is
  // always the authority.
  //
  // This is applied at **every point where a session is handed back** (getOne/start/answer/
  // decompose), not at the row that was just read in: the frontend replaces the whole local
  // session with an answer response, so filling it in only for getOne and missing the other three
  // would put this bug right back. It still matters across the three grilling paths: workspaceDirFor
  // stats the disk at the **start** of a round, and a sweep could easily land right in the middle
  // of that round — what's handed back afterward should reflect that truthfully. The row that was
  // just read in is not filled in here: it's consumed by workspaceDirFor, which does its own
  // exists check, and doing it here too would also incorrectly overwrite sessions that only have
  // attachments, where the repo side has no status to fill in at all.
  async reconcile(session: RequirementSession): Promise<RequirementSession> {
    // Not a single attached record = nothing to fill in, and it saves a stat too.
    if (session.repos.length === 0 && session.attachments.length === 0) return session
    if (await this.workspace.exists(session.id)) return session
    return {
      ...session,
      // workspaceState is nulled out at the same time: the frontend uses that to know "the whole
      // workspace is gone", which holds equally for a session that only has attachments, a case
      // the repo side's expired flag never reaches.
      workspaceState: null,
      // The records themselves are marked by the same rule used when persisting — the read-time
      // view and the marker actually written both go through the same function, so the two never
      // drift apart. **This shape only exists at read time, it is never written back**: persisting
      // it would turn a display concern into a write path triggered by a background reclamation.
      ...markLost(session, true),
    }
  }

  // Whether this round has a workspace to hand over at all. Three exits, judged by only two
  // predicates:
  //   · there's genuinely something of this session's on disk right now → hand over the directory
  //     (and renew it);
  //   · something was attached before but isn't there anymore → **refuse this round**, don't just
  //     run through anyway. Running through would mean passing off a plain-text answer as one
  //     that actually read the code, and by the time the author sees "expired" in the response,
  //     that answer has already been generated — the failure direction is consistent: never
  //     silently degrade. The user's ruling pairs renewal with re-attach precisely so that
  //     "refuse" has a way out: just re-attach.
  //   · nothing was ever attached → take the original plain-text path. This case matters: if an
  //     empty workspace also took the CLI-only branch, plain-text sessions on a deployment with
  //     only an API key would turn into a flat 503.
  //
  // "The directory still exists" is not the same as "the content is still there": once a directory
  // has been reclaimed, any subsequent re-attach or detach rebuilds it (ensure/ensureSessionDir),
  // leaving nothing inside but a CONTEXT.md. So the refusal decision is driven by hasLiveContext,
  // not by the stat alone — going by the stat alone, a session that mistypes its token on the
  // first re-attach after reclamation would get an empty shell as its cwd.
  //
  // Existence is checked **right here**, rather than reusing reconcile's conclusion: reconcile only
  // fills in repo status, and a session that only has attachments has no repo-side status to fill
  // in at all once its directory has been TTL-reclaimed — without this check here, we'd hand the
  // model a nonexistent path as its cwd. One extra stat trades away a whole class of failures that
  // only show up after expiry.
  async workspaceDirFor(session: RequirementSession): Promise<string | undefined> {
    const exists = await this.workspace.exists(session.id)
    if (!exists || !hasLiveContext(session)) {
      if (!hadAttachedContext(session)) return undefined
      throw new ConflictException(
        'The session workspace has been reclaimed; re-attach its repositories and files before continuing',
      )
    }
    // Renewal happens at the very moment the directory is handed over. TTL therefore measures
    // "how long since **nobody used it**", not "how long since it was built": one interrogation
    // spans several rounds, often several days, and reclaiming by creation time would pull the
    // floor out from under a session mid-way through. Renewal is anchored to this single spot —
    // this is the only place that decides "this round genuinely hands the directory to the
    // model", and all three of start/answer/decompose pass through here; scattering it across
    // three call sites would eventually leave one of them forgetting to renew. Paths that don't
    // use the workspace (list, read, attach, delete) naturally shouldn't renew it.
    await this.workspace.touch(session.id)
    return this.workspace.dir(session.id)
  }
}
