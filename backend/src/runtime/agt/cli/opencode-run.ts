import { execFile } from 'node:child_process'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { modelDeclaration, OPENCODE_BIN } from './opencode.adapter'
import { translatePermission } from './opencode-permission'
import {
  DEFAULT_OPENCODE_PROVIDER,
  OPENCODE_API_KEY_ENV,
  OPENCODE_PROVIDER_ENV,
} from './credential-env'
import { harnessChildEnv } from '../../../core/kb/write/git-run'
import { buildRedactor } from '../../../core/security/redaction'
import { reviewerScratchDir } from './scratch'
import { errorMessage } from '../../../core/util/error-message'
import { CLI_GATE, gateFor, type CallClass, type Slot } from '../../../core/model-http/call-gate'

// Moved here from harness/gate/panel/runner/opencode.ts: opencode as a spawned process is AGT's
// (the CLI adapter's runtime); JDG's reviewer runner and textgen both import it from here.

/** Per-call bound; `OPENCODE_TIMEOUT_MS` overrides the default (JDG passes its lane bound explicitly). */
export const OPENCODE_TIMEOUT_ENV = 'OPENCODE_TIMEOUT_MS'
export function reviewerTimeoutMs(
  env: (k: string) => string | undefined = (k) => process.env[k],
  fallback = 300_000,
): number {
  const raw = env(OPENCODE_TIMEOUT_ENV)?.trim()
  return raw && /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : fallback
}

// The private root moved to `./scratch.ts`, which the claude CLI reviewer uses too; re-exported for
// the callers that know it from here.
/** @public test-support: re-exported for opencode.spec.ts */
export { REVIEWER_SCRATCH_ENV, reviewerScratchRoot } from './scratch'

/**
 * The panel's reviewer, run on opencode in the backend's own process.
 *
 * Why here and not through `selectStreamer`: that seam knows two providers, the `claude` CLI and
 * the Anthropic API, and this deployment has neither credential. What it has is an opencode key,
 * and opencode is a CLI — so the reviewer is a spawned process rather than a streamed HTTP call.
 *
 * The station's agent may run opencode too, even on the same model. That is allowed: every call
 * here spawns a new `opencode run` process in its own throwaway data home (`isolatedDataHome`), so
 * each lane of each iteration is a fresh session and never the author's (`refusingSelfReview`,
 * UC-PANEL-1). Which model reviews is a deployment choice.
 *
 * "Read-only" is enforced, not labelled. opencode's own first rule is `* -> allow`, so a process
 * started without a permission config of its own holds bash and every file-writing tool, and a
 * prompt injection in a ticket-derived artefact would get a shell. Each lane is therefore started
 * with `reviewerConfig` (a wildcard deny plus every known tool kind denied), in an empty working
 * directory, with project config switched off and an empty HOME / config home of its own, so the
 * user and project config sources on the backend host cannot widen it, and run `--pure` (no
 * external plugins), under a private root (see `reviewerScratchRoot`).
 *
 * Measured with opencode 1.18.11 (`opencode debug agent build --pure` with this config, empty HOME and
 * cwd): the resolved rule list ends in `* * deny` followed by every named tool kind denied, after
 * opencode's own defaults, so under last-match-wins nothing is allowed. RESIDUAL: an administrator
 * managed config (`/etc/opencode`) outranks the inline config and is not isolated here; the backend
 * image ships none. Re-measure before any opencode version bump (the version is pinned exactly).
 */

/**
 * The inline opencode config every reviewer lane is started with: a wildcard `"*": "deny"` FIRST,
 * then every tool kind opencode is known to have DENIED (`translatePermission([])`, the same table
 * the station adapter uses, with nothing declared), merged with the model declaration the station
 * adapter also sends. The wildcard covers a tool kind the table does not name (opencode's own default
 * for those is allow); it comes first because opencode resolves the last matching rule, so the named
 * entries after it still apply. Whether opencode honours a top-level wildcard was not measured
 * against a live binary here; the named entries hold either way. The reviewer needs no
 * tool: everything it judges is in its prompt. No MCP server is attached, so no MCP entries.
 *
 * Passed as `OPENCODE_CONFIG_CONTENT`, opencode's inline-config variable.
 */
export function reviewerConfig(model: string): string {
  const declared = modelDeclaration(model, reviewerTimeoutMs(undefined, REVIEWER_TIMEOUT_MS))
  const base = declared === '' ? {} : (JSON.parse(declared) as Record<string, unknown>)
  return JSON.stringify({
    ...base,
    permission: { '*': 'deny', ...translatePermission([]).permission },
  })
}

/**
 * Which provider entry the credential is written under in opencode's `auth.json`.
 *
 * NOT derivable from the model id, which is why it is a variable rather than a `split('/')`:
 * opencode ships several providers whose auth-entry name and model prefix differ — models listed as
 * `opencode/...` sit under the entry `opencode-go` — and a deployment can connect a third-party
 * provider (`xiaomi/...`) whose credential is its own. Guessing here fails the way a wrong model id
 * fails: the CLI authenticates against nothing and the first turn dies.
 *
 * The default preserves what this repository has always written.
 */
export { OPENCODE_PROVIDER_ENV }
const AUTH_MODE = 0o600
const AUTH_DIR_MODE = 0o700

/**
 * A reviewer that does not settle hangs the round, and the panel cannot tell that apart from work
 * still in progress — `ReviewerRunner`'s contract says so and leaves the bound to whoever owns the
 * execution. This is that bound, unless `OPENCODE_TIMEOUT_MS` sets one (`reviewerTimeoutMs`).
 */
export const REVIEWER_TIMEOUT_MS = 300_000

/** The most an inline config may weigh: one env string is capped at 128 KiB (MAX_ARG_STRLEN). */
const MAX_CONFIG_BYTES = 120_000

/**
 * Injectable for tests; the default spawns the real binary. `input` is written to the child's stdin,
 * which is then closed; absent, stdin is closed empty.
 */
export type RunOpenCode = (
  argv: string[],
  env?: NodeJS.ProcessEnv,
  cwd?: string,
  input?: string,
  timeoutMs?: number,
  /** Aborting kills the process (the gate closing on shutdown). */
  signal?: AbortSignal,
) => Promise<string>

/**
 * Spawn the reviewer, hand it its input on stdin, and CLOSE ITS STDIN.
 *
 * The prompt goes on stdin rather than on the command line. As one argument it hit Linux's 128 KiB
 * limit for a single argument (`MAX_ARG_STRLEN`, E2BIG) and had to be cut at 120 KB, which a full
 * station-0 prompt reaches (up to 120 KB of target-repository material plus the artifacts). `opencode
 * run` reads a stdin that is not a terminal to its end and takes it as the message when no message
 * argument is given: read from the run command of the pinned 1.18.11 binary, which joins the message
 * arguments and the stdin text and refuses only when both are empty.
 *
 * A child that exits before reading all of it leaves the write with nowhere to go, and Node raises
 * that (EPIPE or EOF) as an `error` on stdin. Unlistened it is an uncaught exception that ends the
 * backend process; here it fails this call.
 *
 * `execFile` gives the child a stdin pipe and never ends it, and opencode does not start its turn
 * while that pipe is open — it waits for input that is never coming. The process then sits there
 * until `timeout` kills it, and what comes back is an error whose message is the command (the whole
 * prompt, in this case) with an empty stderr and no exit code: a shape that reads like the binary
 * refusing rather than like a process that was never allowed to begin.
 *
 * Measured on gitlab.example.com, 2026-09-10: every station-0 panel round ever run there died this way.
 * All four lanes were killed at exactly REVIEWER_TIMEOUT_MS, folded to `threw`, and the budget
 * dutifully asked for another fix round — so a gate that had never once produced a verdict looked
 * from the outside like a reviewer that kept objecting. The same command with stdin closed answers
 * in nine seconds.
 *
 * `stdin.end()` rather than `stdio: ['ignore', ...]`: execFile owns its stdio to capture stdout and
 * stderr, and an option it does not honour would read as a fix while changing nothing.
 *
 * scan family 9: `env` defaults to `harnessChildEnv()`, never to leaving the `env` option off
 * `execFile` — an absent `env` option makes `execFile` inherit this backend's full process.env, the
 * same hazard as spreading it wholesale into the child under a different spelling. This keeps the
 * default safe for a future caller of `RunOpenCode` that forgets to pass one, not just the two call
 * sites below that already do.
 */
const spawnOpenCode: RunOpenCode = (argv, envArg, cwd, input, timeoutArg, signal) => {
  const env = envArg ?? harnessChildEnv()
  // Read per call, so `OPENCODE_TIMEOUT_MS` bounds a call.
  const timeoutMs = timeoutArg ?? reviewerTimeoutMs(undefined, REVIEWER_TIMEOUT_MS)
  return new Promise((resolve, reject) => {
    const [bin, ...args] = argv
    let inputRefused: Error | null = null
    const child = execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
        env,
        ...(cwd === undefined ? {} : { cwd }),
        ...(signal === undefined ? {} : { signal }),
      },
      (err, stdout, stderr) => {
        if (err) reject(new Error(reviewerFailure(err, stderr, timeoutMs)))
        else if (inputRefused !== null) {
          // It answered without having read all of its prompt, so the answer is not to this prompt.
          reject(
            new Error(`the reviewer CLI exited without taking its input (${inputRefused.message})`),
          )
        } else resolve(stdout)
      },
    )
    child.stdin?.on('error', (err: Error) => {
      inputRefused ??= err
    })
    child.stdin?.end(input)
  })
}

/** The most of the CLI's stderr a failure carries: its tail, as the claude CLI reviewer keeps it. */
const STDERR_TAIL_CHARS = 500
/** The most a failure message may carry in all, so the lane's detail stays one readable line. */
const FAILURE_MESSAGE_CHARS = 1_000

// What a failed run says, for the lane's detail. execFile's own message repeats the whole command
// line and the whole stderr; this keeps how it ended and the tail of stderr, where the CLI's own
// error line is. Redacted by the caller (`openCodeComplete`'s caller).
function reviewerFailure(
  err: Error & { code?: unknown; signal?: unknown; killed?: boolean },
  stderr: string | undefined,
  timeoutMs: number,
): string {
  const ended = howItEnded(err, timeoutMs)
  const said = (stderr ?? '').trim().slice(-STDERR_TAIL_CHARS)
  return `opencode ${ended}${said === '' ? '' : `: ${said}`}`
}

// How the reviewer process ended: killed by its budget, an exit code, another signal, or a spawn error.
function howItEnded(
  err: Error & { code?: unknown; signal?: unknown; killed?: boolean },
  timeoutMs: number,
): string {
  if (err.killed && typeof err.signal === 'string') {
    return `was killed (${err.signal}) after its ${timeoutMs} ms budget`
  }
  if (typeof err.code === 'number') return `exited with ${err.code}`
  if (typeof err.signal === 'string') return `was killed by ${err.signal}`
  return `failed: ${err.message.split('\n')[0]}`
}

/**
 * Exported for the test that proves the stdin above is really closed.
 * @public test-support: imported by opencode-text.spec.ts, opencode.spec.ts and others
 */
export const spawnReviewerProcess: RunOpenCode = spawnOpenCode

/**
 * One opencode call with the reviewer's isolation (empty HOME, config and cwd of its own, no project
 * config, every permission denied), returning opencode's raw `--format json` stream. The panel's
 * lanes and the eval judge share it, so both run the same isolated binary the same way.
 *
 * `opts` lets a text call deviate: `config` replaces the deny-all reviewer config, `cwd` is a
 * caller-owned working directory (used as is, never removed), `timeoutMs` replaces the reviewer's
 * bound (`reviewerTimeoutMs`; a caller's `config` should declare the same value as its provider
 * request timeout), `extraArgs` are appended to argv. The config travels in an environment
 * variable, so one over MAX_CONFIG_BYTES is refused before spawning (Linux caps a string at 128 KiB).
 */
export async function openCodeComplete(
  model: string,
  input: string,
  run: RunOpenCode = spawnOpenCode,
  // Applied to a failure before it is thrown; the credential patterns by default.
  redact: (text: string) => string = buildRedactor([]),
  // `config` replaces `reviewerConfig(model)`; `cwd` is a caller's directory (never removed here);
  // `timeoutMs` replaces the reviewer's bound (`reviewerTimeoutMs`); `extraArgs` are appended to argv.
  opts: {
    config?: string
    cwd?: string
    timeoutMs?: number
    extraArgs?: string[]
    callClass?: CallClass
  } = {},
): Promise<string> {
  const config = opts.config ?? reviewerConfig(model)
  if (Buffer.byteLength(config) > MAX_CONFIG_BYTES) {
    throw new Error(
      `the opencode config is ${Buffer.byteLength(config)} bytes, over the ${MAX_CONFIG_BYTES} byte limit for an environment variable; shorten the system prompt`,
    )
  }
  // Every directory created below is removed in `finally`, including when a later setup step throws.
  let isolated: string | null = null
  let configHome: string | undefined
  let workdir: string | undefined
  let slot: Slot | undefined
  try {
    isolated = await isolatedDataHome()
    // An empty HOME and config home of its own: a global opencode config, `~/.opencode` or a plugin
    // on the backend host (agents, MCP servers, permissions) must not be merged into the reviewer's.
    configHome = await reviewerScratchDir('home-')
    // An empty working directory of its own. opencode's file tools resolve against the process's
    // cwd, and without this the reviewer inherited the backend's -- the workbench's own source
    // tree -- and judged a spec against files there: on the deployment host (JobRun 75) it returned a spec for
    // citing `src/slugify.js`, a file of the TARGET repository, because the workbench has none.
    // Everything the reviewer may judge is in the prompt; an empty directory keeps it that way.
    workdir = opts.cwd ?? (await reviewerScratchDir('cwd-'))
    slot = await gateFor(CLI_GATE).acquire(opts.callClass ?? 'interactive')
    return await run(
      // `--pure`: no external plugins, whatever a plugin directory somewhere would offer. No message
      // argument: the prompt goes on stdin (see `spawnOpenCode`).
      [
        OPENCODE_BIN,
        'run',
        '--pure',
        '--model',
        model,
        '--format',
        'json',
        ...(opts.extraArgs ?? []),
      ],
      // scan family 9: never spread the whole ambient process.env into the child (and never
      // `undefined` either — an absent `env` option makes `execFile` inherit this backend's full
      // process.env just the same, which is the other half of the finding this branch used to hit
      // whenever isolatedDataHome() resolved to null). `harnessChildEnv` (git-run.ts) is the
      // allowlist every non-git spawn in this backend goes through: PATH/HOME/temp/locale/proxy/
      // CA-cert, nothing this backend's own process holds (its database URL, its own GitLab and
      // model-provider credentials). opencode's own credential never belongs here either way — it
      // authenticates from `$HOME/.local/share/opencode/auth.json` (`isolatedDataHome` below),
      // never from the environment.
      harnessChildEnv({
        ...(isolated === null ? {} : { XDG_DATA_HOME: isolated }),
        HOME: configHome,
        XDG_CONFIG_HOME: configHome,
        // The shared, read-only cache warmOpenCode filled (the platform binary, the model
        // catalogue) stays where it is; only config and data are this lane's own.
        XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
        // No project config: opencode would otherwise look upwards from the cwd for one.
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_CONFIG_CONTENT: config,
      }),
      workdir,
      input,
      opts.timeoutMs,
      slot.signal,
    ).catch((err: unknown) => {
      // The failure becomes the lane's detail, kept in the gate audit and gate records and shown
      // in the UI and the run journal: redacted and bounded, as the claude CLI reviewer's is.
      const message = errorMessage(err)
      throw new Error(redact(message).slice(0, FAILURE_MESSAGE_CHARS))
    })
  } finally {
    slot?.release({ ok: true })
    if (opts.cwd === undefined && workdir !== undefined) {
      await rm(workdir, { recursive: true, force: true })
    }
    if (configHome !== undefined) await rm(configHome, { recursive: true, force: true })
    if (isolated !== null) await rm(isolated, { recursive: true, force: true })
  }
}

/** The model's text out of opencode's `--format json` event stream; '' when there is none. */
export function openCodeText(stdout: string): string {
  return stdout
    .split('\n')
    .flatMap((line) => {
      const trimmed = line.trim()
      if (trimmed === '') return []
      let event: unknown
      try {
        event = JSON.parse(trimmed)
      } catch {
        // Not one of opencode's event lines. Ignored rather than treated as the answer: a warning
        // the CLI printed on stdout is not a verdict, and passing it on as one would turn a noisy
        // run into an unparsable round.
        return []
      }
      // Valid JSON but not an event object (`null`, an array, a bare scalar): ignored like an
      // unparsable line. `JSON.parse('null')` is `null`, and reading `.part` off it would be a
      // TypeError that escapes and turns a good run into a thrown reviewer.
      if (event === null || typeof event !== 'object' || Array.isArray(event)) return []
      const part = (event as { type?: unknown; part?: { type?: unknown; text?: unknown } }).part
      if ((event as { type?: unknown }).type !== 'text') return []
      return typeof part?.text === 'string' ? [part.text] : []
    })
    .join('')
    .trim()
}

/**
 * Runs opencode once, serially, so the panel's lanes never pay for its first-use setup.
 *
 * The first invocation in a fresh container builds everything opencode keeps per HOME — its
 * platform binary under `~/.cache/opencode/bin`, the 4.5MB model catalogue, and a SQLite database
 * with its write-ahead log. A panel round starts four lanes at once, so on a cold container all
 * four race that setup and each other. Measured on a deployment host, 2026-09-10: four cold lanes all
 * exceeded REVIEWER_TIMEOUT_MS and the round folded to `threw` on every one of them, while the same
 * four on a warm container answered in about fifty seconds each and one alone in ten.
 *
 * `models` rather than `run`: it does the whole setup — five seconds from cold, measured — and
 * spends no model call to do it. Warming with a real prompt would put a bill on every deployment.
 *
 * Never throws. A failed warm-up costs the first round of this container and nothing else, which is
 * strictly better than a boot that refuses; the caller says so in one line and the reviewer's own
 * failure path stays the one that reports a broken reviewer.
 */
export async function warmOpenCode(run: RunOpenCode = spawnOpenCode): Promise<boolean> {
  try {
    // scan family 9: an absent `env` argument here would leave `spawnOpenCode` passing no `env`
    // option to `execFile`, which inherits this backend's full process.env just the same as
    // spreading it wholesale into the child would — see the allowlisted call in
    // openCodeComplete above.
    await run([OPENCODE_BIN, 'models'], harnessChildEnv())
    return true
  } catch {
    return false
  }
}

/**
 * A data directory of this lane's own, holding this lane's credential.
 *
 * opencode keeps a SQLite database per data home, and a panel round runs its four lanes at once
 * against the same one. Measured on gitlab.example.com, 2026-09-10: a lane came back
 * `Error: Unexpected error / database is locked` while the other three answered — four writers, one
 * file, and the loser is reported as a reviewer that failed. Warming the database first does not
 * help: it exists by then and they still contend for it.
 *
 * Only the DATA home is isolated. The cache home stays shared, because what lives there — the
 * platform binary and the 4.5MB model catalogue — is read-only per run and downloading it four
 * times per round would cost more than the contention it avoids.
 *
 * The credential is written here rather than copied from the shared home: it comes from the same
 * environment variable the opencode key is configured in, so there is one source and no second place
 * that could hold a stale key.
 *
 * `null` when no key is configured — the caller then runs against the shared home and the reviewer
 * fails to authenticate, which is the existing named failure and not this function's to invent.
 */
async function isolatedDataHome(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const key = env[OPENCODE_API_KEY_ENV]
  if (!key) return null
  const provider = env[OPENCODE_PROVIDER_ENV]?.trim() || DEFAULT_OPENCODE_PROVIDER
  const dataHome = await reviewerScratchDir('data-')
  const dir = join(dataHome, 'opencode')
  await mkdir(dir, { recursive: true, mode: AUTH_DIR_MODE })
  await chmod(dir, AUTH_DIR_MODE)
  const path = join(dir, 'auth.json')
  await writeFile(path, JSON.stringify({ [provider]: { type: 'api', key } }), {
    encoding: 'utf8',
    mode: AUTH_MODE,
  })
  await chmod(path, AUTH_MODE)
  return dataHome
}
