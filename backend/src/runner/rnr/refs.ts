import { readFileSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import type { LaunchSpec } from '../../runtime/agt/agt.types'
import { PROMPT_FILE } from '../../runtime/agt/cli/launch-refs'

// Expands a LaunchSpec (AGT launch-refs.ts) into what the CLI process gets:
//   @file:<path>   -> the trimmed file content; only the model token may be read this way. The runner
//                     token (/harness/token) never reaches the CLI's environment (two tokens, D-13.1, P9).
//   @backend<path> -> `${baseUrl}<path>`
// The prompt file of `launch.files` goes to the CLI's stdin; other files are written by the runner.

export const RUNNER_TOKEN_PATH = '/harness/token'
export const MODEL_TOKEN_PATH = '/harness/model-token'
const FILE_REFS_ALLOWED = new Set([MODEL_TOKEN_PATH])
// Variables the launch may not set: they steer the runner, not the CLI (core/runner:harness-var-override).
const HARNESS_VAR = /^(HARNESS_|RNR_)|^(PATH|HOME|NODE_OPTIONS|GIT_DIR|GIT_WORK_TREE)$/

export interface ExpandedLaunch {
  argv: string[]
  env: Record<string, string>
  stdin: string
  files: { path: string; content: string }[] // absolute, already mapped onto harnessDir
}

export class LaunchRefError extends Error {
  constructor(
    readonly reason: 'core/runner:harness-var-override' | 'core/runner:spec-invalid',
    message: string,
  ) {
    super(message)
  }
}

/** `harnessDir` is where /harness lives in this process (the Pod: /harness; sandbox: a temp dir). */
export function expandLaunch(
  launch: LaunchSpec,
  opts: { baseUrl: string; harnessDir: string; read?: (path: string) => string },
): ExpandedLaunch {
  const read = opts.read ?? ((p: string) => readFileSync(p, 'utf8'))
  const local = (p: string) =>
    p.startsWith('/harness/') ? join(opts.harnessDir, p.slice('/harness/'.length)) : p
  const expand = (value: string): string => {
    if (value.startsWith('@file:')) {
      const path = normalize(value.slice('@file:'.length))
      if (!FILE_REFS_ALLOWED.has(path))
        throw new LaunchRefError(
          'core/runner:spec-invalid',
          `@file: reference to ${path} is not allowed`,
        )
      return read(local(path)).trim()
    }
    if (value.startsWith('@backend'))
      return `${opts.baseUrl.replace(/\/$/, '')}${value.slice('@backend'.length)}`
    return value
  }
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(launch.env)) {
    if (HARNESS_VAR.test(k))
      throw new LaunchRefError('core/runner:harness-var-override', `launch sets ${k}`)
    env[k] = expand(v)
  }
  const prompt = launch.files.find((f) => f.path === PROMPT_FILE)
  const files = launch.files
    .filter((f) => f !== prompt)
    .map((f) => {
      if (!isAbsolute(f.path))
        throw new LaunchRefError(
          'core/runner:spec-invalid',
          `launch file ${f.path} is not absolute`,
        )
      if (normalize(f.path) === RUNNER_TOKEN_PATH)
        throw new LaunchRefError(
          'core/runner:spec-invalid',
          'launch file overwrites the runner token',
        )
      return { path: local(f.path), content: f.content }
    })
  return { argv: launch.argv.map(expand), env, stdin: prompt?.content ?? '', files }
}
