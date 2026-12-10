// Contract versioning (DESIGN-0014-D §Registry behaviour). The registry gates each manifest on its
// `contractVersion` *major*: a manifest written against a different major than the substrate supports
// is refused outright (clean error, no partial register), because its descriptor shape may have moved.
// Minor/patch differences are accepted — additive, backward-compatible by the semver contract.

export interface SemVer {
  major: number
  minor: number
  patch: number
}

// The descriptor-contract major this build of the substrate supports.
export const SUPPORTED_CONTRACT_MAJOR = 1

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/

export function parseSemver(version: string): SemVer | null {
  const m = SEMVER.exec(version)
  if (!m) {
    return null
  }
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

// True when `version` is a well-formed semver whose major matches the supported contract major.
export function isContractCompatible(version: string): boolean {
  const parsed = parseSemver(version)
  return parsed !== null && parsed.major === SUPPORTED_CONTRACT_MAJOR
}
