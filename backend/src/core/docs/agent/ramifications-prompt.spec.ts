import { RAMIFICATIONS_SYSTEM, renderRamifications } from './ramifications-prompt'
import type { DocLocation } from './locations'

const inWiki: DocLocation = {
  documentId: 'wiki:workbench-demo/sampleapp/billing/sepa-export.md',
  title: 'SEPA export',
  page: { wiki: 'workbench-demo/sampleapp', path: 'billing/sepa-export.md', layer: 'L5' },
  foundBy: 'search',
}

const elsewhere: DocLocation = {
  documentId: 'confluence:billing/runbook',
  title: 'Billing runbook',
  foundBy: 'search',
}

const request = {
  topic: 'the SEPA export window',
  userPrompt: 'drop the note about the export window, it moved to the runbook',
  locations: [inWiki, elsewhere],
  texts: [
    { documentId: inWiki.documentId, content: 'The export runs at 02:00 and not at midnight.' },
  ],
}

describe('renderRamifications', () => {
  it('renders every location, so the model reports on the set and not on the first one', () => {
    const rendered = renderRamifications(request)
    expect(rendered).toContain('wiki:workbench-demo/sampleapp/billing/sepa-export.md')
    expect(rendered).toContain('confluence:billing/runbook')
  })

  it('names the wiki, the layer and the path of a location that is a wiki page', () => {
    const rendered = renderRamifications(request)
    expect(rendered).toContain('workbench-demo/sampleapp, layer L5')
    // The path is rendered because it is what the model has to copy into `path` on every
    // consequence, and a value the prompt never shows is a value the answer has to invent.
    expect(rendered).toContain('path billing/sepa-export.md')
  })

  it('says a location was not read instead of leaving it out', () => {
    const rendered = renderRamifications(request)
    expect(rendered).toContain('The export runs at 02:00 and not at midnight.')
    // The runbook has no text in `texts`, and it still gets a block of its own: a location that
    // vanished from this half would read as a place the removal does not touch.
    const runbookBlock = rendered.slice(rendered.indexOf('--- confluence:billing/runbook ---'))
    expect(runbookBlock).toContain('was not read')
  })

  it('carries the request of the user verbatim', () => {
    expect(renderRamifications(request)).toContain(request.userPrompt)
  })

  it('asks for a cost per location as JSON and for nothing else', () => {
    expect(RAMIFICATIONS_SYSTEM).toContain('{"consequences": [{"path": "...", "cost": "..."}]}')
    expect(RAMIFICATIONS_SYSTEM).toContain('Do not propose a replacement')
  })

  // Without this the report's language is whatever the model settles on, and it settles on the
  // language of the pages it was shown: the same English request produced a German report for a
  // German corpus and an English one for the next removal. Two reports a person compares would then
  // differ in a way that says nothing about the two removals.
  //
  // WHICH language changed with the developer's ruling of 2026-09-18, and the old expectation
  // (`toContain('Write the report in English')`) is wrong rather than merely outdated: it pinned a
  // language the person who asked may not read, while the answer lane of the same agent replies in
  // the language of the question. The invariant it was protecting is unchanged and asserted below,
  // that the report has ONE stated language and that a quoted source sentence is exempt from it.
  it('names the language of the report, and leaves a quoted source sentence in its own', () => {
    expect(RAMIFICATIONS_SYSTEM).toContain(
      'Write the report in the language named under THE LANGUAGE OF THE REPORT',
    )
    expect(RAMIFICATIONS_SYSTEM).not.toContain('Write the report in English')
    expect(RAMIFICATIONS_SYSTEM).toContain('Quote a source sentence in\nits own language')
  })

  // RULING 12. The report follows the language of the request, and the repo's own per-document
  // detector is what names it, so there is one language detection in this repository and not two.
  it('names the language of the request, so a German removal is not reported on in English', () => {
    const rendered = renderRamifications({
      ...request,
      userPrompt:
        'Bitte entferne den Abschnitt über die alte Rancher-Anleitung aus der Seite, denn er ' +
        'beschreibt einen Stand, den es nicht mehr gibt, und die Kollegen finden dort immer ' +
        'wieder Schritte, die nicht mehr funktionieren, obwohl die neue Anleitung daneben steht.',
    })
    expect(rendered).toContain('THE LANGUAGE OF THE REPORT: German')
  })

  it('names English for an English request of the same length', () => {
    const rendered = renderRamifications({
      ...request,
      userPrompt:
        'Please remove the paragraph about the old Rancher instructions from that page, because ' +
        'it describes a state of the world which does not exist any more, and the people who ' +
        'read it keep following steps that no longer work while the new page sits next to it.',
    })
    expect(rendered).toContain('THE LANGUAGE OF THE REPORT: English')
  })

  // The detector is calibrated for a DOCUMENT (30 word tokens before it answers at all), and a
  // removal request is a sentence or two, so it answers `unknown` for most of them. `unknown` is
  // NOT English here, which would be the old pin under another name: the request is in the prompt
  // verbatim, so the model is pointed at it.
  it('points at the request itself when the detector cannot profile so short a text', () => {
    const rendered = renderRamifications(request)
    expect(rendered).toContain(
      'THE LANGUAGE OF THE REPORT: the language the request above is written in',
    )
  })
})
