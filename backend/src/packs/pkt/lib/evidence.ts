// Repository evidence (pkt.repo-evidence@1): which toolchain marker files a repository holds and any
// version each one states. Facts only; judging them is the triage agent's job. Copied from the old
// workflow/toolchain/evidence-scan.ts; the tree read goes through the EXT gitHost.read port.
import type { PortRead } from '../../lib/plugin'

export type MarkerKind =
  | 'go.mod'
  | 'package.json'
  | '.nvmrc'
  | 'pom.xml'
  | 'build.gradle'
  | 'pyproject.toml'
  | 'requirements.txt'
  | '.tool-versions'
  | 'devcontainer.json'
  | 'Dockerfile'
  | 'ci-config'

export interface MarkerEvidence {
  path: string
  kind: MarkerKind
  version?: string
  // package.json scripts, pom.xml plugins/profiles, pyproject.toml [tool.*] tables.
  tools?: string[]
}

export interface RepoEvidence {
  repo: string
  ref: string
  markers: MarkerEvidence[]
  truncated: boolean
}

export interface TreeReader {
  listTree?(
    repo: string,
    ref: string,
    maxDepth: number,
  ): Promise<PortRead<{ paths: string[]; truncated: boolean }>>
  readFile(repo: string, ref: string, path: string): Promise<PortRead<string>>
}

export const EVIDENCE_MAX_DEPTH = 3

// A Map: the key is a file name from an untrusted repository (`__proto__` must not resolve).
const BY_BASENAME = new Map<string, MarkerKind>([
  ['go.mod', 'go.mod'],
  ['package.json', 'package.json'],
  ['.nvmrc', '.nvmrc'],
  ['pom.xml', 'pom.xml'],
  ['build.gradle', 'build.gradle'],
  ['build.gradle.kts', 'build.gradle'],
  ['pyproject.toml', 'pyproject.toml'],
  ['requirements.txt', 'requirements.txt'],
  ['.tool-versions', '.tool-versions'],
  ['devcontainer.json', 'devcontainer.json'],
  ['.devcontainer.json', 'devcontainer.json'],
  ['Dockerfile', 'Dockerfile'],
])
// Probed when the port cannot list the tree.
export const ROOT_PROBES = [
  ...BY_BASENAME.keys(),
  '.devcontainer/devcontainer.json',
  '.gitlab-ci.yml',
]

export function kindOf(path: string): MarkerKind | undefined {
  if (path === '.gitlab-ci.yml') return 'ci-config'
  const base = path.slice(path.lastIndexOf('/') + 1)
  if (/^Dockerfile\..+|.+\.Dockerfile$/.test(base)) return 'Dockerfile'
  return BY_BASENAME.get(base)
}

const first = (text: string, re: RegExp) => re.exec(text)?.[1]?.trim() || undefined
const joined = (parts: (string | undefined)[]) => parts.filter(Boolean).join(', ') || undefined

const EXTRACT: Partial<Record<MarkerKind, (text: string) => string | undefined>> = {
  'go.mod': (t) => {
    const go = first(t, /^go\s+(\S+)/m)
    const toolchain = first(t, /^toolchain\s+(\S+)/m)
    return joined([go && `go ${go}`, toolchain && `toolchain ${toolchain}`])
  },
  'package.json': (t) => first(t, /"engines"\s*:\s*\{[^}]*?"node"\s*:\s*"([^"]*)"/),
  '.nvmrc': (t) => t.trim() || undefined,
  'pom.xml': (t) =>
    first(t, /<maven\.compiler\.release>([^<]+)</) ??
    first(t, /<maven\.compiler\.source>([^<]+)</) ??
    first(t, /<java\.version>([^<]+)</),
  'build.gradle': (t) =>
    first(t, /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/) ??
    first(t, /(?:sourceCompatibility|jvmTarget)\s*=?\s*['"]?([\w.]+)/),
  'pyproject.toml': (t) => first(t, /^\s*requires-python\s*=\s*["']([^"']+)["']/m),
  '.tool-versions': (t) =>
    t
      .split('\n')
      .map((l) => l.replace(/#.*/, '').trim())
      .filter(Boolean)
      .join('; ') || undefined,
  'devcontainer.json': (t) => first(t, /"image"\s*:\s*"([^"]+)"/),
  Dockerfile: (t) =>
    [...t.matchAll(/^FROM\s+(?:--\S+\s+)*(\S+)/gim)].map((m) => m[1]).join(', ') || undefined,
}

const matches = (text: string, re: RegExp): string[] => [...text.matchAll(re)].map((m) => m[1])

const TOOLS: Partial<Record<MarkerKind, (text: string) => string[]>> = {
  'package.json': (t) => {
    try {
      const scripts = (JSON.parse(t) as { scripts?: unknown }).scripts
      const isMap = typeof scripts === 'object' && scripts !== null && !Array.isArray(scripts)
      return isMap ? Object.entries(scripts).map(([k, v]) => `script ${k}: ${String(v)}`) : []
    } catch {
      return []
    }
  },
  'pom.xml': (t) => [
    ...matches(t, /<plugin>[\s\S]*?<artifactId>([^<]+)<\/artifactId>/g).map((a) => `plugin ${a}`),
    ...matches(t, /<profile>\s*<id>([^<]+)<\/id>/g).map((id) => `profile:${id}`),
  ],
  'pyproject.toml': (t) => matches(t, /^\[tool\.([\w-]+)/gm).map((n) => `tool ${n}`),
}

/** The scan; a failed port read is returned as is (never folded into "no marker"). */
export async function scanEvidence(
  tree: TreeReader,
  repo: string,
  ref: string,
): Promise<PortRead<RepoEvidence>> {
  let paths: string[]
  let truncated: boolean
  if (tree.listTree) {
    const listed = await tree.listTree(repo, ref, EVIDENCE_MAX_DEPTH)
    if (listed.kind === 'failed') return listed
    if (listed.kind === 'absent') return listed
    paths = listed.value.paths
    truncated = listed.value.truncated
  } else {
    // ponytail: without a tree listing only root markers are probed; listTree on the EXT port lifts it.
    paths = ROOT_PROBES
    truncated = true
  }
  const markers: MarkerEvidence[] = []
  for (const path of paths) {
    if (path.split('/').length > EVIDENCE_MAX_DEPTH + 1) continue
    if (/(^|\/)(vendor|node_modules)\//.test(path)) continue
    const kind = kindOf(path)
    if (!kind) continue
    const extract = Object.hasOwn(EXTRACT, kind) ? EXTRACT[kind] : undefined
    const toolsOf = Object.hasOwn(TOOLS, kind) ? TOOLS[kind] : undefined
    let text: string | null = null
    if (extract || toolsOf || !tree.listTree) {
      const r = await tree.readFile(repo, ref, path)
      if (r.kind === 'failed') return r
      if (r.kind === 'absent') {
        if (!tree.listTree) continue // a probe that found nothing
      } else text = r.value
    }
    const version = text === null || !extract ? undefined : extract(text)
    const tools = text === null || !toolsOf ? [] : [...new Set(toolsOf(text))]
    markers.push({
      path,
      kind,
      ...(version === undefined ? {} : { version }),
      ...(tools.length ? { tools } : {}),
    })
  }
  return { kind: 'content', value: { repo, ref, markers, truncated } }
}
