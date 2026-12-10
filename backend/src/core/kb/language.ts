import { CONTRACT_LANGS, type ContractLang } from './kb-read'

// Which language one ingested document is written in, decided per DOCUMENT at ingest time.
//
// Until this file existed every GitLab, Confluence and ErpNext document was indexed with a hardcoded
// `sourceLang: 'en'` while the corpus of this deployment is mostly German, so the index stated
// something false about 273 of its 273 GitLab pages and any language-aware retrieval built on that
// field would have been built on a constant. The developer ruled on 2026-09-17: detect the language
// per document at ingest, because which language a source is written in follows the rules of that
// knowledge source rather than one global setting. The detection therefore lives here, as a pure
// function, and each source reader applies it (or overrides it, see `resolveSourceLang`).
//
// Three languages and no more: `ContractLang` is the whole world this repository indexes, reads and
// renders. A detector that could answer "Dutch" would only be able to say it into a field that has
// no room for the answer.
//
// The method is deliberately a stop-word and character profile rather than a dependency: separating
// German, English and Chinese is the easy end of language identification, the corpus is prose with
// code in it (which any n-gram model would have to be told to ignore anyway), and a pure local
// function keeps ingest offline, deterministic and testable against real pages.

export type DetectedLang = ContractLang | 'unknown'

// How much of the document the profile reads. The first kilobytes of a page are its title, its
// purpose and its first section, which is prose in the page's own language; reading further costs
// time on every document of every refresh and changes almost nothing. Cut from the RAW text before
// the markdown is stripped, so the work per document is bounded whatever the page contains.
const SAMPLE_CHARS = 8000

// A page needs this many word tokens before the profile is allowed to answer at all. A stub, a table
// of links or a page that is almost entirely code carries no sentence to profile, and the honest
// answer there is `unknown` rather than whichever list happened to catch one hit.
const MIN_TOKENS = 30

// ... and this many stop-word hits, with this share going to the winner. Both guards exist for the
// same reason: German technical prose is full of English terms and English technical prose quotes
// German identifiers, so a narrow win is noise. 0.6 is a deliberate distance from the 0.5 that a
// coin flip produces.
const MIN_HITS = 8
const MIN_SHARE = 0.6

// Han characters decide Chinese on their own, because a Chinese page shares no stop word with the
// other two lists and would otherwise profile as `unknown`. A ratio and not a count: a German page
// quoting a Chinese product name has a handful of Han characters among thousands of Latin ones,
// while a Chinese page keeps its English identifiers and code and still stays far above this line
// (Han is dense, roughly one character per word).
const MIN_HAN_CHARS = 12
const MIN_HAN_SHARE = 0.1

// Words that occur constantly in one language and are not a word of the other two. Tokens that are
// words in BOTH German and English are left out on purpose, however frequent they are: `in`, `so`,
// `am`, `an`, `all`, `also`, `man`, `war`, `was`, `hat`, `will`, `ein`/`a`. Such a token adds the
// same amount to both sides at best and to the wrong side at worst, and the profile is only as good
// as the tokens it trusts.
// Written as one string per language rather than as an array of quoted strings: the list is data,
// it is read as a list of words, and this way adding a word does not reflow a screenful of diff.
const GERMAN = words(`
  aber auch auf aus bei beim bis das dann dass dem den denn der des diese dieser dieses durch
  eine einem einen einer eines für gegen hier ihre immer ist jede jeder kann kein keine können
  muss müssen nach nicht noch nur oder ohne schon sein seine sich sie sind soll sollen sondern
  sowie über unter und vom von vor weil wenn werden wie wird wurde wurden zum zur
`)

const ENGLISH = words(`
  about after any are because been before being both but can could does each every from has have
  how into its must not of only other rather same should some such than that the their them then
  there these they this those through to use used using what when where which while who whose why
  with would
`)

function words(list: string): Set<string> {
  return new Set(list.trim().split(/\s+/))
}

// Umlauts and the sharp s are the character half of the profile. They carry half the weight of a
// stop word and are capped, because they are a hint and not a sentence: an English page naming
// `Prüfung` or `Example GmbH` picks a few of them up, a German page picks up dozens.
const GERMAN_CHARS = /[äöüßÄÖÜ]/g
const GERMAN_CHAR_WEIGHT = 0.5
const GERMAN_CHAR_CAP = 8

const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g
const LATIN_LETTER = /[A-Za-zÀ-ÖØ-öø-ÿ]/g
const WORD = /\p{L}+/gu

// The language of one document, or `unknown` when the profile has no business answering. `unknown`
// is a real answer and the reason this function can be trusted: a detector that always names a
// language is the hardcode this replaces, only harder to see.
export function detectLanguage(text: string): DetectedLang {
  const sample = prose(text.slice(0, SAMPLE_CHARS))
  const han = count(sample, HAN)
  const latin = count(sample, LATIN_LETTER)
  if (han >= MIN_HAN_CHARS && han >= (han + latin) * MIN_HAN_SHARE) {
    return 'zh'
  }
  const tokens = sample.toLowerCase().match(WORD) ?? []
  if (tokens.length < MIN_TOKENS) {
    return 'unknown'
  }
  let de = Math.min(count(sample, GERMAN_CHARS), GERMAN_CHAR_CAP) * GERMAN_CHAR_WEIGHT
  let en = 0
  for (const token of tokens) {
    if (GERMAN.has(token)) {
      de += 1
    } else if (ENGLISH.has(token)) {
      en += 1
    }
  }
  const total = de + en
  if (total < MIN_HITS) {
    return 'unknown'
  }
  if (de >= total * MIN_SHARE) {
    return 'de'
  }
  if (en >= total * MIN_SHARE) {
    return 'en'
  }
  return 'unknown'
}

// What a source reader writes into `SourceDocument.sourceLang`, which is the same decision for every
// reader and so is made once, here.
//
// A CONFIGURED language wins outright, and the document is not even profiled. That is the ruling
// read literally: the language a source is written in follows the rules of that source, and a source
// that declares one has stated its rule. It also keeps the detector's mistakes correctable by a
// deployment without a code change, and lets a knowledge base that is single-language by policy say
// so once instead of hoping 300 documents each profile the same way.
//
// `fallback` is what an UNPROFILABLE document gets, and a reader has to name it rather than inherit
// it: `SourceDocument.sourceLang` has no `unknown` member, so somebody has to decide, and the reader
// of a source is the only place that knows whether "no sentence in this page" means English or
// German there. Widening the index shape to carry "undetermined" through to the read contract would
// be the more honest answer and is not this package's to make (see the report on finding 39).
export function resolveSourceLang(
  text: string,
  configured: ContractLang | undefined,
  fallback: ContractLang,
): ContractLang {
  if (configured) {
    return configured
  }
  const detected = detectLanguage(text)
  return detected === 'unknown' ? fallback : detected
}

// The language a deployment pinned for one source, or undefined when it pinned none and the
// documents decide for themselves. One parse for every source reader, which is what let GitLab,
// Confluence and ERPNext each drop their hardcoded `'en'` for one line rather than one parse.
//
// Validated and never cast, for the reason `plugin-kb-config.ts` writes out in full at its own
// `parseLang`: `source_lang` is plain text with no CHECK constraint, so a typo reaches the store
// intact and every consumer reading `body.de|en|zh` then gets `undefined` while `tsc` insists the
// field is there. Throwing at boot names the key in the stack trace; falling back would not.
//
// Unlike that parse, a WRITTEN BLANK is treated as absent here rather than as a typo, because the
// two keys mean different things. There, absent fell back to a fixed `'de'`, so a blank silently
// pinned a language nobody chose. Here, absent means "detect per document", which is the honest
// answer for a blank as well, and refusing to boot over it would cost a deployment its knowledge
// base for a value that changes nothing.
export function parseConfiguredLang(
  raw: string | undefined,
  envName: string,
): ContractLang | undefined {
  const lang = raw?.trim()
  if (!lang) {
    return undefined
  }
  if (!(CONTRACT_LANGS as readonly string[]).includes(lang)) {
    throw new Error(`${envName}: must be one of ${CONTRACT_LANGS.join(' | ')} (got "${lang}")`)
  }
  return lang as ContractLang
}

// The prose of a markdown page: what a human reads, without the parts that are the same language in
// every document. Code, identifiers, URLs and link targets are overwhelmingly English and sit in
// German pages by the paragraph, so a profile that counted them would read a German page with a Java
// listing as English. The front matter goes for the same reason and one more: it is metadata whose
// keys are English by convention, and the ingest already strips it out of the chunks.
function prose(markdown: string): string {
  return (
    markdown
      .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/, '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/~~~[\s\S]*?~~~/g, ' ')
      // An unterminated fence is what slicing the sample out of a longer page leaves behind; without
      // this line the rest of the sample would be a code listing counted as prose.
      .replace(/(```|~~~)[\s\S]*$/, ' ')
      .replace(/`[^`\n]*`/g, ' ')
      .replace(/<[^>\n]{1,200}>/g, ' ')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/\]\([^)\n]*\)/g, '] ')
  )
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}
