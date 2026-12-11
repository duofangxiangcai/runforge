// The runtime binding PKT writes, in the configuration-repository format EXT's ConfigRepoPort reads
// (edges/ext/ports/config-repo/config-repo.port.ts):
//   profiles/<id>.json        { "commands": { "<cmd>": ["argv", ...] }, "image": "<ref>" }
//   bindings/<repo>.json      { "profiles": { "<id>": { "active": true, "credentialAllow": [] } },
//                               "runtime": { "profileKey": "<id>", "active": true }, ...other sections }
// Constants and naming copied from the old workflow/toolchain/toolchain-run.starter.ts; the change
// itself replaces the old sweep-config applyOutcomeRaw (profiles.json + repoRuntime).
import { createHash } from 'node:crypto'
import { RUNTIME_COMMAND_NAMES, type ToolchainProfile } from './profile'

// The toolchain repository the author's change is merged into, its branch, and the registry its
// pipeline pushes `<registry>/<declaration name>:<tag>` to.
export const TOOLCHAIN_IMAGE_REF = process.env.TOOLCHAIN_IMAGE_REF || 'develop'
// The registry defaults to the first CAP pull allow-list entry (CAP_REGISTRIES; the literal is
// DEFAULT_CAP_CONFIG.registries[0], which PKT cannot import), so a bound image is always pullable.
// CAP refuses to start when an explicit TOOLCHAIN_IMAGE_REGISTRY is outside that list (readCapConfig).
export const TOOLCHAIN_IMAGE_REGISTRY =
  process.env.TOOLCHAIN_IMAGE_REGISTRY?.trim() ||
  (process.env.CAP_REGISTRIES ?? '')
    .split(',')
    .map((s) => s.trim())
    .find(Boolean) ||
  'harbor.local/platform'
// ponytail: the binding pins `<name>:<TOOLCHAIN_IMAGE_TAG>` (the toolchain branch's moving tag): the
// write-binding Effector has no port that sees the merge commit. Pin by merge sha once ENG hands the
// merge-toolchain-mr outcome to the config station's Effects.
export const TOOLCHAIN_IMAGE_TAG = process.env.TOOLCHAIN_IMAGE_TAG || TOOLCHAIN_IMAGE_REF

export const imageRefOf = (name: string): string =>
  `${TOOLCHAIN_IMAGE_REGISTRY}/${name}:${TOOLCHAIN_IMAGE_TAG}`

/** A repository path as one [a-z0-9-] segment (`Bitbucket/PPA/Web` → `bitbucket-ppa-web`). */
export function repoSlug(repo: string): string {
  return repo
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** A stable synthetic ticket ref for a repository's toolchain Run (old toolchainTicketRefOf). */
export function toolchainTicketRefOf(repo: string): string {
  const hash = createHash('sha1').update(repo.toLowerCase()).digest('hex').slice(0, 8)
  return `toolchain-${repoSlug(repo)}-${hash}`
}

/**
 * The repository's own profile id. Always per repository (`<image>-<repo slug>`): a profile other
 * repositories are bound to is never changed by a toolchain Run (old sweep-config rule).
 */
export function profileIdOf(repo: string, imageName: string): string {
  const slug = repoSlug(repo)
  return imageName.endsWith(`-${slug}`) ? imageName : `${imageName}-${slug}`
}

export interface ProfileFile {
  commands: Record<string, string[]>
  image: string
}

/** What the config station writes: the profile file and the binding sections it owns. */
export interface BindingChangeSpec {
  repo: string
  profileId: string
  profile: ProfileFile
  binding: {
    profiles: Record<string, { active: boolean; credentialAllow: unknown[] }>
    runtime: { profileKey: string; active: boolean }
  }
  title: string
}

export function bindingChangeOf(
  repo: string,
  profile: ToolchainProfile,
  imageRef: string,
): BindingChangeSpec {
  const profileId = profileIdOf(repo, profile.image.name)
  // A shell command string runs as one argv (`sh -c`), as the old profiles did.
  const commands = Object.fromEntries(
    RUNTIME_COMMAND_NAMES.map((k) => [k, ['sh', '-c', profile.commands[k] ?? '']]),
  )
  return {
    repo,
    profileId,
    profile: { commands, image: imageRef },
    binding: {
      profiles: { [profileId]: { active: true, credentialAllow: [] } },
      runtime: { profileKey: profileId, active: true },
    },
    title: `chore(harness): bind ${repo} to its toolchain runtime`,
  }
}

/** The command string a profile argv carries (`sh -c <cmd>` → `<cmd>`; anything else joined). */
export const commandText = (argv: unknown): string | undefined =>
  Array.isArray(argv) && argv.every((x) => typeof x === 'string')
    ? argv.length === 3 && argv[0] === 'sh' && argv[1] === '-c'
      ? (argv[2] as string)
      : argv.join(' ')
    : undefined
