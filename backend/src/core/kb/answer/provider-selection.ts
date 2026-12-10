import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  GatewayRefusal,
  type CallContext,
  type GatewayCallOptions,
  type ModelGateway,
  type PurposeId,
} from '../../ai-provider'
import type { TextStreamFn } from '../../model-http/chat-stream'
import { harnessChildEnv } from '../write/git-run'
import type { AgenticStreamFn } from './agentic-answer-generator'
import { createAgenticStreamer } from './agentic-streamer'
import {
  createClaudeCliStreamer,
  DEFAULT_CLAUDE_CLI_TIMEOUTS,
  type ClaudeCliTimeouts,
} from './claude-cli-streamer'
import { createCliAgenticStreamer, textAgenticStreamer } from './cli-agentic-streamer'

// Which streamer answers a KB, translation, diagram or workspace call. The gateway decides: a
// purpose id is all a caller names, the route behind it (provider, model, wire) is the page's, and
// it is read at every call, so a route changed on the Routes tab reaches the next call without a
// restart. There is no environment decision, no template answer and no `null` here: a purpose
// without a usable route is a typed `GatewayRefusal` thrown when the call is made (design P§3.11).
// The env decision this file used to make lives in `ai-provider-env-import/legacy-selection.ts`,
// for the one-time import only.

/** Lifetime asked for the host-spawned CLI's credentials; the longest CLI call is a ten-minute analysis. */
const CLI_TTL_MS = 900_000

/**
 * A tool-less text streamer on the purpose's route, read at every call. A login-CLI route has no
 * HTTP upstream: the `claude` CLI answers on its own login, as it did before the gateway on a host
 * without an API key. A refused route goes to the gateway call, which books and throws the refusal.
 */
export function selectStreamer(
  gateway: ModelGateway,
  purpose: PurposeId | CallContext,
  opts: GatewayCallOptions = {},
  binFinder: () => string | null = findClaudeBin,
): TextStreamFn {
  const ctx = typeof purpose === 'string' ? { purpose } : purpose
  const cli = cliTextStreamer(gateway, ctx, binFinder, (session, bin) => ({
    bin,
    model: session.model,
    env: session.env,
    ...budget(opts.deadlineMs, opts.idleMs),
  }))
  return (input) => {
    const route = gateway.routeOf(ctx)
    if (!(route instanceof GatewayRefusal) && route.wire === 'cli') return cli(input)
    return gateway.streamer(ctx, opts)(input)
  }
}

interface CliSession {
  readonly env: NodeJS.ProcessEnv
  readonly model: string
  /**
   * After the child has exited: revokes its internal token, and books the admission of a login-CLI
   * route (a route the pass-through serves is booked there).
   */
  done(): Promise<void>
}

// A route on the `anthropic` wire runs the CLI against the loopback pass-through (which books the
// call); one on the `cli` wire has no gateway in between, so the call is admitted and booked here.
async function openCli(
  gateway: ModelGateway,
  ctx: CallContext,
  wire: 'anthropic' | 'cli',
): Promise<CliSession> {
  const admission = wire === 'cli' ? await gateway.admitCli(ctx) : null
  try {
    const { env, model, end } = gateway.cliEnv(ctx, 'claude', CLI_TTL_MS)
    const done = async (): Promise<void> => {
      end()
      await admission?.release(null)
    }
    return { env, model, done }
  } catch (err) {
    await admission?.release(null)
    throw err
  }
}

function claudeBinOrThrow(binFinder: () => string | null): string {
  const bin = binFinder()
  if (!bin) throw new Error('the claude CLI is not installed on this host')
  return bin
}

function wireMismatch(ctx: CallContext, wire: string): GatewayRefusal {
  return new GatewayRefusal(
    'wire-mismatch',
    `${ctx.purpose} cannot be served over the ${wire} wire here`,
  )
}

/**
 * The tool-calling streamer of the agentic KB loop, by the wire the purpose's route speaks:
 * `anthropic` runs the loop's tool round natively through the gateway's SDK client, `openai` drives
 * the text-protocol adapter over a gateway text call, `cli` the text-protocol adapter over the
 * `claude` CLI.
 */
export function selectAgenticStreamer(
  gateway: ModelGateway,
  purpose: PurposeId,
  binFinder: () => string | null = findClaudeBin,
): AgenticStreamFn {
  const ctx: CallContext = { purpose }
  return async (params, onText) => {
    const wire = await gateway.wireOf(ctx)
    if (wire === 'anthropic') {
      return createAgenticStreamer(() => gateway.anthropic(ctx))(params, onText)
    }
    if (wire === 'openai') {
      return textAgenticStreamer(gateway.streamer(ctx))(params, onText)
    }
    const bin = claudeBinOrThrow(binFinder)
    const cli = await openCli(gateway, ctx, wire)
    try {
      return await createCliAgenticStreamer({ bin, model: cli.model, env: cli.env })(params, onText)
    } finally {
      await cli.done()
    }
  }
}

/** A text streamer that runs the `claude` CLI; `anthropic` and `cli` wires only. */
function cliTextStreamer(
  gateway: ModelGateway,
  ctx: CallContext,
  binFinder: () => string | null,
  config: (cli: CliSession, bin: string) => Parameters<typeof createClaudeCliStreamer>[0],
): TextStreamFn {
  return async function* (input) {
    const wire = await gateway.wireOf(ctx)
    if (wire === 'openai') throw wireMismatch(ctx, wire)
    const bin = claudeBinOrThrow(binFinder)
    const cli = await openCli(gateway, ctx, wire)
    try {
      yield* createClaudeCliStreamer(config(cli, bin))(input)
    } finally {
      await cli.done()
    }
  }
}

function budget(totalMs?: number, idleMs?: number): { timeouts?: ClaudeCliTimeouts } {
  if (totalMs === undefined && idleMs === undefined) return {}
  return {
    timeouts: {
      ...DEFAULT_CLAUDE_CLI_TIMEOUTS,
      ...(totalMs === undefined ? {} : { totalMs }),
      ...(idleMs === undefined ? {} : { idleMs }),
    },
  }
}

/**
 * A streamer bound to one workspace directory. The model reads files there, so it always runs as a
 * `claude` CLI process, against the pass-through (`anthropic` wire) or on its own login (`cli`).
 * `write` opens WORKSPACE_WRITE_TOOLS (station 6 writes its pages); off, the model cannot change a file.
 * A full call context instead of the purpose carries the ticket or job run into the call (R-26).
 */
export function selectWorkspaceStreamer(
  gateway: ModelGateway,
  purpose: PurposeId | CallContext,
  dir: string,
  opts: { totalMs?: number; idleMs?: number; write?: boolean } = {},
  binFinder: () => string | null = findClaudeBin,
): TextStreamFn {
  const ctx = typeof purpose === 'string' ? { purpose } : purpose
  return cliTextStreamer(gateway, ctx, binFinder, (cli, bin) => ({
    bin,
    model: cli.model,
    env: cli.env,
    cwd: dir,
    allowedTools: opts.write
      ? [...WORKSPACE_TOOLS, ...WORKSPACE_WRITE_TOOLS]
      : [...WORKSPACE_TOOLS],
    addDirs: [dir],
    ...budget(opts.totalMs, opts.idleMs),
  }))
}

/**
 * The KB code-search channel: the agentic loop over the `claude` CLI with Read, Grep and Glob on the
 * configured roots. Like the workspace streamer it needs the CLI, so a route on the `openai` wire is
 * refused `wire-mismatch` (the same refusal `check()` gives, which is what lets the answer generator
 * fall back to the plain agentic channel).
 */
export function selectCodeAgenticStreamer(
  gateway: ModelGateway,
  purpose: PurposeId,
  roots: string[],
  binFinder: () => string | null = findClaudeBin,
): AgenticStreamFn {
  const ctx: CallContext = { purpose }
  return async (params, onText) => {
    const wire = await gateway.wireOf(ctx)
    if (wire === 'openai') throw wireMismatch(ctx, wire)
    const bin = claudeBinOrThrow(binFinder)
    const cli = await openCli(gateway, ctx, wire)
    try {
      return await createCliAgenticStreamer({
        bin,
        model: cli.model,
        env: cli.env,
        // cwd lands on the first root, so that a Grep the model issues without a path argument also has a
        // meaningful starting point; the remaining roots come in via --add-dir (they are all in addDirs,
        // including the first one — the CLI does not permit it automatically just because it is the cwd).
        cwd: roots[0],
        allowedTools: [...CODE_SEARCH_TOOLS],
        disallowedTools: [...CODE_SEARCH_DENIED_TOOLS],
        addDirs: roots,
      })(params, onText)
    } finally {
      await cli.done()
    }
  }
}

// Windows' `where` prints one match per line (most-preferred first) and matches every PATHEXT
// extension, so it happily reports a `claude.cmd` npm shim. `spawn` without a shell cannot start one
// — CreateProcess only loads PE images — and routing it through `cmd.exe /c` would push the system
// prompt (free text, partly assembled from KB content) through the cmd parser and hand back exactly
// the command injection the fixed argument vector exists to prevent. So a shim counts as NOT FOUND:
// answering from the template is a worse answer, an injectable spawn is a worse outcome. Such an
// install is still usable — point CLAUDE_BIN at the real `.exe`.
const WINDOWS_SPAWNABLE_EXTENSIONS = ['.exe', '.com']

// Pure picker over `where` output (also used for a single explicit path). Returns the first entry
// `spawn` can start directly, or null when every match is a shim.
export function pickWindowsExecutable(stdout: string): string | null {
  for (const line of stdout.split('\n')) {
    const candidate = line.trim()
    const spawnable = WINDOWS_SPAWNABLE_EXTENSIONS.some((ext) =>
      candidate.toLowerCase().endsWith(ext),
    )
    if (candidate && spawnable) {
      return candidate
    }
  }
  return null
}

export interface BinLookup {
  // Both injectable for tests — `process.platform` cannot be assigned, and the whole point of this
  // function is the branch on it, so the win32 path would otherwise be untestable on CI and the
  // POSIX path untestable on a developer's Windows box.
  platform?: NodeJS.Platform
  exec?: (command: string, args: string[]) => string
  exists?: (path: string) => boolean
}

// Resolve the local claude binary if present. Honors CLAUDE_BIN (default 'claude'). Returns what to
// hand `spawn`, or null when there is nothing usable.
//
// `which` is POSIX-only: on Windows it is simply absent, so the lookup threw ENOENT, the catch
// swallowed it, and every Windows box reported "no CLI here" — silently downgrading to the API key
// or the template even with a logged-in claude.exe on PATH. `where` answers the same question there.
//
// The return value differs per platform on purpose: the bare name on POSIX (unchanged — `spawn`
// resolves it against PATH itself), the absolute path on Windows, where the extension is what
// decides whether the match is spawnable at all and re-resolving it later would lose that check.
//
// Either lookup is sandboxed to a fixed argument vector (no shell), so the configurable name still
// can't inject a command.
export function findClaudeBin(lookup: BinLookup = {}): string | null {
  const platform = lookup.platform ?? process.platform
  const exists = lookup.exists ?? existsSync
  const isWindows = platform === 'win32'
  const bin = process.env.CLAUDE_BIN || 'claude'

  // A CLAUDE_BIN that already names a path is not a PATH lookup. `where` rejects one outright
  // (verified: exit 2, "Invalid pattern"), so asking it would report "no CLI" for a binary sitting
  // right where the operator pointed at it. The filesystem answers the same question with no
  // subprocess — and the extension rule still applies, so an explicit `.cmd` fails here rather than
  // at the first spawn, where it would read as "the CLI crashed".
  if (bin.includes('/') || bin.includes('\\')) {
    if (!exists(bin)) {
      return null
    }
    return !isWindows || pickWindowsExecutable(bin) ? bin : null
  }

  const run = lookup.exec ?? runPathLookup
  try {
    const stdout = run(isWindows ? 'where' : 'which', [bin])
    return isWindows ? pickWindowsExecutable(stdout) : bin
  } catch {
    return null
  }
}

// `which`/`where` answer in milliseconds. The timeout is there because this runs synchronously
// inside Nest module factories: a wedged lookup would not degrade the KB answer path, it would hang
// bootstrap. `windowsHide` keeps a console window from flashing up on Windows. The allowlisted base
// env still carries PATH, which is all the lookup reads.
function runPathLookup(command: string, args: string[]): string {
  return execFileSync(command, args, {
    env: harnessChildEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
    windowsHide: true,
  })
}

// The **read-only** tool surface opened up for workspace calls. No Write / Edit / Bash — this path
// only lets the model read, it must not let it change anything.
export const WORKSPACE_TOOLS = ['Read', 'Grep', 'Glob'] as const

// What a caller that AUTHORS in the workspace gets on top: station 6 writes its pages into the wiki
// clone and the harness reads the diff. MEASURED 2026-10-14 against CLI 2.1.x: with only
// WORKSPACE_TOOLS the CLI denies `Write` (`permission_denials`), and the page is never written.
// Still no Bash: the workspace is a fetch-only clone and the agent needs to change files, nothing else.
export const WORKSPACE_WRITE_TOOLS = ['Write', 'Edit'] as const

// The **read-only** tool surface opened up for code search. The same set of three as WORKSPACE_TOOLS,
// but **two separate constants**: that one serves workspace Q&A, this one serves the KB assistant's
// code search, and the scope of the two will evolve separately in the future (this one may for
// instance need something like `code.signals` added). Sharing a single constant would let one of the
// two adjustments quietly change the other path as well.
export const CODE_SEARCH_TOOLS = ['Read', 'Grep', 'Glob'] as const

// An explicit deny list. Measured (2026-08-11, CLI 2.1.227): `--allowedTools` does not unload tools —
// Bash/Write/Edit are still there in the `init` event, and the model can see them. So on this path
// the second gate of spec §7 is "denied" rather than "does not exist"; write it out explicitly: a
// tool that can write files, run a shell, or send content out must not rely on the default alone,
// even if it is denied by default today.
//
// **This list is not exhaustive, and is not meant to be.** The real boundary is the allowlist
// `CODE_SEARCH_TOOLS` — the `init` event also contains `Skill` / `TaskCreate` / `Cron*` /
// `ScheduleWakeup` / `SendMessage` / `PushNotification` / `EnterWorktree` / `DesignSync` and so on;
// all of them are denied by default through the allowlist, and that set changes with the CLI version,
// which we can neither keep up with nor should try to. What is listed here is **defense in depth
// stacked on top of the allowlist**: the two classes with the heaviest consequences are picked out —
// can modify the disk / can run a shell (Write/Edit/NotebookEdit/Bash/Task), and can send what has
// been read outside the process (WebFetch/WebSearch/SendMessage/Cron*/PushNotification) — so that
// even if the allowlist is one day widened, there is still one explicitly written denial for them.
export const CODE_SEARCH_DENIED_TOOLS = [
  'Write',
  'Edit',
  'NotebookEdit',
  'Bash',
  'Task',
  'WebFetch',
  'WebSearch',
  'SendMessage',
  'PushNotification',
  'CronCreate',
  'CronDelete',
  'CronList',
] as const
