import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { annotationToRequirements } from './ears'
import type { Annotation } from '../agent/diagram-artifact'

function ann(partial: Partial<Annotation>): Annotation {
  return { title: 'Idea', description: '', nodeNotes: [], assumptions: [], ...partial }
}

describe('annotationToRequirements (deterministic EARS transform)', () => {
  it('maps a description to a ubiquitous shall-statement naming the title', () => {
    const draft = annotationToRequirements(
      ann({ title: 'Relay', description: 'cross-border handoff' }),
    )
    expect(draft.clauses[0]).toEqual({
      kind: 'ubiquitous',
      text: 'While active, Relay shall realise cross-border handoff.',
    })
  })

  it('maps each node note to an event-driven shall-statement', () => {
    const draft = annotationToRequirements(ann({ nodeNotes: ['submit idea', 'review draft'] }))
    const events = draft.clauses.filter((c) => c.kind === 'event')
    expect(events.map((c) => c.text)).toEqual([
      'When "submit idea" occurs, Idea shall respond.',
      'When "review draft" occurs, Idea shall respond.',
    ])
  })

  it('maps a plain assumption to a ubiquitous hold-statement (not a guard)', () => {
    const draft = annotationToRequirements(ann({ assumptions: ['the user is authenticated'] }))
    const clause = draft.clauses.find(
      (c) => c.text === 'Idea shall hold the user is authenticated.',
    )
    expect(clause).toEqual({
      kind: 'ubiquitous',
      text: 'Idea shall hold the user is authenticated.',
    })
    expect(clause?.kind).not.toBe('guard')
  })

  it('maps an EN negation/limit cue ("only") to an unwanted-behaviour guard', () => {
    const draft = annotationToRequirements(ann({ assumptions: ['only managers may approve'] }))
    expect(draft.clauses).toContainEqual({
      kind: 'guard',
      text: 'If the constraint "only managers may approve" is violated, then Idea shall reject the change.',
    })
  })

  it('recognises DE negation cue ("darf nicht") as a guard', () => {
    const draft = annotationToRequirements(
      ann({ assumptions: ['darf nicht ueberschrieben werden'] }),
    )
    expect(draft.clauses.some((c) => c.kind === 'guard')).toBe(true)
  })

  it('recognises ZH negation cue ("不得") as a guard', () => {
    const draft = annotationToRequirements(ann({ assumptions: ['不得删除记录'] }))
    expect(draft.clauses.some((c) => c.kind === 'guard')).toBe(true)
  })

  it('emits exactly 3 TODO clauses for all-empty annotation, each with kind "todo"', () => {
    const draft = annotationToRequirements(
      ann({ title: 'X', description: '', nodeNotes: [], assumptions: [] }),
    )
    const todos = draft.clauses.filter((c) => c.kind === 'todo')
    expect(todos).toHaveLength(3)
    expect(todos.every((c) => c.kind === 'todo')).toBe(true)
    expect(todos.every((c) => c.text.includes('**TODO (needs human input)**'))).toBe(true)
  })

  it('falls back to "the system" as subject when title is empty, and story contains the TODO marker', () => {
    const draft = annotationToRequirements(ann({ title: '', description: 'do work' }))
    expect(draft.clauses[0].text).toBe('While active, the system shall realise do work.')
    expect(draft.story).toContain('**TODO (needs human input)**')
  })

  it('builds a User Story matching "As a stakeholder, I want ..., so that ...."', () => {
    const draft = annotationToRequirements(ann({ title: 'Relay', description: 'handoff' }))
    expect(draft.story).toBe('As a stakeholder, I want Relay, so that handoff.')
  })

  it('invest field contains "INVEST check"', () => {
    const draft = annotationToRequirements(ann({ title: 'Relay', description: 'handoff' }))
    expect(draft.invest).toMatch(/INVEST check/)
  })

  it('orders clauses: description first, then node-note clauses, then assumption clauses', () => {
    const draft = annotationToRequirements(
      ann({ description: 'd', nodeNotes: ['n'], assumptions: ['a'] }),
    )
    expect(draft.clauses.map((c) => c.kind)).toEqual(['ubiquitous', 'event', 'ubiquitous'])
  })

  it('is reproducible — identical input yields a deeply-equal result on two calls', () => {
    const input = ann({
      title: 'Relay',
      description: 'handoff',
      nodeNotes: ['a', 'b'],
      assumptions: ['never lose data'],
    })
    expect(annotationToRequirements(input)).toEqual(annotationToRequirements(input))
  })
})

// The fallback here and the frontend's mock path must produce the same requirements, so the two
// copies must not drift. Compared as source, comments and blank lines aside, from `EarsKind` to the
// end of the transform; the frontend's `draftToMarkdown` is the one intentional extra (see ears.ts).
describe('annotationToRequirements parity with the frontend copy', () => {
  function code(path: string, end?: string): string {
    const src = readFileSync(path, 'utf8')
    const from = src.indexOf('export type EarsKind')
    const to = end === undefined ? src.length : src.indexOf(end)
    expect(from).toBeGreaterThanOrEqual(0)
    expect(to).toBeGreaterThan(from)
    return src
      .slice(from, to)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('//'))
      .join('\n')
  }

  it('matches frontend/src/diagram/annotationToRequirements.ts line for line', () => {
    const frontend = join(__dirname, '../../../frontend/src/diagram/annotationToRequirements.ts')
    expect(code(join(__dirname, 'ears.ts'))).toBe(code(frontend, 'export function draftToMarkdown'))
  })
})
