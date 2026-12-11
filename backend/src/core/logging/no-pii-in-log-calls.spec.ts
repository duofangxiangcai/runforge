import { Logger } from '@nestjs/common'
import { Logger as PinoNestLogger } from 'nestjs-pino'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { toPosixPath } from '../util/posix-path'

const SRC = join(__dirname, '..', '..')
// Existing CLI entry points, each run by ts-node outside the server process. Explicit on purpose:
// a pattern here would let a future server file hide behind a name.
const CLI_ENTRIES = [
  'workflow/descriptor/default-agent-cli.ts',
  'harness/uc-runner/cli.ts',
  'harness/uc-runner/questions-cli.ts',
  'harness/uc-runner/classify-cli.ts',
  'harness/uc-runner/accept-cli.ts',
  'harness/journal-check/cli.ts',
  'harness/runner/precheck-cli.ts',
  'harness/runner/inner-panel-cli.ts',
  'harness/runner/test-delta-cli.ts',
  'harness/station0/prepanel/cli.ts',
]
const EXCLUDED = [
  /\.spec\.ts$/,
  // Self-checks and lint scripts are ts-node tools, not files loaded by the server process.
  /\.selfcheck\.ts$/,
  /^lint\//,
  /^engine\/shell\/scratch-schema\.ts$/,
  /^runtime\/mgw\/e2e-stub-upstream\.ts$/,
  /^runtime\/mgw\/seed-dev-routes\.ts$/,
  /^ai-ops\/metrics\/render-monitoring\.ts$/,
  /^harness\/runner\//,
  /^core\/testing\//,
]
// Every field name the tree gives a Logger (`logger`, `log`, `LOG`), optionally behind `?.` or a path.
const LOGGER_CALL =
  /\b(?:\w+\??\.)*(?:logger|Logger|log|LOG)\??\.(?:log|warn|error|debug|verbose|fatal)\(/g
// The person belongs in `userRef`, never under a raw `username` / `email` key.
const RAW_PERSON_KEY = /^\s*\{[^}]*\b(?:username|email)\b\s*[:,}]/
// A person identifier interpolated into a template or joined onto a string.
const PII_INTERPOLATION = /\$\{[^}]*(?:username|email|identity\.)/i
const PII_CONCATENATION = /(?:username|email)\w*\s*\+|\+\s*[\w.]*(?:username|email)/i

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(path)
    return path.endsWith('.ts') &&
      !CLI_ENTRIES.includes(toPosixPath(relative(SRC, path))) &&
      !EXCLUDED.some((p) => p.test(toPosixPath(relative(SRC, path))))
      ? [path]
      : []
  })
}

/** Index just past the `)` closing the call whose arguments start at `from`. */
function callEnd(text: string, from: number): number {
  let depth = 1
  let i = from
  while (i < text.length) {
    const c = text[i]
    if (c === "'" || c === '"') {
      i++
      while (i < text.length && text[i] !== c) i += text[i] === '\\' ? 2 : 1
    } else if (c === '`') {
      i = templateEnd(text, i + 1)
    } else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i + 1
    i++
  }
  return text.length
}

/** Index of the closing backtick of the template whose body starts at `from`. */
function templateEnd(text: string, from: number): number {
  let i = from
  while (i < text.length && text[i] !== '`') {
    if (text[i] === '\\') i += 2
    else if (text[i] === '$' && text[i + 1] === '{') {
      i += 2
      for (let depth = 1; i < text.length && depth > 0; i++) {
        if (text[i] === '{') depth++
        else if (text[i] === '}') depth--
        else if (text[i] === '`') i = templateEnd(text, i + 1)
      }
    } else i++
  }
  return i
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length
}

function offenders(): string[] {
  const found: string[] = []
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8')
    const rel = toPosixPath(relative(join(SRC, '..'), file))
    const where = (i: number) => `${rel}:${lineOf(text, i)}`
    for (const m of text.matchAll(LOGGER_CALL)) {
      const args = text.slice(m.index + m[0].length, callEnd(text, m.index + m[0].length))
      if (PII_INTERPOLATION.test(args) || PII_CONCATENATION.test(args) || RAW_PERSON_KEY.test(args))
        found.push(where(m.index))
    }
    text.split('\n').forEach((line, n) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
      if (/\bconsole\.\w+\(/.test(line)) found.push(`${rel}:${n + 1}`)
    })
  }
  return found
}

describe('log calls', () => {
  it('carry no username or email in the message and use no console in the server process', () => {
    expect(offenders()).toEqual([])
  })

  it('reach pino as a structured object through Nest Logger and nestjs-pino', () => {
    const calls: unknown[][] = []
    const fake = { warn: (...a: unknown[]) => calls.push(a) }
    const pino = new PinoNestLogger(fake as never, {} as never)
    Logger.overrideLogger(pino)
    try {
      new Logger('Ctx').warn({ userRef: 'abc' }, 'approval refused')
    } finally {
      Logger.overrideLogger(['log', 'warn', 'error'])
    }
    expect(calls).toEqual([[{ context: 'Ctx', userRef: 'abc' }, 'approval refused']])
  })
})
