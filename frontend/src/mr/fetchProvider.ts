// The **fetch provider** (DESIGN-0004 §mock | real seam) — the real path, behind the seam. It
// implements the same `MrService` contract against a governed, audited `/api/mr` BFF that fronts the
// federated GitLab connector (DESIGN-0014-B) for reads + the bounded `gitlab.mr.comment` write. Every
// call carries the demo bearer (resolved lazily so it reflects the current session); the backend
// resolves the principal from the token and audits each call — the client never sends an identity, so
// attribution cannot be forged (DESIGN-0014-A).
//
// `list` returns the `{ configured, items }` envelope so the page can distinguish "no MRs" from "no
// GitLab token" (the BFF returns `configured:false` when the acting user has no PAT). `get`/`comment`
// URL-encode the project path (a GitLab project is `group/repo`); the BFF decodes the segment back.

import type { CommentInput, MrDetail, MrFilters, MrListResult, MrService } from './contract'
import { apiAt } from '@/api'

function query(filters?: MrFilters): string {
  if (!filters) return ''
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(filters)) {
    if (v) params.set(k, String(v))
  }
  const s = params.toString()
  return s ? `?${s}` : ''
}

export function createFetchMrService(token: () => string | null): MrService {
  const call = apiAt('/api/mr', { token, errorText: 'status' })

  return {
    list: (filters?: MrFilters) => call<MrListResult>(`/merge_requests${query(filters)}`),
    get: (project: string, iid: string) =>
      call<MrDetail>(`/merge_requests/${encodeURIComponent(project)}/${encodeURIComponent(iid)}`),
    comment: (input: CommentInput) =>
      call<MrDetail>(
        `/merge_requests/${encodeURIComponent(input.project)}/${encodeURIComponent(input.iid)}/comment`,
        { method: 'POST', body: input },
      ),
  }
}
