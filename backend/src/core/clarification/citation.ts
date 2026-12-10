// The four written sources a level 1 ruling may rule from.
export const CITATION_KINDS = [
  'spec',
  'kb-document',
  'engineering-standard',
  'decision-record',
] as const
export type CitationKind = (typeof CITATION_KINDS)[number]

export interface Citation {
  kind: CitationKind
  source: string
  // The line the ruling rules from. UC-CLAR-10's eval reads exactly this line back and asks whether
  // it supports the ruling, so a citation that names only a document is not enough.
  line: string
}

// Two refusals, two remedies, two constants. Anchoring both the message and both twins on these
// makes the pair impossible to decouple by rewording one of them — the mechanism and the measured
// reason are in harness/declaration/mcp-host.ts.
export const RULING_REFUSED_NO_CITATION =
  'a verdict that names no written source, which does not stand as a level 1 ruling'
export const RULING_REFUSED_SPEC_FOR_HOW =
  'a how-question ruling that cites a spec; cite an engineering standard, a convention or a ' +
  'decision record instead, because a spec states what must happen and not how'

export const RULING_REFUSED_CITATION_UNVERIFIED =
  'a ruling whose citation names a source or a line the judge was not handed; the harness checks ' +
  'a spec citation against the specs it passed and any other citation against the knowledge-base ' +
  'hits the judge was shown'

export type CitationCheck = { ok: true } | { ok: false; refusal: string }

// What a citation may be checked against: the specs the judge was handed, and every knowledge-base
// hit its searches returned. Structural here so this file stays free of the kb module.
export interface CitableMaterial {
  specs: readonly { path: string; text: string }[]
  hits: readonly {
    citation: string
    snippet: string
    via: { documentId: string; url: string }
  }[]
}

/**
 * The mechanical half of the citation rule (WP-40.17 review). `checkCitation` checks a citation's
 * SHAPE; this checks that it points at something the judge was actually shown. A spec citation
 * must name a spec the judge was handed and quote a line that spec contains. Every other kind must
 * name a knowledge-base hit the judge's own search returned (its citation, document id or url) and
 * quote a line of that hit's snippet. Engineering standards and promoted decision records reach a
 * judge only through the knowledge base, so a record that exists only in the work order's own state
 * cannot be cited yet. Refused rather than trusted: a ruling that reads plausibly and cites nothing
 * real is worse than a question that waits (UC-CLAR-10).
 */
export function verifyCitation(citation: Citation, material: CitableMaterial): CitationCheck {
  const refused: CitationCheck = { ok: false, refusal: RULING_REFUSED_CITATION_UNVERIFIED }
  const line = citation.line.trim()
  if (line === '') return refused
  if (citation.kind === 'spec') {
    const spec = material.specs.find((s) => s.path === citation.source)
    return spec?.text.includes(line) ? { ok: true } : refused
  }
  const shown = material.hits.find(
    (h) =>
      h.citation === citation.source ||
      h.via.documentId === citation.source ||
      h.via.url === citation.source,
  )
  return shown?.snippet.includes(line) ? { ok: true } : refused
}

export function checkCitation(kind: 'what' | 'how', citation: Citation | null): CitationCheck {
  // An empty `source` or `line` is a citation in shape only: `readCitation` accepts any string for
  // both, so `{"source":"","line":""}` used to stand as a level 1 ruling although it names nothing
  // the UC-CLAR-10 eval can read back. It takes the no-citation refusal, because that is what it is.
  if (!citation || citation.source.trim() === '' || citation.line.trim() === '') {
    return { ok: false, refusal: RULING_REFUSED_NO_CITATION }
  }
  if (kind === 'how' && citation.kind === 'spec') {
    return { ok: false, refusal: RULING_REFUSED_SPEC_FOR_HOW }
  }
  return { ok: true }
}
