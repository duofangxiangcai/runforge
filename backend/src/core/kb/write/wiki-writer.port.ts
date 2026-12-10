import type { WikiWriteOutcome, WikiWriteRequest, WikiWriterPort } from './write-shapes'

// The write channel of D6, as a port plus the refusal a deployment gets when nothing provides one.
//
// The plan binds the real writer only when its secret resolves and refuses by name otherwise, for
// the reason `harness/config-model/config-write.port.ts:32-38` gives about its own write channel: a
// deployment without a credential must get a named refusal rather than a mock that pretends to
// succeed. Here the stake is higher than a missing merge request. This package is a gate, and a
// writer that quietly answered "written" would turn every refusal downstream into a lie about the
// wiki's contents.

export const WIKI_WRITER = Symbol('WIKI_WRITER')

// Refuses rather than throws, and returns the same `WriteRefusal` channel the gate already carries,
// so the route renders one kind of thing whether the refusal came from the gate or from the absence
// of a writer. `renderRefusal` in `write-gate.ts` is where the message for this kind lives, which is
// why there is no message in here to drift away from it.
export class UnavailableWikiWriter implements WikiWriterPort {
  write(_request: WikiWriteRequest): Promise<WikiWriteOutcome> {
    // `missing` says WHICH producer this is. The service returns the same kind when it cannot mint
    // a grant (`write-gate.service.ts`), and while the two were indistinguishable the one message
    // they shared named the wiki credential, which is the right setting for this producer and the
    // wrong one for that. Naming ourselves here is what lets `renderRefusal` say the truth for
    // both without either producer holding a message of its own.
    return Promise.resolve({
      kind: 'refused',
      refusal: { kind: 'writer-unavailable', missing: 'write-channel' },
    })
  }
}
