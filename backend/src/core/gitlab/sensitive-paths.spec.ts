import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  GUARDRAILS_CONFIG_PATH,
  SENSITIVE_CONFIG_PATHS,
  isSensitiveConfigPath,
} from './sensitive-paths'

describe('isSensitiveConfigPath', () => {
  it('flags the guardrail config', () => {
    expect(isSensitiveConfigPath('config/harness/guardrails.json')).toBe(true)
  })

  it('does not flag the profile config', () => {
    expect(isSensitiveConfigPath('config/harness/profiles.json')).toBe(false)
  })

  it('is not fooled by a suffix match', () => {
    expect(isSensitiveConfigPath('docs/config/harness/guardrails.json')).toBe(false)
  })

  it('tolerates a leading ./', () => {
    expect(isSensitiveConfigPath('./config/harness/guardrails.json')).toBe(true)
  })

  // An attack list, not a happy path. Every entry is the SAME repo file under a different spelling,
  // and every `false` here is the guardrail config being judged `ai-auto`.
  it.each([
    // Trailing separator.
    'config/harness/guardrails.json/',
    // Redundant separators.
    'config//harness/guardrails.json',
    'config///harness//guardrails.json',
    // Embedded current-directory segments, and a leading one that is not the first two characters.
    'config/./harness/guardrails.json',
    './config/./harness/guardrails.json',
    './/config/harness/guardrails.json',
    // Absolute spelling of the same repo-relative path.
    '/config/harness/guardrails.json',
    // Windows separators, as a checkout on Windows or a tool that joined with `path.win32` yields.
    'config\\harness\\guardrails.json',
    'config\\harness/guardrails.json',
    // Case, which is what a macOS or Windows checkout hands back.
    'Config/Harness/Guardrails.json',
    'CONFIG/HARNESS/GUARDRAILS.JSON',
    'config/harness/Guardrails.JSON',
    // Surrounding whitespace, as a hand-edited list or a trimmed CI variable yields.
    '  config/harness/guardrails.json',
    'config/harness/guardrails.json\n',
    // A parent segment that resolves back onto the sensitive file.
    'config/harness/../harness/guardrails.json',
    'docs/../config/harness/guardrails.json',
  ])('flags %j as the guardrail config it is', (path) => {
    expect(isSensitiveConfigPath(path)).toBe(true)
  })

  // Fix round 1, finding 7. Two more Win32 spellings of the same file. Windows strips trailing dots
  // and spaces from every path component when it opens one, so `guardrails.json.` IS the file on
  // disk — the same class already fixed one layer down in `relay/attachment-rules.ts`. And the
  // rationale for the backslash rows above is "a tool that joined with `path.win32`"; such a tool
  // with an absolute root hands back a drive letter.
  it.each([
    // Trailing dots and spaces, per component.
    'config/harness/guardrails.json.',
    'config/harness/guardrails.json..',
    'config./harness/guardrails.json',
    'config /harness/guardrails.json',
    'config/harness /guardrails.json.',
    // A drive prefix, with either separator and either case.
    'C:/config/harness/guardrails.json',
    'C:\\config\\harness\\guardrails.json',
    'c:/Config/Harness/Guardrails.json',
    'D:\\config/harness/guardrails.json.',
    // `..` at the root of a drive IS the root on Win32, so this resolves onto the file rather than
    // escaping anywhere. The relative `../config/...` in the negative list below is the different
    // case: nothing anchors it, so it names a path outside this repository.
    'C:/../config/harness/guardrails.json',
  ])('flags the Win32 spelling %j', (path) => {
    expect(isSensitiveConfigPath(path)).toBe(true)
  })

  // The other direction: normalisation must not start flagging things that are not the file.
  it.each([
    'config/harness/profiles.json',
    'docs/config/harness/guardrails.json',
    'config/harness/guardrails.json.bak',
    'config/harness/guardrails.jsonx',
    // Escapes the repo root, so it is not this repository's guardrail config. The `..` component is
    // all dots, so the per-component trailing-dot strip must leave it alone rather than erase it.
    '../config/harness/guardrails.json',
    '../../config/harness/guardrails.json',
    '',
  ])('does not flag %j', (path) => {
    expect(isSensitiveConfigPath(path)).toBe(false)
  })

  // `path` is only string-typed by TypeScript. An untyped GitLab payload or a JSON body reaches this
  // function too, and `.replace` on a non-string throws — an exception on the decision path, not a
  // decision. The answer is the same one `harness/attempt/sensitive-surface.ts` gives for a diff it
  // could not read: undecidable is handled as sensitive, never as clean.
  it.each([undefined, null, 42, {}, [], { toString: () => 'config/harness/guardrails.json' }])(
    'treats the undecidable input %j as sensitive instead of throwing',
    (path) => {
      expect(isSensitiveConfigPath(path as unknown as string)).toBe(true)
    },
  )
})

// sensitive-paths.ts claims it is "the same source" as the CI rule: if the two lists diverge, the config page
// would allow something the pipeline then refuses. Nothing links them at build time — the CI job
// hard-codes the path in shell — so that claim is only worth anything if something checks it. This is
// that check: every path this module calls sensitive must actually appear in the job that enforces it.
// Reading the real .gitlab-ci.yml (not a fixture) is the point — a fixture could drift with the file.
describe('SENSITIVE_CONFIG_PATHS vs .gitlab-ci.yml', () => {
  // backend/src/core/gitlab -> repo root
  const ciConfig = readFileSync(resolve(__dirname, '../../../../.gitlab-ci.yml'), 'utf8')

  it('reads a .gitlab-ci.yml that still defines the guardrail review-level job', () => {
    // Guards the assertion below from silently passing against an unrelated or renamed file.
    expect(ciConfig).toContain('harness-guardrails-review-level:')
  })

  // The enforcing line is the `grep -x '<path>'` match, not an echo or a comment that merely names
  // the path (a bare substring check passes on those too).
  it.each(SENSITIVE_CONFIG_PATHS)('enforces %s in the CI grep -x match', (path) => {
    expect(ciConfig).toContain(`grep -x '${path}'`)
  })

  it('lists exactly the one guardrails path the backend spells once', () => {
    expect(SENSITIVE_CONFIG_PATHS).toEqual([GUARDRAILS_CONFIG_PATH])
  })
})

// The table was exported as a plain mutable array, so any importer could `push` or `splice` it and
// change a security decision at runtime. Freezing it is what makes the CI cross-check above a
// property of the running process and not only of the source file.
describe('SENSITIVE_CONFIG_PATHS is not editable at runtime', () => {
  it('refuses a push', () => {
    expect(() =>
      (SENSITIVE_CONFIG_PATHS as unknown as string[]).push('config/harness/anything.json'),
    ).toThrow(TypeError)
    expect(SENSITIVE_CONFIG_PATHS).toEqual(['config/harness/guardrails.json'])
  })

  it('refuses being emptied', () => {
    expect(() => ((SENSITIVE_CONFIG_PATHS as unknown as string[]).length = 0)).toThrow(TypeError)
    expect(isSensitiveConfigPath('config/harness/guardrails.json')).toBe(true)
  })

  it('refuses an in-place overwrite of an entry', () => {
    expect(() => ((SENSITIVE_CONFIG_PATHS as unknown as string[])[0] = 'nothing.json')).toThrow(
      TypeError,
    )
  })
})
