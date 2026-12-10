import { standInExecutorsSource } from './attribution'

describe('standInExecutorsSource', () => {
  it('hands back the fixed answer regardless of what it is asked about', async () => {
    const source = standInExecutorsSource({ known: true, executors: ['module-agent-7'] })
    expect(await source('grp/proj', '11')).toEqual({ known: true, executors: ['module-agent-7'] })
    expect(await source('other/repo', '999')).toEqual({
      known: true,
      executors: ['module-agent-7'],
    })
  })

  it('is wired in as "no reader yet" honestly — known: false, never an empty list', async () => {
    const source = standInExecutorsSource({ known: false })
    const read = await source('grp/proj', '11')
    expect(read).toEqual({ known: false })
    // `known: false` must not be mistaken for `known: true, executors: []` by a caller that only
    // checks truthiness of `executors` — the whole point of the sum type.
    expect('executors' in read).toBe(false)
  })
})
