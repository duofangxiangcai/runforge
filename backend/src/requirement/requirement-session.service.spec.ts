import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common'
import { RequirementSessionService } from './requirement-session.service'
import type { RequirementSessionRepo } from './requirement.repo'
import type { RequirementInterrogationService } from './requirement-interrogation.service'
import type { RequirementSession } from './requirement.model'

// The session behaviour behind RequirementController: phase gates, the model gate, reclaim and
// restore, superseding, batch rollback and the session gate. The service is called directly with
// the row the controller would have loaded; authentication, ownership and request validation stay
// in requirement.controller.spec.ts.

function session(over: Partial<RequirementSession> = {}): RequirementSession {
  return {
    id: 1,
    owner: 'lynn',
    title: 'idea',
    originalText: 'raw idea',
    phase: 'goal_gate',
    coverage: { '1': 'missing', '9': 'missing' },
    rounds: [],
    result: null,
    repos: [],
    attachments: [],
    workspaceState: null,
    version: 0,
    createdAt: '2026-07-23T00:00:00.000Z',
    updatedAt: '2026-07-23T00:00:00.000Z',
    ...over,
  }
}

describe('RequirementSessionService', () => {
  let service: RequirementSessionService
  let repo: jest.Mocked<RequirementSessionRepo>
  let engine: jest.Mocked<RequirementInterrogationService>
  let textgen: { available: () => boolean; generate: jest.Mock }
  let workspace: {
    dir: jest.Mock
    ensure: jest.Mock
    exists: jest.Mock
    touch: jest.Mock
    expiresAtFrom: jest.Mock
    cloneRepo: jest.Mock
    saveAttachment: jest.Mock
    removeRepo: jest.Mock
    removeAttachment: jest.Mock
    writeContext: jest.Mock
    destroy: jest.Mock
  }

  beforeEach(async () => {
    // The update after create must see the row that was just created — otherwise a patch
    // carrying only workspaceState would "update" a draft session into the default goal_gate,
    // and the test would no longer be exercising what the service actually writes.
    let stored: RequirementSession | null = null
    repo = {
      ensureTables: jest.fn(async () => {}),
      create: jest.fn(async (input) => {
        stored = session({ ...input, id: 9 })
        return stored
      }),
      getById: jest.fn(async () => session()),
      listByOwner: jest.fn(async () => [
        { id: 1, title: 'idea', phase: 'goal_gate', updatedAt: '2026-07-23T00:00:00.000Z' },
      ]),
      update: jest.fn(async (id, patch) => session({ ...(stored ?? {}), id, ...patch })),
      remove: jest.fn(async () => true),
    } as unknown as jest.Mocked<RequirementSessionRepo>

    engine = {
      interrogate: jest.fn(async () => ({
        coverage: { '1': 'partial', '9': 'missing' },
        questions: [{ category: 1, text: 'goal?', options: [], recommended: '', rationale: '' }],
      })),
      decompose: jest.fn(async () => ({
        refinedRequirement: 'clear',
        stories: [],
        keyEntities: [],
        successCriteria: [],
        assumptions: [],
        edgeCases: [],
        needsClarification: [],
      })),
    } as unknown as jest.Mocked<RequirementInterrogationService>

    textgen = { available: () => true, generate: jest.fn() }

    workspace = {
      dir: jest.fn((id: number) => `/ws/${id}`),
      ensure: jest.fn(async () => {}),
      exists: jest.fn(async () => true),
      touch: jest.fn(async () => {}),
      expiresAtFrom: jest.fn(() => '2026-08-04T00:00:00.000Z'),
      cloneRepo: jest.fn(async (_id, url, branch, _token, taken: string[]) => ({
        id: 'r1',
        url,
        branch,
        slug: taken.includes('a') ? 'a-2' : 'a',
        status: 'ready',
        error: null,
        clonedAt: '2026-08-03T00:00:00.000Z',
      })),
      saveAttachment: jest.fn(async (_id, filename: string, mime: string, bytes: Buffer) => ({
        id: `att-${filename}`,
        filename,
        size: bytes.byteLength,
        mime,
        uploadedAt: '2026-08-03T00:00:00.000Z',
      })),
      removeRepo: jest.fn(async () => {}),
      removeAttachment: jest.fn(async () => {}),
      writeContext: jest.fn(async () => {}),
      destroy: jest.fn(async () => {}),
    }

    service = new RequirementSessionService(
      repo,
      engine,
      textgen as unknown as import('../core/textgen/textgen.service').TextGenerationService,
      workspace as never,
    )
  })

  // The row the controller hands over: read through the repo at call time, so a test that swaps
  // repo.getById (or makes it stateful) sees its own data.
  const load = async (): Promise<RequirementSession> =>
    (await repo.getById(1)) as RequirementSession

  it('decompose: 409 while still in goal_gate', async () => {
    // The shared beforeEach's repo.getById defaults to returning a goal_gate session
    await expect(service.decompose(await load())).rejects.toThrow(/goal/i)
  })

  describe('draft + start', () => {
    it('create seeds the workspace and records when it expires', async () => {
      await service.create('lynn', { title: 'idea', originalText: 'idea' })
      expect(workspace.ensure).toHaveBeenCalledWith(9)
      expect(repo.update).toHaveBeenCalledWith(
        9,
        expect.objectContaining({
          workspaceState: { seededAt: expect.any(String), expiresAt: '2026-08-04T00:00:00.000Z' },
        }),
      )
    })

    it('start runs round 0 and leaves draft', async () => {
      repo.getById.mockResolvedValue(session({ phase: 'draft' }))
      const { session: started } = await service.start(await load())
      expect(started.phase).not.toBe('draft')
      expect(engine.interrogate).toHaveBeenCalled()
    })

    it('start passes the workspace directory once a ready repo is attached', async () => {
      repo.getById.mockResolvedValue(
        session({
          phase: 'draft',
          repos: [
            {
              id: 'r1',
              url: 'u',
              branch: 'b',
              slug: 's',
              status: 'ready',
              error: null,
              clonedAt: 'now',
            },
          ],
        }),
      )
      await service.start(await load())
      expect(engine.interrogate).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceDir: '/ws/1' }),
      )
    })

    // An empty workspace must not drag the session into the CLI-only branch — a plain-text
    // session has to keep working under any binding.
    it('start passes no workspace directory when nothing is attached', async () => {
      repo.getById.mockResolvedValue(session({ phase: 'draft' }))
      await service.start(await load())
      expect(engine.interrogate).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceDir: undefined }),
      )
    })

    it('start twice is a conflict', async () => {
      repo.getById.mockResolvedValue(session({ phase: 'clarifying' }))
      await expect(service.start(await load())).rejects.toBeInstanceOf(ConflictException)
    })

    it('answering a draft session is a conflict', async () => {
      repo.getById.mockResolvedValue(session({ phase: 'draft' }))
      await expect(service.answer(await load(), [])).rejects.toBeInstanceOf(ConflictException)
    })

    it('retract destroys the workspace', async () => {
      await service.retract(await load())
      expect(workspace.destroy).toHaveBeenCalledWith(1)
    })
  })

  describe('expiry reconciliation', () => {
    const withReadyRepo = () =>
      session({
        repos: [
          {
            id: 'r1',
            url: 'u',
            branch: 'b',
            slug: 's',
            status: 'ready',
            error: null,
            clonedAt: 'now',
          },
        ],
      })

    // The TTL only deletes the directory on disk, it never touches the database. Without
    // backfilling, the frontend would keep showing ready, and the user would only find out
    // there's nothing there after clicking in.
    it('reports a ready repo as expired once the workspace is gone', async () => {
      repo.getById.mockResolvedValue(withReadyRepo())
      workspace.exists.mockResolvedValue(false)
      const read = await service.get(await load())
      expect(read.repos[0].status).toBe('expired')
    })

    it('leaves a ready repo alone while the workspace is still on disk', async () => {
      repo.getById.mockResolvedValue(withReadyRepo())
      workspace.exists.mockResolvedValue(true)
      expect((await service.get(await load())).repos[0].status).toBe('ready')
    })

    // The copy handed back must be backfilled too. The frontend replaces the whole local
    // session with the answer response — if only getOne backfilled, the "shows ready, nothing
    // there once you click in" bug would immediately come back through this path. Same for
    // start / decompose.
    //
    // The directory is swept away **in the middle of this round**: it was still there when
    // workspaceDirFor checked (the first exists call returns true), and gone by the time the
    // result is handed back. This is precisely why reconcile still has to run on these three
    // paths — it isn't a casual addition.
    const sweptMidRound = () => {
      workspace.exists.mockReset()
      workspace.exists.mockResolvedValueOnce(true).mockResolvedValue(false)
    }

    it('reports the repo as expired in the session answer hands back', async () => {
      repo.getById.mockResolvedValue({ ...withReadyRepo(), phase: 'clarifying' as const })
      repo.update.mockResolvedValue({ ...withReadyRepo(), phase: 'clarifying' as const })
      sweptMidRound()
      const res = await service.answer(await load(), [])
      expect(res.session.repos[0].status).toBe('expired')
    })

    it('reports the repo as expired in the session start hands back', async () => {
      repo.getById.mockResolvedValue({ ...withReadyRepo(), phase: 'draft' as const })
      repo.update.mockResolvedValue(withReadyRepo())
      sweptMidRound()
      const res = await service.start(await load())
      expect(res.session.repos[0].status).toBe('expired')
    })

    it('reports the repo as expired in the session decompose hands back', async () => {
      repo.getById.mockResolvedValue({ ...withReadyRepo(), phase: 'clarifying' as const })
      repo.update.mockResolvedValue({ ...withReadyRepo(), phase: 'decomposed' as const })
      sweptMidRound()
      const res = await service.decompose(await load())
      expect(res.repos[0].status).toBe('expired')
    })

    it('marks the attachments of a reclaimed session as expired when it hands the session back', async () => {
      repo.getById.mockResolvedValue(
        session({
          attachments: [
            { id: 'att-a.png', filename: 'a.png', size: 5, mime: 'image/png', uploadedAt: '' },
          ],
        }),
      )
      workspace.exists.mockResolvedValue(false)
      expect((await service.get(await load())).attachments[0].expired).toBe(true)
    })

    // A session with only attachments attached has no repo status to backfill — clearing
    // workspaceState is the only "it's gone" signal it can ever receive. Without this, the
    // frontend would keep listing files that vanished from disk long ago as perfectly fine.
    it('nulls the workspace state of an attachments-only session once the directory is gone', async () => {
      repo.getById.mockResolvedValue(
        session({
          attachments: [
            { id: 'att-a.png', filename: 'a.png', size: 5, mime: 'image/png', uploadedAt: '' },
          ],
          workspaceState: { seededAt: 'then', expiresAt: 'soon' },
        }),
      )
      workspace.exists.mockResolvedValue(false)
      expect((await service.get(await load())).workspaceState).toBeNull()
    })

    it('keeps the workspace state while the directory is still on disk', async () => {
      repo.getById.mockResolvedValue(
        session({
          ...withReadyRepo(),
          workspaceState: { seededAt: 'then', expiresAt: 'soon' },
        }),
      )
      workspace.exists.mockResolvedValue(true)
      expect((await service.get(await load())).workspaceState).not.toBeNull()
    })

    // Only transforms at read time. Persisting it would create a second source of truth,
    // and a write path triggered by a background reclamation at that.
    it('never writes the reconciled view back to the database', async () => {
      repo.getById.mockResolvedValue(withReadyRepo())
      workspace.exists.mockResolvedValue(false)
      await service.get(await load())
      expect(repo.update).not.toHaveBeenCalled()
    })
  })

  // The TTL's semantics are "unused for this long". A single interrogation spans several
  // rounds and often several days — reclaiming by creation time would pull the workspace out
  // from under the session mid-way through.
  describe('touch on use', () => {
    const withReadyRepo = (over: Partial<RequirementSession> = {}) =>
      session({
        repos: [
          {
            id: 'r1',
            url: 'u',
            branch: 'b',
            slug: 's',
            status: 'ready',
            error: null,
            clonedAt: 'now',
          },
        ],
        ...over,
      })

    it('renews the workspace when start hands it to the model', async () => {
      repo.getById.mockResolvedValue(withReadyRepo({ phase: 'draft' }))
      await service.start(await load())
      expect(workspace.touch).toHaveBeenCalledWith(1)
    })

    it('renews the workspace when answer hands it to the model', async () => {
      repo.getById.mockResolvedValue(withReadyRepo({ phase: 'clarifying' }))
      await service.answer(await load(), [])
      expect(workspace.touch).toHaveBeenCalledWith(1)
    })

    it('renews the workspace when decompose hands it to the model', async () => {
      repo.getById.mockResolvedValue(withReadyRepo({ phase: 'clarifying' }))
      await service.decompose(await load())
      expect(workspace.touch).toHaveBeenCalledWith(1)
    })

    // Renewal follows only "actually used". A plain-text session never gets a directory in
    // the first place, and glancing at a list is even less of a use.
    it('does not renew a session that hands the model no workspace', async () => {
      repo.getById.mockResolvedValue(session({ phase: 'draft' }))
      await service.start(await load())
      expect(workspace.touch).not.toHaveBeenCalled()
    })

    it('does not renew on a plain read', async () => {
      repo.getById.mockResolvedValue(withReadyRepo())
      await service.get(await load())
      expect(workspace.touch).not.toHaveBeenCalled()
    })

    // The directory is already gone: renewing would conjure a .touched file out of nowhere,
    // reviving an empty directory into a "live workspace".
    it('does not renew a workspace that is already gone', async () => {
      repo.getById.mockResolvedValue(withReadyRepo({ phase: 'clarifying' }))
      workspace.exists.mockResolvedValue(false)
      await expect(service.answer(await load(), [])).rejects.toBeInstanceOf(ConflictException)
      expect(workspace.touch).not.toHaveBeenCalled()
    })
  })

  // Consistent failure direction: never silently degrade. If something was attached and the
  // workspace is gone, this round must not simply run anyway — running it would pass off a
  // plain-text answer as an answer that read the code, and the author wouldn't learn about
  // the "expired" state until reading it in the response after the answer has already been
  // generated.
  describe('refusing a degraded round', () => {
    const reclaimed = (over: Partial<RequirementSession> = {}) => {
      workspace.exists.mockResolvedValue(false)
      repo.getById.mockResolvedValue(
        session({
          phase: 'clarifying',
          repos: [
            {
              id: 'r1',
              url: 'u',
              branch: 'b',
              slug: 's',
              status: 'ready',
              error: null,
              clonedAt: '',
            },
          ],
          ...over,
        }),
      )
    }

    it('refuses to answer a round without the workspace the session was built on', async () => {
      reclaimed()
      await expect(service.answer(await load(), [])).rejects.toBeInstanceOf(ConflictException)
      expect(engine.interrogate).not.toHaveBeenCalled()
    })

    it('refuses to start a round without the workspace the session was built on', async () => {
      reclaimed({ phase: 'draft' })
      await expect(service.start(await load())).rejects.toBeInstanceOf(ConflictException)
      expect(engine.interrogate).not.toHaveBeenCalled()
    })

    it('refuses to decompose without the workspace the session was built on', async () => {
      reclaimed()
      await expect(service.decompose(await load())).rejects.toBeInstanceOf(ConflictException)
      expect(engine.decompose).not.toHaveBeenCalled()
    })

    // Says clearly what to do — the way out of this refusal is re-attaching, and re-attaching
    // now genuinely works.
    it('says what to do about it', async () => {
      reclaimed()
      await expect(service.answer(await load(), [])).rejects.toThrow(/re-attach/i)
    })

    // A session that only ever attached attachments must be refused too — the repo side has
    // no status to look at at all.
    it('refuses for a session that only ever held attachments', async () => {
      reclaimed({
        repos: [],
        attachments: [
          { id: 'att-a.png', filename: 'a.png', size: 5, mime: 'image/png', uploadedAt: '' },
        ],
      })
      await expect(service.answer(await load(), [])).rejects.toBeInstanceOf(ConflictException)
    })

    // The negative case matters just as much: a plain-text session that never attached
    // anything must be unaffected, or this guard would kill the entire plain-text path.
    it('still runs a round for a session that never attached anything', async () => {
      workspace.exists.mockResolvedValue(false)
      repo.getById.mockResolvedValue(session({ phase: 'clarifying' }))
      await expect(service.answer(await load(), [])).resolves.toBeTruthy()
      expect(engine.interrogate).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceDir: undefined }),
      )
    })

    // A repo whose clone failed never had a single byte land on disk — it doesn't count as
    // "this session depends on the workspace".
    it('still runs a round when the only repo never cloned', async () => {
      reclaimed({
        repos: [
          {
            id: 'r1',
            url: 'u',
            branch: 'b',
            slug: 's',
            status: 'failed',
            error: 'auth failed',
            clonedAt: '',
          },
        ],
      })
      await expect(service.answer(await load(), [])).resolves.toBeTruthy()
    })
  })

  // The design record promises "re-enter the token and re-pull after it expires". The
  // attach gate originally only recognized draft, so that promise had nowhere to be
  // honoured: the session shows expired, and any recovery action gets a 409.
  describe('re-attaching after the workspace is reclaimed', () => {
    // The url is the genuine one: re-attaching follows the "pull the same repo back" path,
    // and which stale record gets superseded is decided precisely by url.
    const RUNNING = () =>
      session({
        phase: 'clarifying',
        repos: [
          {
            id: 'r0',
            url: 'https://g/a.git',
            branch: 'b',
            slug: 'a',
            status: 'ready',
            error: null,
            clonedAt: '',
          },
        ],
        attachments: [
          { id: 'att-a.png', filename: 'a.png', size: 5, mime: 'image/png', uploadedAt: '' },
        ],
      })

    it('accepts a repo again once the workspace is gone', async () => {
      repo.getById.mockResolvedValue(RUNNING())
      workspace.exists.mockResolvedValue(false)
      await expect(
        service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' }),
      ).resolves.toBeTruthy()
      expect(workspace.cloneRepo).toHaveBeenCalled()
    })

    it('accepts attachments again once the workspace is gone', async () => {
      repo.getById.mockResolvedValue(RUNNING())
      workspace.exists.mockResolvedValue(false)
      await expect(
        service.addAttachments(await load(), [
          {
            originalname: 'b.pdf',
            mimetype: 'application/pdf',
            size: 5,
            buffer: Buffer.alloc(5, 1),
          } as Express.Multer.File,
        ]),
      ).resolves.toBeTruthy()
      expect(workspace.saveAttachment).toHaveBeenCalled()
    })

    // The record is **marked**, not deleted. Deleting it would erase the url, branch and
    // filename together, leaving the author nothing to type it back in from — and slug
    // deduplication must ignore these marked records, or re-pulling the same repo would only
    // ever get a `a-2`.
    it('marks the stale records instead of deleting them, and frees their names', async () => {
      repo.getById.mockResolvedValue(RUNNING())
      workspace.exists.mockResolvedValue(false)
      const updated = await service.addRepo(await load(), {
        url: 'https://g/a.git',
        branch: 'b',
        token: 't',
      })
      // An expired record doesn't hold on to its name: taken is empty, so the re-pull comes
      // back as `a` itself.
      expect(workspace.cloneRepo).toHaveBeenCalledWith(1, 'https://g/a.git', 'b', 't', [])
      expect(updated.repos.map((r) => [r.slug, r.status])).toEqual([['a', 'ready']])
      // The marking is persisted separately by beginMutation — and before ensure(), see the
      // regression test below.
      const marking = repo.update.mock.calls[0][1]
      // That attachment is still on record — marked as "gone", not wiped out.
      expect(marking.attachments).toEqual([
        expect.objectContaining({ filename: 'a.png', expired: true }),
      ])
      expect(marking.workspaceState).toEqual({
        seededAt: expect.any(String),
        expiresAt: '2026-08-04T00:00:00.000Z',
      })
    })

    // C1's regression. ensure() rebuilds the reclaimed directory, and the moment it does the
    // attach gate closes again; the marking must **already be persisted** before that, or any
    // throw afterwards would leave behind a session where "the directory exists, but the
    // record still says ready" — the gate stays closed forever, the url is visible but can
    // never be recovered, and the author is left with deleting the whole session as the only
    // way out.
    it('persists the expired markings BEFORE ensure() reopens the gate', async () => {
      repo.getById.mockResolvedValue(RUNNING())
      workspace.exists.mockResolvedValue(false)
      await service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' })
      expect(repo.update.mock.invocationCallOrder[0]).toBeLessThan(
        workspace.ensure.mock.invocationCallOrder[0],
      )
      expect(repo.update.mock.calls[0][1].repos).toEqual([
        expect.objectContaining({ slug: 'a', status: 'expired' }),
      ])
    })

    // The other half of the same invariant: this round **fails**, and the session must still
    // be re-attachable.
    it('leaves the session re-attachable when the re-attach itself is rejected', async () => {
      repo.getById.mockResolvedValue(RUNNING())
      workspace.exists.mockResolvedValue(false)
      workspace.cloneRepo.mockRejectedValueOnce(new BadRequestException('nope'))
      await expect(
        service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' }),
      ).rejects.toBeInstanceOf(BadRequestException)
      // The marking was already persisted before the failure: repo marked expired, attachment
      // marked expired.
      const marking = repo.update.mock.calls[0][1]
      expect(marking.repos).toEqual([expect.objectContaining({ status: 'expired' })])
      expect(marking.attachments).toEqual([expect.objectContaining({ expired: true })])
      // So the next re-attach sees "there's still something waiting to be restored", and the
      // gate stays open — even though ensure() has already rebuilt the directory.
      repo.getById.mockResolvedValue(
        session({ ...RUNNING(), ...(marking as Partial<RequirementSession>) }),
      )
      workspace.exists.mockResolvedValue(true)
      await expect(
        service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' }),
      ).resolves.toBeTruthy()
    })

    // CONTEXT.md: the whole repo list is passed in (renderContextMd writes expired as "not on
    // disk", and that's exactly the sentence the model is meant to see), while only the
    // attachments still present are passed in — the attachment side has no equivalent
    // wording, so listing an expired one would simply be a lie.
    it('lets an expired repo reach CONTEXT.md but keeps expired files out of it', async () => {
      repo.getById.mockResolvedValue(
        session({
          phase: 'clarifying',
          repos: [
            {
              id: 'r0',
              url: 'u',
              branch: 'b',
              slug: 'z',
              status: 'ready',
              error: null,
              clonedAt: '',
            },
          ],
          attachments: [
            { id: 'att-a.png', filename: 'a.png', size: 5, mime: 'image/png', uploadedAt: '' },
          ],
        }),
      )
      workspace.exists.mockResolvedValue(false)
      await service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' })
      const [, repos, attachments] = workspace.writeContext.mock.calls.at(-1) as [
        number,
        { slug: string; status: string }[],
        unknown[],
      ]
      expect(repos.map((r) => [r.slug, r.status]).sort()).toEqual([
        ['a', 'ready'],
        ['z', 'expired'],
      ])
      expect(attachments).toEqual([])
    })

    it('drops the stale record the re-pull supersedes, so no slug is claimed twice', async () => {
      repo.getById.mockResolvedValue(RUNNING())
      workspace.exists.mockResolvedValue(false)
      const updated = await service.addRepo(await load(), {
        url: 'https://g/a.git',
        branch: 'b',
        token: 't',
      })
      expect(updated.repos.filter((r) => r.slug === 'a')).toHaveLength(1)
    })

    // The gate only lets through "the workspace is gone" and "something hasn't been restored
    // yet". When neither holds, that 409 is correct.
    it('still refuses while the session is running and its workspace is fine', async () => {
      repo.getById.mockResolvedValue(RUNNING())
      workspace.exists.mockResolvedValue(true)
      await expect(
        service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' }),
      ).rejects.toBeInstanceOf(ConflictException)
    })

    it('closes again once everything has been restored', async () => {
      repo.getById.mockResolvedValue(
        session({
          phase: 'clarifying',
          repos: [
            {
              id: 'r0',
              url: 'u',
              branch: 'b',
              slug: 'a',
              status: 'ready',
              error: null,
              clonedAt: '',
            },
          ],
          attachments: [
            {
              id: 'att-a.png',
              filename: 'a.png',
              size: 5,
              mime: 'image/png',
              uploadedAt: '',
              expired: false,
            },
          ],
        }),
      )
      workspace.exists.mockResolvedValue(true)
      await expect(
        service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' }),
      ).rejects.toBeInstanceOf(ConflictException)
    })

    // A reviewer's probe, reproduced exactly: a session with two repos plus one attachment
    // gets reclaimed, then recovered piece by piece. The crux is that the first re-attach's
    // `ensure()` already rebuilds the directory — if the gate only recognized "the directory
    // is gone", steps 2 and 3 would both 409, the author could only save one repo, and the
    // other repo and that file would be gone for good (even the url would have been deleted).
    it('restores two repos and a file one at a time, losing nothing', async () => {
      let stored = session({
        phase: 'clarifying',
        repos: [
          {
            id: 'r0',
            url: 'https://g/a.git',
            branch: 'b',
            slug: 'a',
            status: 'ready',
            error: null,
            clonedAt: '',
          },
          {
            id: 'r1',
            url: 'https://g/b.git',
            branch: 'b',
            slug: 'b',
            status: 'ready',
            error: null,
            clonedAt: '',
          },
        ],
        attachments: [
          {
            id: 'att-spec.pdf',
            filename: 'spec.pdf',
            size: 5,
            mime: 'application/pdf',
            uploadedAt: '',
          },
        ],
      })
      repo.getById.mockImplementation(async () => stored)
      repo.update.mockImplementation(async (_id, patch) => {
        stored = { ...stored, ...patch } as RequirementSession
        return stored
      })
      // The directory has been reclaimed; the first re-attach's ensure() rebuilds it, and it
      // stays there after that.
      let onDisk = false
      workspace.exists.mockImplementation(async () => onDisk)
      workspace.ensure.mockImplementation(async () => {
        onDisk = true
      })
      // A faithful stand-in for uniqueSlug: the name comes from the url, and a suffix is only
      // added on a clash — whether it clashes or not is exactly what this example is proving.
      workspace.cloneRepo.mockImplementation(
        async (_id: number, url: string, branch: string, _token: string, taken: string[]) => {
          const base = (url.split('/').pop() ?? '').replace(/\.git$/, '')
          const slug = taken.includes(base) ? `${base}-2` : base
          return {
            id: `new-${slug}`,
            url,
            branch,
            slug,
            status: 'ready',
            error: null,
            clonedAt: '',
          }
        },
      )

      // Step 1: pull a back.
      const afterA = await service.addRepo(await load(), {
        url: 'https://g/a.git',
        branch: 'b',
        token: 't',
      })
      expect(afterA.repos.map((r) => [r.slug, r.status])).toEqual([
        ['b', 'expired'],
        ['a', 'ready'],
      ])
      expect(afterA.attachments[0]).toEqual(expect.objectContaining({ expired: true }))

      // Step 2: the directory is **now** on disk — this step used to 409.
      const afterB = await service.addRepo(await load(), {
        url: 'https://g/b.git',
        branch: 'b',
        token: 't',
      })
      expect(afterB.repos.map((r) => [r.slug, r.status])).toEqual([
        ['a', 'ready'],
        ['b', 'ready'],
      ])
      // Both urls stay present throughout, the author doesn't have to retype them from
      // memory.
      expect(afterB.repos.map((r) => r.url).sort()).toEqual(['https://g/a.git', 'https://g/b.git'])
      expect(afterB.attachments[0]).toEqual(expect.objectContaining({ expired: true }))

      // Step 3: upload the file back — it comes back under its original name, not
      // spec-2.pdf.
      const afterFile = await service.addAttachments(await load(), [
        {
          originalname: 'spec.pdf',
          mimetype: 'application/pdf',
          size: 5,
          buffer: Buffer.alloc(5, 1),
        } as Express.Multer.File,
      ])
      expect(afterFile.attachments.map((a) => [a.filename, a.expired ?? false])).toEqual([
        ['spec.pdf', false],
      ])
      expect(afterFile.repos.map((r) => r.status)).toEqual(['ready', 'ready'])
      // Everything is now restored → the gate closes again.
      await expect(
        service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' }),
      ).rejects.toBeInstanceOf(ConflictException)
    })

    // Every CONTEXT.md rewrite during recovery has to hold the same line: nothing that isn't
    // on disk may be written up as "it's right there". On the repo side renderContextMd writes
    // "EXPIRED, not on disk"; the attachment side has no equivalent wording — so the only
    // option is to leave it out.
    describe('CONTEXT.md never lists a file that is not on disk', () => {
      // A half-restored session: spec.pdf has already been uploaded back, notes.md is still
      // marked expired, and the directory was already rebuilt by ensure() — the model really
      // will go rummaging through attachments/ on the next round.
      const halfRestored = () => {
        let stored = session({
          phase: 'draft',
          attachments: [
            {
              id: 'att-spec.pdf',
              filename: 'spec.pdf',
              size: 5,
              mime: 'application/pdf',
              uploadedAt: '',
            },
            {
              id: 'att-notes.md',
              filename: 'notes.md',
              size: 5,
              mime: 'application/pdf',
              uploadedAt: '',
            },
          ],
        })
        repo.getById.mockImplementation(async () => stored)
        repo.update.mockImplementation(async (_id, patch) => {
          stored = { ...stored, ...patch } as RequirementSession
          return stored
        })
        let onDisk = false
        workspace.exists.mockImplementation(async () => onDisk)
        workspace.ensure.mockImplementation(async () => {
          onDisk = true
        })
      }
      const contextFiles = () =>
        (
          (
            workspace.writeContext.mock.calls.at(-1) as [number, unknown, { filename: string }[]]
          )[2] ?? []
        ).map((a) => a.filename)
      const upload = (originalname: string) =>
        ({
          originalname,
          mimetype: 'application/pdf',
          size: 5,
          buffer: Buffer.alloc(5, 1),
        }) as Express.Multer.File

      it('keeps the expired file out of the CONTEXT.md that detaching another file rewrites', async () => {
        halfRestored()
        const restored = await service.addAttachments(await load(), [upload('spec.pdf')])
        expect(contextFiles()).toEqual(['spec.pdf'])
        const specId = restored.attachments.find((a) => a.filename === 'spec.pdf')?.id as string
        await service.removeAttachment(await load(), specId)
        expect(contextFiles()).toEqual([])
      })

      it('keeps the expired file out of the CONTEXT.md that detaching a repo rewrites', async () => {
        halfRestored()
        const restored = await service.addRepo(await load(), {
          url: 'https://g/a.git',
          branch: 'b',
          token: 't',
        })
        expect(contextFiles()).toEqual([])
        await service.removeRepo(await load(), restored.repos[0].id)
        expect(contextFiles()).toEqual([])
      })
    })

    // Superseding is identified by "the repository itself", not by slug. A reviewer's probe:
    // two repositories share the basename `api`, and the author restores the second one
    // first — superseding by slug would delete **the other** repository's record, url and
    // all, and the one remaining on the recovery list would from then on point at the
    // repository he just pulled back, closing the gate along with it.
    describe('superseding the record a re-pull restores', () => {
      const restorable = (repos: { id: string; url: string; slug: string; branch?: string }[]) => {
        let stored = session({
          phase: 'clarifying',
          repos: repos.map((r) => ({
            id: r.id,
            url: r.url,
            branch: r.branch ?? 'b',
            slug: r.slug,
            status: 'ready' as const,
            error: null,
            clonedAt: '',
          })),
        })
        repo.getById.mockImplementation(async () => stored)
        repo.update.mockImplementation(async (_id, patch) => {
          stored = { ...stored, ...patch } as RequirementSession
          return stored
        })
        let onDisk = false
        workspace.exists.mockImplementation(async () => onDisk)
        workspace.ensure.mockImplementation(async () => {
          onDisk = true
        })
        // A faithful stand-in for uniqueSlug: the name comes from the url's basename, and a
        // suffix is only added on a clash. Credentials are stripped following the real
        // implementation's rule — RepoRef.url never carries a token.
        workspace.cloneRepo.mockImplementation(
          async (_id: number, url: string, branch: string, _token: string, taken: string[]) => {
            const clean = url.replace(/^(https?:\/\/)[^/@]*@/i, '$1')
            const base = (clean.split('/').pop() ?? '').replace(/\.git$/, '')
            const slug = taken.includes(base) ? `${base}-2` : base
            return {
              id: `new-${slug}`,
              url: clean,
              branch,
              slug,
              status: 'ready',
              error: null,
              clonedAt: '',
            }
          },
        )
      }
      const pull = async (url: string, branch = 'b') =>
        service.addRepo(await load(), { url, branch, token: 't' })

      it('restores two repositories sharing a basename, whichever order they come back in', async () => {
        restorable([
          { id: 'r0', url: 'https://gitlab/team/api.git', slug: 'api' },
          { id: 'r1', url: 'https://github/other/api.git', slug: 'api-2' },
        ])
        // Restore the second one first.
        const step1 = await pull('https://github/other/api.git')
        expect(step1.repos.map((r) => [r.slug, r.status, r.url])).toEqual([
          ['api', 'expired', 'https://gitlab/team/api.git'],
          ['api-2', 'ready', 'https://github/other/api.git'],
        ])
        // The remaining record still points at **the other** repository — the author pulls
        // by it, and what comes back is exactly the one he's still missing.
        const step2 = await pull('https://gitlab/team/api.git')
        expect(step2.repos.map((r) => [r.slug, r.status, r.url])).toEqual([
          ['api-2', 'ready', 'https://github/other/api.git'],
          ['api', 'ready', 'https://gitlab/team/api.git'],
        ])
        // Both are back → the gate closes.
        await expect(pull('https://gitlab/team/api.git')).rejects.toBeInstanceOf(ConflictException)
      })

      it('matches across a trailing .git and a different case', async () => {
        restorable([{ id: 'r0', url: 'https://GitLab/team/api.git', slug: 'api' }])
        const after = await pull('https://gitlab/team/api')
        expect(after.repos.map((r) => [r.slug, r.status])).toEqual([['api', 'ready']])
      })

      it('does not let one branch of a repository supersede another', async () => {
        restorable([
          { id: 'r0', url: 'https://g/api.git', slug: 'api', branch: 'main' },
          { id: 'r1', url: 'https://g/api.git', slug: 'api-2', branch: 'dev' },
        ])
        const after = await pull('https://g/api.git', 'dev')
        expect(after.repos.map((r) => [r.slug, r.branch, r.status])).toEqual([
          ['api', 'main', 'expired'],
          ['api-2', 'dev', 'ready'],
        ])
      })

      // A repository that was never attached must not "conveniently" consume a record
      // awaiting recovery, nor steal its name.
      it('does not consume an expired record when a different repository is attached', async () => {
        restorable([{ id: 'r0', url: 'https://g/api.git', slug: 'api' }])
        const after = await pull('https://g/other.git')
        expect(after.repos.map((r) => [r.slug, r.status])).toEqual([
          ['api', 'expired'],
          ['other', 'ready'],
        ])
      })

      // The exact-text pass must **run first**: with only the loose comparison left, `…/a.git`
      // and `…/a` would both hit, and the author pasting back his own record verbatim would
      // end up superseding the other one instead.
      it('supersedes the record whose url is written exactly the way it was pulled', async () => {
        restorable([
          { id: 'r0', url: 'https://g/a.git', slug: 'a' },
          { id: 'r1', url: 'https://g/a', slug: 'a-2' },
        ])
        const after = await pull('https://g/a')
        expect(after.repos.map((r) => [r.slug, r.status, r.url])).toEqual([
          ['a', 'expired', 'https://g/a.git'],
          ['a-2', 'ready', 'https://g/a'],
        ])
      })

      // At most one record is superseded at a time. If the loose comparison ever mistakes two
      // records for one, the cost may only ever be "leaving one extra record awaiting
      // recovery", never losing another url — the latter is exactly what this round is meant
      // to fix for good.
      it('never supersedes more than one record at a time', async () => {
        restorable([
          { id: 'r0', url: 'https://g/a.git', slug: 'a' },
          { id: 'r1', url: 'https://g/a/', slug: 'a-2' },
        ])
        const after = await pull('https://g/a')
        expect(after.repos.filter((r) => r.status === 'expired').map((r) => r.url)).toEqual([
          'https://g/a/',
        ])
      })

      // The author pastes back the whole url with credentials attached (that's exactly what
      // GitLab's clone box hands out), and it's still recognized as the same repository. This
      // also pins down the dependency on withoutCredentials: that's Task 7's code, and if it
      // changes someone has to say so out loud.
      it('matches a re-pull whose url carries credentials', async () => {
        restorable([{ id: 'r0', url: 'https://g/a.git', slug: 'a' }])
        const after = await pull('https://user:pw@g/a.git')
        expect(after.repos.map((r) => [r.slug, r.status, r.url])).toEqual([
          ['a', 'ready', 'https://g/a.git'],
        ])
      })

      // Only an expired record is waiting to be restored. A ready one is sitting right there
      // on disk, and superseding it would wipe a perfectly good clone out of the record while
      // its directory is still on disk.
      it('never supersedes a repository that is still on disk', async () => {
        restorable([
          { id: 'r0', url: 'https://g/a.git', slug: 'a' },
          { id: 'r1', url: 'https://g/b.git', slug: 'b' },
        ])
        await pull('https://g/a.git')
        const after = await pull('https://g/a.git')
        expect(after.repos.map((r) => [r.slug, r.status, r.url])).toEqual([
          ['b', 'expired', 'https://g/b.git'],
          ['a', 'ready', 'https://g/a.git'],
          ['a-2', 'ready', 'https://g/a.git'],
        ])
      })

      // Path case is not flattened: when a self-hosted git http-backend runs on a
      // case-sensitive filesystem, `/Team/api` and `/team/api` are two different
      // repositories. Getting this wrong means losing another url, so it's better to leave an
      // extra record awaiting recovery. The hostname works the other way — case is already
      // insensitive in DNS (see `matches across a trailing .git and a different case` above).
      it('treats two paths differing only in case as two repositories', async () => {
        restorable([{ id: 'r0', url: 'https://g/Team/api.git', slug: 'api' }])
        const after = await pull('https://g/team/api.git')
        expect(after.repos.map((r) => [r.slug, r.status, r.url])).toEqual([
          ['api', 'expired', 'https://g/Team/api.git'],
          ['api-2', 'ready', 'https://g/team/api.git'],
        ])
      })

      // A mistyped token mid-recovery: a failed clone **must not** consume the record
      // awaiting recovery. Consuming it would leave no expired record, the gate would close
      // immediately, and the author would have to wait for the TTL to sweep the directory
      // away again before retrying — and ensure() just rebuilt it, which is a full day away.
      // One mistyped character shouldn't cost the session a whole day of context.
      it('lets the author retry after a mistyped token', async () => {
        restorable([{ id: 'r0', url: 'https://g/api.git', slug: 'api' }])
        // Fails only this once; the next call automatically falls back to the successful
        // stand-in restorable set up.
        workspace.cloneRepo.mockImplementationOnce(
          async (_id: number, url: string, branch: string) => ({
            id: 'new-api',
            url,
            branch,
            slug: 'api',
            status: 'failed',
            error: 'authentication failed',
            clonedAt: '',
          }),
        )
        const afterFailure = await service.addRepo(await load(), {
          url: 'https://g/api.git',
          branch: 'b',
          token: 'wrong',
        })
        // The record is still waiting to be restored, the author can still see the url, and
        // can also see why this attempt didn't succeed.
        expect(afterFailure.repos.map((r) => [r.slug, r.status, r.url, r.error])).toEqual([
          ['api', 'expired', 'https://g/api.git', 'authentication failed'],
        ])
        // Try again with the correct token — this step used to be a 409.
        const afterRetry = await service.addRepo(await load(), {
          url: 'https://g/api.git',
          branch: 'b',
          token: 'right',
        })
        // The name is recovered too: not api-2.
        expect(afterRetry.repos.map((r) => [r.slug, r.status, r.error])).toEqual([
          ['api', 'ready', null],
        ])
      })

      // The negative case: when this isn't a recovery (there's no corresponding expired
      // record), a failed clone is still recorded exactly as-is — that record is the only
      // place the author can see the reason it failed.
      it('still records a failed clone that restores nothing', async () => {
        restorable([{ id: 'r0', url: 'https://g/api.git', slug: 'api' }])
        workspace.cloneRepo.mockImplementationOnce(
          async (_id: number, url: string, branch: string) => ({
            id: 'new-other',
            url,
            branch,
            slug: 'other',
            status: 'failed',
            error: 'authentication failed',
            clonedAt: '',
          }),
        )
        const after = await pull('https://g/other.git')
        expect(after.repos.map((r) => [r.slug, r.status])).toEqual([
          ['api', 'expired'],
          ['other', 'failed'],
        ])
      })
    })

    // The directory outlives its contents: the TTL swept the directory away, re-attaching or
    // detaching rebuilds it, yet there's nothing inside but CONTEXT.md. At this point the
    // shell must not be handed to the model (a straight 503 on API-key-only deployments), and
    // it **also** must not silently run a plain-text round passing as an answer that read the
    // code — a session that once had something attached must be told.
    describe('refusing when the workspace outlived its contents', () => {
      const shell = (over: Partial<RequirementSession>) => {
        workspace.exists.mockResolvedValue(true)
        repo.getById.mockResolvedValue(session({ phase: 'clarifying', ...over }))
      }
      const EXPIRED_REPO = {
        id: 'r1',
        url: 'u',
        branch: 'b',
        slug: 's',
        status: 'expired' as const,
        error: null,
        clonedAt: '',
      }
      const FAILED_REPO = { ...EXPIRED_REPO, status: 'failed' as const, error: 'auth failed' }
      const EXPIRED_FILE = {
        id: 'att-a.png',
        filename: 'a.png',
        size: 5,
        mime: 'image/png',
        uploadedAt: '',
        expired: true,
      }

      it('refuses when the only repository is expired', async () => {
        shell({ repos: [EXPIRED_REPO] })
        await expect(service.answer(await load(), [])).rejects.toBeInstanceOf(ConflictException)
        expect(engine.interrogate).not.toHaveBeenCalled()
      })

      it('refuses when the only attachment is expired', async () => {
        shell({ attachments: [EXPIRED_FILE] })
        await expect(service.answer(await load(), [])).rejects.toThrow(/re-attach/i)
      })

      // The first re-attach after reclamation already mistyped the token: the record is
      // [failed] plus an expired attachment, and the directory has already been rebuilt by
      // ensure().
      it('refuses when a failed re-clone left the workspace empty', async () => {
        shell({ repos: [FAILED_REPO], attachments: [EXPIRED_FILE] })
        await expect(service.answer(await load(), [])).rejects.toBeInstanceOf(ConflictException)
      })

      // The shell is never handed out — this is exactly the reason the predicate was split
      // out in the first place, and it still holds after the refusal.
      it('hands the model neither the shell nor a renewed ttl', async () => {
        shell({ repos: [EXPIRED_REPO] })
        await expect(service.answer(await load(), [])).rejects.toBeInstanceOf(ConflictException)
        expect(workspace.touch).not.toHaveBeenCalled()
      })

      // The negative case: a session that never attached anything is unaffected, and neither
      // is the failed-clone kind (its bytes never landed on disk in the first place).
      it('still runs a plain-text round for a session that never had anything on disk', async () => {
        shell({ repos: [FAILED_REPO] })
        await expect(service.answer(await load(), [])).resolves.toBeTruthy()
        expect(engine.interrogate).toHaveBeenCalledWith(
          expect.objectContaining({ workspaceDir: undefined }),
        )
        expect(workspace.touch).not.toHaveBeenCalled()
      })
    })

    // Detaching is also a "CONTEXT.md rewrite", and the real writeContext conveniently
    // rebuilds a reclaimed directory along the way. Without markLost, what gets written is
    // "repos/t-b/ is right there" and a spec.pdf that's long gone, the model takes it all at
    // face value on the next round, and because the record still says ready and the
    // directory is back, even that 409 never fires.
    describe('detaching from a workspace that was already reclaimed', () => {
      const reclaimedDraft = () => {
        let stored = session({
          phase: 'draft',
          repos: [
            {
              id: 'ra',
              url: 'https://g/a.git',
              branch: 'b',
              slug: 't-a',
              status: 'ready',
              error: null,
              clonedAt: '',
            },
            {
              id: 'rb',
              url: 'https://g/b.git',
              branch: 'b',
              slug: 't-b',
              status: 'ready',
              error: null,
              clonedAt: '',
            },
          ],
          attachments: [
            {
              id: 'att-spec.pdf',
              filename: 'spec.pdf',
              size: 5,
              mime: 'application/pdf',
              uploadedAt: '',
            },
          ],
        })
        repo.getById.mockImplementation(async () => stored)
        repo.update.mockImplementation(async (_id, patch) => {
          stored = { ...stored, ...patch } as RequirementSession
          return stored
        })
        // The directory has been reclaimed — and writeContext goes through ensureSessionDir,
        // so writing it rebuilds it.
        let onDisk = false
        workspace.exists.mockImplementation(async () => onDisk)
        workspace.writeContext.mockImplementation(async () => {
          onDisk = true
        })
      }
      const wrote = () =>
        workspace.writeContext.mock.calls.at(-1) as [
          number,
          { slug: string; status: string }[],
          { filename: string }[],
        ]

      it('marks what it can no longer honour instead of writing it up as live', async () => {
        reclaimedDraft()
        const after = await service.removeRepo(await load(), 'ra')
        expect(wrote()[1].map((r) => [r.slug, r.status])).toEqual([['t-b', 'expired']])
        expect(wrote()[2]).toEqual([])
        // What's persisted is the same copy — otherwise the next round would see exists as
        // true, the record still saying ready, and the model would get handed an empty
        // directory.
        expect(after.repos.map((r) => [r.slug, r.status])).toEqual([['t-b', 'expired']])
        expect(after.attachments[0]).toEqual(expect.objectContaining({ expired: true }))
        await expect(service.start(await load())).rejects.toBeInstanceOf(ConflictException)
      })

      it('does the same when an attachment is the thing being detached', async () => {
        reclaimedDraft()
        const after = await service.removeAttachment(await load(), 'att-spec.pdf')
        expect(wrote()[1].map((r) => r.status)).toEqual(['expired', 'expired'])
        expect(wrote()[2]).toEqual([])
        expect(after.attachments).toEqual([])
        expect(after.repos.map((r) => r.status)).toEqual(['expired', 'expired'])
      })

      // While the workspace is perfectly fine, detaching stays the original detaching:
      // nothing gets marked.
      it('marks nothing while the workspace is still on disk', async () => {
        reclaimedDraft()
        workspace.exists.mockResolvedValue(true)
        const after = await service.removeRepo(await load(), 'ra')
        expect(after.repos.map((r) => [r.slug, r.status])).toEqual([['t-b', 'ready']])
        expect(after.attachments[0].expired).toBeUndefined()
        expect(wrote()[2].map((a) => a.filename)).toEqual(['spec.pdf'])
      })
    })
  })

  describe('repos', () => {
    const DRAFT = () => session({ phase: 'draft' })

    // A failed clone still has to be recorded (the frontend needs to show why it failed),
    // not turned into a 500.
    it('records a failed clone instead of throwing', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      workspace.cloneRepo.mockResolvedValue({
        id: 'r1',
        url: 'https://g/a.git',
        branch: 'b',
        slug: 'a',
        status: 'failed',
        error: 'auth failed',
        clonedAt: 'now',
      })
      const updated = await service.addRepo(await load(), {
        url: 'https://g/a.git',
        branch: 'b',
        token: 't',
      })
      expect(updated.repos[0].status).toBe('failed')
    })

    it('passes the already-taken slugs so a second clone deduplicates', async () => {
      repo.getById.mockResolvedValue(
        session({
          phase: 'draft',
          repos: [
            {
              id: 'r0',
              url: 'u',
              branch: 'b',
              slug: 'a',
              status: 'ready',
              error: null,
              clonedAt: '',
            },
          ],
        }),
      )
      await service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' })
      expect(workspace.cloneRepo).toHaveBeenCalledWith(1, 'https://g/a.git', 'b', 't', ['a'])
    })

    it('rewrites CONTEXT.md after a repo changes', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      await service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' })
      expect(workspace.writeContext).toHaveBeenCalled()
    })

    it('404s on an unknown repo id', async () => {
      repo.getById.mockResolvedValue(session())
      await expect(service.removeRepo(await load(), 'nope')).rejects.toBeInstanceOf(
        NotFoundException,
      )
    })

    it('refuses to attach a repo after the session has started', async () => {
      repo.getById.mockResolvedValue(session({ phase: 'clarifying' }))
      await expect(
        service.addRepo(await load(), { url: 'https://g/a.git', branch: 'b', token: 't' }),
      ).rejects.toBeInstanceOf(ConflictException)
    })
  })

  describe('attachments', () => {
    const DRAFT = () => session({ phase: 'draft' })
    const file = (name: string, size = 5) =>
      ({
        originalname: name,
        mimetype: 'image/png',
        size,
        buffer: Buffer.alloc(size, 1),
      }) as Express.Multer.File

    // The frontend already blocks docx/pptx, but the server never trusts the client — the
    // same rule is enforced once on each side. Here it's thrown by workspace.saveAttachment
    // (that's where the format gate lives in the real implementation); the service's only
    // job is to not swallow it.
    it('propagates the blocked-format refusal from the workspace', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      workspace.saveAttachment.mockRejectedValue(new BadRequestException('cannot open .docx'))
      await expect(
        service.addAttachments(await load(), [file('spec.docx')]),
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    // When refused midway (the budget gate is most likely to trigger right here), the bytes
    // of the earlier files have already landed on disk, yet not a single record has been
    // saved: they still count towards usedBytes, but there's no longer any AttachmentRef
    // pointing at them, and the author can neither see them nor delete them. So the whole
    // batch rolls back.
    it('rolls back the files it already wrote when one in the batch is refused', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      workspace.saveAttachment
        .mockImplementationOnce(async (_id: number, filename: string) => ({
          id: `att-${filename}`,
          filename,
          size: 5,
          mime: 'image/png',
          uploadedAt: '',
        }))
        .mockRejectedValueOnce(new BadRequestException('Session workspace budget exceeded'))
      await expect(
        service.addAttachments(await load(), [file('a.png'), file('b.png')]),
      ).rejects.toBeInstanceOf(BadRequestException)
      expect(workspace.removeAttachment).toHaveBeenCalledWith(1, 'a.png')
      expect(repo.update).not.toHaveBeenCalled()
    })

    // Without deduplicating a repeated name, two records would point at the same file, and
    // deleting either one would take the other's bytes down with it.
    it('deduplicates a filename that is already taken', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      const updated = await service.addAttachments(await load(), [file('a.png'), file('a.png')])
      expect(updated.attachments.map((a) => a.filename)).toEqual(['a.png', 'a-2.png'])
    })

    it('deduplicates against attachments already on the session', async () => {
      repo.getById.mockResolvedValue(
        session({
          phase: 'draft',
          attachments: [
            { id: 'att-a.png', filename: 'a.png', size: 5, mime: 'image/png', uploadedAt: '' },
          ],
        }),
      )
      await service.addAttachments(await load(), [file('a.png')])
      expect(workspace.saveAttachment).toHaveBeenCalledWith(
        1,
        'a-2.png',
        'image/png',
        expect.any(Buffer),
      )
    })

    it('rewrites CONTEXT.md after an attachment changes', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      await service.addAttachments(await load(), [file('a.png')])
      expect(workspace.writeContext).toHaveBeenCalled()
    })

    it('404s on an unknown attachment id', async () => {
      repo.getById.mockResolvedValue(session())
      await expect(service.removeAttachment(await load(), 'nope')).rejects.toBeInstanceOf(
        NotFoundException,
      )
    })

    it('refuses to attach after the session has started', async () => {
      repo.getById.mockResolvedValue(session({ phase: 'clarifying' }))
      await expect(service.addAttachments(await load(), [file('a.png')])).rejects.toBeInstanceOf(
        ConflictException,
      )
    })
  })
  // The controller calls this before governance, so an unavailable model is a 503 ahead of any
  // 404/403 — and the message names which AI step is missing.
  describe('the model gate', () => {
    it('refuses interrogation with a 503 when no model is available', () => {
      textgen.available = () => false
      expect(() => service.assertAiAvailable('interrogation')).toThrow(
        new ServiceUnavailableException('AI interrogation is not available'),
      )
    })

    it('refuses decomposition with a 503 when no model is available', () => {
      textgen.available = () => false
      expect(() => service.assertAiAvailable('decomposition')).toThrow(
        new ServiceUnavailableException('AI decomposition is not available'),
      )
    })

    it('lets the round through when a model is available', () => {
      expect(() => service.assertAiAvailable('interrogation')).not.toThrow()
    })
  })

  // The gate the four attach/detach paths run under (the controller takes it around load →
  // assertOwner → the service call). requirement.workspace-integration.spec.ts races real
  // uploads and clones through it; these pin the gate's own contract.
  describe('the session gate', () => {
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

    it('runs a second holder on the same session only after the first has finished', async () => {
      const order: string[] = []
      let release: () => void = () => {}
      const first = service.withSessionLock(1, async () => {
        order.push('first:start')
        await new Promise<void>((resolve) => (release = resolve))
        order.push('first:end')
      })
      const second = service.withSessionLock(1, async () => {
        order.push('second')
      })
      await flush()
      expect(order).toEqual(['first:start'])
      release()
      await Promise.all([first, second])
      expect(order).toEqual(['first:start', 'first:end', 'second'])
    })

    it('serialises two concurrent attaches so neither record is lost', async () => {
      let stored = session({ phase: 'draft' })
      repo.getById.mockImplementation(async () => stored)
      repo.update.mockImplementation(async (_id, patch) => {
        stored = { ...stored, ...patch } as RequirementSession
        return stored
      })
      // Each save yields before it returns, which is exactly where an ungated second request
      // would read the stale list.
      workspace.saveAttachment.mockImplementation(async (_id: number, filename: string) => {
        await flush()
        return { id: `att-${filename}`, filename, size: 1, mime: 'text/plain', uploadedAt: '' }
      })
      const file = (originalname: string) =>
        ({ originalname, mimetype: 'text/plain', buffer: Buffer.from('x') }) as Express.Multer.File
      const attach = (name: string) =>
        service.withSessionLock(1, async () => service.addAttachments(await load(), [file(name)]))
      await Promise.all([attach('a.md'), attach('b.md')])
      expect(stored.attachments.map((a) => a.filename)).toEqual(['a.md', 'b.md'])
    })

    it('does not let a failed holder block the next one', async () => {
      const failed = service.withSessionLock(1, async () => {
        throw new Error('boom')
      })
      const next = service.withSessionLock(1, async () => 'ran')
      await expect(failed).rejects.toThrow('boom')
      await expect(next).resolves.toBe('ran')
    })

    it('does not make two different sessions wait for each other', async () => {
      let release: () => void = () => {}
      const held = service.withSessionLock(1, () => new Promise<void>((r) => (release = r)))
      await expect(service.withSessionLock(2, async () => 'free')).resolves.toBe('free')
      release()
      await held
    })
  })

  describe('optimistic concurrency across the model call', () => {
    // A compare-and-set stand-in for the repo: the version must match, else 409, like the pg repo.
    function casRepo(initial: RequirementSession) {
      let stored = initial
      repo.getById.mockImplementation(async () => structuredClone(stored))
      repo.update.mockImplementation(async (_id, patch, expectedVersion) => {
        if (expectedVersion !== undefined && expectedVersion !== stored.version) {
          throw new ConflictException('changed meanwhile')
        }
        stored = { ...stored, ...patch, version: stored.version + 1 } as RequirementSession
        return structuredClone(stored)
      })
      return () => stored
    }

    it('writes each model-call result against the version it read', async () => {
      repo.getById.mockResolvedValue(session({ phase: 'draft', version: 4 }))
      await service.start(await load())
      expect(repo.update).toHaveBeenCalledWith(1, expect.anything(), 4)
    })

    it('two concurrent answers: the second is refused and the first round survives', async () => {
      const current = casRepo(
        session({
          phase: 'clarifying',
          rounds: [
            {
              index: 0,
              questions: [],
              answers: [],
              askedAt: '2026-07-23T00:00:00.000Z',
              answeredAt: null,
            },
          ],
        }),
      )
      const answers = [{ questionIndex: 0, answer: 'a' }]
      const results = await Promise.allSettled([
        service.answer(await load(), answers),
        service.answer(await load(), answers),
      ])
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(current().rounds).toHaveLength(2)
      expect(current().version).toBe(1)
    })

    it('decompose over a session that moved on is refused', async () => {
      const current = casRepo(session({ phase: 'clarifying', version: 2 }))
      const stale = await load()
      await repo.update(1, { coverage: { '1': 'clear' } })
      await expect(service.decompose(stale)).rejects.toBeInstanceOf(ConflictException)
      expect(current().phase).toBe('clarifying')
    })
  })
})
