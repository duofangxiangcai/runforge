// `rm` is swapped out by the factory, not by jest.spyOn: exports of node:-prefixed built-in
// modules are non-redefinable properties, and spyOn would just throw `Cannot redefine property: rm`.
// The default behaviour is still the real rm — only the F6 test turns one specific path into
// "impossible to delete" via rmFailure.
let rmFailure: { path: string } | null = null
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
  return {
    ...actual,
    rm: async (path: Parameters<typeof actual.rm>[0], options: Parameters<typeof actual.rm>[1]) => {
      if (rmFailure && String(path) === rmFailure.path) {
        throw Object.assign(new Error(`EACCES: permission denied, rm '${String(path)}'`), {
          code: 'EACCES',
        })
      }
      return actual.rm(path, options)
    },
  }
})

import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BadRequestException, Logger } from '@nestjs/common'
import { RequirementWorkspaceService, type GitRunner } from './requirement-workspace.service'
import { TOKEN_ENV_VAR } from './git-clone'
import { itPosix } from '../../core/testing/posix'
import { tempDir } from '../../core/testing/temp-dir'

async function svcWith(runner: GitRunner = async () => {}) {
  const root = tempDir('rqws-')
  return {
    root,
    svc: new RequirementWorkspaceService({
      root,
      ttlMs: 1000,
      maxBytesPerSession: 1024 * 1024,
      runner,
    }),
  }
}

describe('RequirementWorkspaceService', () => {
  itPosix('creates the session directory with owner-only permissions', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(7)
    const st = await stat(join(root, '7'))
    expect(st.mode & 0o777).toBe(0o700)
  })

  it('clones into repos/<slug> and reports ready', async () => {
    const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = []
    const { svc } = await svcWith(async (args, env) => {
      calls.push({ args, env })
    })
    await svc.ensure(1)
    const ref = await svc.cloneRepo(1, 'https://g/workbench-demo/api.git', 'develop', 'glpat-x', [])
    expect(ref.status).toBe('ready')
    expect(ref.slug).toBe('workbench-demo-api')
    expect(calls[0].args).toContain('--single-branch')
    expect(calls[0].env[TOKEN_ENV_VAR]).toBe('glpat-x')
  })

  it('deduplicates a slug that is already taken', async () => {
    const { svc } = await svcWith()
    await svc.ensure(1)
    const ref = await svc.cloneRepo(1, 'https://g/workbench-demo/api.git', 'main', 't', [
      'workbench-demo-api',
    ])
    expect(ref.slug).toBe('workbench-demo-api-2')
  })

  // A failed clone is not a failed session: this one repo is marked failed, the rest continue as normal.
  it('records a failed clone without throwing', async () => {
    const { svc } = await svcWith(async () => {
      throw new Error('fatal: could not read Password for https://oauth2:glpat-x@g')
    })
    await svc.ensure(1)
    const ref = await svc.cloneRepo(1, 'https://g/workbench-demo/api.git', 'main', 'glpat-x', [])
    expect(ref.status).toBe('failed')
    expect(ref.error).not.toContain('glpat-x')
    expect(ref.error).toContain('***')
  })

  it('writes an attachment under attachments/ and returns its metadata', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(2)
    const ref = await svc.saveAttachment(2, 'shot.png', 'image/png', Buffer.from('bytes'))
    expect(ref.filename).toBe('shot.png')
    expect(ref.size).toBe(5)
    await expect(readFile(join(root, '2', 'attachments', 'shot.png'), 'utf8')).resolves.toBe(
      'bytes',
    )
  })

  it('rejects a traversing attachment name', async () => {
    const { svc } = await svcWith()
    await svc.ensure(2)
    await expect(
      svc.saveAttachment(2, '../../etc/x', 'text/plain', Buffer.from('x')),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  it('rejects a format the CLI cannot open', async () => {
    const { svc } = await svcWith()
    await svc.ensure(2)
    await expect(
      svc.saveAttachment(2, 'spec.docx', 'application/x', Buffer.from('x')),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  it('writes CONTEXT.md at the workspace root', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(3)
    await svc.writeContext(3, [], [])
    await expect(readFile(join(root, '3', 'CONTEXT.md'), 'utf8')).resolves.toContain(
      'Workspace context',
    )
  })

  it('destroy removes the directory', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(4)
    await svc.destroy(4)
    await expect(stat(join(root, '4'))).rejects.toThrow()
  })

  it('sweeps only directories past the ttl', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(5)
    await svc.ensure(6)
    // Push 5's timestamp into the past.
    await writeFile(join(root, '5', '.touched'), '2000-01-01T00:00:00.000Z')
    const removed = await svc.sweepExpired(Date.parse('2026-08-03T00:00:00.000Z'))
    expect(removed).toBe(1)
    await expect(stat(join(root, '5'))).rejects.toThrow()
    await expect(stat(join(root, '6'))).resolves.toBeTruthy()
  })

  // root is a path handed to us by operators — **we don't own it** (already documented at
  // ensureRoot). And this sweep is an unwatched rm -rf that runs once an hour — one
  // misconfiguration (pointing root at some existing data directory) would delete the operators'
  // backups, snapshots, and README all at once, silently and irreversibly. So it only ever touches
  // **directories** whose name has the shape of a session id.
  it('never touches an entry that is not a session directory', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(7)
    await writeFile(join(root, '7', '.touched'), '2000-01-01T00:00:00.000Z')
    // Everything operators put under the same root is older than the TTL.
    await mkdir(join(root, 'postgres-backups'), { recursive: true })
    await writeFile(join(root, 'postgres-backups', 'dump.sql'), 'precious')
    await writeFile(join(root, 'README'), 'operator file')
    await mkdir(join(root, '.snapshots'), { recursive: true })
    // A file whose name is numeric but is **not a directory** must not be deleted either.
    await writeFile(join(root, '8'), 'not a directory')

    // The clock is pushed past the TTL (1 s): these operator files were **just** created, so the
    // criterion must be "not a session directory", not "not yet expired" — otherwise this case
    // would pass because of timing rather than because of the fix.
    expect(await svc.sweepExpired(Date.now() + 600_000)).toBe(1)
    await expect(stat(join(root, '7'))).rejects.toThrow()
    await expect(readFile(join(root, 'postgres-backups', 'dump.sql'), 'utf8')).resolves.toBe(
      'precious',
    )
    await expect(stat(join(root, 'README'))).resolves.toBeTruthy()
    await expect(stat(join(root, '.snapshots'))).resolves.toBeTruthy()
    await expect(stat(join(root, '8'))).resolves.toBeTruthy()
  })

  // TTL means "unused for this long", not "created this long ago": the controller renews it every
  // time it hands the directory to the model.
  it('touch renews a workspace that would otherwise be swept', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(21)
    await svc.ensure(22)
    // Push both past the TTL, then renew only 21.
    await writeFile(join(root, '21', '.touched'), '2000-01-01T00:00:00.000Z')
    await writeFile(join(root, '22', '.touched'), '2000-01-01T00:00:00.000Z')
    await svc.touch(21)
    // 22 is still reclaimed — without this half, the case would still pass green even if touch
    // became a no-op.
    expect(await svc.sweepExpired(Date.now())).toBe(1)
    await expect(stat(join(root, '21'))).resolves.toBeTruthy()
    await expect(stat(join(root, '22'))).rejects.toThrow()
  })

  // A missing root directory (first startup, or manually removed) is not an error, and it
  // certainly shouldn't make the timer blow up every time.
  it('sweeps cleanly when the root does not exist yet', async () => {
    const svc = new RequirementWorkspaceService({
      root: join(tmpdir(), 'rqws-does-not-exist-12345'),
      ttlMs: 1000,
      maxBytesPerSession: 1024,
    })
    await expect(svc.sweepExpired(Date.now())).resolves.toBe(0)
  })

  it('reports whether a workspace is still on disk', async () => {
    const { svc } = await svcWith()
    await expect(svc.exists(9)).resolves.toBe(false)
    await svc.ensure(9)
    await expect(svc.exists(9)).resolves.toBe(true)
    await svc.destroy(9)
    await expect(svc.exists(9)).resolves.toBe(false)
  })

  it('derives the expiry instant from the seed instant plus the ttl', async () => {
    const root = tempDir('rqws-')
    const svc = new RequirementWorkspaceService({
      root,
      ttlMs: 60_000,
      maxBytesPerSession: 1024,
    })
    expect(svc.expiresAtFrom('2026-08-03T00:00:00.000Z')).toBe('2026-08-03T00:01:00.000Z')
  })

  it('refuses an attachment that would exceed the session budget', async () => {
    const root = tempDir('rqws-')
    const svc = new RequirementWorkspaceService({ root, ttlMs: 1000, maxBytesPerSession: 4 })
    await svc.ensure(8)
    await expect(
      svc.saveAttachment(8, 'big.txt', 'text/plain', Buffer.from('12345')),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  // ── Credential guarantee. cloneArgs/cloneEnv can only guarantee "whatever it's given, it lays
  // out that way" — **here** is where what's given is decided, so the last gate on this chain
  // lives in this file.
  it('never hands git a url carrying embedded credentials', async () => {
    const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = []
    const { svc } = await svcWith(async (args, env) => {
      calls.push({ args, env })
    })
    await svc.ensure(1)
    const ref = await svc.cloneRepo(
      1,
      'https://oauth2:glpat-x@g/workbench-demo/api.git',
      'main',
      'glpat-x',
      [],
    )
    // A credential in argv = visible to any user on the same machine via `ps`, and it also gets
    // written into .git/config.
    expect(calls[0].args.join(' ')).not.toContain('glpat-x')
    expect(calls[0].args.join(' ')).not.toContain('@')
    // The token only ever travels via env/askpass.
    expect(calls[0].env[TOKEN_ENV_VAR]).toBe('glpat-x')
    // The url that's persisted must not carry credentials either — RepoRef goes back to the
    // frontend unchanged.
    expect(ref.url).not.toContain('glpat-x')
    expect(ref.status).toBe('ready')
  })

  it('redacts the token in a git error that only carries it on stderr', async () => {
    const { svc } = await svcWith(async () => {
      const err = new Error('Command failed with exit code 128') as Error & { stderr: string }
      err.stderr = 'remote: HTTP Basic: Access denied for glpat-secret'
      throw err
    })
    await svc.ensure(1)
    const ref = await svc.cloneRepo(
      1,
      'https://g/workbench-demo/api.git',
      'main',
      'glpat-secret',
      [],
    )
    expect(ref.error).not.toContain('glpat-secret')
    expect(ref.error).toContain('***')
    // Redaction isn't the same as losing information: the author still needs to understand why it
    // failed.
    expect(ref.error).toContain('Access denied')
  })

  // Use a token with a **realistic length**: redactToken only scrubs the url for anything shorter
  // than 8 characters, it doesn't do a whole-string replacement (otherwise a mistyped token would
  // turn the whole error message into gibberish, see git-clone.spec). This assertion pins down
  // that a real token doesn't leave a single trace.
  it('never logs the raw token', async () => {
    const real = 'glpat-3f9K2mQ7zR1sT8vB0nYd'
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    try {
      const { svc } = await svcWith(async () => {
        throw new Error(`fatal: Authentication failed using ${real}`)
      })
      await svc.ensure(1)
      const ref = await svc.cloneRepo(1, 'https://g/workbench-demo/api.git', 'main', real, [])
      expect(warn).toHaveBeenCalled()
      expect(JSON.stringify(warn.mock.calls)).not.toContain(real)
      expect(JSON.stringify(warn.mock.calls)).toContain('***')
      // The copy that's persisted / sent back to the frontend must not retain it either — the log
      // and RepoRef.error go through the same exit function.
      expect(JSON.stringify(ref)).not.toContain(real)
    } finally {
      warn.mockRestore()
    }
  })

  it('removes the temporary askpass script even when the clone throws', async () => {
    let askpass = ''
    const { svc } = await svcWith(async (_args, env) => {
      askpass = String(env.GIT_ASKPASS)
      throw new Error('fatal: early EOF')
    })
    await svc.ensure(1)
    const ref = await svc.cloneRepo(1, 'https://g/workbench-demo/api.git', 'main', 't', [])
    expect(ref.status).toBe('failed')
    expect(askpass).not.toBe('')
    await expect(stat(askpass)).rejects.toThrow()
  })

  it('removes a repo directory and an attachment by name', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(10)
    await svc.saveAttachment(10, 'a.txt', 'text/plain', Buffer.from('x'))
    await mkdir(join(root, '10', 'repos', 'example-api'), { recursive: true })
    await svc.removeAttachment(10, 'a.txt')
    await svc.removeRepo(10, 'example-api')
    await expect(stat(join(root, '10', 'attachments', 'a.txt'))).rejects.toThrow()
    await expect(stat(join(root, '10', 'repos', 'example-api'))).rejects.toThrow()
  })

  // A name that's been trimmed down points at a different file — deleting by it deletes the wrong
  // thing.
  it('refuses to act on a traversing removal target', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(11)
    await svc.saveAttachment(11, 'keep.txt', 'text/plain', Buffer.from('x'))
    await svc.removeAttachment(11, '../attachments/keep.txt')
    await expect(stat(join(root, '11', 'attachments', 'keep.txt'))).resolves.toBeTruthy()
  })

  // The repo side goes through the same criterion (assertExactName), but it deletes an **entire
  // directory tree** — a single mistake costs far more, so it needs its own case too.
  it('refuses a traversing repo removal target', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(31)
    await mkdir(join(root, '31', 'repos', 'keep'), { recursive: true })
    await writeFile(join(root, 'SENTINEL'), 'do not delete me')
    await svc.removeRepo(31, '../../SENTINEL')
    await svc.removeRepo(31, '..')
    await svc.removeRepo(31, '../repos/keep')
    await expect(readFile(join(root, 'SENTINEL'), 'utf8')).resolves.toBe('do not delete me')
    await expect(stat(join(root, '31'))).resolves.toBeTruthy()
    await expect(stat(join(root, '31', 'repos', 'keep'))).resolves.toBeTruthy()
  })

  // id is the only credential the frontend has for deletion. Generating it from `Date.now()`
  // means two records with the same name landing in the same millisecond would get the same id —
  // deleting either one afterwards would delete whichever matches first, and the author wouldn't
  // even notice they deleted the wrong one.
  it('gives every record a distinct id even within the same millisecond', async () => {
    const { svc } = await svcWith()
    await svc.ensure(32)
    // Same url, same taken list: both callers independently compute the same slug / the same
    // filename.
    const [a, b] = await Promise.all([
      svc.cloneRepo(32, 'https://g/workbench-demo/api.git', 'main', 't', []),
      svc.cloneRepo(32, 'https://g/workbench-demo/api.git', 'main', 't', []),
    ])
    expect(a.id).not.toBe(b.id)
    const [x, y] = await Promise.all([
      svc.saveAttachment(32, 'a.txt', 'text/plain', Buffer.from('x')),
      svc.saveAttachment(32, 'a.txt', 'text/plain', Buffer.from('x')),
    ])
    expect(x.id).not.toBe(y.id)
  })

  it('counts every byte under the session directory toward the budget', async () => {
    const { svc } = await svcWith()
    await svc.ensure(12)
    const before = await svc.usedBytes(12)
    await svc.saveAttachment(12, 'a.txt', 'text/plain', Buffer.from('0123456789'))
    expect(await svc.usedBytes(12)).toBeGreaterThanOrEqual(before + 10)
  })

  // ── F1: transport allowlist. All workspaces under the same root belong to the same uid; 0700
  // doesn't stop `file://`.
  it('refuses to clone anything that is not http(s)', async () => {
    let called = false
    const { svc } = await svcWith(async () => {
      called = true
    })
    await svc.ensure(1)
    for (const url of ['file:///etc/passwd', 'ssh://git@g/x.git', 'ext::sh -c whoami']) {
      await expect(svc.cloneRepo(1, url, 'main', 't', [])).rejects.toBeInstanceOf(
        BadRequestException,
      )
    }
    // Refused means refused — git should never be started, not even once.
    expect(called).toBe(false)
  })

  // One session clones another session's private source code into its own workspace, and the CLI
  // then reads it and summarises it.
  it("refuses a file:// url that points at another session's workspace", async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(30)
    await expect(
      svc.cloneRepo(31, `file://${join(root, '30', 'repos')}`, 'main', 't', []),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  // ── F2: a schemeless userinfo bypassed the previous version's stripping, and the token landed
  // directly in argv and in the database.
  it('never lets a schemeless credential url reach git, the record or the error text', async () => {
    let seen: string[] | null = null
    const { svc } = await svcWith(async (args) => {
      seen = args
    })
    await svc.ensure(1)
    const err = await svc
      .cloneRepo(1, 'oauth2:glpat-x@g/workbench-demo/api.git', 'main', 'glpat-x', [])
      .catch((e: Error) => e)
    expect(err).toBeInstanceOf(BadRequestException)
    expect(seen).toBeNull()
    // The error text is also an exit path: it goes into logs and into the response body.
    expect((err as Error).message).not.toContain('glpat-x')
  })

  // The named-in-the-blocklist spellings have already leaked through three times (job_token /
  // private%5Ftoken / `;`-separated), so now the whole segment gets stripped. The fragment is the
  // same story: a clone url's `#…` has no legitimate use, and it still carries a secret into argv
  // and RepoRef.url.
  it('strips the whole query string and fragment before anything is stored or handed to git', async () => {
    const calls: string[][] = []
    const { svc } = await svcWith(async (args) => {
      calls.push(args)
    })
    await svc.ensure(1)
    const urls = [
      'https://g/a.git?private_token=glpat-x',
      'https://g/a.git?job_token=glpat-x',
      'https://g/a.git?private%5Ftoken=glpat-x',
      'https://g/a.git?x=1;private_token=glpat-x',
      // The fragment leg: whatever follows `#` gets cut off by curl before it goes out (no
      // Authorization header, no egress), but it still ends up in argv (visible via `ps`), in
      // RepoRef.url, and then in the database, the response body, and CONTEXT.md.
      'https://g/a.git#oauth2:glpat-x@evil.com',
      'https://g/a.git?private_token=glpat-x#glpat-x',
    ]
    for (const url of urls) {
      // RepoRef goes into the database, the response body, and CONTEXT.md unchanged.
      const ref = await svc.cloneRepo(1, url, 'main', 'glpat-x', [])
      expect(ref.url).toBe('https://g/a.git')
      expect(JSON.stringify(ref)).not.toContain('glpat-x')
    }
    expect(calls).toHaveLength(urls.length)
    expect(calls.flat().join(' ')).not.toContain('glpat-x')
    // A harmless parameter is stripped along with it too: proof this is a whole-segment removal,
    // not just another list.
    const plain = await svc.cloneRepo(1, 'https://g/a.git?ref=main', 'main', 'glpat-x', [])
    expect(plain.url).toBe('https://g/a.git')
  })

  // The lexical stripper reads literally, but WHATWG swallows leading/trailing whitespace and
  // drops a tab anywhere in the string — the moment the two disagree, the credential slips through
  // in between.
  it('refuses a url whose whitespace makes the stripper and the gate disagree', async () => {
    const calls: string[][] = []
    const { svc } = await svcWith(async (args) => {
      calls.push(args)
    })
    await svc.ensure(1)
    const shapes = [
      '  https://oauth2:glpat-x@g/workbench-demo/api.git  ',
      '\thttps://oauth2:glpat-x@g/workbench-demo/api.git',
      'https://oauth2:glpat-x@g/workbench-demo/api.git\n',
      'htt\tps://oauth2:glpat-x@g/workbench-demo/api.git',
    ]
    for (const shape of shapes) {
      const err = await svc.cloneRepo(1, shape, 'main', 'glpat-x', []).catch((e: Error) => e)
      expect(err).toBeInstanceOf(BadRequestException)
      expect((err as Error).message).not.toContain('glpat-x')
    }
    // git was never started, not even once, so the token can't possibly end up in argv.
    expect(calls).toEqual([])
  })

  // ── F3: symlinks. git checks out symlinks inside a repo as-is, and this function runs on every
  // upload.
  itPosix('does not follow symlinks out of the workspace when measuring the budget', async () => {
    const outside = tempDir('rqws-outside-')
    await writeFile(join(outside, 'big.bin'), Buffer.alloc(2 * 1024 * 1024))
    const { root, svc } = await svcWith()
    await svc.ensure(13)
    await symlink(outside, join(root, '13', 'repos', 'linked'), 'dir')
    await symlink(join(outside, 'big.bin'), join(root, '13', 'repos', 'linked.bin'))
    // The budget is 1 MiB: following the links would blow past it with just these two entries.
    expect(await svc.usedBytes(13)).toBeLessThan(1024)
    // So a legitimate upload still goes through — having the budget blown by external content
    // would be a denial of service against uploads.
    await expect(
      svc.saveAttachment(13, 'ok.txt', 'text/plain', Buffer.from('x')),
    ).resolves.toBeTruthy()
  })

  it('still counts real files inside the workspace', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(14)
    await mkdir(join(root, '14', 'repos', 'a'), { recursive: true })
    await writeFile(join(root, '14', 'repos', 'a', 'f.bin'), Buffer.alloc(4096))
    expect(await svc.usedBytes(14)).toBeGreaterThanOrEqual(4096)
  })

  // ── F4: chmod only in ensure() isn't enough — any of the three write paths could be the first to
  // touch disk.
  itPosix('keeps the session directory owner-only whichever path creates it', async () => {
    const { root, svc } = await svcWith()
    await svc.saveAttachment(15, 'a.txt', 'text/plain', Buffer.from('x'))
    await svc.writeContext(16, [], [])
    await svc.cloneRepo(17, 'https://g/workbench-demo/api.git', 'main', 't', [])
    for (const id of ['15', '16', '17']) {
      expect((await stat(join(root, id))).mode & 0o777).toBe(0o700)
    }
    expect((await stat(join(root, '15', 'attachments'))).mode & 0o777).toBe(0o700)
    expect((await stat(join(root, '17', 'repos'))).mode & 0o777).toBe(0o700)
  })

  // root is a path handed to us by operators; this service doesn't own it — it may be shared with
  // other things. Quietly narrowing it to 0700 would be a destructive change to a path we don't
  // own. Content protection instead relies on each individual 0700 session directory below.
  // But the session directory itself is still 0700.
  itPosix(
    'leaves the permissions of a pre-existing root exactly as the operator left them',
    async () => {
      const { root, svc } = await svcWith()
      await chmod(root, 0o775)
      await svc.ensure(18)
      await svc.saveAttachment(18, 'a.txt', 'text/plain', Buffer.from('x'))
      await svc.writeContext(18, [], [])
      expect((await stat(root)).mode & 0o777).toBe(0o775)
      expect((await stat(join(root, '18'))).mode & 0o777).toBe(0o700)
    },
  )

  itPosix('creates a root it owns at 0700', async () => {
    const parent = tempDir('rqws-')
    const root = join(parent, 'nested', 'root')
    const svc = new RequirementWorkspaceService({ root, ttlMs: 1000, maxBytesPerSession: 1024 })
    await svc.ensure(19)
    expect((await stat(root)).mode & 0o777).toBe(0o700)
  })

  // ── F5: there's a brief instant in ensure() before .touched is written where there's no
  // timestamp yet; hitting that instant must not delete a live workspace.
  it('spares a live workspace that has no touch file yet', async () => {
    const { root, svc } = await svcWith()
    await mkdir(join(root, '20'), { recursive: true })
    await expect(svc.sweepExpired(Date.now())).resolves.toBe(0)
    await expect(stat(join(root, '20'))).resolves.toBeTruthy()
  })

  // touch() is a non-atomic writeFile: if the sweep reads mid-write, it gets a truncated
  // timestamp — non-empty, but just as uninformative. Treating that as expired would delete a
  // live workspace.
  it('spares a live workspace whose touch file is mid-write or corrupt', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(24)
    await svc.ensure(25)
    await writeFile(join(root, '24', '.touched'), '2026-08-03T0')
    await writeFile(join(root, '25', '.touched'), 'garbage-not-a-date')
    await expect(svc.sweepExpired(Date.now())).resolves.toBe(0)
    await expect(stat(join(root, '24'))).resolves.toBeTruthy()
    await expect(stat(join(root, '25'))).resolves.toBeTruthy()
  })

  it('still reclaims an old orphan whose touch file is unreadable', async () => {
    const { root, svc } = await svcWith()
    await svc.ensure(26)
    await writeFile(join(root, '26', '.touched'), 'garbage-not-a-date')
    await expect(svc.sweepExpired(Date.now() + 600_000)).resolves.toBe(1)
    await expect(stat(join(root, '26'))).rejects.toThrow()
  })

  it('still reclaims an old orphan that has no touch file', async () => {
    const { root, svc } = await svcWith()
    await mkdir(join(root, '21'), { recursive: true })
    // The ttl is 1000ms: pushing "now" ten minutes ahead makes the directory's own timestamp
    // stale.
    await expect(svc.sweepExpired(Date.now() + 600_000)).resolves.toBe(1)
    await expect(stat(join(root, '21'))).rejects.toThrow()
  })

  // ── F6: an entry that can't be removed shouldn't take down the whole sweep.
  //
  // EACCES is **injected**, not staged with `chmod 0500`: write permission is meaningless to
  // uid 0, so in CI containers running as root that directory would just get deleted as normal —
  // flipping the assertion, while the chmod in finally would hit a path that no longer exists and
  // report `ENOENT: chmod`, which has nothing to do with what this test is actually meant to
  // prove.
  it('keeps sweeping when one entry cannot be removed', async () => {
    const { root, svc } = await svcWith()
    const stuck = join(root, '22')
    await mkdir(join(stuck, 'inner'), { recursive: true })
    await writeFile(join(stuck, '.touched'), '2000-01-01T00:00:00.000Z')
    await mkdir(join(root, '23'), { recursive: true })
    await writeFile(join(root, '23', '.touched'), '2000-01-01T00:00:00.000Z')
    rmFailure = { path: stuck }
    try {
      // If it threw, it would become an unhandled rejection inside the interval callback.
      await expect(svc.sweepExpired(Date.parse('2000-06-01T00:00:00.000Z'))).resolves.toBe(1)
      await expect(stat(join(root, '23'))).rejects.toThrow()
      await expect(stat(stuck)).resolves.toBeTruthy()
    } finally {
      rmFailure = null
    }
  })

  // ── Property test. Pinning down the behaviour of withoutCredentials and isCloneableUrl shape by
  // shape has already lost three rounds in a row, because every escape lives in the
  // **combination** (withoutCredentials → isCloneableUrl → cloneArgs), while each half's unit
  // tests only ever fed it inputs the author already trusted. So here we switch shape: a table of
  // hostile urls plus one invariant —
  //
  //   whatever the outcome — refusal or clone — the secret must never appear in RepoRef.url, nor
  //   in any argv handed to the runner (and certainly not in the error text — that goes into logs
  //   and the response body too).
  //
  // The table holds every shape this task's history has produced: the backslash family,
  // schemeless userinfo, a tab hidden in the middle, slash counts, query-string credentials,
  // non-http transports, plus one control row that must clone cleanly. Discover a new shape
  // later, and it's just one more row.
  const HOSTILE_URLS: readonly string[] = [
    // The backslash family: WHATWG treats `\` as an authority terminator, curl/git don't —
    // measured: git actually sends `a\oauth2:glpat-SECRET` as userinfo over HTTP Basic.
    String.raw`https:///a\oauth2:glpat-SECRET@g/x.git`,
    String.raw`https:/a\oauth2:glpat-SECRET@g/x.git`,
    String.raw`https:/\a\oauth2:glpat-SECRET@g/x.git`,
    String.raw`http:/a\oauth2:glpat-SECRET@g/x.git`,
    String.raw`https:/a\b\oauth2:glpat-SECRET@g/x.git`,
    String.raw`https:/a\oauth2:glpat-SECRET@g`,
    String.raw`https:/a\oauth2:glpat-SECRET@g?q`,
    String.raw`https:/a\oauth2:glpat-SECRET@g#f`,
    String.raw`https:/a\oauth2:glpat-SECRET@g\x.git`,
    String.raw`https://a\oauth2:glpat-SECRET@g/x.git`,
    String.raw`https:\\a\oauth2:glpat-SECRET@g/x.git`,
    // Opaque scheme: as far as `new URL` is concerned, username/password are both empty.
    'oauth2:glpat-SECRET@host/x.git',
    'user:glpat-SECRET@host.com/repo.git',
    // A tab hidden in the middle: WHATWG strips it out, so it can see the scheme while the
    // stripper can't.
    'htt\tps://oauth2:glpat-SECRET@g/x.git',
    '  https://oauth2:glpat-SECRET@g/x.git  ',
    // Slash count: WHATWG treats every special scheme the same way, but the stripper's regex only
    // recognises `://`.
    'https:/oauth2:glpat-SECRET@g/x.git',
    'https:///oauth2:glpat-SECRET@g/x.git',
    String.raw`https:/\oauth2:glpat-SECRET@g/x.git`,
    // Ordinary userinfo, plus the kind that stops at the first @ and leaves a residue behind.
    'https://oauth2:glpat-SECRET@g/x.git',
    'https://u:glpat-SECRET@ss@g/x.git',
    'https://glpat-SECRET@g/x.git',
    // Query string: the named-in-the-blocklist spellings leaked through three times, so now the
    // whole segment is stripped.
    'https://g/x.git?job_token=glpat-SECRET',
    'https://g/x.git?private%5Ftoken=glpat-SECRET',
    'https://g/x.git?x=1;private_token=glpat-SECRET',
    // Non-http transport: workspaces under the same root all belong to the same uid.
    'file://oauth2:glpat-SECRET@g/x.git',
    'ssh://oauth2:glpat-SECRET@g/x.git',
  ]

  it('never lets the secret reach RepoRef.url or any argv, whatever the url shape', async () => {
    const secret = 'glpat-SECRET'
    for (const url of HOSTILE_URLS) {
      const calls: string[][] = []
      const { svc } = await svcWith(async (args) => {
        calls.push(args)
      })
      const outcome = await svc.cloneRepo(1, url, 'main', secret, []).catch((e: Error) => e)
      // Check all three exits together: RepoRef (→ database, response body, CONTEXT.md), argv
      // (→ `ps`, .git/config), and the error text (→ logs, response body).
      const surfaces =
        outcome instanceof Error
          ? outcome.message
          : JSON.stringify(outcome) + calls.flat().join(' ')
      // Include the url in the assertion: whichever table row breaks, the failure message should
      // say so directly.
      expect({ url, leaked: surfaces.includes(secret) }).toEqual({ url, leaked: false })
    }
  })

  // The control row. Without it, an implementation that "refuses everything" would keep the
  // invariant above green forever.
  it('still clones an ordinary url cleanly, with the rebuilt url in argv', async () => {
    const calls: string[][] = []
    const { svc } = await svcWith(async (args) => {
      calls.push(args)
    })
    const ref = await svc.cloneRepo(
      1,
      'https://g/workbench-demo/api.git',
      'main',
      'glpat-SECRET',
      [],
    )
    expect(ref.status).toBe('ready')
    expect(ref.url).toBe('https://g/workbench-demo/api.git')
    expect(calls).toHaveLength(1)
    expect(calls[0][calls[0].indexOf('--') + 1]).toBe('https://g/workbench-demo/api.git')
  })

  // ── This round's Critical. A single backslash makes each of the three parties read a different
  // string, and the one that goes out to the network with the token is precisely the one with no
  // say in the matter (measured: git sent `Authorization: Basic` to the host after the `@`).
  it('refuses the backslash family outright, without ever starting git', async () => {
    const calls: string[][] = []
    const { svc } = await svcWith(async (args) => {
      calls.push(args)
    })
    const family = HOSTILE_URLS.filter((u) => u.includes('\\'))
    expect(family.length).toBeGreaterThanOrEqual(9)
    for (const url of family) {
      const err = await svc.cloneRepo(1, url, 'main', 'glpat-SECRET', []).catch((e: Error) => e)
      expect(err).toBeInstanceOf(BadRequestException)
      expect((err as Error).message).not.toContain('glpat-SECRET')
    }
    // Refused means refused: it never once reached git, so the token can't possibly end up in
    // argv or go out over the network.
    expect(calls).toEqual([])
  })

  // What's handed to git isn't the text the user typed, but a url rebuilt from the parse result.
  // Even if some future parsing disagreement crops up, whatever the lexical stripper misreads
  // still can't reach argv.
  it('hands git a url rebuilt from the parse, not the text the user typed', async () => {
    const calls: string[][] = []
    const { svc } = await svcWith(async (args) => {
      calls.push(args)
    })
    // Default port, uppercase scheme, uppercase host — all three get normalised away by WHATWG
    // (git would just error out on `HTTPS://` anyway), while the path's casing and `%2F` aren't
    // touched, not a single byte.
    const ref = await svc.cloneRepo(1, 'HTTPS://G:443/workbench-demo/a%2Fb.git', 'main', 't', [])
    expect(ref.url).toBe('https://g/workbench-demo/a%2Fb.git')
    expect(calls[0][calls[0].indexOf('--') + 1]).toBe('https://g/workbench-demo/a%2Fb.git')
  })

  // A half-written repo is worse than no repo: the model would think it's complete and
  // confidently answer based on half the code.
  it('wipes the half-written directory when a clone fails', async () => {
    const { root, svc } = await svcWith(async (args) => {
      await mkdir(join(args[args.length - 1], '.git'), { recursive: true })
      throw new Error('fatal: early EOF')
    })
    await svc.ensure(1)
    const ref = await svc.cloneRepo(1, 'https://g/workbench-demo/api.git', 'main', 't', [])
    expect(ref.status).toBe('failed')
    await expect(stat(join(root, '1', 'repos', 'example-api'))).rejects.toThrow()
  })
})
