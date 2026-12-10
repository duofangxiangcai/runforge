import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ucScenario } from '../../testing/uc-scenario'
import { AuditStore } from '../../audit/audit.store'
import { InMemoryKbStore } from '../in-memory-kb-store'
import { KbIndex } from '../kb-index'
import { InMemoryDraftStore } from './draft-store'
import { GitWorkspacePort } from './git-workspace'
import { GitlabWikiWriter, type GitlabWikiWriterConfig } from './gitlab-wiki-writer'
import { DEFAULT_LAYER_RULES } from './layer'
import { KbStoreWriteCorpus } from './write-corpus'
import { WriteGateService } from './write-gate.service'
import {
  readGrantTrailers,
  verifyWriteGrant,
  verifyWriteReceipt,
  writeReceipt,
} from './write-grant'
import {
  WRITE_GRANT_TTL_MS,
  type DocReviewPort,
  type DocReviewRequest,
  type Draft,
  type ReviewVerdict,
} from './write-shapes'
import { tempDir } from '../../testing/temp-dir'
import { isolateProcessGitEnv } from '../../testing/git-fixture'

// The fixtures below run git with their own identity; the host's git config must not reach them.
isolateProcessGitEnv()

// `UC-KNOW-9`, "Nothing writes to a wiki with a standing credential". This file claims the FIRST
// scenario; the second one ("A session hook reaches the wiki over the interface only") is claimed
// next to the route it is about, in `backend/src/kb-api/uc-know-9-interface.spec.ts`, because the
// interface it names is `GET /api/kb/memory` on `KbController` and not anything under `write/`.
//
// **Why this claim runs real git against a real repository over a `file://` URL, rather than the
// grant functions plus a fake writer.** Both were available and the choice is not a matter of
// taste. Two of the scenario's four clauses are statements about what LANDED, not about what a
// function returned:
//
//   * "the same grant presented twice writes once" is a claim about the wiki's history. Against a
//     fake writer it would degrade into "the second call returned a refusal", which is a different
//     and much weaker sentence: a writer that refused AND pushed would satisfy it.
//   * "the session does not hold the credential afterwards" is, concretely, that what stays behind
//     in the commit message is a RECEIPT and not the grant (plan decision 3). A fake writer writes
//     no commit message, so there would be nothing to read the trailer out of, and the assertion
//     would be about a string this spec had assembled itself.
//
// So the whole chain below is production code: the real fetch-only workspace clones the wiki, the
// real service assembles the draft and mints the grant, and the real `GitlabWikiWriter` verifies it
// and pushes. The one fixture is the doc reviewer, and `ApprovingDocReview` says why it has to be.
jest.setTimeout(60_000)

// The committer identity and the line-ending settings are pinned PER COMMAND rather than taken from
// the machine, the same way `gitlab-wiki-writer.spec.ts:66-76` pins its own: a claim that reads
// `~/.gitconfig` passes or fails for a reason that is not in this file. `core.autocrlf=false`
// matters twice over here, because the draft id is a hash over the patch and a CRLF rewrite would
// change the identity of a draft nobody edited.
const GIT_IDENTITY = [
  '-c',
  'user.name=UC-KNOW-9 Claim',
  '-c',
  'user.email=uc-know-9@example.invalid',
  '-c',
  'core.autocrlf=false',
]

function git(args: string[], cwd: string): string {
  return execFileSync('git', [...GIT_IDENTITY, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

const WIKI = 'general-wiki'
const CHAIN = 'chain-1'
// The caller: over the workbench interface this is the party that opens the chain, which is a
// session and not a person (`know-knowledge-and-context-architecture.md:833-835`).
const AGENT = 'documentation-agent'
// Both credentials are configured on purpose. "Nothing writes to a wiki with a standing credential"
// is not the trivial claim that a deployment holding no token leaks none: the server DOES hold the
// wiki secret (plan decision 1), and what the scenario asserts is that the caller gets one grant for
// one write out of it and nothing that outlives that write.
const READ_TOKEN = 'read-only-token-3a71'
const WRITE_TOKEN = 'write-token-9c1f'
const SECRET = 'the-wiki-write-secret'
// A fixed clock, so the grant's expiry is an assertion rather than a race.
const NOW = Date.UTC(2026, 8, 9, 10, 0, 0)
const now = (): number => NOW

// An L5 page that passes all three mechanical checks on its own: `notes/` is claimed by no layer
// rule, so it is the residue layer L5 (`layer.ts:64-70`), which owes a code-path record and carries
// one; it declares neither half of a copy state; and the stored corpus below is empty, so there is
// no other layer for a line of it to be a literal duplicate of. The draft therefore reaches the
// gate's last step, which is the only place a grant is minted.
const RETRO_PAGE = [
  '---',
  'code-paths:',
  "  - 'ai-workbench:backend/src/core/kb/write/**'",
  '---',
  '# Retro',
  '',
  'the retro notes say what the team changed last week',
  '',
].join('\n')

// The one fixture in this claim, and the reason it has to be one: the production binding of
// `DocReviewPort` is `UnavailableDocReview`, which refuses BY NAME in every deployment until
// `WP-40.6` binds the real reviewer (`doc-review.port.ts:30-38`). With that binding no draft
// anywhere passes the gate, so the scenario's own precondition, "Given a draft that passed the
// gate", would be unreachable and the claim could assert nothing at all. Approving here is
// therefore the scenario's Given rather than a hole in the gate: everything the claim goes on to
// assert is about the grant, which is minted AFTER the review.
class ApprovingDocReview implements DocReviewPort {
  async review(_request: DocReviewRequest): Promise<ReviewVerdict> {
    return { kind: 'approved' }
  }
}

ucScenario(
  { uc: 'UC-KNOW-9', anchor: 'bee64e66', scenario: 'The credential is granted for one write' },
  async () => {
    const tmp = tempDir('uc-know-9-')
    try {
      // The wiki, laid out the way GitLab lays one out: a project's wiki is its own git repository
      // at `<project>.wiki.git`, which is the corpus's "A wiki is a git repository with its own web
      // editor" (know-knowledge-and-context-architecture.md:233) taken literally. Bare, because
      // this claim pushes for real and git refuses a push to the checked-out branch of a repository
      // with a working tree.
      const originRoot = join(tmp, 'origin')
      const wikiRepo = join(originRoot, `${WIKI}.wiki.git`)
      mkdirSync(wikiRepo, { recursive: true })
      git(['init', '--bare', '-b', 'main'], wikiRepo)

      const baseUrl = pathToFileURL(originRoot).href
      const seed = join(tmp, 'seed')
      mkdirSync(seed, { recursive: true })
      git(['init', '-b', 'main'], seed)
      writeFileSync(join(seed, 'memory.md'), 'one\ntwo\nthree\n')
      git(['add', '-A'], seed)
      git(['commit', '-m', 'seed the wiki'], seed)
      git(['push', `${baseUrl}/${WIKI}.wiki.git`, 'main:refs/heads/main'], seed)

      // Read off the remote itself and never off any clone: every "nothing was written" assertion
      // below rests on it.
      const remoteHead = (): string => git(['rev-parse', 'refs/heads/main'], wikiRepo).trim()
      const seededHead = remoteHead()

      const writerConfig: GitlabWikiWriterConfig = {
        baseUrl,
        // A DIFFERENT directory from the workspace root below, which is the constraint
        // `gitlab-wiki-writer.ts`'s `parseGitlabWikiWriterConfig` refuses a deployment for
        // breaking: the writer holds the push credential and the tree the agent has its hands in
        // must not.
        root: join(tmp, 'write-root'),
        branch: 'main',
        token: WRITE_TOKEN,
        grantSecret: SECRET,
      }
      const writer = new GitlabWikiWriter(writerConfig, { now })
      const service = new WriteGateService(
        new InMemoryDraftStore({ newChainId: () => CHAIN }),
        new GitWorkspacePort({
          baseUrl,
          root: join(tmp, 'workspaces'),
          branch: 'main',
          token: READ_TOKEN,
        }),
        new ApprovingDocReview(),
        writer,
        // The real corpus reader over an empty store, which is also the honest state of a real
        // deployment today: no source reader ingests a wiki yet, so `pages()` answers an empty list
        // (`write-corpus.ts:19-28`).
        new KbStoreWriteCorpus(new InMemoryKbStore(new KbIndex()), DEFAULT_LAYER_RULES),
        new AuditStore(),
        { grantSecret: SECRET, now },
      )

      // The agent works in the directory the workspace hands it, and the diff against the recorded
      // base is the draft (plan 5.1). Nothing in that directory can push: the clone is fetch-only
      // and holds no credential (plan 5.1 point 1), which is the same sentence as this scenario's
      // applied to the workspace instead of to a session hook.
      const opened = await service.openChain({ wiki: WIKI, actor: AGENT })
      mkdirSync(join(opened.root, 'notes'), { recursive: true })
      writeFileSync(join(opened.root, 'notes', 'retro.md'), RETRO_PAGE)
      const first = await draftedIn(service, opened.chain, AGENT)
      expect(first.class).toEqual({ kind: 'free' })
      expect(first.checks).toEqual([])
      expect(first.base).toBe(seededHead)

      // A SECOND draft in the SAME chain, produced the way a feedback round produces one: the agent
      // changes the tree again and the next diff is the next draft. It exists here for one reason,
      // and it is the sharpest of the four clauses: a grant that named a chain and not a draft
      // inside it would let a confirmation given on this page's first version write its second.
      appendFileSync(join(opened.root, 'notes', 'retro.md'), 'and one more line of it\n')
      const second = await draftedIn(service, opened.chain, AGENT)
      expect(second.chain).toBe(first.chain)
      expect(second.id).not.toBe(first.id)

      // CLAUSE 1: "Given a draft that passed the gate / When the harness authorizes the write /
      // Then the harness grants the credential for that write only" (:238-241).
      const authorized = await service.authorize({
        chain: opened.chain,
        id: first.id,
        actor: AGENT,
      })
      if (authorized.kind !== 'authorized') {
        // Thrown rather than asserted, so the narrowing below is real and so a refusal reports
        // WHICH refusal instead of `undefined` three lines later.
        throw new Error(`the gate refused a free draft: ${JSON.stringify(authorized)}`)
      }
      // "For that write only", read off the credential itself: it names one chain, one draft and
      // one purpose, and it expires in minutes (`write-shapes.ts`'s `WriteGrantPayload`).
      expect(authorized.expiresAt).toBe(NOW + WRITE_GRANT_TTL_MS)
      expect(verifyWriteGrant(authorized.grant, SECRET, NOW)).toEqual({
        chain: opened.chain,
        draftId: first.id,
        purpose: 'wiki-write',
        exp: NOW + WRITE_GRANT_TTL_MS,
      })

      // CLAUSE 2: the grant names exactly that ONE draft in that one chain. The same grant, the same
      // chain, the sibling draft: refused, and the wiki is untouched. This is the hole plan 5.1
      // point 2 closes by construction, and it is why there is no `diff-changed` refusal kind: the
      // second draft is a DIFFERENT draft and the grant simply does not name it.
      expect(
        await service.confirm({
          chain: opened.chain,
          id: second.id,
          actor: AGENT,
          grant: authorized.grant,
        }),
      ).toEqual({ kind: 'refused', refusal: { kind: 'no-grant' } })
      expect(remoteHead()).toBe(seededHead)

      // CLAUSE 3: it expires. Presented one millisecond past its own `exp` by a writer whose clock
      // has moved on, the grant verifies as nothing. Called on the writer directly rather than
      // through `confirm`, because the clock that decides this is the WRITER'S: the grant is
      // verified inside it so that a call without a valid one fails there and not only at the route
      // (`write-shapes.ts`'s `WikiWriteRequest.grant`). Nothing is spent by the attempt either,
      // which the successful write below then proves: verification fails before the single-use
      // consumption (`gitlab-wiki-writer.ts` steps 1 and 4).
      const late = new GitlabWikiWriter(writerConfig, {
        now: () => NOW + WRITE_GRANT_TTL_MS + 1,
      })
      expect(await late.write({ draft: first, grant: authorized.grant })).toEqual({
        kind: 'refused',
        refusal: { kind: 'no-grant' },
      })
      expect(remoteHead()).toBe(seededHead)

      // The one write the credential was granted for.
      const written = await service.confirm({
        chain: opened.chain,
        id: first.id,
        actor: AGENT,
        grant: authorized.grant,
      })
      if (written.kind !== 'written') {
        throw new Error(`the authorized write was refused: ${JSON.stringify(written)}`)
      }
      const landedHead = remoteHead()
      expect(landedHead).toBe(written.commit)
      expect(git(['show', 'main:notes/retro.md'], wikiRepo)).toBe(RETRO_PAGE)

      // CLAUSE 4: "And the session does not hold the credential afterwards" (:243). Half of it is
      // the single-use check below; the other half is what is left behind in the wiki's own
      // history, which is readable by everyone who can read the wiki. It is a RECEIPT under a
      // different signature over different material (`write-grant.ts:14-27`), so what survives the
      // write is evidence and not a capability: the receipt verifies as a receipt for this draft in
      // this wiki, and verifies as no grant at all.
      // One receipt per page the draft touched, because the receipt is signed over the page as well
      // as the wiki (plan decision 3): a single receipt would leave every page of a multi-page write
      // but one indistinguishable from a raw edit to the backstop of `UC-KNOW-22`.
      const message = git(['log', '-1', '--format=%B', 'main'], wikiRepo)
      const receipts = readGrantTrailers(message)
      expect(receipts).toEqual(
        first.files.map((file) => writeReceipt(WIKI, file.path, first.id, SECRET)),
      )
      expect(receipts[0]).toBe(written.grantId)
      for (const [index, file] of first.files.entries()) {
        expect(verifyWriteReceipt(receipts[index], WIKI, file.path, SECRET)).toEqual({
          draftId: first.id,
        })
        expect(verifyWriteGrant(receipts[index], SECRET, NOW)).toBeNull()
      }
      // And no part of the credential itself reached the message: neither the token, nor its
      // signature half on its own, nor the secret both signatures are taken under, nor the push
      // credential.
      expect(message).not.toContain(authorized.grant)
      expect(message).not.toContain(authorized.grant.split('.')[1])
      expect(message).not.toContain(SECRET)
      expect(message).not.toContain(WRITE_TOKEN)

      // CLAUSE 4, first half: single use, so the grant presented twice writes ONCE. The refusal is
      // `no-grant` and not `stale-base`, which is the load-bearing detail: the wiki HAS moved by
      // now, so a writer that only compared the base would refuse this call for the wrong reason
      // and would accept the replay on a wiki that had not moved. The spend check runs before a
      // single byte is cloned (`gitlab-wiki-writer.ts` step 4), and the history proves the arithmetic
      // rather than the refusal string: two commits, the seed and this write.
      expect(
        await service.confirm({
          chain: opened.chain,
          id: first.id,
          actor: AGENT,
          grant: authorized.grant,
        }),
      ).toEqual({ kind: 'refused', refusal: { kind: 'no-grant' } })
      expect(remoteHead()).toBe(landedHead)
      expect(git(['rev-list', '--count', 'main'], wikiRepo).trim()).toBe('2')
    } finally {
      // `maxRetries` is for the file a virus scanner or an editor still holds open on Windows, the
      // same reason `git-workspace.ts` gives for its own disposal.
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
    }
  },
)

// The draft a chain answers. `draft` answers a `DraftOutcome` because the round budget of
// `UC-KNOW-30` is spent by every draft after the first (`write-shapes.ts`), and a `capped` answer
// carries no `Draft` fields: raising it here, at the call, beats reading a pile of undefined three
// assertions later.
async function draftedIn(service: WriteGateService, chain: string, actor: string): Promise<Draft> {
  const outcome = await service.draft({ chain, actor })
  if (outcome.kind !== 'drafted') {
    throw new Error(`the chain answered "${outcome.kind}" where this case needs a draft`)
  }
  return outcome.draft
}
