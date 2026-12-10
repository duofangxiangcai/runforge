// The **fetch provider** (DESIGN-0008 §`mock | real` seam) — the real path, behind the seam. It
// implements the same `RelayService` contract against a governed, audited `/api/relay` BFF that
// fronts the native ERPNext relay connector (DESIGN-0014-B) → Frappe. Every call carries the demo
// bearer (resolved lazily via `token()` so it reflects the current session); the backend resolves the
// principal from the token and audits each read/write — the client never sends an identity, so
// attribution cannot be forged (DESIGN-0014-A).
//
// NOTE: the `/api/relay` BFF + the Frappe-backed connector reconciliation stay **behind the seam**
// this design cycle (the demo runs entirely on the mock provider). This client is the drop-in the real
// path uses — selecting it is a config change (`mode: 'real'`), not a code change to any consumer.

import type {
  AgentOption,
  RepoSearchResult,
  TicketProject,
  ClarifyRoundResult,
  ClarifyTurn,
  CreateTicketInput,
  CreateWithAttachmentsResult,
  Lang,
  PostThreadInput,
  PostThreadResult,
  RelayService,
  RelayStatusOption,
  RelayTicketTypeOption,
  TicketDigest,
  TicketTranslation,
  RelayTicket,
  SetAssigneesInput,
  SetStatusInput,
  Suggestion,
  TicketSource,
  UpdateTicketInput,
  WriteLang,
} from './contract'
import { apiAt, apiFetch } from '@/api'

export function createFetchRelayService(token: () => string | null): RelayService {
  const call = apiAt('/api/relay', { token, errorText: 'status' })

  const post = <T>(path: string, body: unknown): Promise<T> =>
    call<T>(path, { method: 'POST', body })

  // The two non-JSON calls: an upload out and bytes back. Neither can go through `call`, which pins
  // `Content-Type: application/json` and reads the response as JSON.
  //
  // On the way out, the Content-Type must be left unset: `fetch` writes it itself for a FormData body,
  // including the boundary it generated, and a boundary-less value would be unparseable server-side.
  async function postMultipart<T>(path: string, form: FormData): Promise<T> {
    return apiFetch<T>(`/api/relay${path}`, {
      method: 'POST',
      body: form,
      token,
      errorText: 'status',
    })
  }

  async function getBlob(path: string): Promise<Blob> {
    const res = await apiFetch<Response>(`/api/relay${path}`, {
      token,
      parse: 'response',
      errorText: 'status',
    })
    return await res.blob()
  }

  // `source` absent = the backend's default (ERPNext), so it is only sent when named.
  const withSource = (path: string, source?: TicketSource) =>
    source ? `${path}?source=${source}` : path

  return {
    listSources: () => call<TicketSource[]>('/sources'),
    list: (opts) => {
      const q = new URLSearchParams()
      if (opts?.source) q.set('source', opts.source)
      if (opts?.limit !== undefined) q.set('limit', String(opts.limit))
      if (opts?.offset !== undefined) q.set('offset', String(opts.offset))
      if (opts?.open !== undefined) q.set('open', String(opts.open))
      const qs = q.toString()
      return call<RelayTicket[]>(qs ? `/tickets?${qs}` : '/tickets')
    },
    get: (id) => call<RelayTicket>(`/tickets/${encodeURIComponent(id)}`),
    create: (input: CreateTicketInput) => post<RelayTicket>('/tickets', input),
    createWithAttachments: (input: CreateTicketInput, files: File[], assignees: string[]) => {
      const form = new FormData()
      // Multipart cannot carry nested JSON, so the ticket travels as one text field the backend parses.
      form.append('ticket', JSON.stringify(input))
      // Its own field, not part of the ticket JSON: assignment is not a column on the ticket, it is
      // ERPNext's `_assign`/ToDo mechanism applied once the ticket exists.
      if (assignees.length > 0) {
        form.append('assignees', JSON.stringify(assignees))
      }
      for (const file of files) {
        form.append('files', file, file.name)
      }
      return postMultipart<CreateWithAttachmentsResult>('/tickets/with-attachments', form)
    },
    searchAgents: (q: string, source?: TicketSource) =>
      call<AgentOption[]>(`/agents?q=${encodeURIComponent(q)}${source ? `&source=${source}` : ''}`),
    searchRepos: (q: string) => call<RepoSearchResult>(`/repos?q=${encodeURIComponent(q)}`),
    listProjects: () => call<TicketProject[]>('/projects'),
    listProjectSources: () => call<TicketSource[]>('/project-sources'),
    downloadAttachment: (ticketId: string, name: string) =>
      getBlob(`/tickets/${encodeURIComponent(ticketId)}/attachments/${encodeURIComponent(name)}`),
    update: (input: UpdateTicketInput) =>
      call<RelayTicket>(`/tickets/${encodeURIComponent(input.id)}`, {
        method: 'PATCH',
        body: input,
      }),
    listStatuses: (source?: TicketSource) =>
      call<RelayStatusOption[]>(withSource('/statuses', source)),
    listTicketTypes: (source?: TicketSource) =>
      call<RelayTicketTypeOption[]>(withSource('/ticket-types', source)),
    translateTicket: (id: string, lang: Lang) =>
      post<TicketTranslation>(`/tickets/${encodeURIComponent(id)}/translate`, { lang }),
    // POST, like translate: it spends a model call on the caller's behalf and the answer is derived
    // rather than a resource sitting at a URL.
    digestTicket: (id: string, lang: Lang) =>
      post<TicketDigest>(`/tickets/${encodeURIComponent(id)}/digest`, { lang }),
    translateDraft: (texts: Record<string, string>, lang: WriteLang) =>
      post<Record<string, string>>('/drafts/translate', { texts, lang }),
    setStatus: (input: SetStatusInput) =>
      post<RelayTicket>(`/tickets/${encodeURIComponent(input.id)}/status`, input),
    setAssignees: (input: SetAssigneesInput) =>
      post<RelayTicket>(`/tickets/${encodeURIComponent(input.id)}/assignees`, input),
    // Two routes for one action: JSON when the reply is only words, multipart when it carries files.
    // Not one always-multipart path — a plain reply is the common case, and making every one of them
    // a multipart write would cost the server a parse it never needed.
    postThread: (input: PostThreadInput, files: File[] = []) => {
      const path = `/tickets/${encodeURIComponent(input.id)}/thread`
      if (files.length === 0) {
        return post<PostThreadResult>(path, input)
      }
      const form = new FormData()
      // The id rides in the path, so it is dropped from the body: two sources for one id is a
      // mismatch waiting to happen, and the route reads the path's.
      const { id: _id, ...message } = input
      form.append('message', JSON.stringify(message))
      for (const file of files) {
        form.append('files', file, file.name)
      }
      return postMultipart<PostThreadResult>(`${path}/with-attachments`, form)
    },
    suggest: (brief: string) => post<Suggestion>('/suggest', { brief }),
    clarifyRound: (transcript: ClarifyTurn[], forceFinish = false) =>
      post<ClarifyRoundResult>('/suggest/clarify/round', { transcript, forceFinish }),
    // The route answers `{ email }`; the port stays a plain string, so the wire shape is unwrapped
    // here rather than leaking into the store and the view.
    whoAmI: (source?: TicketSource) =>
      call<{ email: string }>(withSource('/whoami', source)).then((r) => r.email),
    ticketLink: (id: string) =>
      call<{ url: string | null }>(`/tickets/${encodeURIComponent(id)}/link`).then((r) => r.url),
  }
}
