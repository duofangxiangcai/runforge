import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

// Lints one probe source through the REAL backend flat config in a child process (the config is an
// ES module and jest runs CommonJS, so the ESLint API cannot load it in-process). The probe is
// numbered by line: line 1 uses `any`, line 2 uses the `_` idiom everywhere it is allowed, line 3 is
// the same code without the underscores.
const PROBE = [
  'export const anyValue: any = 1',
  'export function ok(_a: number, b: number) { const _c = 1; const [_d, e] = [b, b]; try { return e } catch (_err) { return 0 } }',
  'export function bad(a: number) { const c = 1; try { return 1 } catch (err) { return 0 } }',
].join('\n')

const BACKEND_ROOT = resolve(__dirname, '..', '..')

// The installed eslint's own bin script, run by this Node. Spawning `npx` instead fails on Windows:
// it is `npx.cmd` there, which spawnSync cannot start without a shell (ENOENT, so stdout is empty).
function eslintBin(): string {
  const req = createRequire(resolve(BACKEND_ROOT, 'package.json'))
  const { bin } = req('eslint/package.json') as { bin: { eslint: string } }
  return resolve(dirname(req.resolve('eslint/package.json')), bin.eslint)
}

function lint(source: string): string[] {
  const run = spawnSync(
    process.execPath,
    // The typed project service requires a filename that exists in tsconfig's project. A virtual
    // name is rejected before any rule runs, so use this real spec file as the lint target name.
    [eslintBin(), '--stdin', '--stdin-filename', 'src/lint/eslint-config.spec.ts', '-f', 'json'],
    { cwd: BACKEND_ROOT, input: source, encoding: 'utf8' },
  )
  if (run.error) throw run.error
  const [file] = JSON.parse(run.stdout) as {
    messages: { line: number; ruleId: string; severity: number }[]
  }[]
  return file.messages.map((m) => `${m.line}:${m.ruleId}:${m.severity}`)
}

describe('backend eslint config', () => {
  it('warns on any, errors on unused names, and lets the _ idiom through', () => {
    expect(lint(PROBE)).toEqual([
      '1:@typescript-eslint/no-explicit-any:1',
      '3:@typescript-eslint/no-unused-vars:2',
      '3:@typescript-eslint/no-unused-vars:2',
      '3:@typescript-eslint/no-unused-vars:2',
    ])
  }, 60_000)
})
