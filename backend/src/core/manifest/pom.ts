import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { readFailed, readOk, type ReadOutcome } from '../read-outcome'

// A Maven `pom.xml` as the dependency scan needs it (design record 2026-11-04, §7.1 and §7.3): the
// coordinates, the parent, the modules, the properties, the dependencies, the managed dependencies
// (including import-scope BOMs) and the scm block. Values are kept as written: `${property}`
// interpolation over the parent chain is `effective-pom.ts`'s, because it needs other poms.
//
// The XML parser is `fast-xml-parser` (decision D7) with entity processing off. A DOCTYPE is refused
// before the parser sees the text, so no entity can be declared at all: a pom has no business with
// one, and refusing it is simpler to reason about than any expansion limit. Profiles, build plugins
// and their dependencies are not read; the scan reports the build dependencies a project declares.

export interface PomParent {
  groupId: string
  artifactId: string
  version: string
  // `''` for an explicit `<relativePath/>` (look the parent up in the repository, not on disk);
  // absent when the pom does not say, which Maven reads as `../pom.xml`.
  relativePath?: string
}

export interface PomDependency {
  groupId: string
  artifactId: string
  version?: string
  type?: string
  scope?: string
  optional?: boolean
}

export interface PomScm {
  url?: string
  connection?: string
  developerConnection?: string
  tag?: string
}

export interface PomModel {
  // Absent when the pom inherits it from its parent.
  groupId?: string
  artifactId: string
  version?: string
  packaging: string
  parent?: PomParent
  modules: string[]
  // A null-prototype record: a property may be called `constructor`.
  properties: Record<string, string>
  dependencies: PomDependency[]
  managedDependencies: PomDependency[]
  scm?: PomScm
}

export type PomReadFailure = 'too-large' | 'doctype' | 'malformed' | 'not-a-pom'

// Far above any real pom (the largest in the sampleapp family is about 60 KB) and far below anything
// that would hurt the process.
export const POM_MAX_BYTES = 1_000_000

const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: false,
  htmlEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  maxNestedTags: 64,
})

const PREDEFINED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

// The five predefined XML entities and numeric character references: each stands for exactly one
// character, so decoding them expands nothing. Any other reference stays as written.
function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]+);/gi, (whole, ref: string) => {
    if (ref.startsWith('#')) {
      const code =
        ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1))
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return PREDEFINED[ref] ?? whole
  })
}

function text(v: unknown): string | undefined {
  if (typeof v === 'string') return decode(v).trim()
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return undefined
}

function nonEmpty(v: unknown): string | undefined {
  const t = text(v)
  return t === undefined || t === '' ? undefined : t
}

function list(v: unknown): unknown[] {
  if (v === undefined || v === null || v === '') return []
  return Array.isArray(v) ? v : [v]
}

function record(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined
}

function dependencyOf(raw: unknown): PomDependency | null {
  const d = record(raw)
  if (!d) return null
  const groupId = nonEmpty(d.groupId)
  const artifactId = nonEmpty(d.artifactId)
  if (!groupId || !artifactId) return null
  const out: PomDependency = { groupId, artifactId }
  const version = nonEmpty(d.version)
  const type = nonEmpty(d.type)
  const scope = nonEmpty(d.scope)
  if (version !== undefined) out.version = version
  if (type !== undefined) out.type = type
  if (scope !== undefined) out.scope = scope
  if (nonEmpty(d.optional) === 'true') out.optional = true
  return out
}

function dependenciesOf(block: unknown): PomDependency[] {
  return list(record(block)?.dependency)
    .map(dependencyOf)
    .filter((d): d is PomDependency => d !== null)
}

function parentOf(raw: unknown): PomParent | undefined {
  const p = record(raw)
  if (!p) return undefined
  const groupId = nonEmpty(p.groupId)
  const artifactId = nonEmpty(p.artifactId)
  const version = nonEmpty(p.version)
  if (!groupId || !artifactId || !version) return undefined
  const relativePath = text(p.relativePath)
  return { groupId, artifactId, version, ...(relativePath !== undefined ? { relativePath } : {}) }
}

function propertiesOf(raw: unknown): Record<string, string> {
  const out = Object.create(null) as Record<string, string>
  const p = record(raw)
  if (!p) return out
  for (const [key, value] of Object.entries(p)) {
    const t = text(value)
    if (t !== undefined) out[key] = t
  }
  return out
}

function scmOf(raw: unknown): PomScm | undefined {
  const s = record(raw)
  if (!s) return undefined
  const out: PomScm = {}
  for (const key of ['url', 'connection', 'developerConnection', 'tag'] as const) {
    const t = nonEmpty(s[key])
    if (t !== undefined) out[key] = t
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** One `pom.xml` read into the fields the dependency scan needs, or why it cannot be. */
export function readPom(xml: string): ReadOutcome<PomModel, PomReadFailure> {
  if (Buffer.byteLength(xml, 'utf8') > POM_MAX_BYTES) return readFailed('too-large')
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) return readFailed('doctype')
  if (XMLValidator.validate(xml) !== true) return readFailed('malformed')
  let doc: unknown
  try {
    doc = parser.parse(xml)
  } catch {
    return readFailed('malformed')
  }
  const project = record(record(doc)?.project)
  const artifactId = nonEmpty(project?.artifactId)
  if (!project || !artifactId) return readFailed('not-a-pom')
  const groupId = nonEmpty(project.groupId)
  const version = nonEmpty(project.version)
  const parent = parentOf(project.parent)
  const scm = scmOf(project.scm)
  return readOk({
    ...(groupId !== undefined ? { groupId } : {}),
    artifactId,
    ...(version !== undefined ? { version } : {}),
    packaging: nonEmpty(project.packaging) ?? 'jar',
    ...(parent ? { parent } : {}),
    modules: list(record(project.modules)?.module)
      .map(nonEmpty)
      .filter((m): m is string => m !== undefined),
    properties: propertiesOf(project.properties),
    dependencies: dependenciesOf(project.dependencies),
    managedDependencies: dependenciesOf(record(project.dependencyManagement)?.dependencies),
    ...(scm ? { scm } : {}),
  })
}
