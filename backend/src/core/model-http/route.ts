/** One model on one provider, with the credential it is called with. */
export interface HttpModelRoute {
  readonly providerId: string
  readonly baseUrl: string
  /** The model as the provider names it: the id without its provider prefix. */
  readonly apiModel: string
  readonly apiKey: string
}

export type RouteResult = { ok: true; route: HttpModelRoute } | { ok: false; reason: string }
