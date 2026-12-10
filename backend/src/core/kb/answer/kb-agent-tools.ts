import type { KbReadService } from '../kb-read.service'

export interface ToolDef {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

export interface KbTool extends ToolDef {
  handler: (input: Record<string, unknown>) => Promise<unknown>
}

// The two tools the agentic loop (Task 8) gives Claude (design 2026-07-14 §4/§3 — mirrors pk:research's
// "locate, don't paraphrase" protocol). Core security property: `username` is a closure variable, never
// a field Claude can see or set in input_schema — buildKbTools is called fresh per request with the
// caller's own identity already resolved (KbController.askStream), so there is no field for a prompt to
// manipulate into "search as someone else."
export function buildKbTools(read: KbReadService, username: string): KbTool[] {
  return [
    {
      name: 'kb_search',
      description:
        'Search the knowledge base by keyword or phrase. Returns ranked matching sections with ' +
        'citation ids (documentId + anchor) you can pass to kb_read.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          limit: { type: 'number', description: 'Max results (default 5)' },
        },
        required: ['query'],
      },
      handler: async (input) => {
        const query = typeof input.query === 'string' ? input.query : ''
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        return read.searchKb(query, username, limit)
      },
    },
    {
      name: 'kb_read',
      description:
        'Read a document from the knowledge base. Pass anchor (from a kb_search result) to read just ' +
        'that section, or omit it to read the whole document.',
      input_schema: {
        type: 'object',
        properties: {
          documentId: { type: 'string', description: 'Document id from a kb_search result' },
          anchor: {
            type: 'string',
            description: 'Optional section anchor from a kb_search result',
          },
        },
        required: ['documentId'],
      },
      handler: async (input) => {
        const documentId = typeof input.documentId === 'string' ? input.documentId : ''
        const anchor = typeof input.anchor === 'string' ? input.anchor : undefined
        return anchor
          ? read.resolveCitation(documentId, anchor, username)
          : read.getDocument(documentId, username)
      },
    },
  ]
}
