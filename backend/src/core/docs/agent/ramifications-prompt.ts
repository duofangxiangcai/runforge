import { detectLanguage, type DetectedLang } from '../../kb/language'
import type { DocLocation } from './locations'

// What the reporting run is told and what it is shown, beside the function that sends it, the way
// `review-prompt.ts` keeps its own. `renderRamifications` returns the PROMPT, never the report:
// `ramifications.ts` renders the report a person reads, and the two are deliberately separate
// strings, because only one of them is hashed into the id.
//
// The report is rendered from the LOCATIONS and their text as they stand today, and not from a
// draft, because at this point there is no draft: the report is what the first call of a removal
// returns, and no chain has been opened. That is also why the removed text is not read off a patch
// here the way the reviewer reads it: `write-shapes.ts` defers the removed text to this report
// precisely because this report comes first.
//
// The prompt names the report's LANGUAGE, and it is the language OF THE REQUEST. The developer
// ruled it on 2026-09-18: "der report sollte auch in der sprache der anfrage sein". It was pinned
// to English until then, and the argument behind that pin survives the ruling rather than being
// overturned by it: the pages this run is shown keep their own language (`pages.ts` hands over the
// source text), so a prompt that says nothing gets a German report for a German corpus and an
// English one for the next removal, and two reports a person puts side by side would differ in a
// way that says nothing about the removals. What the ruling changes is WHICH constant answers that.
// The person deciding is the person who asked, so their own words are the thing that is the same
// across their reports, while the pages a search happened to return are not. Measured on the
// running deployment, the pin was also a split personality: the answer lane replies in the
// language of the question, so a German user was answered in German and reported to in English by
// one agent.
//
// THE REPO'S OWN DETECTOR DECIDES IT WHERE IT CAN (`core/kb/language.ts`, which every source reader
// already uses), so this file adds no second language detection. It cannot decide every request,
// and that is a property of the input rather than a fault: the detector is calibrated for a
// DOCUMENT (30 word tokens before it answers at all, 8 stop-word hits before it picks a side), and
// a removal request is a sentence or two, so it answers `unknown` for most of them. `unknown` does
// NOT fall back to English, which would be the pin again under another name. The request is in this
// prompt, verbatim and first, so the model is pointed at it instead: naming a language nobody
// detected is the one thing worse than naming none.

export interface RamificationsRequest {
  topic: string
  // The request in the words of the user. Verbatim, because a removal the user asked for is judged
  // against what they asked for, and a paraphrase of it is the harness deciding what they meant.
  userPrompt: string
  locations: readonly DocLocation[]
  // What each location says today, by document id. Supplied by the caller: the wiki pages come out
  // of the corpus read it already did, and a location in another store comes out of the full
  // document behind its hit.
  texts: readonly { documentId: string; content: string }[]
}

const NOT_READ = '(the text of this location was not read, so nothing here says what it holds)'

// The three languages the detector can name, in the words the model is addressed in. A table rather
// than the two-letter code: `de` is a value of this codebase, while the instruction is a sentence a
// model reads, and it reads a language by its name.
const LANGUAGE_NAMES: Record<Exclude<DetectedLang, 'unknown'>, string> = {
  de: 'German',
  en: 'English',
  zh: 'Chinese',
}

// What the report is written in, as the prompt states it. A language the detector names is stated
// as that language; a request it cannot profile points the model at the request itself, which the
// prompt carries verbatim above this line. Both are the same rule and neither of them is English by
// default.
function reportLanguageOf(userPrompt: string): string {
  const detected = detectLanguage(userPrompt)
  return detected === 'unknown'
    ? 'the language the request above is written in'
    : LANGUAGE_NAMES[detected]
}

// The path is shown beside the wiki and the layer because every consequence has to name the
// location it belongs to, and the model can only copy a value it was shown. The wiki and the layer
// keep their own phrasing, so a location line still reads as one sentence.
const whereOf = (location: DocLocation): string =>
  location.page === undefined
    ? location.documentId
    : `${location.documentId} (${location.page.wiki}, layer ${location.page.layer}, path ${location.page.path})`

export function renderRamifications(request: RamificationsRequest): string {
  const lines = request.locations.map(
    (location) =>
      `- ${whereOf(location)}, found by the ${location.foundBy} pass: ${location.title}`,
  )
  // A location with no text still gets a block, and it says why it is empty. Leaving it out would
  // make the set of locations in the first half disagree with the set in the second, and the model
  // would report on the smaller one, which is the removal looking cheaper than it is.
  const blocks = request.locations.map((location) => {
    const held = request.texts.find((text) => text.documentId === location.documentId)
    return `--- ${location.documentId} ---\n${held?.content ?? NOT_READ}`
  })

  return [
    'THE REMOVAL THE USER ASKED FOR, IN THEIR OWN WORDS:',
    request.userPrompt,
    '',
    `THE TOPIC: ${request.topic}`,
    '',
    // Beside the request rather than in the system prompt, because it is a fact about THIS removal:
    // the system prompt states the rule once and this line answers it for the one request the model
    // is looking at.
    `THE LANGUAGE OF THE REPORT: ${reportLanguageOf(request.userPrompt)}`,
    '',
    'EVERY LOCATION THAT HOLDS IT:',
    ...(lines.length === 0 ? ['- (no location holds it)'] : lines),
    '',
    'WHAT EACH LOCATION SAYS TODAY:',
    ...blocks,
    '',
  ].join('\n')
}

export const RAMIFICATIONS_SYSTEM = [
  'You report what removing documentation costs. You return one JSON object and nothing else.',
  '',
  'The person deciding this removal reads your report and nothing else. No gate after the removal',
  'checks it, so a consequence you leave out is a consequence nobody ever sees.',
  '',
  'Report what LOSING the text costs a later reader, and only that:',
  '1. What a reader will no longer find, and where they would have gone looking for it.',
  '2. What the text corrects. A qualifier and an "X, not Y" correction are the usual silent',
  '   casualties of a removal: name the wrong belief that comes back once the correction is gone.',
  '3. Which other locations in the list point at this one, and what they point at once it is gone.',
  '4. Which locations keep the information, so the person can tell a removal that ends the',
  '   knowledge from one that drops a second copy of it.',
  '',
  'Every consequence names the location it belongs to. Put it in "path", copied from the list',
  'above: the value behind "path" for a wiki page, and the whole identifier for a location in any',
  'other store. Write one consequence per location you have something to say about, and several if',
  'one location costs several things.',
  '',
  'Do not restate the text. Do not propose a replacement, a draft or a rewrite. Do not judge',
  'whether the removal is a good idea: the person decides that, and this report is what they',
  'decide from.',
  '',
  'Write the report in the language named under THE LANGUAGE OF THE REPORT, whatever language the',
  'pages above happen to be in. The person deciding asked for this removal in their own words and',
  'reads your report beside them, so the language of the report follows their request and never',
  'whichever pages the search returned. Quote a source sentence in',
  'its own language where the exact wording is what is being lost, and say in the language of the',
  'report what losing it costs.',
  '',
  'Answer with exactly this shape:',
  '{"consequences": [{"path": "...", "cost": "..."}]}',
].join('\n')
