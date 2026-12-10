import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { readCommitTags } from '../commit-tag/gitlab-commit-source'
import { FormSuggestionService } from '../relay/form-suggestion.service'
import type { TextGenerationService } from '../core/textgen/textgen.service'

const run = promisify(execFile)

/**
 * The universality test for the "a failure is collapsed into a legitimate empty value" family.
 *
 * One table, not one test per reader. Every entry names a reader that used to answer the same
 * value for "there is nothing here" and "I could not look", and supplies both halves; the single
 * assertion is that the two halves are DIFFERENT. A reader added to this table that still
 * collapses fails here, and the source sweep at the bottom is what makes the property hold for
 * readers nobody has written yet.
 *
 * A throw counts as a distinguishable answer — several of these readers sit behind a port whose
 * contract is already "a substrate failure propagates" (`reconcile.service.ts` writes no count at
 * all when `listOrphans` throws, precisely so that `orphans: 0` cannot be claimed). What is
 * forbidden is the two paths producing the same VALUE.
 */
type Captured = { threw: false; value: unknown } | { threw: true; error: string }

async function capture(read: () => Promise<unknown> | unknown): Promise<Captured> {
  try {
    return { threw: false, value: await read() }
  } catch (e) {
    return { threw: true, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) }
  }
}

// A GitLab that enumerates one project in the group and answers that project's commit list with
// `status`. 200 + [] is the empty success; 500 is the failure.
const gitlabAnswering = (status: number): typeof fetch =>
  (async (url: string) => {
    if (String(url).includes('/groups/'))
      return {
        ok: true,
        status: 200,
        json: async () => (String(url).includes('page=1') ? [{ id: 7 }] : []),
      }
    if (status === 200) return { ok: true, status: 200, json: async () => [] }
    return { ok: false, status, json: async () => ({}) }
  }) as unknown as typeof fetch

const textgenAnswering = (reply: string): TextGenerationService =>
  ({ available: () => true, generate: async () => reply }) as unknown as TextGenerationService

interface ReaderCase {
  reader: string
  // The read succeeded and there was genuinely nothing to report.
  foundNothing: (ctx: { emptyRoot: string; unreadableRoot: string }) => Promise<unknown> | unknown
  // The same read, with its source failing.
  couldNotRead: (ctx: { emptyRoot: string; unreadableRoot: string }) => Promise<unknown> | unknown
}

const CASES: ReaderCase[] = [
  {
    reader: 'readCommitTags (commit-tag)',
    foundNothing: () =>
      readCommitTags(gitlabAnswering(200), 'http://gl.test', 't', 'g', '2026-01-01T00:00:00Z'),
    couldNotRead: () =>
      readCommitTags(gitlabAnswering(500), 'http://gl.test', 't', 'g', '2026-01-01T00:00:00Z'),
  },
  {
    reader: 'FormSuggestionService.suggest',
    // Well-formed JSON carrying no field this service accepts: the model proposed nothing.
    foundNothing: () =>
      new FormSuggestionService(textgenAnswering('{"nope":1}')).suggest('a brief'),
    couldNotRead: () =>
      new FormSuggestionService(textgenAnswering('I am not JSON')).suggest('a brief'),
  },
]

describe('a failure is never the same value as an empty success', () => {
  let root: string
  let emptyRoot: string
  let unreadableRoot: string

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'collapse-'))
    emptyRoot = join(root, 'work')
    // A regular FILE standing where a work root should be, so `readdir` fails with ENOTDIR. Not a
    // `chmod 000` directory: a job running as root reads that one perfectly well, which would make
    // this case silently stop testing anything in CI while still passing here.
    unreadableRoot = join(root, 'not-a-directory')
    await run('mkdir', ['-p', emptyRoot])
    await writeFile(unreadableRoot, 'not a directory')
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it.each(CASES.map((c) => [c.reader, c] as const))('%s', async (_name, c) => {
    const nothing = await capture(() => c.foundNothing({ emptyRoot, unreadableRoot }))
    const failed = await capture(() => c.couldNotRead({ emptyRoot, unreadableRoot }))
    expect(failed).not.toEqual(nothing)
  })
})

/**
 * The half of the property that holds for code nobody has written yet.
 *
 * A `catch` whose whole body returns an empty collection is the defect in its purest form: the
 * value it produces is bit-for-bit the value a successful empty read produces. This sweep finds
 * every one of them under `backend/src` and compares against the committed list below, in the shape
 * `scripts/ratchets/trailer-sweep.js` uses against `ops/trailer-sweep/baseline.json` — the list may shrink,
 * never grow. Each entry states why it is still there.
 */
const COLLAPSING_CATCH =
  /catch\s*(?:\([^)]*\))?\s*\{\s*return\s*(?:\[\s*\]|\{\s*\}|undefined)\s*;?\s*\}/g

const KNOWN_COLLAPSING_CATCHES: Record<string, string> = {
  'core/model-http/tool-loop.ts':
    'objectContent() parses the text of an answer the loop already holds, it reads nothing, ' +
    'documented at the site: an answer that is not JSON holds no answer nested in "content", ' +
    'the same `undefined` as JSON without one, and the answer then reads as blank (a panel lane ' +
    'folds as no-verdict), which is what such an answer is. A transport or provider failure never ' +
    'reaches this catch.',
  'core/testing/no-network.setup.ts':
    "hostOf() parses the target of a spec's outbound call, it reads nothing: a string that is not " +
    'an absolute URL has no host to check, and the real fetch it is then handed to rejects that ' +
    'same string itself, so no request leaves the process past the guard. Test support only, ' +
    'never part of the application.',
  'core/governance/auth-account.store.ts':
    'parseGroups() degrades a legacy or malformed `groups` column to "no groups" on purpose, ' +
    'documented at the site: the account list is a diagnostic surface and one bad row must not ' +
    'take it down.',
  'core/kb/answer/retrieve-then-generate.ts':
    'sectionText() rehydrates an already-successful retrieval; the snippets are what this path ' +
    'produced before rehydration existed, so a failed section read costs nothing.',
  'core/model-http/chat-stream.ts':
    'parse() skips one SSE `data:` line whose payload is not JSON, on purpose: it is a keep-alive ' +
    'or a truncated frame, the stream continues with the next line, and a transport or provider ' +
    'failure never reaches this catch (it surfaces from fetch, the status check and the body read).',
  'core/secrets/http-origin.ts':
    'httpOrigin() parses a configured URL, it reads nothing: `undefined` is its documented answer ' +
    'for "not an http(s) origin" (an ssh remote, a path, garbage), and every caller refuses on it: ' +
    'the docs axis will not bind a token to such a remote, and the git credential helper is never ' +
    'configured without an origin to scope it to.',
  'relay/relay.controller.ts':
    'parseAssignees() is documented at the site: assignment is optional, so junk in that multipart ' +
    'field means "nobody" rather than a 400 that would lose the ticket the user did write.',
  'edges/ext/drain/webhook-verifier.ts':
    'parse() reads a webhook body the verifier already authenticated, it reads nothing: a body that is ' +
    'not a JSON object carries no event fields, and the delivery is then classified as unknown and ' +
    'handled as an event without fields; the signature check ran before and is not affected.',
  'packs/pkd/s0/lib/repository-coverage.ts':
    "proposedRepositoriesOf() parses the workspace's repositories.json for the prepanel script, it " +
    'reads nothing: text that is not JSON proposes no repository, and the round reads the same file ' +
    'with the full parser, which reports it as malformed.',
  'packs/pkd/s1/lib/contract/interfaces.ts':
    "responseValue() parses a contract's response example, it reads nothing: `undefined` is " +
    '"this example is no JSON", which the station-1 check turns into a red.',
  'packs/pkt/lib/evidence.ts':
    "TOOLS['package.json'] parses a package.json the scan already read, it reads nothing: a file that " +
    'does not parse lists no scripts, and the triage then derives the commands without them. The read ' +
    'itself runs outside the catch and its failure fails the scan.',
  'runtime/agt/cli/opencode.adapter.ts':
    'parses one line of the CLI event stream the adapter already holds, it reads nothing: a line that ' +
    'is not a JSON object is no event and is skipped; a failed CLI surfaces through its exit code.',
  'runtime/agt/registry/agent-registry.service.ts':
    'agentRef() labels a ledger row with the agent version; a version that cannot be computed leaves ' +
    'the label off, recorded and never checked, and admission computes it separately and fails closed.',
  'runtime/mgw/alias.controller.ts':
    'decode() parses the bounded alias request body, it reads nothing: a body that is not JSON becomes ' +
    'an empty request carrying no messages; the body was already bounded and authenticated by the token.',
}

describe('no new reader collapses a failure into an empty collection', () => {
  const srcRoot = join(__dirname, '..')

  function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) walk(full, out)
      else if (/\.ts$/.test(entry) && !/\.spec\.ts$/.test(entry)) out.push(full)
    }
    return out
  }

  it('every `catch { return [] | {} | undefined }` under backend/src is a known, documented one', () => {
    const found = new Set<string>()
    for (const file of walk(srcRoot)) {
      if (COLLAPSING_CATCH.test(readFileSync(file, 'utf8'))) {
        found.add(relative(srcRoot, file).split('\\').join('/'))
      }
      COLLAPSING_CATCH.lastIndex = 0
    }
    // Growth fails. Shrinking is the point, so a file that is no longer in `found` only has to be
    // deleted from the list above — this assertion names it rather than letting it rot.
    expect([...found].sort()).toEqual(Object.keys(KNOWN_COLLAPSING_CATCHES).sort())
  })
})
