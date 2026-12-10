import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PARAMTYPES_METADATA, SELF_DECLARED_DEPS_METADATA } from '@nestjs/common/constants'
import { ANSWER_GENERATOR } from '../../kb/kb.module'
import {
  AnswerLane,
  DOCUMENT_THE_ANSWER_OFFER,
  NO_ANSWER_DETAIL,
  answerIdOf,
  answerMaterialOf,
  collectAnswer,
  namesNothingToDocument,
} from './answer'
import type {
  AnswerCitation,
  AnswerEvent,
  KbAnswerGenerator,
  KbAskOptions,
} from '../../kb/answer/answer.types'

async function* stream(...events: AnswerEvent[]): AsyncIterable<AnswerEvent> {
  for (const event of events) {
    yield event
  }
}

const cite = (anchor: string): AnswerCitation => ({
  documentId: 'gitlab:kb/write',
  anchor,
  label: 'The write gate',
})

class FakeGenerator implements KbAnswerGenerator {
  readonly asked: { question: string; username: string; opts?: KbAskOptions }[] = []

  constructor(private readonly events: AnswerEvent[]) {}

  generate(question: string, username: string, opts?: KbAskOptions): AsyncIterable<AnswerEvent> {
    this.asked.push({ question, username, opts })
    return stream(...this.events)
  }
}

describe('collectAnswer', () => {
  it('joins the tokens in arrival order and keeps the last citation list', async () => {
    const collected = await collectAnswer(
      stream(
        { type: 'token', text: 'The grant ' },
        { type: 'token', text: 'is single use.' },
        { type: 'citations', citations: [cite('a')] },
        { type: 'citations', citations: [cite('b')] },
        { type: 'done' },
      ),
    )
    expect(collected).toEqual({
      text: 'The grant is single use.',
      citations: [cite('b')],
      complete: true,
    })
  })

  it('takes the worst degraded reason and still returns the answer', async () => {
    const collected = await collectAnswer(
      stream(
        { type: 'degraded', reason: 'reranker-unavailable' },
        { type: 'degraded', reason: 'embedder-unavailable' },
        { type: 'token', text: 'Partial.' },
        { type: 'done' },
      ),
    )
    expect(collected.degraded).toEqual({ reason: 'embedder-unavailable' })
    expect(collected.text).toBe('Partial.')
    expect(collected.complete).toBe(true)
  })

  it('drops the progress events, which carry no part of the answer', async () => {
    const collected = await collectAnswer(
      stream(
        { type: 'searching', query: 'write gate' },
        { type: 'reading', documentId: 'gitlab:kb/write' },
        { type: 'code_search_started' },
        { type: 'token', text: 'Answer.' },
        { type: 'done' },
      ),
    )
    expect(collected).toEqual({ text: 'Answer.', citations: [], complete: true })
  })

  it('reports a stream that never reached done as incomplete', async () => {
    const collected = await collectAnswer(stream({ type: 'token', text: 'Half an ans' }))
    expect(collected.complete).toBe(false)
  })
})

describe('the answer lane', () => {
  it('answers with the text, the citations and the offer', async () => {
    const generator = new FakeGenerator([
      { type: 'token', text: 'One grant, one draft.' },
      { type: 'citations', citations: [cite('h1')] },
      { type: 'done' },
    ])
    const outcome = await new AnswerLane(generator).answer('how does the grant work?', 'malte')
    expect(outcome).toEqual({
      kind: 'answered',
      answer: 'One grant, one draft.',
      citations: [cite('h1')],
      offer: DOCUMENT_THE_ANSWER_OFFER,
    })
  })

  it('asks the generator as the calling user and with no options at all', async () => {
    const generator = new FakeGenerator([{ type: 'token', text: 'x' }, { type: 'done' }])
    await new AnswerLane(generator).answer('a question', 'mcp-service')
    expect(generator.asked).toEqual([
      { question: 'a question', username: 'mcp-service', opts: undefined },
    ])
  })

  it('answers a degraded retrieval and carries the caveat, because degraded is not an error', async () => {
    const generator = new FakeGenerator([
      { type: 'degraded', reason: 'index-empty' },
      { type: 'token', text: 'What little there is.' },
      { type: 'done' },
    ])
    const outcome = await new AnswerLane(generator).answer('q', 'malte')
    expect(outcome).toMatchObject({ kind: 'answered', degraded: { reason: 'index-empty' } })
  })

  it('is unavailable when the stream produced no answer, and then offers nothing', async () => {
    const outcome = await new AnswerLane(new FakeGenerator([{ type: 'done' }])).answer('q', 'malte')
    expect(outcome).toEqual({ kind: 'unavailable', detail: NO_ANSWER_DETAIL })
    expect(outcome).not.toHaveProperty('offer')
  })
})

// The sentence a person acts on. It used to say "say so and I will prepare a draft", and saying so
// is the one shape the service refuses: the offer is taken up by naming the run and the answer, and
// the sentence named neither. MEASURED both ways round in the second campaign, a 409 in 3 ms with
// the run id and no answer id, and 628 seconds and a page about the confirmation sentence without
// the run id.
describe('the offer names what the next call has to carry', () => {
  it('names the run, the field and the id', () => {
    expect(DOCUMENT_THE_ANSWER_OFFER).toContain('`run`')
    expect(DOCUMENT_THE_ANSWER_OFFER).toContain('`acknowledgedAnswer`')
    expect(DOCUMENT_THE_ANSWER_OFFER).toContain('`answerId`')
  })

  it('is the one English sentence, whatever language the question was asked in', async () => {
    // The sentence is code, so it does not follow the request (see `answer.ts`). A German question
    // with a German answer under it is the case that used to render a German offer.
    const answer = [
      'Die webDB ist die Testdatenbank des SampleApp, in der die Testdaten für die automatisierten',
      'Abnahmetests liegen. Sie wird vor jedem Lauf zurückgesetzt und danach mit den Datensätzen',
      'des Testkatalogs befüllt, damit jeder Lauf auf demselben Stand beginnt und kein Test von',
      'einem anderen abhängt.',
    ].join(' ')
    const generator = new FakeGenerator([{ type: 'token', text: answer }, { type: 'done' }])

    const outcome = await new AnswerLane(generator).answer('Was ist die webDB?', 'malte')

    expect(outcome).toMatchObject({ kind: 'answered', offer: DOCUMENT_THE_ANSWER_OFFER })
  })
})

// The guard that keeps a yes from becoming a page. It is not a model: the subject of a request is
// decided by `topicQueryOf`, and what is missing in a bare confirmation is that subject.
describe('a request that names nothing to document', () => {
  it('reads a bare yes as naming nothing, in either language', () => {
    for (const said of [
      'Ja',
      'ok',
      'Ja, bitte dokumentiere das',
      'Ja, bitte dokumentiere diese Antwort.',
      'yes please',
      'Yes, please document that answer',
      'go ahead and write it up',
    ]) {
      expect(namesNothingToDocument(said)).toBe(true)
    }
  })

  it('leaves every request that names a subject alone', () => {
    for (const said of [
      'Was ist die webDB?',
      'document the deploy step',
      'Ja, bitte dokumentiere ZUGFeRD',
      'yes, document the SEPA export please',
      'Dokumentiere die Antwort zur webDB',
      // Long enough to be cut down to its subject first, which is what the rule reads.
      'Please take our coding guidelines page and document the deploy step that it leaves out, ' +
        'because nobody can find it anywhere else today.',
    ]) {
      expect(namesNothingToDocument(said)).toBe(false)
    }
  })
})

// What the offer above is worth: the answer, turned into the material a draft is written from when
// somebody takes it up.
describe('the material a taken-up offer drafts from', () => {
  it('carries the answer, and leaves the sources to the one field that renders them', () => {
    const material = answerMaterialOf({
      answer: 'One grant, one draft.',
      citations: [{ ...cite('h1'), marker: 2 }],
    })
    expect(material).toContain('One grant, one draft.')
    // The old expectation asserted the citation list HERE, and it was not wrong about the bytes: it
    // was wrong about the home. `renderChangeSet` declares a `citations` field with the rule for
    // what to do with a source on it, so rendering them into the material as well printed one
    // output twice as soon as anything set that field.
    expect(material).not.toContain('gitlab:kb/write#h1')
    expect(material).not.toContain('[2]')
  })

  it('says plainly when the answer cited nothing, rather than leaving an empty heading', () => {
    const material = answerMaterialOf({ answer: 'An answer.', citations: [] })
    expect(material).toContain('An answer.')
    expect(material).toContain('The answer named no source')
  })

  it('keeps what the person supplied beside it, under its own heading', () => {
    // A person who hands over more material with their "yes" is handing it over for this draft, and
    // the two are not one text: the author has to be able to tell the answer from the addition.
    const material = answerMaterialOf(
      { answer: 'An answer.', citations: [] },
      'And the grant expires after ten minutes.',
    )
    expect(material).toContain('What the person supplied beside it:')
    expect(material).toContain('And the grant expires after ten minutes.')
  })
})

// The handle the offer is taken up by. Without it, taking the offer up was "name the run and write
// anything", so every follow-up on an answered run drafted the old answer.
describe('the id of an answer', () => {
  it('is the same id for the same answer and a different one for different text', () => {
    const first = answerIdOf('One grant, one draft.', [cite('h1')])
    expect(answerIdOf('One grant, one draft.', [cite('h1')])).toBe(first)
    expect(answerIdOf('One grant, two drafts.', [cite('h1')])).not.toBe(first)
  })

  it('changes when the sources change, because they are part of what was read', () => {
    // The same prose grounded in another page is another answer: a person saying yes to the one
    // they read must not unlock a draft of the one that replaced it.
    expect(answerIdOf('An answer.', [cite('h1')])).not.toBe(answerIdOf('An answer.', [cite('h2')]))
    expect(answerIdOf('An answer.', [])).not.toBe(answerIdOf('An answer.', [cite('h1')]))
  })
})

// The structural half of "the knowledge base stays unchanged". A spy count proves that ONE call
// wrote nothing; these three prove that no call can, including the ones nobody has written yet.
describe('the answer lane holds nothing that can write', () => {
  it('declares exactly one injected token, the answer generator', () => {
    const declared = (Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, AnswerLane) ?? []) as {
      index: number
      param: unknown
    }[]
    // Exact rather than a deny-list of write tokens: a deny-list only covers the tokens somebody
    // remembered to name, and the token that gets added next year is the one that matters.
    expect(declared.map((dep) => dep.param)).toEqual([ANSWER_GENERATOR])
  })

  it('names no class dependency, so no WriteGateService can arrive unannounced', () => {
    const paramtypes = (Reflect.getMetadata(PARAMTYPES_METADATA, AnswerLane) ?? []) as {
      name: string
    }[]
    // An interface-typed parameter compiles to Object. A class-typed one compiles to the class, so
    // a WriteGateService parameter would read 'WriteGateService' here.
    expect(paramtypes.map((type) => type.name)).toEqual(['Object'])
  })

  it('imports nothing from the write path at all', () => {
    // The constructor guard covers what dependency injection hands in. A module-level import of a
    // write path object would go around it, so the source is asserted as well.
    const source = readFileSync(join(__dirname, 'answer.ts'), 'utf8')
    expect(source).not.toMatch(/from '\.\.\/\.\.\/kb\/write\//)
  })
})
