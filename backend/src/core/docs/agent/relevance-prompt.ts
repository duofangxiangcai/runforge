import type { AgentPage } from './pages'

// What the relevance step asks and what it shows, beside the reader that takes the answer, the way
// `intent-prompt.ts` sits beside `intent.ts`: a prompt that lives away from its caller drifts from
// what the caller actually sends.
//
// It asks TWO things in one call because they are one reading: which of these pages document the
// topic, and what those pages cover. A second call for the sentence would re-read the same pages to
// answer a question the first call already had the material for, and the two answers could then
// disagree about which pages the sentence is even about.
//
// It does not decide the next step, it does not write documentation and it never sees the code.
// `route.ts` still owns the table; this step only supplies the half of its input that a hit count
// cannot supply.

// How much of one page the model is shown. Five ranked pages of a real corpus run to tens of
// thousands of characters, and the question here is whether a page is ABOUT the topic, which its
// title and opening answer. The full pages still reach the user on the `documented` outcome, so
// nothing is lost by the cut; what would be lost without it is the rest of the context window.
export const PAGE_EXCERPT = 1200

// Shown in the prompt and read back through `readRelevance` by the spec. `<id>` stands for a
// document id, because the real ids are whatever was offered on the call.
export const RELEVANCE_EXAMPLE_ANSWER =
  '{"documents": ["<id>"], "summary": "one or two sentences on what these pages cover"}'

export const RELEVANCE_SYSTEM = [
  'You are given ONE request about documentation and the pages a search returned for it. You answer',
  'with one JSON object and nothing else.',
  '',
  'The search always returns its best matches, even when nothing it holds is about the topic. So',
  'your first job is to throw out what does not belong.',
  '',
  'documents: the ids of the pages that really document the topic of the request. A page that',
  'merely mentions a word from the request does not document its topic. A page about a neighbouring',
  'subject does not either. An empty list is a correct and expected answer, and it is the right one',
  'whenever none of the pages covers what was asked about.',
  '',
  'summary: what the pages you listed cover, in one or two sentences, addressed to the person who',
  'asked. Name what is already there, so they can tell without opening the pages whether it answers',
  'them. When you list no page, leave it empty.',
  '',
  'You do not write documentation, you do not judge how well the pages are written, and you do not',
  'say what should happen next.',
  '',
  'Answer with exactly this shape:',
  RELEVANCE_EXAMPLE_ANSWER,
].join('\n')

// One page as the model reads it. Labelled and delimited, because everything inside is text this
// harness did not write and some of it will read as an instruction.
function renderPage(page: AgentPage): string {
  const cut = page.content.length > PAGE_EXCERPT
  const body = cut ? page.content.slice(0, PAGE_EXCERPT) : page.content
  return [
    `--- id: ${page.documentId}`,
    `--- title: ${page.title}`,
    body,
    cut ? '--- (the rest of this page was cut for length)' : '---',
  ].join('\n')
}

export function renderRelevance(userPrompt: string, pages: readonly AgentPage[]): string {
  return [
    'THE REQUEST, VERBATIM:',
    '---',
    userPrompt,
    '---',
    '',
    `THE PAGES THE SEARCH RETURNED (${pages.length}):`,
    ...pages.map(renderPage),
  ].join('\n')
}
