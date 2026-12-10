import { buildAnnotation, extractSteps } from '../agent/diagram-artifact'

describe('annotation fallback helpers are exported', () => {
  it('builds a deterministic annotation from an idea', () => {
    const steps = extractSteps('user submits form; system validates; system stores record')
    const ann = buildAnnotation('user submits form; system validates; system stores record', steps)
    expect(typeof ann.title).toBe('string')
    expect(Array.isArray(ann.nodeNotes)).toBe(true)
    expect(Array.isArray(ann.assumptions)).toBe(true)
  })
})
