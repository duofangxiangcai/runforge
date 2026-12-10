import { ucScenario } from '../../testing/uc-scenario'
import { readIntent } from './intent'
import { routeRequest } from './route'

// The anchors in this file come from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5
// --stubs`, run from `backend/`, and must be re-read from that command if a scenario line is ever
// edited. They are never written or repaired by hand.
//
// Both claims assert that the classification REACHES the change path. A label on an intent object
// proves nothing here: `UC-DOCAG-9` says a verdict on existing documentation is HANDLED as an
// addition or as a removal, and `UC-DOCAG-2`'s first row returns the same documentation untouched,
// so the two use-cases differ only in the step that comes out of the table.
//
// The intent is read by the production reader from a model answer rather than written out by hand,
// because the classification is exactly what `readIntent` makes of the user's words.

ucScenario(
  {
    uc: 'UC-DOCAG-9',
    anchor: 'b23f553d',
    scenario: 'A request to expand documentation adds to it',
  },
  () => {
    const intent = readIntent('{"kind":"change","adds":true,"removes":false,"verdict":"too-thin"}')
    expect(intent).toEqual({ kind: 'change', adds: true, removes: false, verdict: 'too-thin' })

    const step = routeRequest(intent, 'documented', false)
    expect(step).toEqual({ kind: 'draft', direction: 'add', material: 'existing-pages' })
    // "Neither request re-documents the topic from scratch": the draft is written from the pages
    // that are already there, and the code is never read.
  },
)

ucScenario(
  {
    uc: 'UC-DOCAG-9',
    anchor: '22060769',
    scenario: 'A request to shorten documentation removes from it',
  },
  () => {
    const intent = readIntent('{"kind":"change","adds":false,"removes":true,"verdict":"too-long"}')
    expect(intent).toEqual({ kind: 'change', adds: false, removes: true, verdict: 'too-long' })

    const step = routeRequest(intent, 'documented', false)
    // A removal, and the report comes first. `UC-DOCAG-5` owns that report and this is the row
    // where a "too detailed" verdict joins it, so asserting `direction: 'remove'` alone would pass
    // on a route that drafted the removal with no report in front of it.
    expect(step).toEqual({ kind: 'report-then-draft', direction: 'remove' })
  },
)
