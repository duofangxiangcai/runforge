// The local multilingual embedding model (DESIGN-0014-C §Technology — local multilingual model;
// LOCAL-ONLY). This is the deterministic *mock* of the self-hosted model: no model cloud, no network,
// content never leaves the process. The **same** model embeds ingestion chunks and live queries
// (step 1 of hybrid search), so query and document vectors share a space.
//
// How it mocks "semantic, cross-lingual": tokenize → fold German umlauts and 'ß' to the ASCII
// transcription of the same word → fold a small DE/EN/ZH alias table to a canonical token (so
// 'Rechnung' / '发票' / 'invoice' collide on one dimension — the cross-lingual leg) → hash each token
// into a fixed-dimension bag → L2-normalize. Cosine similarity then rewards shared (cross-lingual)
// terms. A real model swaps this class out; the vector contract (number[DIM]) is the same, so the
// index and search code are untouched.

export const EMBEDDING_DIM = 64

// Canonical cross-lingual terms: each surface form folds to one token so a DE query matches a ZH/EN
// document on the shared concept. Deliberately tiny — it demonstrates the cross-lingual data path the
// real multilingual model provides, it is not a translation table.
//
// A Map, not an object literal, because the keys are arbitrary words out of the corpus: an object
// lookup walks the prototype chain, so `ALIASES['constructor']` answered with `Object` — a FUNCTION,
// which is truthy, so it was pushed as a "token" and the next `token.charCodeAt` threw. One markdown
// file containing the word constructor aborted the whole source's pull (`KB source 'gitlab' failed —
// skipped this pull`), and since `commit()` never ran, every later refresh re-ran the same full pull
// into the same abort. `constructor` is the only such key that survives `toLowerCase()` — the other
// Object.prototype members are camelCase — which is precisely why this went unnoticed until a corpus
// full of code documentation arrived. A Map has no prototype keys, so the class of bug is gone rather
// than this one instance of it being patched.
const CROSSLINGUAL_ALIASES = new Map<string, string>([
  ['rechnung', 'invoice'],
  ['发票', 'invoice'],
  ['invoice', 'invoice'],
  ['lastschrift', 'sepa'],
  ['sepa', 'sepa'],
  ['直接借记', 'sepa'],
  ['abrechnung', 'billing'],
  ['billing', 'billing'],
  ['结算', 'billing'],
  ['zusammenführung', 'merge'],
  ['merge', 'merge'],
  ['合并', 'merge'],
  ['wissensdatenbank', 'knowledge'],
  ['knowledge', 'knowledge'],
  ['知识库', 'knowledge'],
])

// German reaches this corpus in two spellings. The pages are written with umlauts, and people type
// the ASCII transcription wherever the keyboard, a file name or a house rule forbids the characters
// (the live campaign's own request prompts are written that way). MEASURED read-only against the
// running deployment before this fold existed: `GET /api/kb/search?q=Bankuebergabeformate` returned
// five marketing chunks at the 0.0164 fusion floor and no SepaBox hit at all, while
// `q=Bankübergabeformate` returned `projects/sepabox/sepabox#Bankübergabeformate` in the top slot.
// A transliterated term therefore turned a documented topic into an undocumented one, and the
// documentation agent answered "nothing is documented here" and drafted a NEW page repeating the
// section it had not found.
//
// Folded TOWARDS the transcription and not towards the umlaut, so both spellings land on one token
// through a single one-way replacement. An honest 'ue' ('neue', 'Steuer', 'queue') has no umlaut
// form to collide with and comes through unchanged, which is why this direction costs nothing.
//
// A change to what `tokenize` emits is a change to the STORED index: `pgvector-kb-store.ts` builds
// each chunk's `tsv` from these tokens, and its skip-unchanged compares the source content only, so
// a deployment keeps the lexemes it already has until an operator re-indexes. That step is written
// out in that file's `upsert`; without it only the query side folds, and the two sides of the
// lexical leg disagree.
function foldGerman(word: string): string {
  return word
    .replaceAll('ä', 'ae')
    .replaceAll('ö', 'oe')
    .replaceAll('ü', 'ue')
    .replaceAll('ß', 'ss')
}

// The alias table again, keyed by the FOLDED surface form, and it is the table `tokenize` reads. An
// entry written the way German is written ('zusammenführung') would otherwise become unreachable
// the moment the fold rewrites the incoming word to 'zusammenfuehrung': the table would hold a key
// no token can equal any more. The canonical side is folded too, so the token that is emitted never
// depends on how the entry happened to be spelled. Derived and not re-typed, so the table above
// stays the one place a surface form is added.
const FOLDED_ALIASES = new Map<string, string>(
  [...CROSSLINGUAL_ALIASES].map(([surface, canonical]) => [
    foldGerman(surface),
    foldGerman(canonical),
  ]),
)

// Split on non-letter/digit boundaries, folding each surface form first to its umlaut-free form and
// then through the cross-lingual alias table. A whole run is checked against the table first (so a
// multi-character CJK term like '知识库' folds as a unit); an unrecognised CJK run is then split per
// code point (no whitespace separates CJK words at source) with each character folded individually.
// Lowercased; empties dropped.
//
// Composed to NFC before anything else: an umlaut that arrives decomposed (u + U+0308, which is how
// some sources spell it) would be cut at the run boundary below, because a combining mark is \p{M}
// and not \p{L}, and 'bankübergabeformate' would tokenize as 'banku' + 'bergabeformate'. Composing
// first lets the fold see one character.
export function tokenize(text: string): string[] {
  const out: string[] = []
  const composed = text.normalize('NFC').toLowerCase()
  for (const raw of composed.split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) {
      continue
    }
    const word = foldGerman(raw)
    const folded = FOLDED_ALIASES.get(word)
    if (folded) {
      out.push(folded)
    } else if (/^\p{Script=Han}+$/u.test(word) && word.length > 1) {
      for (const ch of word) {
        out.push(FOLDED_ALIASES.get(ch) ?? ch)
      }
    } else {
      out.push(word)
    }
  }
  return out
}

// Deterministic FNV-1a → a dimension index. Stable across runs/processes (no Math.random), so the
// same text always embeds to the same vector — a precondition for content-hash dedupe being meaningful.
function dimensionOf(token: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0) % EMBEDDING_DIM
}

// multilingual-e5 is asymmetric: a retrieval query and an indexed passage must be embedded with the
// matching prefix ('query: ' / 'passage: ') so the two land in the same space (model card requirement,
// even for non-English text). Real embedders key on this; the offline mock is symmetric and ignores it.
export type EmbedKind = 'query' | 'passage'

export interface Embedder {
  // The output vector length — the module boot guard (`chooseKbStore`) compares this against
  // `KB_PG_VECTOR_DIM` so a mock/e5 mixup (or a swapped model) fails fast instead of silently
  // rejecting every vector at insert time.
  readonly dimension: number
  embed(text: string, kind: EmbedKind): Promise<number[]>
  // Did the most recently **completed** `embed` take a degraded path (TEI unreachable / timed out /
  // non-2xx / wrong-shape body → zero vector → hybrid search silently falls back to lexical-only)?
  //
  // Optional: a deterministic offline mock has no failure path, and a missing method is read as "not
  // degraded" (see KbSearchService). Implementors must set the flag when the call *returns*, not when
  // it starts — a later `embed` resetting it at entry would report "healthy" while a degraded result
  // is still being consumed.
  //
  // CAVEAT (documented, not fixed — the plan's contract table fixes this signature): the signal is
  // per-instance and last-writer-wins, so two concurrent `embed`s on the same instance can cross
  // attribution. KbSearchService owns its own Embedder instance (kb.module builds a separate one for
  // ingest and for the store), so only concurrent *searches* can race, and a wholly unavailable TEI —
  // the case this exists for — degrades every one of them alike.
  lastEmbedDegraded?(): boolean
}

export class MockEmbedder implements Embedder {
  get dimension(): number {
    return EMBEDDING_DIM
  }

  // `kind` is intentionally ignored: the mock is a symmetric token-bag, so query/passage share one space.
  async embed(text: string, _kind?: EmbedKind): Promise<number[]> {
    const vec = new Array<number>(EMBEDDING_DIM).fill(0)
    for (const token of tokenize(text)) {
      vec[dimensionOf(token)] += 1
    }
    return l2normalize(vec)
  }
}

function l2normalize(vec: number[]): number[] {
  let sum = 0
  for (const v of vec) {
    sum += v * v
  }
  const norm = Math.sqrt(sum)
  if (norm === 0) {
    return vec
  }
  return vec.map((v) => v / norm)
}

// Cosine similarity of two unit (or non-unit) vectors. Both unit → this is the dot product. Returns 0
// when either side is the zero vector. Used as the vector-ANN score in hybrid search.
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) {
    return 0
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}
