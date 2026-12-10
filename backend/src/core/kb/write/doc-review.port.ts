import type { DocReviewPort, DocReviewRequest, ReviewVerdict } from './write-shapes'

// The doc-review port's binding (`WP-39.6`, D4's third input). `WP-40.6` implements the review
// itself; this package only calls it, so what lives here is the token, the sentence a deployment
// without a reviewer gets, and nothing else. The port's shape is declared once in
// `write-shapes.ts`'s `DocReviewPort` and imported rather than restated, so the caller and the two
// later packages cannot drift apart.

// The injection token. A symbol, whose description is the token's own name so that a Nest
// resolution error reads as `Nest can't resolve DOC_REVIEW` instead of naming an anonymous symbol.
export const DOC_REVIEW = Symbol('DOC_REVIEW')

// The detail a refusal from the unbound reviewer carries. It names the package that provides the
// reviewer, because the reader of this sentence is an operator who has to bind something, and
// "review failed" would tell them nothing about what is missing.
export const NO_DOC_REVIEW_DETAIL =
  'no doc-review agent is bound in this deployment, so no draft can pass the review that the ' +
  'write gate requires; WP-40.6 provides the reviewer'

// Refuses BY NAME rather than throwing, and that difference is the point.
//
// `UnavailableConfigWriter` (`harness/config-model/config-write.port.ts:41`) rejects with a named
// error because its caller has no refusal channel at all: there is no shape in which "this
// deployment has no write channel" is an outcome of proposing a config change, so the only honest
// answer left is an exception.
//
// Here there is such a shape. A refusal is exactly what the gate is built to carry, so an unbound
// reviewer becomes a named `review-refused` at the gate that the chain renders like any other
// refusal, instead of an exception at the route that reads as a server fault. What must not happen
// is the third option, a stub that approves: "That single choice is what keeps this package from
// silently becoming a gate that passes everything" (plan section 5.2).
/** @public test-support: imported by doc-review.port.spec.ts */
export class UnavailableDocReview implements DocReviewPort {
  // The request is ignored on purpose, and the parameter is kept so the class satisfies the port
  // rather than a narrower version of it. There is no draft this implementation approves.
  review(_request: DocReviewRequest): Promise<ReviewVerdict> {
    return Promise.resolve({ kind: 'refused', detail: NO_DOC_REVIEW_DETAIL })
  }
}
