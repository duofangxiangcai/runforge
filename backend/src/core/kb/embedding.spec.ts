import { cosineSimilarity, EMBEDDING_DIM, MockEmbedder, tokenize } from './embedding'

describe('tokenize', () => {
  it('lowercases and splits on non-word boundaries', () => {
    expect(tokenize('SEPA mandate, export!')).toEqual(['sepa', 'mandate', 'export'])
  })

  it('splits a CJK run into per-character tokens', () => {
    expect(tokenize('知识库')).toEqual(['knowledge'])
  })

  it('folds DE / EN / ZH surface forms to one cross-lingual token', () => {
    expect(tokenize('Rechnung')).toEqual(['invoice'])
    expect(tokenize('发票')).toEqual(['invoice'])
    expect(tokenize('invoice')).toEqual(['invoice'])
  })

  // A word that happens to name an Object.prototype member used to come back as the inherited value
  // — `Object` itself, a function — which then blew up in `dimensionOf` and aborted the whole
  // source's pull. Asserted as a word, not as a lookup detail: whatever the alias table is made of,
  // a corpus word must survive tokenization as itself.
  it('treats a prototype member name as an ordinary word', () => {
    expect(tokenize('constructor')).toEqual(['constructor'])
    expect(tokenize('The Constructor of the class')).toEqual([
      'the',
      'constructor',
      'of',
      'the',
      'class',
    ])
  })

  // MEASURED against the running deployment: `q=Bankuebergabeformate` returned five marketing
  // chunks at the fusion floor and no SepaBox hit, `q=Bankübergabeformate` returned the SepaBox
  // section first. The corpus is mostly German and people type both spellings, so the two are one
  // token or half the corpus is unreachable from an ASCII keyboard.
  it('folds a German umlaut and its ASCII transcription to one token', () => {
    expect(tokenize('Bankuebergabeformate')).toEqual(['bankuebergabeformate'])
    expect(tokenize('Bankübergabeformate')).toEqual(['bankuebergabeformate'])
    expect(tokenize('Unterstützte Bankübergabeformate')).toEqual(
      tokenize('Unterstuetzte Bankuebergabeformate'),
    )
    expect(tokenize('Größe Änderung Öffnung')).toEqual(['groesse', 'aenderung', 'oeffnung'])
  })

  it('folds the sharp s the same way', () => {
    expect(tokenize('Straße')).toEqual(['strasse'])
    expect(tokenize('Strasse')).toEqual(['strasse'])
  })

  it('leaves a word that honestly carries "ue" alone', () => {
    // The fold runs one way only, towards the transcription, so there is no umlaut form for these
    // to collide with.
    expect(tokenize('neue Steuer queue')).toEqual(['neue', 'steuer', 'queue'])
  })

  it('reads an umlaut that arrives decomposed as the same one word', () => {
    // u + U+0308. A combining mark is \p{M} and not \p{L}, so without composing first the run
    // boundary would cut the word in two.
    expect(tokenize('Bankübergabeformate'.normalize('NFD'))).toEqual(['bankuebergabeformate'])
  })

  it('keeps an alias entry written with umlauts reachable from both spellings', () => {
    // The fold would otherwise leave 'zusammenführung' in the table as a key no token can equal.
    expect(tokenize('Zusammenführung')).toEqual(['merge'])
    expect(tokenize('Zusammenfuehrung')).toEqual(['merge'])
  })

  it('only ever emits strings', () => {
    const tokens = tokenize('constructor prototype __proto__ toString valueOf hasOwnProperty 发票')
    expect(tokens.every((t) => typeof t === 'string')).toBe(true)
  })
})

describe('MockEmbedder', () => {
  const embedder = new MockEmbedder()

  it('is deterministic — same text → identical vector', async () => {
    expect(await embedder.embed('nightly billing run')).toEqual(
      await embedder.embed('nightly billing run'),
    )
  })

  it('produces a fixed-dimension, L2-normalized vector', async () => {
    const v = await embedder.embed('sepa mandate export')
    expect(v).toHaveLength(EMBEDDING_DIM)
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0))
    expect(norm).toBeCloseTo(1, 6)
  })

  it('embeds empty / symbol-only text to the zero vector', async () => {
    expect(await embedder.embed('   ,.!')).toEqual(new Array(EMBEDDING_DIM).fill(0))
  })

  it('embeds the two spellings of a German term to the same vector', async () => {
    // The vector leg reads the same tokenizer, so the fold has to reach it too: a query typed
    // without umlauts must land where the German page was indexed.
    expect(await embedder.embed('Bankuebergabeformate', 'query')).toEqual(
      await embedder.embed('Bankübergabeformate', 'passage'),
    )
  })

  it('places cross-lingual synonyms near each other (DE↔ZH)', async () => {
    const de = await embedder.embed('Rechnung Abrechnung')
    const zh = await embedder.embed('发票 结算')
    const unrelated = await embedder.embed('merge knowledge')
    expect(cosineSimilarity(de, zh)).toBeCloseTo(1, 6)
    expect(cosineSimilarity(de, unrelated)).toBeLessThan(cosineSimilarity(de, zh))
  })
})

describe('cosineSimilarity', () => {
  it('is 1 for identical vectors and 0 against the zero vector', async () => {
    const v = await new MockEmbedder().embed('billing service wiki')
    expect(cosineSimilarity(v, v)).toBeCloseTo(1, 6)
    expect(cosineSimilarity(v, new Array(EMBEDDING_DIM).fill(0))).toBe(0)
  })
})
