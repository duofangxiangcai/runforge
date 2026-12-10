import { Logger } from '@nestjs/common'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { modelDeclaration } from '../../runtime/agt/cli/opencode.adapter'
import { translatePermission } from '../../runtime/agt/cli/opencode-permission'
import {
  openCodeComplete,
  openCodeText,
  warmOpenCode,
  type RunOpenCode,
} from '../../runtime/agt/cli/opencode-run'
import type { TextStreamFn } from '../kb/answer/anthropic-answer-generator'
import { stripTrailingSlashes } from '../util/trailing-slash'

/** What an opencode text call may touch: nothing, or read-only access to a workspace. */
export type OpenCodeAccess = { kind: 'none' } | { kind: 'read'; roots: readonly string[] }

/**
 * opencode treats a cwd inside a git work tree as the whole tree (measured 2026-10-09: it read a file
 * above a subdirectory cwd), so a root must be a non-git directory or a work tree's top level.
 */
export function assertWorkspaceRoot(root: string): void {
  if (existsSync(join(root, '.git'))) return
  for (let dir = dirname(root); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      throw new Error(
        `workspace root ${root} is inside the git work tree ${dir}; workspace roots must be repository roots`,
      )
    }
  }
}

// `.env` files are refused for read and glob inside an allowed root (measured: the object form
// refuses them). grep asks permission with the regex rather than a path and runs `rg --hidden`, so it
// can still match lines of a `.env`; the claude path has the same exposure, and grep stays allowed.
const READABLE = { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' }

/**
 * The inline config for one text call: the model declaration, the system prompt in an inline agent
 * `wb` (run with `--agent wb`), and a permission profile. Text denies every tool. Read allows only
 * read/grep/glob; the first root is the call's cwd and the others are admitted through
 * `external_directory`. `requestTimeoutMs` is the call's own wall clock, declared as the provider
 * request timeout so opencode's 300 s default does not end a request first (as the reviewer does).
 */
export function openCodeTextConfig(
  model: string,
  system: string,
  access: OpenCodeAccess,
  requestTimeoutMs?: number,
): string {
  const declared = modelDeclaration(model, requestTimeoutMs)
  const base = declared === '' ? {} : (JSON.parse(declared) as Record<string, unknown>)
  if (access.kind === 'read') access.roots.forEach(assertWorkspaceRoot)
  const denied = { '*': 'deny', ...translatePermission([]).permission }
  const permission =
    access.kind === 'none'
      ? denied
      : {
          ...denied,
          read: READABLE,
          grep: READABLE,
          glob: READABLE,
          external_directory: {
            '*': 'deny',
            ...Object.fromEntries(
              access.roots.slice(1).flatMap((r) => {
                const root = stripTrailingSlashes(r)
                return [
                  [root, 'allow'],
                  [`${root}/*`, 'allow'],
                ]
              }),
            ),
          },
        }
  return JSON.stringify({
    ...base,
    agent: { wb: { mode: 'primary', prompt: system } },
    permission,
  })
}

/**
 * Warms the opencode CLI (binary and model catalogue downloads) once at boot, so the first call
 * does not time out cold. Only under KB_ANSWER_PROVIDER=opencode with a usable model and key.
 */
export function warmOpenCodeText(
  model: string | null,
  warm: () => Promise<boolean> = warmOpenCode,
  log: (message: string) => void = (m) => new Logger('OpenCodeText').log(m),
): void {
  if (model === null) return
  void warm()
  log('text generation on opencode: warming the CLI')
}

/** A `TextStreamFn` on opencode; the whole answer arrives in one `text` part and is yielded once. */
export function createOpenCodeTextStreamer(config: {
  model: string
  access?: OpenCodeAccess
  totalMs?: number
  run?: RunOpenCode
}): TextStreamFn {
  const access = config.access ?? { kind: 'none' }
  const timeoutMs = config.totalMs ?? 90_000
  return async function* ({ system, userText }) {
    const stdout = await openCodeComplete(config.model, userText, config.run, undefined, {
      config: openCodeTextConfig(config.model, system, access, timeoutMs),
      cwd: access.kind === 'read' ? access.roots[0] : undefined,
      timeoutMs,
      extraArgs: ['--agent', 'wb'],
    })
    const text = openCodeText(stdout)
    if (text !== '') yield text
  }
}
