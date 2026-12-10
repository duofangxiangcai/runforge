import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Same probe as backend/src/lint/eslint-config.spec.ts, through the frontend flat config. It lives
// under tools/ because it needs Node, which the app's tsconfig (src/) does not type.
const PROBE = [
  'export const anyValue: any = 1',
  'export function ok(_a: number, b: number) { const _c = 1; const [_d, e] = [b, b]; try { return e } catch (_err) { return 0 } }',
  'export function bad(a: number) { const c = 1; try { return 1 } catch (err) { return 0 } }',
].join('\n')

const FRONTEND_ROOT = resolve(__dirname, '..', '..')

// The installed eslint's own bin script, run by this Node. Spawning `npx` instead fails on Windows:
// it is `npx.cmd` there, which spawnSync cannot start without a shell (ENOENT, so stdout is empty).
function eslintBin(): string {
  const require = createRequire(resolve(FRONTEND_ROOT, 'package.json'))
  const { bin } = require('eslint/package.json') as { bin: { eslint: string } }
  return resolve(dirname(require.resolve('eslint/package.json')), bin.eslint)
}

describe('frontend eslint config', () => {
  it('warns on any, errors on unused names, and lets the _ idiom through', () => {
    const run = spawnSync(
      process.execPath,
      [eslintBin(), '--stdin', '--stdin-filename', 'src/__probe__.ts', '-f', 'json'],
      { cwd: FRONTEND_ROOT, input: PROBE, encoding: 'utf8' },
    )
    if (run.error) throw run.error
    const [file] = JSON.parse(run.stdout) as {
      messages: { line: number; ruleId: string; severity: number }[]
    }[]
    expect(file.messages.map((m) => `${m.line}:${m.ruleId}:${m.severity}`)).toEqual([
      '1:@typescript-eslint/no-explicit-any:1',
      '3:@typescript-eslint/no-unused-vars:2',
      '3:@typescript-eslint/no-unused-vars:2',
      '3:@typescript-eslint/no-unused-vars:2',
    ])
  }, 60_000)
})
