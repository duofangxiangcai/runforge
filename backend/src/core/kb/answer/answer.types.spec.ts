import { citationLabels } from './answer.types'

// The label is what a reader sees in the citation list, and it is built for all three generators here
// so they cannot drift apart. The cases below are the ones measured 2026-09-16 plus the two ways the
// disambiguation can run out of room.
describe('citationLabels', () => {
  it('leaves a label alone while nothing collides with it', () => {
    expect(
      citationLabels([
        {
          documentId: 'gitlab:pk/projects/sampleapp/sampleapp',
          anchor: 'Aufbau',
          title: 'SampleApp',
        },
        { documentId: 'gitlab:pk/projects/psa/psa', anchor: 'PSAs', title: 'PSA' },
      ]),
    ).toEqual(['SampleApp · Aufbau', 'PSA · PSAs'])
  })

  // The measured collision: two files of one repository open with the same `# ` heading, so both got
  // the title `paradise-knowledge`, and with the same anchor both rendered the identical string.
  it('appends the shortest path tail that tells two identical labels apart', () => {
    expect(
      citationLabels([
        { documentId: 'gitlab:pk/README', anchor: 'Inhalt', title: 'paradise-knowledge' },
        { documentId: 'gitlab:pk/CLAUDE', anchor: 'Inhalt', title: 'paradise-knowledge' },
      ]),
    ).toEqual(['paradise-knowledge (README) · Inhalt', 'paradise-knowledge (CLAUDE) · Inhalt'])
  })

  it('takes more segments when the last one is shared', () => {
    expect(
      citationLabels([
        { documentId: 'gitlab:pk/sampleapp/README', anchor: 'Inhalt', title: 'Readme' },
        { documentId: 'gitlab:pk/psa/README', anchor: 'Inhalt', title: 'Readme' },
      ]),
    ).toEqual(['Readme (sampleapp/README) · Inhalt', 'Readme (psa/README) · Inhalt'])
  })

  // Only the colliding group grows. A third, unambiguous citation beside them keeps its plain label, or
  // every list in every answer would carry paths for the sake of one pair.
  it('grows only the entries that collide', () => {
    expect(
      citationLabels([
        { documentId: 'gitlab:pk/README', anchor: 'Inhalt', title: 'pk' },
        { documentId: 'gitlab:pk/projects/psa/psa', anchor: 'PSAs', title: 'PSA' },
        { documentId: 'gitlab:pk/CLAUDE', anchor: 'Inhalt', title: 'pk' },
      ]),
    ).toEqual(['pk (README) · Inhalt', 'PSA · PSAs', 'pk (CLAUDE) · Inhalt'])
  })

  // When no tail separates them, the whole id does: an unreadably long label still says which document
  // it opens, whereas two identical ones say nothing at all.
  it('falls back to the full document id when no path tail separates them', () => {
    expect(
      citationLabels([
        { documentId: 'gitlab:a/b/c/d/README', anchor: 'Inhalt', title: 'R' },
        { documentId: 'confluence:a/b/c/d/README', anchor: 'Inhalt', title: 'R' },
      ]),
    ).toEqual(['R (gitlab:a/b/c/d/README) · Inhalt', 'R (confluence:a/b/c/d/README) · Inhalt'])
  })
})
