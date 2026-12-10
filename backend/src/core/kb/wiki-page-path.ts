// How ONE wiki page is addressed, and the single place that shape is spelled.
//
// **A wiki page is addressed by its FILE PATH in the wiki's git repository, not by its GitLab
// slug.** That was an open contradiction in this package before a source reader existed to settle
// it. Three places name a page, and two of them already meant the file path:
//
//   * `write-gate.service.ts:1080-1090` classifies a DRAFTED page by `material.pages[].path`, which
//     `git-workspace.ts` reads out of the wiki's git tree — `memory.md`, with the extension.
//   * `layer.ts`'s `DEFAULT_LAYER_RULES` matches `memory.md` and `guidelines/`, so the accepted
//     layer table is written against those same file paths.
//   * `kb-events.controller.ts` took the hook's `slug`, which is `memory`, with no extension.
//
// The direction of the failure decides it rather than the count. A page stored under its slug does
// not match the `memory.md` rule, so the memory page of a wiki classifies as L5 instead of L1 or
// L2 — and L1, L2 and L3 are exactly the layers `UC-KNOW-12` forces a human confirmation for,
// "because these are rules and not facts". Keying by the slug would let the one page the layer
// architecture cares most about slip past the one gate it owes. The same mismatch breaks the
// duplicate check's "a page never compares against itself", which is matched by `(wiki, path)`
// (`checks/literal-duplicate.ts:114-116`): a drafted `memory.md` would be reported as a duplicate
// of the stored `memory`.
//
// So the reader WRITES `<slug>.<ext>` and the event route READS `<slug>.<ext>`, both through the two
// functions below. One spelling, for the same reason `write-corpus.ts` holds `WIKI_ID_PREFIX` as one
// constant: two spellings make the corpus empty and the backstop silent, and both of those failures
// look exactly like a wiki nobody has ever edited.

// GitLab's markdown wiki format. Only markdown is prose this index can chunk, so it is also what the
// source reader filters a wiki's page list down to.
export const WIKI_MARKDOWN_FORMAT = 'markdown'

// GitLab stores a wiki page as one file per page, named for the slug and extended by the page's own
// format. The map is GitLab's rather than ours, which is why it is data and not a `switch`.
const EXTENSIONS: Record<string, string> = {
  markdown: 'md',
  rdoc: 'rdoc',
  asciidoc: 'asciidoc',
  org: 'org',
}

// Markdown for an ABSENT or UNREADABLE format, and the default is deliberate in one direction: the
// event route reads the format off a payload it does not control, so an unreadable one has to
// degrade to a page that can still be looked up rather than to no page at all. Every page this
// index holds is markdown — `isMarkdownWikiFormat` is what the reader keeps — so the default names
// the right file for every page the store can answer for.
const DEFAULT_EXTENSION = EXTENSIONS[WIKI_MARKDOWN_FORMAT]

// Whether a wiki page is markdown at all. An ABSENT format counts as markdown for the reason above;
// a format that is readable and says something else is a page this index cannot chunk.
export function isMarkdownWikiFormat(format: string | undefined): boolean {
  return format === undefined || format === WIKI_MARKDOWN_FORMAT
}

// The page path of one wiki page: its slug plus the extension its format is stored under. A slug
// already carries the page's directory nesting (`guidelines/coding-style`), so nothing has to be
// rebuilt here.
//
// Nothing is normalised, for the reason `layer.ts:25-28` gives about `..`: a slug that tries to
// climb out of its wiki matches no stored id at all, which is the closed direction.
export function wikiPagePath(slug: string, format?: string): string {
  return `${slug}.${EXTENSIONS[format ?? WIKI_MARKDOWN_FORMAT] ?? DEFAULT_EXTENSION}`
}

// The inverse of wikiPagePath, for a page this backend itself wrote: every drafted page is
// markdown (see this file's header), so only that one extension needs stripping back off.
export function wikiPageSlug(path: string): string {
  const suffix = `.${EXTENSIONS[WIKI_MARKDOWN_FORMAT]}`
  return path.endsWith(suffix) ? path.slice(0, -suffix.length) : path
}
