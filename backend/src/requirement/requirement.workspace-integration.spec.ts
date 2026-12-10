// Integration spec for **the controller × a real workspace**. The rest of the controller test cases
// swap RequirementWorkspaceService out entirely for a set of `jest.fn(async () => …)` stand-ins —
// those stand-ins never throw, never touch the filesystem, and `repo.update` returns a row of
// synthetic data instead of the state that actually landed. C1 (a refused re-attach permanently
// bricks the session), C3 (concurrent mounts lose records, bytes stay on disk), and I1 (detaching
// from a reclaimed workspace throws a bare ENOENT) all survived thirty commits this way: the unit
// tests were all green, because stand-ins can't act out "what actually happened on disk."
//
// So this file goes the other way: a real RequirementWorkspaceService, a root produced by mkdtemp,
// an injected GitRunner (the `runner` seam exists for exactly this), and a session repo stand-in
// that actually persists a patch and can read it back on the next getById. Only once all three
// cases pass can this be called "fixed."
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BadRequestException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { RequirementController } from './requirement.controller'
import { RequirementSessionService } from './requirement-session.service'
import type { RequirementSessionRepo } from './requirement.repo'
import type { RequirementInterrogationService } from './requirement-interrogation.service'
import type { RequirementSession } from './requirement.model'
import { RequirementWorkspaceService } from './workspace/requirement-workspace.service'

const LYNN = 'Bearer tok-lynn'
const SESSION_ID = 1

function upload(name: string, bytes: string): Express.Multer.File {
  return {
    originalname: name,
    mimetype: 'text/plain',
    buffer: Buffer.from(bytes),
  } as unknown as Express.Multer.File
}

describe('RequirementController × the real workspace service', () => {
  let root: string
  let workspace: RequirementWorkspaceService
  let controller: RequirementController
  // The "database": one row, actually rewritten by update, actually read back by getById — the
  // controller's read-modify-write is therefore observable.
  let row: RequirementSession

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rq-integration-'))
    workspace = new RequirementWorkspaceService({
      root,
      ttlMs: 60_000,
      maxBytesPerSession: 500 * 1024 * 1024,
      // A stateful git stand-in: actually creates the directory, and actually refuses a non-empty
      // destination path the way git does.
      runner: async (args) => {
        const dest = args[args.length - 1]
        const url = args[args.length - 2]
        const existing = await readdir(dest).catch(() => null)
        if (existing && existing.length > 0) {
          throw new Error(`fatal: destination path '${dest}' already exists and is not empty`)
        }
        await mkdir(join(dest, '.git'), { recursive: true })
        await writeFile(join(dest, 'README.md'), `clone of ${url}\n`)
      },
    })

    row = {
      id: SESSION_ID,
      owner: 'lynn',
      title: 'idea',
      originalText: 'raw idea',
      phase: 'draft',
      coverage: {},
      rounds: [],
      result: null,
      repos: [],
      attachments: [],
      workspaceState: null,
      version: 0,
      createdAt: '2026-08-03T00:00:00.000Z',
      updatedAt: '2026-08-03T00:00:00.000Z',
    }
    const repo = {
      ensureTables: jest.fn(async () => {}),
      create: jest.fn(async () => row),
      // Hands out a fresh copy every time: whatever the controller mutates in place is only its own
      // copy — a change only counts once it goes through update.
      getById: jest.fn(async () => ({
        ...row,
        repos: row.repos.map((r) => ({ ...r })),
        attachments: row.attachments.map((a) => ({ ...a })),
      })),
      listByOwner: jest.fn(async () => []),
      update: jest.fn(async (_id: number, patch: Partial<RequirementSession>) => {
        row = { ...row, ...patch }
        return row
      }),
      remove: jest.fn(async () => true),
    } as unknown as jest.Mocked<RequirementSessionRepo>

    const auth = new AuthService()
    auth.register('tok-lynn', { username: 'lynn', role: 'CN Developer', side: 'CN' })
    controller = new RequirementController(
      auth,
      new GovernanceService(new AuditStore()),
      repo,
      new RequirementSessionService(
        repo,
        {
          interrogate: jest.fn(),
          decompose: jest.fn(),
        } as unknown as RequirementInterrogationService,
        { available: () => true } as never,
        workspace,
      ),
    )
    await controller.onApplicationBootstrap()
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // Interrogation has already started = the mount gate is closed, unless the workspace is gone or
  // something is still waiting to be recovered.
  function markStarted(): void {
    row = { ...row, phase: 'goal_gate' }
  }

  async function contextMd(): Promise<string> {
    return readFile(join(root, String(SESSION_ID), 'CONTEXT.md'), 'utf8')
  }

  describe('C1 — a rejected re-attach must not brick a reclaimed session', () => {
    // Mistyping one character (a stray space slipped into a paste, an NBSP, a `.docx`, one budget
    // overrun) costing the whole session its context — that's exactly the dead end the user ruling
    // was meant to fix for good.
    it('stays re-attachable after the first re-attach is refused', async () => {
      await workspace.ensure(SESSION_ID)
      await controller.addRepo(
        SESSION_ID,
        { url: 'https://g/x/api.git', branch: 'main', token: 't' },
        LYNN,
      )
      expect(row.repos.map((r) => r.status)).toEqual(['ready'])
      markStarted()
      // TTL reclamation
      await workspace.destroy(SESSION_ID)

      // The first re-attach is refused — and refused **after** ensure() (the host doesn't resolve,
      // the gate is inside cloneRepo).
      await expect(
        controller.addRepo(SESSION_ID, { url: 'https://%00/x', branch: 'main', token: 't' }, LYNN),
      ).rejects.toBeInstanceOf(BadRequestException)
      // The directory really was rebuilt by ensure() — the other half of the gate (the expired flag)
      // must already be persisted, or this bricks the session for good.
      expect(await workspace.exists(SESSION_ID)).toBe(true)
      expect(row.repos.map((r) => r.status)).toEqual(['expired'])

      // The second re-attach: actually pulls it back, and gets back the same name as before.
      const updated = await controller.addRepo(
        SESSION_ID,
        { url: 'https://g/x/api.git', branch: 'main', token: 't' },
        LYNN,
      )
      expect(updated.repos.map((r) => [r.slug, r.status])).toEqual([['x-api', 'ready']])
      await expect(readdir(join(root, String(SESSION_ID), 'repos'))).resolves.toEqual(['x-api'])
    })

    it('stays re-attachable after a blocked attachment format is refused', async () => {
      await workspace.ensure(SESSION_ID)
      await controller.addAttachments(SESSION_ID, [upload('spec.md', 'hello')], LYNN)
      markStarted()
      await workspace.destroy(SESSION_ID)

      await expect(
        controller.addAttachments(SESSION_ID, [upload('spec.docx', 'x')], LYNN),
      ).rejects.toBeInstanceOf(BadRequestException)
      expect(row.attachments.map((a) => a.expired)).toEqual([true])

      const updated = await controller.addAttachments(
        SESSION_ID,
        [upload('spec.md', 'hello')],
        LYNN,
      )
      // The re-uploaded copy supersedes its own expired record, instead of turning into `spec-2.md`.
      expect(updated.attachments.map((a) => [a.filename, a.expired ?? false])).toEqual([
        ['spec.md', false],
      ])
    })
  })

  describe('C3 — concurrent attaches must not lose records or leave undeclared bytes', () => {
    // Selecting N files at once = N concurrent POSTs (UiUpload hardcodes multiple, el-upload
    // fires a change event per file). Without a serializing gate, the record that loses the race
    // disappears while its bytes stay on disk: the author can't see it, can't delete it, yet it
    // still counts against the budget, doesn't appear in CONTEXT.md, and the model's Glob/Grep can
    // still dig it up.
    it('keeps both records when two uploads race', async () => {
      await workspace.ensure(SESSION_ID)
      await Promise.all([
        controller.addAttachments(SESSION_ID, [upload('a.md', 'a'.repeat(300))], LYNN),
        controller.addAttachments(SESSION_ID, [upload('b.md', 'bbbb')], LYNN),
      ])
      expect(row.attachments.map((a) => a.filename).sort()).toEqual(['a.md', 'b.md'])
      // Every byte on disk has a record pointing at it, and CONTEXT.md lists it faithfully too.
      const md = await contextMd()
      expect(md).toContain('attachments/a.md')
      expect(md).toContain('attachments/b.md')
      await expect(readdir(join(root, String(SESSION_ID), 'attachments'))).resolves.toEqual(
        expect.arrayContaining(['a.md', 'b.md']),
      )
    })

    it('keeps both records when two different repos race', async () => {
      await workspace.ensure(SESSION_ID)
      await Promise.all([
        controller.addRepo(
          SESSION_ID,
          { url: 'https://g/x/x-api.git', branch: 'main', token: 't' },
          LYNN,
        ),
        controller.addRepo(
          SESSION_ID,
          { url: 'https://g/y/y-web.git', branch: 'main', token: 't' },
          LYNN,
        ),
      ])
      // What the author sees (the database) and what's actually on disk must be the same list.
      expect(row.repos.map((r) => r.slug).sort()).toEqual(['x-x-api', 'y-y-web'])
      await expect(readdir(join(root, String(SESSION_ID), 'repos'))).resolves.toEqual(
        expect.arrayContaining(['x-x-api', 'y-y-web']),
      )
    })

    // The same url collides twice: the two records each get their own name, and neither rm's the
    // directory the other just cloned.
    it('does not let the loser of a same-url race delete the winner clone', async () => {
      await workspace.ensure(SESSION_ID)
      await Promise.all([
        controller.addRepo(
          SESSION_ID,
          { url: 'https://g/x/api.git', branch: 'main', token: 't' },
          LYNN,
        ),
        controller.addRepo(
          SESSION_ID,
          { url: 'https://g/x/api.git', branch: 'main', token: 't' },
          LYNN,
        ),
      ])
      expect(row.repos.map((r) => [r.slug, r.status]).sort()).toEqual([
        ['x-api', 'ready'],
        ['x-api-2', 'ready'],
      ])
      for (const slug of ['x-api', 'x-api-2']) {
        await expect(readdir(join(root, String(SESSION_ID), 'repos', slug))).resolves.toEqual(
          expect.arrayContaining(['.git', 'README.md']),
        )
      }
    })
  })

  describe('I1 — detaching from a reclaimed workspace', () => {
    // Renewal is a side effect. Once the directory is gone, there's nothing left to renew — throwing
    // a bare 500 just writes the server path into the logs, while trapping the author on a record
    // they can never delete (the repo may already have been deleted upstream and can never be pulled
    // again).
    it('removes an attachment without throwing ENOENT', async () => {
      await workspace.ensure(SESSION_ID)
      await controller.addAttachments(SESSION_ID, [upload('a.md', 'aaa')], LYNN)
      const attId = row.attachments[0].id
      markStarted()
      await workspace.destroy(SESSION_ID)

      const updated = await controller.removeAttachment(SESSION_ID, attId, LYNN)
      expect(updated.attachments).toEqual([])
    })

    it('removes a repo without throwing ENOENT', async () => {
      await workspace.ensure(SESSION_ID)
      await controller.addRepo(
        SESSION_ID,
        { url: 'https://g/x/api.git', branch: 'main', token: 't' },
        LYNN,
      )
      const repoId = row.repos[0].id
      markStarted()
      await workspace.destroy(SESSION_ID)

      const updated = await controller.removeRepo(SESSION_ID, repoId, LYNN)
      expect(updated.repos).toEqual([])
    })
  })

  // I4's integration surface: a differently-cased `.GIT` must be recognized as the same repo, or
  // that expired record can never be superseded — hasLostContext stays true forever, the banner
  // never comes down, and the gate never closes again.
  it('supersedes the stale record even when the url spelled .GIT', async () => {
    await workspace.ensure(SESSION_ID)
    await controller.addRepo(
      SESSION_ID,
      { url: 'https://g/x/api.GIT', branch: 'main', token: 't' },
      LYNN,
    )
    markStarted()
    await workspace.destroy(SESSION_ID)
    const updated = await controller.addRepo(
      SESSION_ID,
      { url: 'https://g/x/api.git', branch: 'main', token: 't' },
      LYNN,
    )
    expect(updated.repos.map((r) => [r.slug, r.status])).toEqual([['x-api', 'ready']])
  })
})
