import { posix } from 'node:path'

/**
 * What kind of file a changed path is: a test, build or test configuration, a manifest or lockfile,
 * a CI file. Read by the two places that sort a change by these kinds, gate `red-without-fix`
 * (`red-without-fix.ts`: what the tree without the fix keeps) and the merge-readiness material
 * (`station3/merge-readiness/material.ts`: what the reviewer reads as the fix, its tests and its
 * side changes). One set of patterns, so the gate and the review never disagree about what a test
 * is. Each reader adds its own kinds on top (acceptance files, documentation).
 */

const TEST_PATH = new RegExp(
  [
    // A test directory anywhere in the path, including the folders test helpers live in: Angular's
    // `testing/` (component harnesses, test modules) and shared test utilities.
    String.raw`(^|/)(__tests__|__mocks__|__fixtures__|tests?|spec|e2e(?:-tests?)?|cypress|testing|test-utils|test-helpers)/`,
    // Java and Kotlin's test source set.
    String.raw`(^|/)src/test/`,
    // A test file by its own name.
    String.raw`\.(spec|test|cy|e2e)\.[^/]+$`,
    // A test double or fixture by its own name: `address.mock.ts`, `clock.fake.ts`, `api.stub.ts`.
    String.raw`\.(mocks?|fakes?|stubs?|fixtures?)\.[^/]+$`,
    String.raw`(^|/)test_[^/]*\.py$`,
    String.raw`_test\.(py|go)$`,
    String.raw`(^|/)conftest\.py$`,
  ].join('|'),
)

/** A test, a test helper, or a file in a test location. */
export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path)
}

const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'gradle.lockfile',
  'poetry.lock',
  'Pipfile.lock',
  'go.sum',
  'Cargo.lock',
  'Gemfile.lock',
  'composer.lock',
])

/** A dependency lockfile, in any directory. */
export function isLockfile(path: string): boolean {
  return LOCKFILES.has(posix.basename(path))
}

const MANIFESTS = new Set([
  'package.json',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'requirements.txt',
  'requirements-dev.txt',
  'pyproject.toml',
  'Pipfile',
  'setup.py',
  'go.mod',
  'Cargo.toml',
  'Gemfile',
  'composer.json',
  '.nvmrc',
  '.npmrc',
  '.node-version',
])

/** A dependency manifest, a lockfile or a toolchain pin, in any directory. */
export function isManifestPath(path: string): boolean {
  return isLockfile(path) || MANIFESTS.has(posix.basename(path))
}

const CI_PATH = /(^|\/)\.gitlab-ci\.ya?ml$|^\.(gitlab|github|circleci)\//

/** A CI configuration file. */
export function isCiPath(path: string): boolean {
  return CI_PATH.test(path)
}

// How the repository builds and runs its tests, matched on the whole file name: a configuration
// file has one of these names and one of these extensions, so `setup.component.ts` or
// `angular.helpers.ts` is not one.
const CONFIG_FILE = new RegExp(
  '^(?:' +
    [
      String.raw`karma\.conf\.(?:js|cjs|mjs|ts)`,
      String.raw`(?:jest|vitest|vite|cypress|playwright|babel)\.config\.(?:js|cjs|mjs|ts|cts|mts|json)`,
      String.raw`\.?cucumber\.(?:js|cjs|mjs|json|ya?ml)`,
      String.raw`\.babelrc(?:\.(?:js|cjs|json))?`,
      String.raw`\.mocharc(?:\.(?:js|cjs|json|jsonc|ya?ml))?`,
      String.raw`angular\.json`,
      String.raw`tsconfig(?:\.[A-Za-z0-9_-]+)*\.json`,
      String.raw`pytest\.ini`,
      String.raw`tox\.ini`,
      String.raw`setup\.cfg`,
    ].join('|') +
    ')$',
)

/** A build or test configuration file, in any directory. */
export function isTestConfigPath(path: string): boolean {
  return CONFIG_FILE.test(posix.basename(path))
}
