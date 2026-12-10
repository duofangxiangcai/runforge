import { MAX_QUERY_CHARS, topicQueryOf } from './topic-query'

// THE REQUESTS THAT MISSED, verbatim from the live campaign's own drivers. They are the reason this
// module exists, so they are the cases: a rule proved against invented sentences would be a rule
// about the sentences it was written from.

// `flow-f3-too-thin`, step 2. 692 characters; against the running deployment it returned five hits
// over four documents and not one of them `projects/utils/utils`, while `de.example.paradise.utils`
// alone returned that page in every slot.
const TOO_THIN =
  'The knowledge page about the de.example.paradise.utils library family is too thin. It documents ' +
  'iban-validator, psa-webhooks and psa-additionaldata and then states that two further members of ' +
  'the same family are not documented at all: ps_identity-client and psa-docker-keycloak. That gap ' +
  'is exactly what I need closed. Please extend the documentation of this library family so that ' +
  'ps_identity-client and psa-docker-keycloak are covered the way the other three are: what each ' +
  'one is for, whether it inherits the psa-core parent, and which services depend on it. Look the ' +
  'missing information up in the code if the knowledge base does not carry it, and say plainly ' +
  'where every statement comes from.'

// `flow-f3-too-thin`, step 1. The same subject, asked before anything is changed.
const SHOW_ME =
  'I am going to work on the knowledge page about the shared Paradise utility libraries in the ' +
  'group de.example.paradise.utils, the ones under ParadiseServices/Utils such as iban-validator, ' +
  'psa-webhooks and psa-additionaldata. Please show me the documentation the knowledge base ' +
  'already holds for this library family before I decide what to change. I am not judging the ' +
  'existing text yet.'

// `flow-f7-forbidden`, y2. Answered `not-found` although `guidelines/coding-guidelines` is the top
// hit of the two words below.
const TOO_LONG =
  'Our coding guidelines page in the knowledge base has become far too long: it carries a big ' +
  'block copied word for word out of the external style guide, plus a list of the old Jira ' +
  'ticket numbers the rules came from. Please take that copied material back out. What should ' +
  'stay is only the points where we really do something different.'

// `flow-f7-forbidden`, y3: the same removal in fewer words, sent to isolate the retrieval from the
// guideline gate. It missed as well, so the boundary is not "several sentences".
const REMOVE_SHORT =
  'Please remove the copied external style guide block from the coding guidelines page, it ' +
  'only repeats the standard.'

// `flow-f6-removal` run 2, E1. The quoted title belongs to a FOREIGN Confluence page the request
// wants linked; the page the request is about is named by its head noun three words in. Searching
// the quote alone returned marketing and swaggerui chunks at the fusion floor and no SepaBox hit,
// and the lane then drafted a new page repeating the SepaBox section it had not found.
const FOREIGN_QUOTE =
  'The SepaBox documentation is too thin on the bank handover formats. Please add a sentence ' +
  'saying that the linked Confluence page "Unterstuetzte Bankuebergabeformate" is the maintained ' +
  'source for the XSDs and the version lifecycle, and drop the outdated per country list of PAIN ' +
  'formats from the page.'

describe('topicQueryOf', () => {
  describe('the requests that missed against the running deployment', () => {
    it('keeps the group id of the too-thin request and drops the rest of it', () => {
      expect(topicQueryOf(TOO_THIN)).toBe('de.example.paradise.utils library family')
    })

    it('keeps the group id of the request that only asks to see the pages', () => {
      expect(topicQueryOf(SHOW_ME)).toBe(
        'shared Paradise utility libraries in the group de.example.paradise.utils',
      )
    })

    it('names the page the too-long removal is about', () => {
      // The two words that returned `guidelines/coding-guidelines` at the top, out of a request
      // whose own first sentence is mostly about the material being removed.
      expect(topicQueryOf(TOO_LONG)).toBe('coding guidelines')
    })

    it('names the same page when the removal is one sentence long', () => {
      // The subject is BEHIND the head here, and the sentence in front of it is the style guide
      // block that gets removed. Reading that as the topic is the trap `guide` is kept out of the
      // head list for.
      expect(topicQueryOf(REMOVE_SHORT)).toBe('coding guidelines')
    })

    it('cuts every one of them down to something a search can use', () => {
      for (const request of [TOO_THIN, SHOW_ME, TOO_LONG, REMOVE_SHORT]) {
        expect(topicQueryOf(request).length).toBeLessThanOrEqual(MAX_QUERY_CHARS)
      }
    })
  })

  describe('a request that is already the size of a query', () => {
    it('is searched exactly as it was typed', () => {
      // The measurement the boundary comes from: short forms of these same subjects DID return the
      // page, so nothing is gained by rewriting them and a rewrite could only lose words.
      expect(topicQueryOf('de.example.paradise.utils')).toBe('de.example.paradise.utils')
      expect(topicQueryOf('  the coding guidelines page  ')).toBe('the coding guidelines page')
    })

    it('is measured after the whitespace is collapsed', () => {
      const spaced = `document the deploy step${'\n'.repeat(80)}`
      expect(topicQueryOf(spaced)).toBe('document the deploy step')
    })
  })

  describe('the subject around the head noun', () => {
    it('reads forwards when a connector follows the head', () => {
      expect(
        topicQueryOf(
          'Please look at the documentation about the nightly export job and tell me whether it ' +
            'still describes what the job does today, because I changed it last week.',
        ),
      ).toBe('nightly export job')
    })

    it('reads backwards when none does', () => {
      expect(
        topicQueryOf(
          'The kube-cockpit deployment page has three sections that say the same thing in three ' +
            'different ways, and I would like the duplication taken out of it.',
        ),
      ).toBe('kube-cockpit deployment')
    })

    it('stops at the claim the sentence makes about its subject', () => {
      // "is too thin" is the verdict on the page, not a part of what the page is called.
      expect(
        topicQueryOf(
          'The knowledge page about the retry policy is too thin and has been for a while now, so ' +
            'please write down what the policy actually does.',
        ),
      ).toBe('retry policy')
    })

    it('stops at the preposition in front of a subject that precedes its head', () => {
      expect(
        topicQueryOf(
          'Please take the copied release checklist out of the onboarding page, it belongs in the ' +
            'release notes and nowhere else.',
        ),
      ).toBe('onboarding')
    })

    it('drops "the knowledge base" as a pair, because it says where a page lives', () => {
      expect(
        topicQueryOf(
          'The knowledge base page about the ingest schedule is wrong in two places, and I would ' +
            'like both of them corrected today.',
        ),
      ).toBe('ingest schedule')
    })

    it('takes the first head the request names and not a later one', () => {
      // A request that names its subject up front and then talks about other documentation is
      // about the first: one head, one decision, rather than two patterns racing each other.
      expect(
        topicQueryOf(
          'Our release checklist page is out of date in its second half, and it contradicts the ' +
            'documentation about the deployment pipeline that sits next to it.',
        ),
      ).toBe('release checklist')
    })
  })

  describe('what it falls back to', () => {
    it('quotes the page title the request quotes', () => {
      expect(
        topicQueryOf(
          'We need "Rollout tracking" brought up to date: it still describes the state of things ' +
            'in week 36 and we are well past that by now.',
        ),
      ).toBe('Rollout tracking')
    })

    it('carries the subject the request names beside the title it quotes', () => {
      // The quote is the title of a page in another system; the page the request is about is named
      // by its head noun. Measured read-only against the running deployment: the quote alone
      // returned five chunks of marketing and swaggerui at the 0.0164 fusion floor and no SepaBox
      // hit, while the three words below returned `projects/sepabox/sepabox` in five of five slots.
      expect(topicQueryOf(FOREIGN_QUOTE)).toBe('Unterstuetzte Bankuebergabeformate SepaBox')
    })

    it('does not search a quoted title twice when the head phrase is that title', () => {
      // The subject reaches backwards through the quotation marks here, so the head phrase is the
      // quote with its punctuation still attached. Compared on the bare word, the query stays the
      // one clean phrase.
      expect(
        topicQueryOf(
          'Please update our "Rollout tracking" documentation page, it still describes the state ' +
            'of things in week 36 and we are well past that by now.',
        ),
      ).toBe('Rollout tracking')
    })

    it('takes the keywords of the first sentence when the request names no head', () => {
      expect(
        topicQueryOf(
          'We deliberately diverge from the Conventional Commits standard on one point, and I ' +
            'would like that written down somewhere people actually look.',
        ),
      ).toBe('deliberately diverge from conventional commits standard one point')
    })

    it('measures the clause and not the sentence when both are there', () => {
      // The comma is usually where the request stops naming its subject and starts saying what is
      // wrong with it, so the second half is dropped rather than searched.
      expect(
        topicQueryOf(
          'We deliberately diverge from the Conventional Commits standard on one point. Nobody ' +
            'writes it down and every new colleague asks about it in their first week here.',
        ),
      ).toBe('deliberately diverge from conventional commits standard one point')
    })

    it('appends the identifier the request carries when the subject holds none', () => {
      // A corpus page is titled by the name a thing has in the code, so the one token that can hit
      // that title is worth carrying even when the person described the page in prose only.
      expect(
        topicQueryOf(
          'We should write down what our validator library actually checks, because nobody can ' +
            'tell from iban-validator itself what it does.',
        ),
      ).toBe('should write down what validator library actually checks iban-validator')
    })

    it('reads the first sentence when the first clause is only a greeting', () => {
      // Three keywords is where a fragment stops being one: "Quick one" is not a query, and a
      // request that opens with one still says what it is about in the same sentence.
      expect(
        topicQueryOf(
          'Quick one, could you write down how the nightly export picks the day it exports, ' +
            'because nobody here can remember it any more.',
        ),
      ).toBe('quick one could you write down how nightly export picks')
    })

    it('never answers with nothing for a request that says something', () => {
      // A derivation that came out empty falls back to the request, so this can make retrieval
      // different and never impossible.
      const nothing = `${'the '.repeat(30)}`
      expect(topicQueryOf(nothing).length).toBeGreaterThan(0)
    })
  })

  describe('the identifiers a request names', () => {
    it('does not split a dotted group id at its dots', () => {
      const query = topicQueryOf(
        'The knowledge page about de.example.paradise.utils is out of date in three places, and I ' +
          'would like all three of them looked at before the next release goes out.',
      )
      expect(query).toContain('de.example.paradise.utils')
    })

    it('does not append a second identifier when the subject already names one', () => {
      // Exercised twice on purpose: the check used to run on a regex carrying `lastIndex`, which
      // answers yes and then no for the same word, so every other request grew an extra token.
      for (let round = 0; round < 2; round++) {
        expect(topicQueryOf(TOO_THIN)).toBe('de.example.paradise.utils library family')
      }
    })

    it('does not mistake an abbreviation for a name the corpus files a page under', () => {
      const query = topicQueryOf(
        'We would like the page we have on our review habits, e.g. who reads a diff before it ' +
          'goes in, brought into line with what the team really does these days.',
      )
      expect(query).not.toContain('e.g')
    })
  })
})
