import { BadRequestException, ForbiddenException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { MAX_ATTACHMENT_BYTES_PER_REQUEST, RequirementController } from './requirement.controller'
import { RequirementSessionService } from './requirement-session.service'
import type { RequirementSessionRepo } from './requirement.repo'
import type { RequirementInterrogationService } from './requirement-interrogation.service'
import type { Coverage, RequirementSession } from './requirement.model'

const LYNN = 'Bearer tok-lynn'
const WANG = 'Bearer tok-wang'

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

describe('RequirementController', () => {
  let controller: RequirementController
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
    const auth = new AuthService()
    auth.register('tok-lynn', { username: 'lynn', role: 'CN Developer', side: 'CN' })
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    const governance = new GovernanceService(new AuditStore())

    // The update after create must see the row that was just created — otherwise a patch
    // carrying only workspaceState would "update" a draft session into the default goal_gate,
    // and the test would no longer be exercising what the controller actually writes.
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

    // A real session service over the same stand-ins: these cases pin what the controller owns
    // (authentication, ownership, validation) and that each route reaches the service. The
    // session behaviour itself is in requirement-session.service.spec.ts.
    controller = new RequirementController(
      auth,
      governance,
      repo,
      new RequirementSessionService(
        repo,
        engine,
        textgen as unknown as import('../core/textgen/textgen.service').TextGenerationService,
        workspace as never,
      ),
    )
    await controller.onApplicationBootstrap()
  })

  it('start: persists a goal_gate session and returns the first interrogate batch', async () => {
    repo.getById.mockResolvedValue(session({ phase: 'draft' }))
    const res = await controller.start(1, LYNN)
    expect(res.session.owner).toBe('lynn')
    expect(res.session.phase).toBe('goal_gate')
    expect(res.questions[0].category).toBe(1)
  })

  it('create: 400 when originalText is empty', async () => {
    await expect(controller.create({ originalText: '  ' }, LYNN)).rejects.toThrow()
  })

  it('start: 503 when textgen unavailable', async () => {
    textgen.available = () => false
    await expect(controller.start(1, LYNN)).rejects.toThrow()
  })

  it('list: returns only the caller-owned summaries', async () => {
    const res = await controller.list(LYNN)
    expect(repo.listByOwner).toHaveBeenCalledWith('lynn')
    expect(res).toHaveLength(1)
  })

  it('getOne: owner can read', async () => {
    const res = await controller.getOne(1, LYNN)
    expect(res.id).toBe(1)
  })

  it('getOne: non-owner is forbidden', async () => {
    await expect(controller.getOne(1, WANG)).rejects.toThrow()
  })

  it('getOne: 404 when missing', async () => {
    repo.getById = jest.fn(async (_id: number) => null)
    await expect(controller.getOne(1, LYNN)).rejects.toThrow()
  })

  it('answer: records answers into the open round, re-interrogates, advances phase, returns next batch', async () => {
    repo.getById = jest.fn(async (_id: number) =>
      session({
        rounds: [
          {
            index: 0,
            questions: [
              { category: 1, text: 'goal?', options: [], recommended: '', rationale: '' },
            ],
            answers: [],
            askedAt: '2026-07-23T00:00:00.000Z',
            answeredAt: null,
          },
        ],
      }),
    )
    engine.interrogate = jest.fn(async (_input) => ({
      coverage: { '1': 'clear', '9': 'clear' } as Coverage,
      questions: [{ category: 2, text: 'entities?', options: [], recommended: '', rationale: '' }],
    }))

    const res = await controller.answer(
      1,
      { answers: [{ questionIndex: 0, answer: 'faster onboarding' }] },
      LYNN,
    )
    expect(repo.update).toHaveBeenCalled()
    const lastPatch = repo.update.mock.calls[repo.update.mock.calls.length - 1][1]
    expect(lastPatch.phase).toBe('clarifying')
    expect(res.questions[0].category).toBe(2)
  })

  it('answer: non-owner forbidden', async () => {
    await expect(controller.answer(1, { answers: [] }, WANG)).rejects.toThrow()
  })

  it('decompose: runs and stores result once past goal_gate', async () => {
    repo.getById = jest.fn(async (_id: number) => session({ phase: 'clarifying' }))
    const res = await controller.decompose(1, LYNN)
    expect(engine.decompose).toHaveBeenCalled()
    const patch = repo.update.mock.calls[repo.update.mock.calls.length - 1][1]
    expect(patch.phase).toBe('decomposed')
    expect(res.result?.refinedRequirement).toBe('clear')
  })

  it('decompose: non-owner forbidden', async () => {
    repo.getById = jest.fn(async (_id: number) => session({ phase: 'clarifying' }))
    await expect(controller.decompose(1, WANG)).rejects.toThrow()
  })

  it('retract: owner deletes → repo.remove called', async () => {
    await controller.retract(1, LYNN)
    expect(repo.remove).toHaveBeenCalledWith(1)
  })

  it('retract: non-owner forbidden', async () => {
    await expect(controller.retract(1, WANG)).rejects.toThrow()
  })

  describe('draft + start', () => {
    it('create stores a draft session and never calls the model', async () => {
      const created = await controller.create({ originalText: 'idea' }, LYNN)
      expect(created.phase).toBe('draft')
      // owner comes from the authenticated identity, not from the request body — this is the
      // tenant boundary, and session privacy rests entirely on it.
      expect(created.owner).toBe('lynn')
      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ owner: 'lynn' }))
      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ phase: 'draft' }))
      expect(engine.interrogate).not.toHaveBeenCalled()
    })

    // Creating a draft must not be blocked by model availability — attaching repos and
    // uploading attachments haven't reached the model yet.
    it('create works even when no model is available', async () => {
      textgen.available = () => false
      await expect(controller.create({ originalText: 'idea' }, LYNN)).resolves.toBeTruthy()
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

    // The endpoint already checks the scheme and that the text is clean, but never its length.
    // `findSuperseded` runs this url through `/\/+$/`, a quadratic shape: 100k slashes is enough to
    // block the event loop for tens of seconds, and any authenticated user can send it. The fix
    // belongs at the entry as a length bound, not in the pattern - the pattern is not wrong, the
    // unbounded input is.
    it('rejects a repository url that is too long', async () => {
      repo.getById.mockResolvedValue(RUNNING())
      workspace.exists.mockResolvedValue(false)
      await expect(
        controller.addRepo(
          1,
          { url: 'https://g/' + '/'.repeat(100_000), branch: 'b', token: 't' },
          LYNN,
        ),
      ).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('repos', () => {
    const DRAFT = () => session({ phase: 'draft' })

    it('clones and records the repo, echoing no token', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      const updated = await controller.addRepo(
        1,
        { url: 'https://g/workbench-demo/api.git', branch: 'develop', token: 'glpat-x' },
        LYNN,
      )
      expect(updated.repos).toHaveLength(1)
      // This is that gate: the token must never appear in the response body.
      expect(JSON.stringify(updated)).not.toContain('glpat-x')
      // The other leg: it must not be written into the database either. The token lives only
      // in this request's memory.
      expect(JSON.stringify(repo.update.mock.calls)).not.toContain('glpat-x')
    })

    it('requires url, branch and token', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      await expect(
        controller.addRepo(1, { url: '', branch: 'b', token: 't' }, LYNN),
      ).rejects.toBeInstanceOf(BadRequestException)
      await expect(
        controller.addRepo(1, { url: 'https://g/a.git', branch: 'b', token: '' }, LYNN),
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    // file:// would turn "cloning a repository" into "reading an arbitrary path on the host".
    it('only accepts http(s) urls', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      await expect(
        controller.addRepo(1, { url: 'file:///etc/passwd', branch: 'b', token: 't' }, LYNN),
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    // This endpoint gate and the one inside the service must **read the same piece of text**.
    // The endpoint used to only check `^https?://`, so the whole family of backslashes that
    // WHATWG treats as an authority terminator but curl / git don't would sail straight
    // through here, only to be refused by the service afterwards — harmless today (the
    // service is the real boundary), but the two gates are bound to drift apart eventually.
    // Both sides now go through isCleanUrlText first.
    it('refuses at the endpoint exactly what the service would refuse as ambiguous text', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      // Leading/trailing whitespace is not on this list: the controller trims first, and the
      // stray spaces a paste brings along are **legitimate** input. What's pinned down here
      // is what still leaves the various readers disagreeing after trimming.
      const ambiguous = [
        String.raw`https:///a\oauth2:glpat-x@g/x.git`,
        String.raw`https://g/x\y.git`,
        'https://g/x/ api.git',
        'https://g/x\r\n.git',
        `https://g/x${String.fromCharCode(0)}.git`,
      ]
      for (const url of ambiguous) {
        await expect(
          controller.addRepo(1, { url, branch: 'b', token: 't' }, LYNN),
        ).rejects.toBeInstanceOf(BadRequestException)
      }
      // Never once reaches disk: the gate sits before govern, so ensure() never gets a chance
      // to rebuild the directory.
      expect(workspace.ensure).not.toHaveBeenCalled()
      expect(workspace.cloneRepo).not.toHaveBeenCalled()
    })

    it('removes a repo from disk and from the record', async () => {
      repo.getById.mockResolvedValue(
        session({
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
        }),
      )
      const after = await controller.removeRepo(1, 'r1', LYNN)
      expect(after.repos).toHaveLength(0)
      expect(workspace.removeRepo).toHaveBeenCalledWith(1, 's')
    })

    it('refuses when the caller does not own the session', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      await expect(
        controller.addRepo(1, { url: 'https://g/a.git', branch: 'b', token: 't' }, WANG),
      ).rejects.toBeInstanceOf(ForbiddenException)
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

    it('stores each uploaded file and records its metadata', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      const updated = await controller.addAttachments(1, [file('a.png'), file('b.pdf')], LYNN)
      expect(updated.attachments.map((a) => a.filename)).toEqual(['a.png', 'b.pdf'])
    })

    it('rejects an empty upload', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      await expect(controller.addAttachments(1, [], LYNN)).rejects.toBeInstanceOf(
        BadRequestException,
      )
    })

    // The per-request total-byte gate (a user ruling, 50 MB). Multer uses memoryStorage, so
    // the bytes all sit on the heap: with only a per-file cap, an authenticated user could
    // pin down 20 MB × 10 = 200 MB of resident memory in a single request. This is a separate
    // concern from the session budget — that one governs bytes accumulating on disk over
    // time, this one governs RAM at the moment of upload.
    it('refuses a batch whose files are individually legal but collectively over the cap', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      const twenty = 20 * 1024 * 1024
      // 3 × 20 MB = 60 MB > 50 MB, and each file sits exactly on the per-file cap.
      await expect(
        controller.addAttachments(
          1,
          [file('a.png', twenty), file('b.png', twenty), file('c.png', twenty)],
          LYNN,
        ),
      ).rejects.toBeInstanceOf(BadRequestException)
      expect(workspace.saveAttachment).not.toHaveBeenCalled()
    })

    it('accepts a batch sitting exactly on the per-request cap', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      const half = MAX_ATTACHMENT_BYTES_PER_REQUEST / 2
      await expect(
        controller.addAttachments(1, [file('a.png', half), file('b.png', half)], LYNN),
      ).resolves.toBeTruthy()
      expect(workspace.saveAttachment).toHaveBeenCalledTimes(2)
    })

    it('removes an attachment from disk and from the record', async () => {
      repo.getById.mockResolvedValue(
        session({
          attachments: [
            { id: 'att-a.png', filename: 'a.png', size: 5, mime: 'image/png', uploadedAt: '' },
          ],
        }),
      )
      const after = await controller.removeAttachment(1, 'att-a.png', LYNN)
      expect(after.attachments).toHaveLength(0)
      expect(workspace.removeAttachment).toHaveBeenCalledWith(1, 'a.png')
    })

    it('refuses when the caller does not own the session', async () => {
      repo.getById.mockResolvedValue(DRAFT())
      await expect(controller.addAttachments(1, [file('a.png')], WANG)).rejects.toBeInstanceOf(
        ForbiddenException,
      )
    })
  })
})
