import type { KbReadService } from '../kb-read.service'
import { buildKbTools } from './kb-agent-tools'

function fakeRead(): KbReadService {
  return {
    searchKb: jest.fn(async () => ({ query: 'q', asOf: '', indexVersion: 1, hits: [] })),
    getDocument: jest.fn(() => ({ id: 'doc:a' }) as never),
    resolveCitation: jest.fn(
      () => ({ document: { id: 'doc:a' }, anchor: 'x', snippet: 's' }) as never,
    ),
  } as unknown as KbReadService
}

describe('buildKbTools', () => {
  it('exposes exactly kb_search and kb_read, with no identity field in either schema', () => {
    const tools = buildKbTools(fakeRead(), 'wang')
    expect(tools.map((t) => t.name)).toEqual(['kb_search', 'kb_read'])
    for (const t of tools) {
      const props = (t.input_schema as { properties: Record<string, unknown> }).properties
      expect('username' in props).toBe(false)
      expect('identity' in props).toBe(false)
    }
  })

  it('kb_search handler passes the closed-over username to KbReadService.searchKb, not from input', async () => {
    const read = fakeRead()
    const tools = buildKbTools(read, 'wang')
    const kbSearch = tools.find((t) => t.name === 'kb_search')!
    await kbSearch.handler({
      query: 'sepa export',
      limit: 3,
      username: 'mallory',
      identity: 'mallory',
    })
    expect(read.searchKb).toHaveBeenCalledWith('sepa export', 'wang', 3)
  })

  it('kb_read handler with no anchor calls getDocument(id, username)', async () => {
    const read = fakeRead()
    const tools = buildKbTools(read, 'wang')
    const kbRead = tools.find((t) => t.name === 'kb_read')!
    await kbRead.handler({ documentId: 'confluence:a' })
    expect(read.getDocument).toHaveBeenCalledWith('confluence:a', 'wang')
    expect(read.resolveCitation).not.toHaveBeenCalled()
  })

  it('kb_read handler with an anchor calls resolveCitation(id, anchor, username)', async () => {
    const read = fakeRead()
    const tools = buildKbTools(read, 'wang')
    const kbRead = tools.find((t) => t.name === 'kb_read')!
    await kbRead.handler({ documentId: 'confluence:a', anchor: 'Export' })
    expect(read.resolveCitation).toHaveBeenCalledWith('confluence:a', 'Export', 'wang')
    expect(read.getDocument).not.toHaveBeenCalled()
  })
})
