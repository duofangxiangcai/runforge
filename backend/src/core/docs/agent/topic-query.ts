// The query the change lane searches the knowledge base with, derived from the request a person
// typed. Pure: no model call and no second round trip per request, so the rule is exercised against
// the sentences that actually missed rather than against a model's mood.
//
// WHY IT EXISTS. `look` handed the request VERBATIM to `searchKb`, and a request as a person writes
// one is several sentences long. MEASURED against the running deployment, read-only:
//
//   * a 692 character request about the `de.example.paradise.utils` library family returned five hits
//     over four documents, none of them the page the request quotes, while the same subject in 21
//     characters returned that page in every slot and in 98 characters in four of five;
//   * a removal naming "our coding guidelines page" returned four REACH-B2C pages, while the two
//     words `coding guidelines` returned `guidelines/coding-guidelines` at the top.
//
// So the length of the input decided retrieval, not its content. The retrieval ranks two legs and
// cuts at `limit` with no threshold anywhere (`relevance.ts` carries that measurement), which is
// why a long query does not come back empty: it comes back with the wrong five. The relevance round
// then discards all of them, the coverage flips to `not-documented`, and the request is answered as
// though the knowledge base held nothing about a topic it holds a page about.
//
// WHY NOT `multiQuerySearch`, which the answer lane uses. Measured on the same two requests: its
// `queryVariants` splits clauses on the CJK punctuation set plus `;` and newline and never on `.`,
// and its keyword form strips 22 stopwords, so a multi-sentence English request yields two variants
// that are both still the whole request, and both return the same unrelated pages. It would spend
// several searches to miss the same page.
//
// WHAT THIS IS NOT. It is a reading of how documentation requests are written, not a parse of
// English, and it is deliberately small. The patterns below are word-boundary based, so they are
// English and German only; a Chinese request falls through to the keyword form, which shortens it
// just the same. Every branch has a case in `topic-query.spec.ts` taken from a request that was
// really sent.

// Below this the request IS already the size of a query and is searched exactly as the person typed
// it. The boundary is the measurement above and not a round number: 98 characters of the same
// subject still returned the page four times out of five, so only a long request is cut down and a
// short one keeps today's behaviour.
export const MAX_QUERY_CHARS = 90
const MAX_QUERY_WORDS = 10
// How far back the subject can reach in front of its head noun. Four words carry "the old
// kube-cockpit deployment page" and stop well short of the half sentence in front of it.
const MAX_HEAD_WORDS = 5

// The heads a documentation request names its subject by. SMALL, and `guide` is missing on
// purpose: "the external style guide" is the material a removal talks about, so reading it as the
// head named the style guide as the topic of a request about the coding guidelines page.
const HEAD = 'documentation|dokumentation|pages?|docs?|articles?|seiten?'

// The connectors that turn the head around: after one of these the subject follows the head
// ("the knowledge page ABOUT the utils family"), without one it precedes it ("our coding
// guidelines page").
const AFTER_HEAD = new Set(['about', 'on', 'for', 'of', 'regarding', 'über', 'zu', 'zur', 'zum'])

// Where a captured phrase ends. These are the words that start the SENTENCE'S claim rather than
// continuing its subject, so "the utils library family is too thin" keeps the family and drops the
// verdict on it.
const PHRASE_END = new Set([
  'is',
  'are',
  'was',
  'were',
  'has',
  'have',
  'had',
  'does',
  'do',
  'did',
  'should',
  'must',
  'will',
  'would',
  'can',
  'could',
  'so',
  'that',
  'which',
  'who',
  'because',
  'and',
  'but',
  'then',
  'it',
  'they',
  'we',
  'i',
  'ist',
  'sind',
  'war',
  'waren',
  'hat',
  'haben',
  'soll',
  'muss',
  'wird',
  'werden',
  'und',
  'aber',
  'weil',
])

// Where a phrase captured BACKWARDS from its head stops: the preposition, conjunction or verb in
// front of the subject. "remove the copied style guide block FROM the coding guidelines page" keeps
// the four words after `from` and not the block the sentence is removing.
const PHRASE_START = new Set([
  'from',
  'in',
  'on',
  'at',
  'into',
  'onto',
  'with',
  'about',
  'for',
  'to',
  'of',
  'and',
  'or',
  'but',
  'that',
  'which',
  'please',
  'remove',
  'delete',
  'drop',
  'add',
  'extend',
  'update',
  'write',
  'change',
  'rewrite',
  'document',
  'aus',
  'von',
  'über',
  'bitte',
  'entferne',
  'lösche',
  'ergänze',
  'schreibe',
])

// Dropped off the FRONT of a captured phrase: they point at the subject without naming it.
const LEAD_DROP = new Set([
  'the',
  'a',
  'an',
  'our',
  'my',
  'your',
  'their',
  'its',
  'his',
  'her',
  'this',
  'that',
  'these',
  'those',
  'existing',
  'current',
  'whole',
  'entire',
  'old',
  'same',
  'main',
  'knowledge',
  'wiki',
  'der',
  'die',
  'das',
  'ein',
  'eine',
  'unser',
  'unsere',
  'unseren',
  'diese',
  'dieser',
  'dieses',
  'alte',
])

// The keyword form's stopwords. Deliberately tiny, for the reason `multi-query.ts` gives about its
// own: stripping too much hurts more than it helps, and this form only runs when no head was found.
const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'of',
  'to',
  'in',
  'on',
  'for',
  'and',
  'or',
  'is',
  'are',
  'we',
  'i',
  'our',
  'my',
  'it',
  'its',
  'this',
  'that',
  'please',
  'would',
  'like',
  'der',
  'die',
  'das',
  'ein',
  'eine',
  'und',
  'oder',
  'ist',
  'sind',
  'wir',
  'bitte',
])

// A clause ends, and `de.example.paradise.utils` is the whole reason the dot is qualified: cutting at
// every '.' splits the one token that finds the page.
// The CJK full-width marks are written as escapes: U+3002 U+FF0C U+3001 U+FF1B U+FF1A U+FF01 U+FF1F.
const CLAUSE_BREAK = /[,;:!?\n]|\.(?=\s|$)|[\u3002\uff0c\u3001\uff1b\uff1a\uff01\uff1f]/
const SENTENCE_BREAK = /[!?\n]|\.(?=\s|$)|[\u3002\uff01\uff1f]/

// A name a corpus page is titled by: a dotted group id, a hyphenated artefact, a snake-cased
// module. High signal and worth carrying into the query on its own.
//
// Tried only where a run of letters and digits begins (the lookbehind), skipping its leading digits
// to the first letter, and the identifier proper is group 1. That finds exactly what the plain
// `[A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)+` finds: a start further inside the same run reaches
// the same separator and so succeeds or fails with it. But it costs one pass per run instead of one
// per letter, which on a long unbroken run was quadratic.
const IDENTIFIER = /(?<![A-Za-z0-9])\d*([A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)+)/
// The same shape, once, to collect them all. A second regex rather than a `g` flag on the one
// above: a global regex carries `lastIndex` between calls, so the same word answers `test` yes and
// then no, and a subject that already names its identifier would get a second one appended to it
// every other request.
const IDENTIFIERS = new RegExp(IDENTIFIER.source, 'g')
const NOT_AN_IDENTIFIER = new Set(['e.g', 'i.e', 'z.b', 'd.h', 'etc'])

// A page title the request quotes. Capped hard, because a request also quotes snippets, and a
// quoted paragraph is the long query this module exists to avoid.
const QUOTED = /[“"„]([^“”"„\n]{2,60})[”"“]|`([^`\n]{2,60})`/

const WORD_CHAR = /[\p{L}\p{N}]/u

// The word without the punctuation around it, lower-cased. A scan from both ends over code points
// rather than `/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu`, which re-scans a long run of punctuation from
// every start position before failing at the end anchor.
function bare(word: string): string {
  const chars = Array.from(word)
  let start = 0
  let end = chars.length
  while (start < end && !WORD_CHAR.test(chars[start])) start++
  while (end > start && !WORD_CHAR.test(chars[end - 1])) end--
  return chars.slice(start, end).join('').toLowerCase()
}

function words(text: string): string[] {
  return text.split(/\s+/).filter((word) => word.length > 0)
}

function firstClause(text: string): string {
  const at = text.search(CLAUSE_BREAK)
  return (at === -1 ? text : text.slice(0, at)).trim()
}

function firstSentence(text: string): string {
  const at = text.search(SENTENCE_BREAK)
  return (at === -1 ? text : text.slice(0, at)).trim()
}

// Scanned with a copy that carries the `g` flag rather than character by character: fed one
// character at a time, `\.(?=\s|$)` sees the end of the string as the end of a sentence, and every
// dot of `de.example.paradise.utils` would end a clause.
function lastClause(text: string): string {
  const breaks = new RegExp(CLAUSE_BREAK.source, 'gu')
  let cut = 0
  let found = breaks.exec(text)
  while (found !== null) {
    cut = found.index + found[0].length
    found = breaks.exec(text)
  }
  return text.slice(cut).trim()
}

// The determiners in front of the subject, and "the knowledge base" as a PAIR: `base` on its own is
// a word a topic may start with, while "knowledge base" is only ever where the person says the page
// lives.
function trimLead(taken: readonly string[]): string[] {
  const out = [...taken]
  while (out.length > 0) {
    const first = bare(out[0])
    if (first === 'knowledge' && bare(out[1] ?? '') === 'base') {
      out.splice(0, 2)
      continue
    }
    if (!LEAD_DROP.has(first)) break
    out.shift()
  }
  return out
}

function forwardPhrase(rest: string): string[] {
  const taken: string[] = []
  for (const word of words(firstClause(rest))) {
    if (PHRASE_END.has(bare(word)) || taken.length >= MAX_QUERY_WORDS) break
    taken.push(word)
  }
  return trimLead(taken)
}

function backwardPhrase(before: string): string[] {
  const all = words(lastClause(before))
  const taken: string[] = []
  for (let i = all.length - 1; i >= 0 && taken.length < MAX_HEAD_WORDS; i--) {
    if (PHRASE_START.has(bare(all[i]))) break
    taken.unshift(all[i])
  }
  return trimLead(taken)
}

// The lazy first group is what makes it the FIRST head and not any of them.
const HEAD_AT = new RegExp(`^([\\s\\S]*?)\\b(?:${HEAD})\\b([\\s\\S]*)$`, 'i')

// The subject around the first head the request names. One head and one decision, rather than one
// pattern per direction racing each other: a request that says "our coding guidelines page in the
// wiki" and mentions "the documentation about deployment" three sentences later is about the first.
function headPhrase(text: string): string[] {
  const at = HEAD_AT.exec(text)
  if (at === null) return []
  const rest = at[2]
  const after = words(rest)[0]
  return after !== undefined && AFTER_HEAD.has(bare(after))
    ? forwardPhrase(rest.slice(rest.indexOf(after) + after.length))
    : backwardPhrase(at[1])
}

function quotedPhrase(text: string): string[] {
  const found = QUOTED.exec(text)
  const quoted = found === null ? '' : (found[1] ?? found[2]).trim()
  const taken = words(quoted)
  return taken.length > 0 && taken.length <= 8 ? taken : []
}

// A quoted title and the subject around the head noun, in ONE query, rather than the quote deciding
// the query on its own.
//
// WHY IT IS NOT THE QUOTE ALONE ANY MORE. A quote is a strong signal that the words between the
// marks are a title, and it is NOT a signal about WHOSE title. MEASURED (f6-removal run 2, E1 and
// E2): "The SepaBox documentation is too thin on the bank handover formats. Please add a sentence
// saying that the linked Confluence page "Unterstuetzte Bankuebergabeformate" is the maintained
// source for the XSDs ..." quotes the page it wants LINKED, which lives in a foreign system, and
// names the page it is about through its head noun. Read-only against the running deployment, the
// quoted title alone returned five chunks of marketing and swaggerui at the fusion floor and no
// SepaBox hit at all, while the head phrase returned `projects/sepabox/sepabox` in every slot; the
// two together return that page in five of five. With nothing about the topic retrieved, coverage
// flips to not-documented and the lane drafts a NEW page that repeats a section of the page it
// never saw, which is the copy the placement ruling exists to prevent, reached through retrieval.
//
// The quote goes FIRST because it is still the more likely title and `cap` cuts from the end. Words
// are compared on their bare form, so "our "Rollout tracking" documentation page", where the head
// phrase is the quote with its quotation marks still attached, stays the one clean phrase it was
// instead of being searched twice. What the head phrase carries besides the subject it carries here
// too: it is the very derivation this module already searches on its own whenever a request quotes
// nothing, and `cap` bounds the two of them together.
//
// NOT the keyword form as well: that one runs when the request names no subject at all, and mixing
// a sentence's leftovers into a query that already has a subject rebuilds the long query this
// module exists to cut down.
function bothSubjects(quoted: readonly string[], head: readonly string[]): string[] {
  const out = [...quoted]
  const seen = new Set(out.map(bare))
  for (const word of head) {
    const plain = bare(word)
    if (seen.has(plain)) continue
    seen.add(plain)
    out.push(word)
  }
  return out
}

function keywordsOf(text: string): string[] {
  const kept: string[] = []
  for (const word of words(text)) {
    const plain = bare(word)
    if (plain.length === 0 || STOPWORDS.has(plain)) continue
    kept.push(plain)
    if (kept.length >= MAX_QUERY_WORDS) break
  }
  return kept
}

// The first CLAUSE when it carries enough to search with, and the first sentence otherwise. The
// clause is the better half of the two: a request states its subject and then what is wrong with
// it, and the comma is usually where the second half begins. But a clause is also "Hi" and "Quick
// one", and three keywords is where a fragment stops being one.
function keywordPhrase(text: string): string[] {
  const clause = keywordsOf(firstClause(text))
  return clause.length >= 3 ? clause : keywordsOf(firstSentence(text))
}

function identifiersIn(text: string): string[] {
  return Array.from(text.matchAll(IDENTIFIERS), (m) => m[1]).filter(
    (found) => found.length >= 5 && !NOT_AN_IDENTIFIER.has(found.toLowerCase()),
  )
}

function cap(taken: readonly string[]): string {
  const out: string[] = []
  for (const word of taken.slice(0, MAX_QUERY_WORDS)) {
    if ([...out, word].join(' ').length > MAX_QUERY_CHARS) break
    out.push(word)
  }
  return out.join(' ')
}

/**
 * The short query one request is searched with.
 *
 * A request that is already query-sized comes back exactly as it was typed. A longer one is cut
 * down to its subject: the page title it quotes AND the phrase around the head noun it names ("the
 * knowledge PAGE about X", "our X PAGE"), or, when it names neither, the keywords of its first
 * sentence. The first identifier the request carries is appended when the subject holds none,
 * because that is what a corpus page is titled by and it is the one token that measurably found the
 * page on its own.
 *
 * Never empty for a request that is not blank: a derivation that came out with nothing falls back
 * to the request itself, so this can make retrieval different but never impossible. A blank request
 * never reaches here, `admitRequest` refuses it one step earlier.
 */
export function topicQueryOf(prompt: string): string {
  const text = prompt.trim().replace(/\s+/g, ' ')
  if (text.length <= MAX_QUERY_CHARS) return text

  const titled = bothSubjects(quotedPhrase(text), headPhrase(text))
  const subject = titled.length > 0 ? titled : keywordPhrase(text)

  // Appended and not prepended: the subject is what the person called the page, and the identifier
  // is the name the corpus files it under. Both in one query is what the 98 character form that
  // found the page four times out of five looked like.
  const named = subject.some((word) => IDENTIFIER.test(word))
  const identifier = named ? undefined : identifiersIn(text)[0]

  const query = cap(identifier === undefined ? subject : [...subject, identifier])
  return query.length > 0 ? query : text
}
