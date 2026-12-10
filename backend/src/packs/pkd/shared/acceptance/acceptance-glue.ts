// The runtime-profile fields the glue decision reads (old harness RuntimeProfile).
interface RuntimeProfile {
  id: string
  image: string
  install: string
  test: string
}

/**
 * The acceptance framework a target repository's step definitions are written for: the "glue"
 * between the accepted `.feature` files and the repository's code, or, for `karma-spec` and
 * `junit`, the repository's own tests that carry the accepted scenarios as test titles.
 *
 * It follows the repository, never one framework for every repository. With cucumber-js as the only
 * glue, a Python repository (workbench-demo/tv, live walk 2026-10-09) got a module Agent that re-implemented
 * the Python function in a JavaScript step file and asserted against that copy: the
 * contract-coverage gate was green and proved nothing about the code that ships. And on the
 * 2026-10-14 live run of ticket 119 (JobRun 14) an Angular repository got cucumber-js step files
 * that imported nothing from `src/`, while its own Karma integration specs mount the real component.
 */
export type AcceptanceGlue =
  | {
      framework: 'cucumber-js'
      // The profile's install command, when the profile declares the binding: the variables it
      // sets (`CYPRESS_INSTALL_BINARY=0`, ...) are what the accepted-features CI job has to set too.
      install?: string
    }
  | {
      framework: 'pytest-bdd'
      // The repository's own toolchain image and commands, as its runtime profile declares them:
      // the accepted-features CI job runs the repository's test command, which collects the
      // pytest-bdd scenarios, rather than a runner command this harness invents.
      job: { image: string; install: string; test: string }
    }
  | {
      // Karma specs in the repository's own test tree: every accepted scenario is one `it(...)`
      // whose title is the scenario name, in a file matching `specFiles`, and the spec mounts the
      // real component. No `.feature` file is written for it.
      framework: 'karma-spec'
      // Repository-relative glob of the files that carry the scenarios (`**` any depth, `*` within
      // one path segment), for sampleapp its own `src/**/*.integration.spec.ts` pattern.
      specFiles: string
      // The command line that runs those files once and exits.
      command: string
      install?: string
    }
  | {
      // JUnit 5 tests in a Maven repository's test tree: every accepted scenario is the
      // `@DisplayName` of one `@Test` method in a file matching `specFiles`, and the test exercises
      // the repository's real classes. No `.feature` file is written for it.
      framework: 'junit'
      // Repository-relative glob of the test classes that carry the scenarios, for a Maven
      // repository `**/src/test/java/**/*AcceptanceTest.java` (any module).
      specFiles: string
      // The command line that runs those classes once and exits.
      command: string
      install?: string
    }

export type GlueFramework = AcceptanceGlue['framework']

/** The bindings whose test titles carry the accepted scenarios (`bindsScenariosByTitle`). */
export type TitleBinding = Extract<AcceptanceGlue, { framework: 'karma-spec' | 'junit' }>

const TITLE_BINDINGS: ReadonlySet<GlueFramework> = new Set(['karma-spec', 'junit'])

/**
 * Whether a binding carries each accepted scenario as the title of one test of the repository's
 * own (an `it` title under `karma-spec`, a `@DisplayName` under `junit`) and so executes no
 * `.feature` file: no feature file is written, a scenario is resolved by its title rather than by
 * its steps, and no step has a definition of its own that modules could share. The one question
 * every station asks of such a binding, asked here so that a binding added later is not missed by
 * one of them. `null` or absent (a binding that is not known) is false: the Gherkin rules run.
 */
export function bindsScenariosByTitle(framework: GlueFramework | null | undefined): boolean {
  return framework != null && TITLE_BINDINGS.has(framework)
}

/** A glue, or the reason none could be told. An unknown language is never a default. */
export type GlueResolution = { ok: true; glue: AcceptanceGlue } | { ok: false; reason: string }

/**
 * The `acceptance` field of a runtime profile: how the repository runs its accepted scenarios.
 * Declared by the platform per profile, so a repository and the harness never have to guess it.
 */
export type AcceptanceDeclaration =
  | { framework: 'cucumber-js' }
  | { framework: 'pytest-bdd' }
  | { framework: 'karma-spec'; specFiles: string; command: string }
  | { framework: 'junit'; specFiles: string; command: string }

/**
 * Every binding a runtime profile can declare. Exported for the readers of a binding written down
 * elsewhere (the planning precheck reads one from the mounted accepted set), so a binding added here
 * is never read back there as unknown.
 */
export const DECLARABLE: readonly GlueFramework[] = [
  'cucumber-js',
  'pytest-bdd',
  'karma-spec',
  'junit',
]

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

// A glob the harness reads the repository tree with: relative, inside the tree, one token.
function globProblem(glob: unknown): string | null {
  if (!nonEmpty(glob)) return 'specFiles must be a non-empty glob'
  if (/\s/.test(glob)) return 'specFiles must not contain whitespace'
  if (glob.startsWith('/') || /^[A-Za-z]:/.test(glob))
    return 'specFiles must be repository-relative'
  if (glob.split('/').includes('..')) return 'specFiles must not climb out of the repository'
  return null
}

/**
 * Reads a profile's `acceptance` field. The profile parser calls this once per profile and reports
 * the reason as a profile error, so a binding that cannot be read is never silently dropped (which
 * would quietly put the repository back on the image's guess).
 */
export function parseAcceptanceDeclaration(
  value: unknown,
): { ok: true; declared: AcceptanceDeclaration } | { ok: false; reason: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'acceptance must be an object with a framework' }
  }
  const v = value as Record<string, unknown>
  const framework = v.framework
  if (!DECLARABLE.includes(framework as GlueFramework)) {
    return {
      ok: false,
      reason: `acceptance.framework must be one of ${DECLARABLE.join(', ')}`,
    }
  }
  if (!bindsScenariosByTitle(framework as GlueFramework)) {
    return { ok: true, declared: { framework: framework as 'cucumber-js' | 'pytest-bdd' } }
  }
  const glob = globProblem(v.specFiles)
  if (glob !== null) return { ok: false, reason: `acceptance.${glob}` }
  if (!nonEmpty(v.command)) {
    return { ok: false, reason: 'acceptance.command must be the command line that runs specFiles' }
  }
  return {
    ok: true,
    declared: {
      framework: framework as TitleBinding['framework'],
      specFiles: v.specFiles as string,
      command: v.command,
    },
  }
}

// The image's own name: the last path segment, without its tag or digest
// (`registry:5000/lib/python:3.12@sha256:...` -> `python`).
function imageName(image: string): string {
  const lastSegment = image.slice(image.lastIndexOf('/') + 1)
  return lastSegment.split('@')[0].split(':')[0]
}

const NODE_IMAGE = /^node$/
const PYTHON_IMAGE = /^(python|pypy)$/

type RuntimeForGlue = Pick<RuntimeProfile, 'id' | 'image' | 'install' | 'test'> & {
  // The profile's declared binding (`parseAcceptanceDeclaration`), carried as it was read. Typed
  // `unknown` here and parsed again below, so a caller handing a raw profile cannot skip the check.
  acceptance?: unknown
}

function declaredGlue(runtime: RuntimeForGlue, declared: AcceptanceDeclaration): AcceptanceGlue {
  switch (declared.framework) {
    case 'cucumber-js':
      return { framework: 'cucumber-js', install: runtime.install }
    case 'pytest-bdd':
      return {
        framework: 'pytest-bdd',
        job: { image: runtime.image, install: runtime.install, test: runtime.test },
      }
    case 'karma-spec':
    case 'junit':
      return { ...declared, install: runtime.install }
  }
}

/**
 * The one place a repository's acceptance glue is decided, from its resolved runtime profile.
 *
 * A profile that declares `acceptance` gets exactly that binding (REQ-0037: declared per repo,
 * never inferred), and one it cannot read is answered with the reason rather than a guess.
 *
 * A profile without a declaration keeps the answer it had before declarations existed: the
 * profile's toolchain `image`, the platform-owned field that decides what the attempt Pod can run at
 * all (a repository's `.harness.yml` cannot set it): `node` is cucumber-js, `python`/`pypy` is
 * pytest-bdd. Anything else is answered with a reason naming the profile and its image, so the gate
 * can say why it checked nothing instead of passing.
 */
export function glueForRuntime(runtime: RuntimeForGlue): GlueResolution {
  if (runtime.acceptance !== undefined) {
    const parsed = parseAcceptanceDeclaration(runtime.acceptance)
    if (!parsed.ok) {
      return {
        ok: false,
        reason: `runtime profile "${runtime.id}" declares an acceptance binding this harness cannot read: ${parsed.reason}`,
      }
    }
    return { ok: true, glue: declaredGlue(runtime, parsed.declared) }
  }
  const name = imageName(runtime.image)
  if (NODE_IMAGE.test(name)) return { ok: true, glue: { framework: 'cucumber-js' } }
  if (PYTHON_IMAGE.test(name)) {
    return {
      ok: true,
      glue: {
        framework: 'pytest-bdd',
        job: { image: runtime.image, install: runtime.install, test: runtime.test },
      },
    }
  }
  return {
    ok: false,
    reason:
      `runtime profile "${runtime.id}" uses image "${runtime.image}", which names no language ` +
      'this harness has an acceptance framework for (cucumber-js for a node image, pytest-bdd for ' +
      'a python image), and declares no acceptance binding',
  }
}

/**
 * Where the target repository keeps the scenarios station 0 accepted, one `.feature` file each, for
 * a binding that executes `.feature` files. Under `features/` so a Cucumber runner's default glob
 * (`features/**\/*.feature`) finds them next to the step definitions the contract-coverage gate
 * looks for (`features/step_definitions`). One constant: the integration writes here, the module
 * brief names paths from here, and the target pipeline runs from here.
 */
export const ACCEPTED_FEATURES_DIR = 'features/accepted'

/** How one binding runs the accepted scenarios. */
export interface AcceptanceRun {
  /** The command line, run from the repository root, that runs them once and exits. */
  command: string
  /** Repository-relative glob of the files that carry them. */
  files: string
  /** Whether the integration writes one `.feature` file per scenario for this binding. */
  featureFiles: boolean
}
