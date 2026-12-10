import { describe, expect, it } from 'vitest'
import type { KbDocument } from './contract'
import { MockKnowledgeBase } from './mockProvider'

describe('MockKnowledgeBase (offline, deterministic provider)', () => {
  const kb = new MockKnowledgeBase()

  it('browses a source → document tree', async () => {
    const tree = await kb.browse()
    expect(tree.length).toBeGreaterThan(0)
    expect(tree.every((n) => n.type === 'source')).toBe(true)
    const docs = tree.flatMap((n) => n.children ?? [])
    expect(docs.length).toBeGreaterThan(0)
    expect(docs.every((d) => d.type === 'document' && d.documentId)).toBe(true)
  })

  it('returns trilingual documents with provenance, and rejects unknown ids', async () => {
    const doc = await kb.getDocument('static:standards/git-convention')
    expect(doc.title.zh).toBe('Git 提交规范')
    expect(doc.body.de).toBeTruthy()
    expect(doc.body.en).toBeTruthy()
    expect(doc.body.zh).toBeTruthy()
    expect(doc.translations.en).toBe('authoritative')
    expect(doc.translations.de).toBe('ai-generated')
    await expect(kb.getDocument('nope')).rejects.toThrow()
  })

  it('searches cross-lingually with citations (a query finds matching sections)', async () => {
    const result = await kb.search('sepa mandate')
    expect(result.chunks.length).toBeGreaterThan(0)
    expect(result.chunks[0].ref.documentId).toContain('sepa')
    expect(result.chunks[0].ref.anchor).toBeTruthy()
    // Deterministic: the same query yields the same ranking.
    const again = await kb.search('sepa mandate')
    expect(again.chunks.map((c) => c.ref.anchor)).toEqual(result.chunks.map((c) => c.ref.anchor))
  })

  it('returns no hits for an empty query', async () => {
    expect((await kb.search('   ')).chunks).toEqual([])
  })

  it('resolves every search citation to a real document + anchor (grounding guarantee)', async () => {
    const result = await kb.search('nightly run export')
    for (const hit of result.chunks) {
      const resolved = await kb.resolveCitation(hit.ref)
      expect(resolved.document.id).toBe(hit.ref.documentId)
      expect(resolved.anchor).toBe(hit.ref.anchor)
      expect(resolved.snippet).toBeTruthy()
    }
  })

  it('rejects a citation whose anchor does not exist', async () => {
    await expect(
      kb.resolveCitation({ documentId: 'static:standards/git-convention', anchor: 'No Such' }),
    ).rejects.toThrow()
  })
})

describe('MockKnowledgeBase sectioning and cross-lingual scoring', () => {
  function doc(body: KbDocument['body']): KbDocument {
    return {
      id: 'test:doc',
      source: 'static',
      contentType: 'markdown',
      sourceLang: 'en',
      title: { de: 'Titel', en: 'Title', zh: 'Title' },
      body,
      translations: {},
    }
  }

  it('does not treat a # line inside a fenced block as a heading', async () => {
    const kb = new MockKnowledgeBase([
      doc({ en: ['## Setup', '```bash', '# install the zeppelin', 'npm ci', '```'].join('\n') }),
    ])
    const { chunks } = await kb.search('zeppelin')
    expect(chunks.map((c) => c.ref.anchor)).toEqual(['Setup'])
    await expect(
      kb.resolveCitation({ documentId: 'test:doc', anchor: 'install the zeppelin' }),
    ).rejects.toThrow(/not resolvable/)
  })

  it('does not score a translation against a section it cannot be aligned with', async () => {
    // The German body has one more section than the English source, so ordinal pairing would score
    // the German "Ausnahmen" text against the English "Run" anchor.
    const kb = new MockKnowledgeBase([
      doc({
        en: ['## Intro', 'hello', '## Run', 'nightly'].join('\n'),
        de: ['## Intro', 'hallo', '## Ausnahmen', 'quokka', '## Lauf', 'nachts'].join('\n'),
      }),
    ])
    const { chunks } = await kb.search('quokka')
    expect(chunks).toEqual([])
  })
})
