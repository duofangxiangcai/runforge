import { planOutcome } from './outcome'

describe('planOutcome (escalate sensitive code · write back the rest)', () => {
  it('escalates a sensitive code result — never an ai-auto write-back', () => {
    const o = planOutcome('test-gen', { kind: 'code', content: 'create table payments' })
    expect(o.kind).toBe('escalate')
    if (o.kind === 'escalate') {
      expect(o.areas.length).toBeGreaterThan(0)
      expect(o.reason).toMatch(/not ai-auto/i)
    }
  })

  it('writes an ordinary code result back as a draft MR note', () => {
    const o = planOutcome('test-gen', { kind: 'code', content: 'add a unit test' })
    expect(o).toMatchObject({ kind: 'writeback', tool: 'gitlab.mr.comment', writeKind: 'draft-mr' })
  })

  it('writes a diagram/requirements result back as an attached artifact on the relay', () => {
    expect(planOutcome('diagram', { kind: 'diagram' })).toMatchObject({
      kind: 'writeback',
      tool: 'erpnext.thread.post',
      writeKind: 'artifact',
    })
    expect(planOutcome('ticket-create-assist', { kind: 'requirements' })).toMatchObject({
      writeKind: 'artifact',
    })
  })

  it('writes a text result back as an agent thread message', () => {
    expect(planOutcome('code-review', { kind: 'text' })).toMatchObject({
      kind: 'writeback',
      tool: 'erpnext.thread.post',
      writeKind: 'thread-message',
    })
  })
})
