import * as doctypes from './erpnext-doctypes'

const { ERPNEXT_DOCTYPES_USED, ERPNEXT_DOCTYPES_WRITTEN } = doctypes

describe('erpnext-doctypes', () => {
  it('lists the core doctypes without duplicates', () => {
    for (const d of ['HD Ticket', 'HD Article', 'HD Article Category', 'File', 'ToDo']) {
      expect(ERPNEXT_DOCTYPES_USED).toContain(d)
    }
    expect(new Set(ERPNEXT_DOCTYPES_USED).size).toBe(ERPNEXT_DOCTYPES_USED.length)
  })

  it('equals the set of all string exports', () => {
    const strings = Object.values(doctypes).filter(
      (v: unknown): v is string => typeof v === 'string',
    )
    expect([...ERPNEXT_DOCTYPES_USED].sort()).toEqual([...strings].sort())
  })

  it('writes a subset of the used doctypes, including tickets and comments', () => {
    for (const d of ERPNEXT_DOCTYPES_WRITTEN) expect(ERPNEXT_DOCTYPES_USED).toContain(d)
    expect(ERPNEXT_DOCTYPES_WRITTEN.has('HD Ticket')).toBe(true)
    expect(ERPNEXT_DOCTYPES_WRITTEN.has('HD Ticket Comment')).toBe(true)
  })

  it('writes exactly these doctypes', () => {
    expect([...ERPNEXT_DOCTYPES_WRITTEN].sort()).toEqual([
      'File',
      'HD Ticket',
      'HD Ticket Activity',
      'HD Ticket Comment',
      'ToDo',
    ])
  })
})
