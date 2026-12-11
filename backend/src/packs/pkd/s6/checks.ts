// S6 documentation Checks (PKD §6.3, F-228: eight Checks, fault `docs`). Pure over the doc-change
// Artifact and the prefetched facts. `nothingToWrite` passes every page check (K-378): there is no page.
import type {
  CheckInput,
  CheckManifest,
  CheckPlugin,
  CheckResult,
  FactValue,
} from '../../../visit/ph/sdk'
import { checkParams, fact, manifestOf, numParam, verdict, type RedSpec } from '../../lib/plugin'
import { diffFiles } from '../s3/lib/facts'
import {
  asJson,
  classify,
  docChangeOf,
  parsePage,
  wikiPagesOf,
  type DocChange,
  type DocPage,
} from './lib/doc'
import {
  citedPaths,
  linkProblems,
  secretProblems,
  templateProblems,
  terminologyProblems,
} from './lib/text'

const m = (id: string) => manifestOf<CheckManifest>(id)
const FAULT = 'docs'

const slugOf = (p: DocPage): string => parsePage(p.page)?.slug ?? p.page

/** Runs `per` over every written page; an unreadable doc-change is red (never a pass, PI-4). */
function perPage(
  src: string,
  input: CheckInput,
  category: string,
  per: (p: DocPage, change: DocChange) => string[],
): CheckResult {
  const change = docChangeOf(input)
  if (!change)
    return verdict(src, FAULT, [
      { category: 'no-doc-change', title: 'the doc-change Artifact is missing or unreadable' },
    ])
  const reds: RedSpec[] = []
  for (const p of change.pages.filter((x) => x.kind !== 'removed')) {
    for (const problem of per(p, change))
      reds.push({
        category: `${category}:${problem.slice(0, 60)}`,
        title: problem.slice(0, 200),
        detail: problem,
        path: p.page,
      })
  }
  return verdict(src, FAULT, reds)
}

// 1/8 scope: the change documents what shipped, within a bounded number of pages, each page once.
export const DOC_SCOPE: CheckPlugin = {
  manifest: m('pkd/check/doc-scope'),
  evaluate(input) {
    const src = this.manifest.id
    const change = docChangeOf(input)
    if (!change)
      return verdict(src, FAULT, [
        { category: 'no-doc-change', title: 'the doc-change Artifact is missing or unreadable' },
      ])
    const files = diffFiles(input.facts)
    const reds: RedSpec[] = []
    const maxPages = numParam(checkParams(input), 'maxPages') ?? 10
    if (change.pages.length > maxPages)
      reds.push({
        category: 'too-many-pages',
        title: `the change writes ${change.pages.length} pages, more than ${maxPages}`,
      })
    const seen = new Set<string>()
    for (const p of change.pages) {
      if (seen.has(p.page))
        reds.push({
          category: `duplicate:${p.page}`,
          title: `page ${p.page} appears twice in the change`,
          path: p.page,
        })
      seen.add(p.page)
    }
    if (files !== null && files.length === 0 && change.pages.length > 0) {
      reds.push({
        category: 'nothing-shipped',
        title: 'the change documents pages although the released diff changed no file',
      })
    }
    return verdict(src, FAULT, reds)
  },
}

// 2/8 links: relative, inside the wiki root, never into a page this change removes.
export const DOC_LINKS: CheckPlugin = {
  manifest: m('pkd/check/doc-links'),
  evaluate(input) {
    return perPage(this.manifest.id, input, 'link', (p, change) =>
      linkProblems(
        slugOf(p),
        p.content,
        new Set(change.pages.filter((x) => x.kind === 'removed').map(slugOf)),
      ),
    )
  },
}

// 3/8 template: length, kebab-case page name, a level-1 title.
export const DOC_TEMPLATE: CheckPlugin = {
  manifest: m('pkd/check/doc-template'),
  evaluate(input) {
    return perPage(this.manifest.id, input, 'template', (p) =>
      templateProblems(slugOf(p), p.content),
    )
  },
}

// 4/8 terminology: banned marketing adjectives, one token under several forms, British spellings.
export const DOC_TERMINOLOGY: CheckPlugin = {
  manifest: m('pkd/check/doc-terminology'),
  evaluate(input) {
    return perPage(this.manifest.id, input, 'terminology', (p) => terminologyProblems(p.content))
  },
}

// 5/8 secrets: no credential shape in any page.
export const DOC_SECRETS: CheckPlugin = {
  manifest: m('pkd/check/doc-secrets'),
  evaluate(input) {
    return perPage(this.manifest.id, input, 'secret', (p) => secretProblems(p.content))
  },
}

// 6/8 base fresh (K-227, F-232): the patch base equals the page's current revision. Without a wiki
// read the base cannot be compared here; that is stated, and `write-wiki` still `expect`s the base (E3).
export const DOC_BASE_FRESH: CheckPlugin = {
  manifest: m('pkd/check/doc-base-fresh'),
  evaluate(input) {
    const src = this.manifest.id
    const change = docChangeOf(input)
    if (!change)
      return verdict(src, FAULT, [
        { category: 'no-doc-change', title: 'the doc-change Artifact is missing or unreadable' },
      ])
    const wiki = wikiPagesOf(input.facts)
    const reds: RedSpec[] = []
    const advisory: RedSpec[] = []
    for (const p of change.pages) {
      const cur = wiki?.find((w) => w.page === p.page)
      if (!wiki) {
        if (p.kind !== 'added')
          advisory.push({
            category: `base-unverified:${p.page}`,
            title: `the base of ${p.page} was not compared: the wiki was not read`,
            path: p.page,
          })
      } else if (cur && p.kind === 'added') {
        reds.push({
          category: `exists:${p.page}`,
          title: `${p.page} is drafted as new, but the wiki already has it at ${cur.revision}`,
          path: p.page,
        })
      } else if (cur && p.base !== cur.revision) {
        reds.push({
          category: `stale:${p.page}`,
          title: `${p.page} was drafted on ${p.base ?? 'no base'}, the wiki is at ${cur.revision}; re-read and redraft`,
          path: p.page,
        })
      } else if (!cur && p.kind !== 'added') {
        reds.push({
          category: `gone:${p.page}`,
          title: `${p.page} is drafted as a change, but the wiki has no such page`,
          path: p.page,
        })
      }
    }
    return verdict(src, FAULT, reds, [], { advisory })
  },
}

// 7/8 claims: a page never cites code this change deleted, and the change cites at least one path it
// changed (its statements rest on this change, not on memory).
export const DOC_CLAIMS: CheckPlugin = {
  manifest: m('pkd/check/doc-claims'),
  evaluate(input) {
    const src = this.manifest.id
    const change = docChangeOf(input)
    if (!change)
      return verdict(src, FAULT, [
        { category: 'no-doc-change', title: 'the doc-change Artifact is missing or unreadable' },
      ])
    const files = diffFiles(input.facts)
    if (files === null)
      return verdict(src, FAULT, [
        { category: 'no-diff', title: 'the released diff is not available to support the claims' },
      ])
    const written = change.pages.filter((p) => p.kind !== 'removed')
    const deleted = new Set(files.filter((f) => f.status === 'deleted').map((f) => f.path))
    const changed = new Set(
      files
        .filter((f) => f.status !== 'deleted')
        .flatMap((f) => [f.path, f.path.split('/').pop() ?? f.path]),
    )
    const reds: RedSpec[] = []
    let supported = false
    for (const p of written) {
      for (const path of citedPaths(p.content)) {
        if (deleted.has(path))
          reds.push({
            category: `deleted:${path}`,
            title: `${p.page} documents ${path}, which this change deleted`,
            path: p.page,
          })
        if (changed.has(path) || changed.has(path.split('/').pop() ?? path)) supported = true
      }
      if (!supported && [...changed].some((c) => c.includes('/') && p.content.includes(c)))
        supported = true
    }
    if (written.length > 0 && !supported) {
      reds.push({
        category: 'unsupported',
        title:
          'no written page cites a file this change touched; the documentation is not tied to what shipped',
      })
    }
    return verdict(src, FAULT, reds)
  },
}

// 8/8 classes (F-230): removals and L1–L3 changes become the fact the detached doc-confirm reads.
export const DOC_CLASSES: CheckPlugin = {
  manifest: m('pkd/check/doc-classes'),
  evaluate(input) {
    const src = this.manifest.id
    const change = docChangeOf(input)
    if (!change)
      return verdict(src, FAULT, [
        { category: 'no-doc-change', title: 'the doc-change Artifact is missing or unreadable' },
      ])
    const out: FactValue = fact(
      'pkd.doc-classes@1',
      asJson(classify(change, wikiPagesOf(input.facts))),
    )
    return verdict(src, FAULT, [], [out])
  },
}

export const S6_CHECKS: CheckPlugin[] = [
  DOC_SCOPE,
  DOC_LINKS,
  DOC_TEMPLATE,
  DOC_TERMINOLOGY,
  DOC_SECRETS,
  DOC_BASE_FRESH,
  DOC_CLAIMS,
  DOC_CLASSES,
]
