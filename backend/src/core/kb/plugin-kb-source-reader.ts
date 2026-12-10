import { basename, join, relative } from 'node:path'
import { toPosixPath } from '../util/posix-path'
import { contentHash, firstH1 } from './chunking'
import { sameTitle, type KbSource, type SourceChange, type SourceDocument } from './kb-shape'
import { NodeKbFileSystem, type PluginKbFileSystem } from './plugin-kb-fs'
import type { PluginKb } from './plugin-kb-config'
import { iterate, sameListing, type Pull, type SourceReader } from './source-reader'
import { stripTrailingSlashes } from '../util/trailing-slash'

// Route A of the plugin-KB design (spec 2026-07-15 §4): read a plugin-KB's markdown content roots off
// the local repo and project each file into the KB read contract, so it ingests through the unchanged
// pipeline (KbIngestor → KbIndex → hybridSearch) alongside gitlab/erpnext. Pull shape mirrors the
// ERPNext reader: a full listing every refresh, short-circuited to `unchanged` by a cheap
// (relPath, mtime) fingerprint; deletions are handled by the ingestor's full-pull tombstone derivation.
interface Entry {
  absPath: string
  relPath: string // posix, relative to repoPath, e.g. 'projects/paradise/abrechnung.md'
  mtimeMs: number
}

export class PluginKbSourceReader implements SourceReader {
  private committedFingerprint: string | null = null

  constructor(
    private readonly kb: PluginKb,
    private readonly fs: PluginKbFileSystem = new NodeKbFileSystem(),
  ) {}

  sources(): KbSource[] {
    return [this.kb.id]
  }

  adoptState(previous: SourceReader): void {
    if (previous instanceof PluginKbSourceReader && sameListing(previous.kb, this.kb)) {
      this.committedFingerprint = previous.committedFingerprint
    }
  }

  async pull(): Promise<Pull> {
    const entries = await this.collect()
    const fingerprint = fingerprintOf(entries)
    if (fingerprint === this.committedFingerprint) {
      return { mode: 'unchanged', changes: iterate([]), commit: () => {} }
    }
    const commit = (): void => {
      this.committedFingerprint = fingerprint
    }
    const docs: SourceChange[] = []
    for (const entry of entries) {
      docs.push(this.toDocument(entry, await this.fs.readText(entry.absPath)))
    }
    return { mode: 'full', changes: iterate(docs), commit }
  }

  private async collect(): Promise<Entry[]> {
    const entries: Entry[] = []
    for (const root of this.kb.contentRoots) {
      const absRoot = join(this.kb.repoPath, root)
      for (const absPath of await this.fs.listMarkdown(absRoot, this.kb.excludeDirs)) {
        entries.push({
          absPath,
          relPath: toPosixPath(relative(this.kb.repoPath, absPath)),
          mtimeMs: await this.fs.mtimeMs(absPath),
        })
      }
    }
    entries.sort((a, b) => a.relPath.localeCompare(b.relPath))
    return entries
  }

  private toDocument(entry: Entry, markdown: string): SourceDocument {
    const relNoExt = entry.relPath.replace(/\.md$/i, '')
    const segments = entry.relPath.split('/')
    const title = firstHeading(markdown) ?? basename(relNoExt)
    return {
      id: `${this.kb.id}:${relNoExt}`,
      source: this.kb.id,
      url: this.kb.urlBase
        ? `${stripTrailingSlashes(this.kb.urlBase)}/${entry.relPath}`
        : `file://${this.kb.repoPath}/${entry.relPath}`,
      title: sameTitle(title),
      sourceLang: this.kb.sourceLang,
      markdown,
      sourceLastModified: new Date(entry.mtimeMs).toISOString(),
      path: segments.slice(0, -1),
    }
  }
}

function firstHeading(markdown: string): string | null {
  const heading = firstH1(markdown)
  return heading === undefined ? null : heading.trim()
}

// Cheap unchanged-detector: sorted (relPath, mtime) pairs hashed — a new/changed/removed file changes
// the digest, so an unchanged round skips all reads/embeds (mirrors erpnext-article-source-reader).
function fingerprintOf(entries: Entry[]): string {
  return contentHash(entries.map((e) => `${e.relPath}|${e.mtimeMs}`).join('\n'))
}
