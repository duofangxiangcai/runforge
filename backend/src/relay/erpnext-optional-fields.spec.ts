import { FrappeStatusError } from '../core/connectors/frappe'
import { OptionalHdFields } from './erpnext-optional-fields'

// The two project fields are custom fields an ERPNext admin adds once (design record 2026-11-04,
// §5.1). A list read naming a column the instance lacks fails as a whole, so an instance without them
// must still be read, with the two fields empty, rather than losing every ticket.
describe('OptionalHdFields', () => {
  const unknown = new FrappeStatusError(
    500,
    "ERPNext 500: (1054, \"Unknown column 'custom_project' in 'field list'\")",
  )

  it('asks for the optional fields beside the required ones', async () => {
    const list = jest.fn(async (fields: string[]) => fields.map((f) => ({ name: f })))
    const rows = await new OptionalHdFields(['custom_project']).list(['name'], list)
    expect(list).toHaveBeenCalledWith(['name', 'custom_project'])
    expect(rows).toHaveLength(2)
  })

  it('reads again without them when the instance refuses one by name, and remembers it', async () => {
    let now = 0
    const fields = new OptionalHdFields(['custom_project', 'custom_line'], () => now)
    const list = jest
      .fn<Promise<unknown[]>, [string[]]>()
      .mockRejectedValueOnce(unknown)
      .mockResolvedValue([{ name: '1' }])
    await expect(fields.list(['name'], list)).resolves.toEqual([{ name: '1' }])
    expect(list.mock.calls[1][0]).toEqual(['name'])
    await fields.list(['name'], list)
    expect(list.mock.calls[2][0]).toEqual(['name'])
    // An hour later the instance is asked again: the admin may have added the fields.
    now = 60 * 60_000
    await fields.list(['name'], list)
    expect(list.mock.calls[3][0]).toEqual(['name', 'custom_project', 'custom_line'])
  })

  // Review round 3: Frappe does not always name the field. Its error envelope can carry only the
  // exception class, or no exception text at all (the client then reports the status text), so the
  // generic unknown-column and field-permission shapes count as "a field is missing" too. Unverified
  // against cids-erpnext: the shapes are Frappe's documented ones, not observed there.
  it.each([
    [
      'a DataError naming no field',
      'ERPNext 417: frappe.exceptions.DataError: Field not permitted in query',
    ],
    ['a bare ValidationError status', 'ERPNext 417: EXPECTATION FAILED'],
    [
      'an unknown column without its name',
      'ERPNext 500: OperationalError: (1054, "Unknown column in \'field list\'")',
    ],
    [
      'a PermissionError about a field',
      'ERPNext 403: frappe.exceptions.PermissionError: field not permitted',
    ],
  ])('reads again without them on %s, once that read succeeds', async (_what, message) => {
    const status = Number(/ERPNext (\d+)/.exec(message)![1])
    const fields = new OptionalHdFields(['custom_project'], () => 0)
    const list = jest
      .fn<Promise<unknown[]>, [string[]]>()
      .mockRejectedValueOnce(new FrappeStatusError(status, message))
      .mockResolvedValue([{ name: '1' }])
    await expect(fields.list(['name'], list)).resolves.toEqual([{ name: '1' }])
    await fields.list(['name'], list)
    expect(list.mock.calls.map((c) => c[0])).toEqual([
      ['name', 'custom_project'],
      ['name'],
      ['name'],
    ])
  })

  it('remembers nothing when the read without them fails too', async () => {
    const fields = new OptionalHdFields(['custom_project'])
    const generic = new FrappeStatusError(417, 'ERPNext 417: EXPECTATION FAILED')
    const down = new FrappeStatusError(502, 'ERPNext 502: bad gateway')
    const list = jest
      .fn<Promise<unknown[]>, [string[]]>()
      .mockRejectedValueOnce(generic)
      .mockRejectedValueOnce(down)
      .mockResolvedValue([])
    await expect(fields.list(['name'], list)).rejects.toBe(down)
    await fields.list(['name'], list)
    expect(list.mock.calls[2][0]).toEqual(['name', 'custom_project'])
  })

  it('passes a PermissionError that is about no field through unchanged', async () => {
    const denied = new FrappeStatusError(403, 'ERPNext 403: frappe.exceptions.PermissionError')
    const list = jest.fn().mockRejectedValue(denied)
    await expect(new OptionalHdFields(['custom_project']).list(['name'], list)).rejects.toBe(denied)
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('passes any other failure through, so an outage never reads as an empty field', async () => {
    const outage = new FrappeStatusError(502, 'ERPNext 502: bad gateway')
    const list = jest.fn().mockRejectedValue(outage)
    await expect(new OptionalHdFields(['custom_project']).list(['name'], list)).rejects.toBe(outage)
    expect(list).toHaveBeenCalledTimes(1)
  })
})
